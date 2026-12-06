import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { decryptSecret, hmacVerify, timingSafeEqual } from '../lib/crypto';
import { config } from '../config';
import { badRequest, errorMessage, unauthorized } from '../lib/errors';
import * as inboundRepo from '../db/repos/webhooks';
import type { InboundWebhook } from '../db/repos/webhooks';
import { findStackById } from '../db/repos/stacks';
import { findEnvironmentBySlug } from '../db/repos/environments';
import { startJob } from '../compose/jobs';
import { audit } from '../audit';

/** Only the hook's config is needed to decide whether a payload matches. */
type HookConfigOnly = Pick<InboundWebhook, 'config'>;

/** The fields we read from GitHub `push` / `release` payloads. */
interface GithubPayload {
  ref?: string;
  release?: { tag_name?: string };
}

/** The fields we read from Docker Hub push payloads. */
export interface DockerHubPayload {
  token?: string;
  push_data?: { tag?: string; token?: string };
  repository?: { repo_name?: string };
}

const tokenQuery = z.object({ token: z.string().optional() });

/** A Docker image tag: what may be injected as IMAGE_TAG (it ends up in the stack's .env). */
const IMAGE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const isValidImageTag = (tag: string) => IMAGE_TAG_RE.test(tag);

/** Outcome of one hook's deploy: started, or why not (already deploying, invalid compose file, …). */
export type DeployResult =
  { stack: string; started: true; jobId: number } | { stack: string; started: false; error: string };
const nameParam = z.object({ name: z.string().min(1) });
const envParam = z.object({ env: z.string().min(1) });

function rawBody(body: unknown): Buffer {
  return Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body ?? {}));
}

/** Parses a JSON webhook body; malformed bodies yield an empty object. */
function parsePayload<T extends object>(raw: Buffer): T {
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return (typeof parsed === 'object' && parsed !== null ? parsed : {}) as T;
  } catch {
    return {} as T;
  }
}

export default async function webhookHandlers(app: FastifyInstance): Promise<void> {
  app.register(async (instance) => {
    // Keep the raw body: signatures are computed over the exact bytes received.
    instance.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body as Buffer);
    });

    instance.post('/api/v1/webhooks/github', async (req) => {
      const raw = rawBody(req.body);
      const sigHeader = String(req.headers['x-hub-signature-256'] ?? '');
      const event = String(req.headers['x-github-event'] ?? '');
      const hooks = (await inboundRepo.listInbound()).filter((h) => h.kind === 'github' && h.enabled);
      let verified = false;
      const matched: InboundWebhook[] = [];
      for (const hook of hooks) {
        const secret = hook.secret_hash ? decryptSecretSafe(hook.secret_hash) : null;
        if (!secret || !sigHeader.startsWith('sha256=')) continue;
        if (!hmacVerify(secret, raw, sigHeader.slice('sha256='.length))) continue;
        verified = true;
        if (hookMatches(hook, event, raw)) matched.push(hook);
      }
      if (hooks.length > 0 && !verified) throw unauthorized('Invalid webhook signature');
      const results: DeployResult[] = [];
      for (const hook of matched) results.push(await triggerGithub(hook, event, raw, req.ip));
      return { verified, handled: matched.length, deployed: results.filter((r) => r.started).length, results, event };
    });

    instance.post('/api/v1/webhooks/dockerhub', async (req) => {
      const payload = parsePayload<DockerHubPayload>(rawBody(req.body));
      const hooks = (await inboundRepo.listInbound()).filter((h) => h.kind === 'dockerhub' && h.enabled);
      const queryToken = tokenQuery.parse(req.query).token ?? '';
      const bodyToken = String(payload.push_data?.token ?? payload.token ?? '');
      const matched = hooks.filter((hook) => hookMatchesDockerHub(hook, payload, queryToken || bodyToken));
      if (hooks.length > 0 && matched.length === 0 && !(queryToken || bodyToken)) throw unauthorized('Missing token');
      const results: DeployResult[] = [];
      for (const hook of matched) {
        await inboundRepo.markInboundTriggered(hook.id);
        results.push(await triggerDeploy(hook, dockerOverrides(hook, payload), req.ip));
      }
      return { handled: matched.length, deployed: results.filter((r) => r.started).length, results };
    });

    // Generic per-stack deploy webhook: /deploy/<env>/<stack>, or /deploy/<stack> for the request's
    // environment (the local host unless the URL has an /api/envs/<env> prefix).
    instance.post('/api/v1/webhooks/deploy/:env/:name', async (req, reply) => {
      const { env: slug } = envParam.parse(req.params);
      const env = await findEnvironmentBySlug(slug);
      return genericDeploy(req, reply, env?.id ?? null);
    });
    instance.post('/api/v1/webhooks/deploy/:name', async (req, reply) => genericDeploy(req, reply, req.envId));
  });
}

async function genericDeploy(req: FastifyRequest, reply: FastifyReply, envId: number | null) {
  const { name } = nameParam.parse(req.params);
  const provided = String(req.headers['x-stack-token'] ?? tokenQuery.parse(req.query).token ?? '');
  // The token is checked against every enabled generic hook of the stack before anything else, so an
  // unknown stack and a wrong token look the same and do not reveal which stacks have a hook.
  const hook = provided
    ? (await inboundRepo.listInbound()).find((h) => {
        if (h.kind !== 'generic' || h.stack_name !== name || h.environment_id !== envId) return false;
        if (!h.enabled || !h.secret_hash) return false;
        const expected = decryptSecretSafe(h.secret_hash);
        return !!expected && timingSafeEqual(provided, expected);
      })
    : undefined;
  if (!hook) return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'invalid token' } });
  await inboundRepo.markInboundTriggered(hook.id);
  await audit({
    actorType: 'system',
    actorLabel: 'webhook:generic',
    action: 'webhook.generic.deploy',
    resource: 'stack',
    resourceId: name,
    ip: req.ip
  });
  const result = await triggerDeploy(hook, hook.config?.env ?? {}, req.ip);
  if (!result.started) return reply.code(409).send({ error: { code: 'DEPLOY_NOT_STARTED', message: result.error } });
  return { ok: true, jobId: result.jobId };
}

/** Deploys the hook's stack (found by id: names repeat across environments). */
async function triggerDeploy(
  hook: Pick<InboundWebhook, 'stack_id'>,
  envOverride: Record<string, string>,
  ip: string
): Promise<DeployResult> {
  const stack = await findStackById(hook.stack_id);
  if (!stack) return { stack: String(hook.stack_id), started: false, error: 'Stack not found' };
  const stackName = stack.name;
  await audit({
    actorType: 'system',
    actorLabel: 'webhook',
    action: 'stack.webhook_redeploy',
    resource: 'stack',
    resourceId: stackName,
    ip,
    detail: { envKeys: Object.keys(envOverride) }
  });
  try {
    const job = await startJob(stack, 'up', { type: 'system', id: null, label: 'webhook', ip }, { env: envOverride });
    return { stack: stackName, started: true, jobId: job.id };
  } catch (err) {
    // Already deploying, invalid compose file, …: startJob audited it; the caller gets the reason.
    return { stack: stackName, started: false, error: errorMessage(err) };
  }
}

async function triggerGithub(hook: InboundWebhook, event: string, raw: Buffer, ip: string): Promise<DeployResult> {
  const payload = parsePayload<GithubPayload>(raw);
  const cfg = hook.config ?? {};
  const envOverride: Record<string, string> = {};
  if (event === 'release' && cfg.injectTagFromRelease !== false && payload.release?.tag_name) {
    const tag = String(payload.release.tag_name);
    if (!isValidImageTag(tag)) throw badRequest(`Release tag '${tag.slice(0, 140)}' is not a valid image tag`);
    envOverride.IMAGE_TAG = tag;
  }
  Object.assign(envOverride, cfg.env ?? {});
  const stackName = hook.stack_name ?? String(hook.stack_id);
  await inboundRepo.markInboundTriggered(hook.id);
  await audit({
    actorType: 'system',
    actorLabel: 'webhook:github',
    action: `webhook.github.${event}`,
    resource: 'stack',
    resourceId: stackName,
    ip
  });
  return triggerDeploy(hook, envOverride, ip);
}

export function hookMatches(hook: HookConfigOnly, event: string, raw: Buffer): boolean {
  const cfg = hook.config ?? {};
  if (!event) return false;
  const allowedEvents = Array.isArray(cfg.events) ? cfg.events : ['push', 'release'];
  if (!allowedEvents.includes(event)) return false;
  if (event === 'push' && cfg.branch) {
    const refBranch = String(parsePayload<GithubPayload>(raw).ref ?? '').replace(/^refs\/heads\//, '');
    if (refBranch !== cfg.branch) return false;
  }
  return true;
}

export function hookMatchesDockerHub(hook: HookConfigOnly, payload: DockerHubPayload, providedToken: string): boolean {
  const cfg = hook.config ?? {};
  // Fail closed: a hook without a token, or whose token cannot be decrypted, never matches.
  if (!cfg.token || !providedToken) return false;
  const expected = decryptSecretSafe(String(cfg.token));
  if (!expected || !timingSafeEqual(providedToken, expected)) return false;
  if (cfg.repo) {
    const repoName = String(payload.repository?.repo_name ?? '');
    if (!repoName) return false;
    const [ns, img] = parseRepo(cfg.repo);
    const [pns, pimg] = parseRepo(repoName);
    if (ns && ns !== pns) return false;
    if (img && img !== pimg) return false;
  }
  return true;
}

export function dockerOverrides(hook: HookConfigOnly, payload: DockerHubPayload): Record<string, string> {
  const cfg = hook.config ?? {};
  const env: Record<string, string> = { ...cfg.env };
  const tag = payload.push_data?.tag;
  if (tag && cfg.injectImageTag !== false) {
    if (!isValidImageTag(String(tag))) throw badRequest(`'${String(tag).slice(0, 140)}' is not a valid image tag`);
    env.IMAGE_TAG = String(tag);
  }
  return env;
}

export function parseRepo(repo: string): [string, string] {
  const parts = repo.split('/');
  if (parts.length >= 2) return [parts[0], parts[1]];
  return ['', parts[0]];
}

function decryptSecretSafe(enc: string): string | null {
  try {
    return decryptSecret(enc, config.appSecret);
  } catch {
    return null;
  }
}
