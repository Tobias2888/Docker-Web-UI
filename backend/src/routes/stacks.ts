import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { docker } from '../dockerclient/client';
import { badRequest, forbidden, unprocessable } from '../lib/errors';
import { requireUser, requireAdmin, requireStackManage, stackLevelForUser } from '../auth/guard';
import {
  createStack,
  deleteStack,
  findStackByName,
  getStackByName,
  listStacksForUser,
  updateStack,
  setGrant,
  removeGrant,
  listGrants,
  STACK_NAME_RE
} from '../db/repos/stacks';
import { listUsers } from '../db/repos/users';
import { encryptSecret, decryptSecret } from '../lib/crypto';
import { config } from '../config';
import { audit } from '../audit';
import * as manager from '../compose/manager';
import { containerStatusesForProject, getActiveJob, startJob } from '../compose/jobs';
import { latestJobs } from '../db/repos/jobs';

const manifestSchema = z.object({ yaml: z.string().min(1).max(512 * 1024) });
const envSchema = z.object({ env: z.string().max(256 * 1024) });
const nameParam = z.object({ name: z.string().min(1).max(64) });
const deploySchema = z.object({ action: z.enum(['up', 'down']) });
const grantSchema = z.object({ userId: z.coerce.number().int().positive(), level: z.enum(['view', 'deploy', 'manage']) });
const flagsSchema = z.object({ trusted: z.boolean().optional(), allowBuild: z.boolean().optional(), autoRedeployCron: z.string().max(200).nullable().optional() });
const grantParams = z.object({ name: z.string(), userId: z.coerce.number().int() });

function publicStack(s: any, level: string | null) {
  return {
    id: s.id,
    name: s.name,
    trusted: s.trusted,
    allow_build: s.allow_build,
    auto_redeploy_cron: s.auto_redeploy_cron,
    last_deploy_status: s.last_deploy_status,
    last_deploy_error: s.last_deploy_error,
    last_deployed_at: s.last_deployed_at,
    created_at: s.created_at,
    updated_at: s.updated_at,
    has_manifest: !!s.compose_yaml,
    level
  };
}

async function getStackFor(req: FastifyRequest, name: string) {
  const stack = await getStackByName(name);
  const level = await stackLevelForUser(req.authUser!, stack);
  return { stack, level };
}

export default async function stackRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stacks', async (req) => {
    const u = requireUser(req);
    const isGlobal = u.role !== 'stack_member';
    const stacks = await listStacksForUser(u.id, isGlobal);
    const out: any[] = [];
    for (const s of stacks) {
      const level = await stackLevelForUser(u, s);
      out.push(publicStack(s, level));
    }
    return { stacks: out };
  });

  app.post('/api/stacks', async (req) => {
    const admin = requireAdmin(req);
    const parsed = z.object({ name: z.string().min(1).max(64) }).safeParse(req.body);
    if (!parsed.success || !STACK_NAME_RE.test(parsed.data.name)) throw unprocessable('Invalid stack name (lowercase letters, digits, dash, underscore; max 64)');
    if (await findStackByName(parsed.data.name)) throw badRequest('A stack with this name already exists');
    const stack = await createStack({ name: parsed.data.name, ownerId: admin.id, composeYaml: '', envEncrypted: null });
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'stack.create', resource: 'stack', resourceId: stack.name, ip: req.ip });
    return publicStack(stack, 'manage');
  });

  app.delete('/api/stacks/:name', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const stack = await getStackByName(name);
    const active = getActiveJob(name);
    if (active && !active.done) throw badRequest('Cannot delete a stack with an active deployment');
    await deleteStack(stack.id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'stack.delete', resource: 'stack', resourceId: name, ip: req.ip });
    return { ok: true };
  });

  app.get('/api/stacks/:name', async (req) => {
    requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (!level) throw forbidden();
    let env: string | null = null;
    if (level === 'manage' && stack.env_encrypted) {
      try {
        env = decryptSecret(stack.env_encrypted, config.appSecret);
      } catch {
        env = null;
      }
    }
    return { ...publicStack(stack, level), manifest: stack.compose_yaml, env };
  });

  app.put('/api/stacks/:name/manifest', async (req) => {
    const u = requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (level !== 'manage') throw forbidden();
    const parsed = manifestSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid manifest');
    await manager.validateStackYaml(stack, parsed.data.yaml);
    const updated = await updateStack(stack.id, { compose_yaml: parsed.data.yaml });
    await manager.ensureStackFiles(updated, parsed.data.yaml, manager.envContentFor(updated));
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'stack.manifest.update', resource: 'stack', resourceId: name, ip: req.ip });
    return { ok: true };
  });

  app.put('/api/stacks/:name/env', async (req) => {
    const u = requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (level !== 'manage') throw forbidden();
    const parsed = envSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid env content');
    const enc = encryptSecret(parsed.data.env, config.appSecret);
    const updated = await updateStack(stack.id, { env_encrypted: enc });
    await manager.ensureStackFiles(updated, updated.compose_yaml, parsed.data.env);
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'stack.env.update', resource: 'stack', resourceId: name, ip: req.ip });
    return { ok: true };
  });

  app.put('/api/stacks/:name/flags', async (req) => {
    const u = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const stack = await getStackByName(name);
    const parsed = flagsSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid flags');
    await updateStack(stack.id, {
      trusted: parsed.data.trusted,
      allow_build: parsed.data.allowBuild,
      auto_redeploy_cron: parsed.data.autoRedeployCron
    });
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'stack.flags.update', resource: 'stack', resourceId: name, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/stacks/:name/deploy', async (req) => {
    const u = requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (level !== 'deploy' && level !== 'manage') throw forbidden();
    const parsed = deploySchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid action');
    const job = await startJob(name, parsed.data.action, { id: u.id, label: u.email });
    return { jobId: job.id, stack: name, action: parsed.data.action, running: true };
  });

  app.get('/api/stacks/:name/stream', async (req, reply) => {
    requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (!level) throw forbidden();
    const job = getActiveJob(name);
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const write = (e: any) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    if (!job || job.done) {
      write({ type: 'done', ok: true, loaded: false });
      reply.raw.end();
      return;
    }
    const off = job.on((e) => write(e));
    req.raw.on('close', () => {
      off();
      reply.raw.end();
    });
    void stack;
  });

  app.get('/api/stacks/:name/status', async (req) => {
    requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (!level) throw forbidden();
    const [containers, job] = await Promise.all([containerStatusesForProject(name), Promise.resolve(getActiveJob(name))]);
    return { stack: publicStack(stack, level), containers, deploying: !!job && !job.done };
  });

  app.get('/api/stacks/:name/grants', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const stack = await getStackByName(name);
    const [grants, users] = await Promise.all([listGrants(stack.id), listUsers()]);
    return { grants, users: users.map((u) => ({ id: u.id, email: u.email, name: u.name })) };
  });

  app.post('/api/stacks/:name/grants', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const stack = await getStackByName(name);
    const parsed = grantSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid grant');
    await setGrant(stack.id, parsed.data.userId, parsed.data.level, admin.id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'stack.grant', resource: 'stack', resourceId: name, ip: req.ip, detail: { userId: parsed.data.userId, level: parsed.data.level } });
    return { ok: true };
  });

  app.delete('/api/stacks/:name/grants/:userId', async (req) => {
    const admin = requireAdmin(req);
    const { name, userId } = grantParams.parse(req.params);
    const stack = await getStackByName(name);
    await removeGrant(stack.id, userId);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'stack.grant.revoke', resource: 'stack', resourceId: name, ip: req.ip });
    return { ok: true };
  });

  app.get('/api/stacks/:name/jobs', async (req) => {
    requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (!level) throw forbidden();
    return { jobs: await latestJobs(stack.id, 30) };
  });

  app.get('/api/stacks/:name/logs', async (req, reply) => {
    requireUser(req);
    const { name } = nameParam.parse(req.params);
    const { stack, level } = await getStackFor(req, name);
    if (!level) throw forbidden();
    const q = req.query as any;
    const follow = q.follow === '1' || q.follow === 'true';
    const service = typeof q.service === 'string' && q.service ? q.service : null;
    const tail = Math.min(Math.max(Number(q.tail) || 200, 10), 2000);
    await streamProjectLogs(req, reply, name, { follow, service, tail });
    void stack;
  });
}

export async function streamProjectLogs(req: FastifyRequest, reply: FastifyReply, project: string, opts: { follow: boolean; service: string | null; tail: number }) {
  reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const containers: any[] = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
  });
  const targets = containers.filter((c) => {
    if (!opts.service) return true;
    return (c.Labels?.['com.docker.compose.service'] ?? null) === opts.service;
  });
  if (targets.length === 0) {
    reply.raw.end();
    return;
  }
  const streams: any[] = [];
  const cleanup = () => {
    streams.forEach(tryDestroy);
    reply.raw.end();
  };
  const closed = () => {
    if (!opts.follow) setTimeout(cleanup, 300);
  };

  for (const c of targets) {
    const container = docker.getContainer(c.Id);
    const displayName = c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
    try {
      const logs: any = await (container.logs as any)({ stdout: true, stderr: true, timestamps: true, tail: opts.tail, follow: opts.follow });
      if (Buffer.isBuffer(logs)) {
        emitDemuxed(logs, displayName, reply);
        continue;
      }
      streams.push(logs);
      logs.on('data', (buf: Buffer) => emitDemuxed(buf, displayName, reply));
      logs.on('end', closed);
      logs.on('error', () => {});
    } catch {
      // skip containers whose logs cannot be read
    }
  }
  req.raw.on('close', cleanup);
  reply.raw.on('close', cleanup);
}

function tryDestroy(s: any) {
  try {
    s.destroy?.();
  } catch {}
}

function emitDemuxed(buffer: Buffer, containerName: string, reply: FastifyReply) {
  const lines: string[] = [];
  let offset = 0;
  let partial = '';
  while (offset + 8 <= buffer.length) {
    const streamType = buffer.readUInt8(offset);
    const size = buffer.readUInt32BE(offset + 4);
    offset += 8;
    let end = offset + size;
    if (end > buffer.length) end = buffer.length;
    const chunk = buffer.subarray(offset, end).toString('utf8');
    offset = end;
    partial += chunk;
    const pieces = partial.split(/\r?\n/);
    partial = pieces.pop() ?? '';
    for (const piece of pieces) {
      if (piece.length) lines.push(JSON.stringify({ name: containerName, stream: streamType === 2 ? 'stderr' : 'stdout', line: piece, ts: Date.now() }));
    }
  }
  if (lines.length) {
    reply.raw.write(`data: ${lines.join('\ndata: ')}\n\n`);
  }
}