import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashToken, encryptSecret } from '../lib/crypto';
import { config } from '../config';
import { unauthorized, notFound, forbidden, unprocessable } from '../lib/errors';
import * as tokensRepo from '../db/repos/tokens';
import { getStackByName, updateStack } from '../db/repos/stacks';
import { getJob, latestJobs } from '../db/repos/jobs';
import { startJob } from '../compose/jobs';
import * as manager from '../compose/manager';
import { streamProjectLogs } from './stacks';
import { audit } from '../audit';

declare module 'fastify' {
  interface FastifyRequest {
    apiToken?: any;
  }
}

const manifestSchema = z.object({
  yaml: z.string().min(1).max(512 * 1024),
  env: z.string().max(256 * 1024).optional()
});

async function requireToken(req: any, scope: string) {
  const auth = String(req.headers['authorization'] ?? '');
  if (!auth.startsWith('Bearer ')) throw unauthorized('API token required');
  const plain = auth.slice(7).trim();
  if (plain.length < 20) throw unauthorized('Invalid API token');
  const row = await tokensRepo.findByTokenHash(hashToken(plain));
  if (!row || row.revoked_at) throw unauthorized('Invalid or revoked API token');
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) throw unauthorized('API token expired');
  const scopes = row.scopes ?? [];
  const isWild = scopes.length === 1 && scopes[0] === '*';
  if (!isWild && !scopes.includes(scope)) throw forbidden('Token does not have the required scope: ' + scope);
  void tokensRepo.markTokenUsed(row.id);
  req.apiToken = { ...row, token_hash: undefined };
  return row;
}

export default async function v1Routes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/stacks', async (req) => {
    const token = await requireToken(req, 'status');
    const name = await loadStackName(token.stack_id as number);
    const stack = await getStackByName(name);
    return { stack: { name: stack.name, last_deploy_status: stack.last_deploy_status, last_deployed_at: stack.last_deployed_at, has_manifest: !!stack.compose_yaml } };
  });

  app.put('/api/v1/stacks/:name/manifest', async (req) => {
    const token = await requireToken(req, 'manifest');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const stack = await getStackByName(name);
    const parsed = manifestSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid manifest');
    await manager.validateStackYaml(stack, parsed.data.yaml);
    const envEnc = parsed.data.env !== undefined ? encryptStr(parsed.data.env) : stack.env_encrypted;
    const updated = await updateStack(stack.id, { compose_yaml: parsed.data.yaml, env_encrypted: envEnc });
    await manager.ensureStackFiles(updated, parsed.data.yaml, parsed.data.env ?? manager.envContentFor(updated));
    await audit({ actorType: 'token', actorId: token.id, actorLabel: token.name, action: 'v1.manifest.update', resource: 'stack', resourceId: name, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/v1/stacks/:name/deploy', async (req, reply) => {
    const token = await requireToken(req, 'deploy');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const job = await startJob(name, 'up', { id: null, label: `token:${token.name}` });
    void reply;
    return { ok: true, jobId: job.id, status: 'running' };
  });

  app.post('/api/v1/stacks/:name/down', async (req, reply) => {
    const token = await requireToken(req, 'down');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const job = await startJob(name, 'down', { id: null, label: `token:${token.name}` });
    void reply;
    return { ok: true, jobId: job.id, status: 'running' };
  });

  app.get('/api/v1/stacks/:name/status', async (req) => {
    const token = await requireToken(req, 'status');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const stack = await getStackByName(name);
    const jobs = await latestJobs(stack.id, 5);
    return { stack: { name, last_deploy_status: stack.last_deploy_status, last_deployed_at: stack.last_deployed_at }, recentJobs: jobs };
  });

  app.get('/api/v1/stacks/:name/logs', async (req, reply) => {
    const token = await requireToken(req, 'logs');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const q = req.query as any;
    const follow = q.follow === '1' || q.follow === 'true';
    const service = typeof q.service === 'string' && q.service ? q.service : null;
    const tail = Math.min(Math.max(Number(q.tail) || 100, 10), 2000);
    await streamProjectLogs(req, reply, name, { follow, service, tail });
  });

  app.get('/api/v1/stacks/:name/jobs', async (req) => {
    const token = await requireToken(req, 'status');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const stack = await getStackByName(name);
    return { jobs: await latestJobs(stack.id, 20) };
  });

  app.get('/api/v1/stacks/:name/jobs/:id', async (req) => {
    const token = await requireToken(req, 'status');
    const name = String((req.params as any).name);
    await ensureTokenForStack(token as any, name);
    const stack = await getStackByName(name);
    const id = Number((req.params as any).id);
    const job = await getJob(id);
    if (job.stack_id !== stack.id) throw notFound('Job not found');
    return { job };
  });
}

async function loadStackName(stackId: number): Promise<string> {
  if (!stackId) throw forbidden('Token is not bound to a stack');
  const { queryOne } = await import('../db/pool');
  const row = await queryOne<{ name: string }>('SELECT name FROM stacks WHERE id = $1', [stackId]);
  if (!row) throw notFound('Stack not found');
  return row.name;
}

async function ensureTokenForStack(token: any, name: string): Promise<void> {
  const tokenName = await loadStackName(token.stack_id as number);
  if (tokenName !== name) throw forbidden('Token is bound to a different stack');
}

function encryptStr(s: string): string {
  return encryptSecret(s, config.appSecret);
}