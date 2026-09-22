import type { FastifyInstance } from 'fastify';
import { decryptSecret, hmacVerify, timingSafeEqual } from '../lib/crypto';
import { config } from '../config';
import { unauthorized } from '../lib/errors';
import * as inboundRepo from '../db/repos/webhooks';
import { getStackByName } from '../db/repos/stacks';
import { startJob } from '../compose/jobs';
import { audit } from '../audit';

export default async function webhookHandlers(app: FastifyInstance): Promise<void> {
  app.register(async (instance) => {
    instance.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body as Buffer);
    });

    // GitHub webhook
    instance.post('/api/v1/webhooks/github', async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
      const sigHeader = String(req.headers['x-hub-signature-256'] ?? '');
      const event = String(req.headers['x-github-event'] ?? '');
      const hooks = (await inboundRepo.listInbound()).filter((h) => h.kind === 'github' && h.enabled);
      let verified = false;
      let handled = 0;
      const matched = [];
      for (const hook of hooks) {
        const secret = hook.secret_hash ? decryptSecretSafe(hook.secret_hash) : null;
        if (secret && sigHeader.startsWith('sha256=')) {
          if (hmacVerify(secret, raw, sigHeader.slice('sha256='.length))) {
            verified = true;
            if (hookMatches(hook, event, raw)) {
              handled++;
              matched.push(hook);
            }
          }
        }
      }
      if (hooks.length > 0 && !verified) throw unauthorized('Invalid webhook signature');
      for (const hook of matched) {
        await triggerStack(hook, event, raw, req.ip);
      }
      void reply;
      return { verified, handled, event };
    });

    // Docker Hub webhook
    instance.post('/api/v1/webhooks/dockerhub', async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
      let payload: any = {};
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {}
      const hooks = (await inboundRepo.listInbound()).filter((h) => h.kind === 'dockerhub' && h.enabled);
      let handled = 0;
      const matched: any[] = [];
      const queryToken = String((req.query as any).token ?? '');
      const bodyToken = String(payload?.push_data?.token ?? payload?.token ?? '');
      for (const hook of hooks) {
        if (!hookMatchesDockerHub(hook, payload, queryToken || bodyToken)) continue;
        handled++;
        matched.push(hook);
      }
      for (const hook of matched) {
        const envOverride = dockerOverrides(hook, payload);
        await triggerDeploy(hook.stack_name ?? String(hook.stack_id), envOverride, req.ip);
      }
      void reply;
      return { handled };
    });

    // Generic per-stack deploy webhook
    instance.post('/api/v1/webhooks/deploy/:name', async (req, reply) => {
      const name = String((req.params as any).name);
      const hooks = (await inboundRepo.listInbound()).filter((h) => h.kind === 'generic' && h.stack_name === name && h.enabled);
      const hook = hooks[0];
      if (!hook || !hook.secret_hash) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'hook not found' } });
      }
      const provided = String(req.headers['x-stack-token'] ?? (req.query as any).token ?? '');
      const expected = decryptSecretSafe(hook.secret_hash);
      if (!expected || !provided || !timingSafeEqual(provided, expected)) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'invalid token' } });
      }
      const envOverride = hook.config?.env ?? {};
      await triggerDeploy(name, envOverride, req.ip);
      await inboundRepo.markInboundTriggered(hook.id);
      await audit({ actorType: 'system', actorLabel: 'webhook:generic', action: 'webhook.generic.deploy', resource: 'stack', resourceId: name, ip: req.ip });
      return { ok: true };
    });
  });
}

async function triggerDeploy(stackName: string, envOverride: Record<string, string>, ip: string) {
  const stack = await getStackByName(stackName);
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
    await startJob(stackName, 'up', { id: null, label: 'webhook' }, { env: envOverride });
    void stack;
  } catch (err: any) {
    // concurrent deploy or validation failure - surfaced in deploy_jobs history
    void err;
  }
}

async function triggerStack(hook: any, event: string, raw: Buffer, ip: string): Promise<void> {
  const envOverride: Record<string, string> = {};
  let payload: any = {};
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {}
  const cfg = hook.config ?? {};
  if (event === 'release') {
    if (cfg.injectTagFromRelease !== false && payload?.release?.tag_name) envOverride.IMAGE_TAG = String(payload.release.tag_name);
  }
  if (cfg.env) Object.assign(envOverride, cfg.env);
  await inboundRepo.markInboundTriggered(hook.id);
  await audit({ actorType: 'system', actorLabel: 'webhook:github', action: 'webhook.github.' + event, resource: 'stack', resourceId: hook.stack_name, ip });
  await triggerDeploy(hook.stack_name, envOverride, ip);
}

export function hookMatches(hook: any, event: string, raw: Buffer): boolean {
  const cfg = hook.config ?? {};
  if (!event) return false;
  const allowedEvents = cfg.events && Array.isArray(cfg.events) ? cfg.events : ['push', 'release'];
  if (!allowedEvents.includes(event)) return false;
  if (event === 'push') {
    const branch = cfg.branch;
    if (branch) {
      let payload: any = {};
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {}
      const ref = String(payload?.ref ?? '');
      const refBranch = ref.replace(/^refs\/heads\//, '');
      if (refBranch !== branch) return false;
    }
  }
  return true;
}

export function hookMatchesDockerHub(hook: any, payload: any, providedToken: string): boolean {
  const cfg = hook.config ?? {};
  if (cfg.token) {
    if (!providedToken) return false;
    const expected = decryptSecretSafe(String(cfg.token));
    if (expected && !timingSafeEqual(providedToken, expected)) return false;
  }
  if (cfg.repo) {
    const repoName = String(payload?.repository?.repo_name ?? '');
    if (!repoName) return false;
    const [ns, img] = parseRepo(cfg.repo);
    const [pns, pimg] = parseRepo(repoName);
    if (ns && ns !== pns) return false;
    if (img && img !== pimg) return false;
  }
  return true;
}

export function dockerOverrides(hook: any, payload: any): Record<string, string> {
  const cfg = hook.config ?? {};
  const env: Record<string, string> = {};
  Object.assign(env, cfg.env ?? {});
  const tag = payload?.push_data?.tag;
  if (tag && cfg.injectImageTag !== false) env.IMAGE_TAG = String(tag);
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