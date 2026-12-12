import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hashToken, encryptSecret } from '../lib/crypto';
import { config } from '../config';
import { forbidden, invalidInput, notFound, unauthorized } from '../lib/errors';
import * as tokensRepo from '../db/repos/tokens';
import { findStackById, updateStack, type Stack } from '../db/repos/stacks';
import { getJob, latestJobs } from '../db/repos/jobs';
import { startJob } from '../compose/jobs';
import * as manager from '../compose/manager';
import { driverForStack } from '../environments/registry';
import { parseLogQuery, streamProjectLogs } from '../compose/logs';
import { audit } from '../audit';

declare module 'fastify' {
  interface FastifyRequest {
    apiToken?: Omit<tokensRepo.ApiToken, 'token_hash'>;
  }
}

const nameParam = z.object({ name: z.string().min(1) });
const jobParams = nameParam.extend({ id: z.coerce.number().int().positive() });

const manifestSchema = z.object({
  yaml: z
    .string()
    .min(1)
    .max(512 * 1024),
  env: z
    .string()
    .max(256 * 1024)
    .optional()
});

async function requireToken(req: FastifyRequest, scope: tokensRepo.Scope): Promise<tokensRepo.ApiToken> {
  const auth = String(req.headers['authorization'] ?? '');
  if (!auth.startsWith('Bearer ')) throw unauthorized('API token required');
  const plain = auth.slice(7).trim();
  if (plain.length < 20) throw unauthorized('Invalid API token');
  const row = await tokensRepo.findByTokenHash(hashToken(plain));
  if (!row || row.revoked_at) throw unauthorized('Invalid or revoked API token');
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) throw unauthorized('API token expired');
  const scopes = row.scopes ?? [];
  const isWild = scopes.length === 1 && scopes[0] === '*';
  if (!isWild && !scopes.includes(scope)) throw forbidden(`Token does not have the required scope: ${scope}`);
  void tokensRepo.markTokenUsed(row.id);
  const { token_hash: _hash, ...publicToken } = row;
  req.apiToken = publicToken;
  return row;
}

/** Authenticates the bearer token for `scope` and checks it is bound to the `:name` stack. */
async function requireTokenForStack(
  req: FastifyRequest,
  scope: tokensRepo.Scope
): Promise<{ token: tokensRepo.ApiToken; stack: Stack }> {
  const token = await requireToken(req, scope);
  const { name } = nameParam.parse(req.params);
  const bound = await boundStack(token);
  if (bound.name !== name) throw forbidden('Token is bound to a different stack');
  return { token, stack: bound };
}

async function boundStack(token: tokensRepo.ApiToken): Promise<Stack> {
  if (!token.stack_id) throw forbidden('Token is not bound to a stack');
  const stack = await findStackById(token.stack_id);
  if (!stack) throw notFound('Stack not found');
  return stack;
}

export default async function v1Routes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/stacks', async (req) => {
    const stack = await boundStack(await requireToken(req, 'status'));
    return {
      stack: {
        name: stack.name,
        last_deploy_status: stack.last_deploy_status,
        last_deployed_at: stack.last_deployed_at,
        has_manifest: !!stack.compose_yaml
      }
    };
  });

  app.put('/api/v1/stacks/:name/manifest', async (req) => {
    const { token, stack } = await requireTokenForStack(req, 'manifest');
    const parsed = manifestSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid manifest', parsed.error);
    await manager.validateStackYaml(stack, parsed.data.yaml, parsed.data.env ?? manager.envContentFor(stack));
    const envEnc =
      parsed.data.env !== undefined ? encryptSecret(parsed.data.env, config.appSecret) : stack.env_encrypted;
    const updated = await updateStack(stack.id, { compose_yaml: parsed.data.yaml, env_encrypted: envEnc });
    await manager.ensureStackFiles(updated, parsed.data.yaml, parsed.data.env ?? manager.envContentFor(updated));
    await audit({
      actorType: 'token',
      actorId: token.id,
      actorLabel: token.name,
      action: 'v1.manifest.update',
      resource: 'stack',
      resourceId: stack.name,
      ip: req.ip
    });
    return { ok: true };
  });

  app.post('/api/v1/stacks/:name/deploy', async (req) => {
    const { token, stack } = await requireTokenForStack(req, 'deploy');
    const job = await startJob(stack, 'up', { type: 'token', id: token.id, label: token.name, ip: req.ip });
    return { ok: true, jobId: job.id, status: 'running' };
  });

  app.post('/api/v1/stacks/:name/down', async (req) => {
    const { token, stack } = await requireTokenForStack(req, 'down');
    const job = await startJob(stack, 'down', { type: 'token', id: token.id, label: token.name, ip: req.ip });
    return { ok: true, jobId: job.id, status: 'running' };
  });

  app.get('/api/v1/stacks/:name/status', async (req) => {
    const { stack } = await requireTokenForStack(req, 'status');
    const jobs = await latestJobs(stack.id, 5);
    return {
      stack: {
        name: stack.name,
        last_deploy_status: stack.last_deploy_status,
        last_deployed_at: stack.last_deployed_at
      },
      recentJobs: jobs
    };
  });

  app.get('/api/v1/stacks/:name/logs', async (req, reply) => {
    const { stack } = await requireTokenForStack(req, 'logs');
    await streamProjectLogs(req, reply, driverForStack(stack).docker(), stack.name, parseLogQuery(req.query, 100));
  });

  app.get('/api/v1/stacks/:name/jobs', async (req) => {
    const { stack } = await requireTokenForStack(req, 'status');
    return { jobs: await latestJobs(stack.id, 20) };
  });

  app.get('/api/v1/stacks/:name/jobs/:id', async (req) => {
    const { stack } = await requireTokenForStack(req, 'status');
    const { id } = jobParams.parse(req.params);
    const job = await getJob(id);
    if (job.stack_id !== stack.id) throw notFound('Job not found');
    return { job };
  });
}
