import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest, forbidden, invalidInput, notFound, unprocessable } from '../lib/errors';
import {
  hasLevel,
  requireActiveUser,
  requireUser,
  requireAdmin,
  requireStackLevel,
  stackLevelForUser
} from '../auth/guard';
import { volumeFilesAccess } from '../auth/access';
import {
  createStack,
  deleteStack,
  findStack,
  getStack,
  listStacksForUser,
  updateStack,
  setGrant,
  removeGrant,
  listGrants,
  STACK_NAME_RE,
  type GrantLevel,
  type Stack
} from '../db/repos/stacks';
import { findById as findUserById, listUsers, type PublicUser } from '../db/repos/users';
import { closeSocketsOfUser } from '../streaming/sockets';
import { encryptSecret, decryptSecret } from '../lib/crypto';
import { config } from '../config';
import { auditUser } from '../audit';
import * as manager from '../compose/manager';
import { dockerFor, driverForStack } from '../environments/registry';
import type Docker from 'dockerode';
import { parseEnvFile } from '../safecompose/interpolate';
import { policyRequirements } from '../safecompose/policy';
import { assertSchedule, nextRuns, serverTimezone } from '../lib/schedule';
import { refreshSchedules } from '../scheduler';
import { containerStatusesForProject, getActiveJob, startJob } from '../compose/jobs';
import { removeStackResources } from '../compose/remove';
import { stackVolumes } from '../compose/volumes';
import { volumesInManifest } from '../auth/scope';
import { parseLogQuery, SSE_HEADERS, streamProjectLogs } from '../compose/logs';
import { latestJobs } from '../db/repos/jobs';
import { filesOf, dropKeptImages } from '../compose/versions';
import { listVersions } from '../db/repos/versions';
import { dropOffsite } from '../backups/offsite';
import { removeFolder, stackFolder } from '../backups/storage';

const nameParam = z.object({ name: z.string().min(1).max(64) });
const grantParams = z.object({ name: z.string(), userId: z.coerce.number().int() });
const deleteQuery = z.object({
  /** Also delete named volumes and the stack folder (persistent data). */
  data: z.enum(['true', 'false']).default('false'),
  /** Also delete the stack's images, unless another container or stack still uses them. */
  images: z.enum(['true', 'false']).default('false'),
  /** Also delete its backups; without it their files stay in the backup folder. */
  backups: z.enum(['true', 'false']).default('false')
});
const createSchema = z.object({ name: z.string().min(1).max(64).regex(STACK_NAME_RE) });
const manifestSchema = z.object({
  yaml: z
    .string()
    .min(1)
    .max(512 * 1024)
});
const envSchema = z.object({ env: z.string().max(256 * 1024) });
const deploySchema = z.object({
  action: z.enum(['up', 'down']),
  /** Only for `up`: re-pull every image (default) or use local images when present. */
  pull: z.enum(['always', 'missing']).optional()
});
const grantSchema = z.object({
  userId: z.coerce.number().int().positive(),
  level: z.enum(['view', 'deploy', 'manage', 'admin'])
});
const flagsSchema = z.object({
  trusted: z.boolean().optional(),
  allowBuild: z.boolean().optional(),
  /** Lets AI agents (MCP) read and change the .env values. */
  mcpEnvAccess: z.boolean().optional(),
  autoRedeployCron: z.string().trim().max(200).nullable().optional(),
  /** The time zone of the schedule; the server's for null, unchanged without it. */
  autoRedeployTimezone: z.string().max(100).nullable().optional()
});

/** Running / total containers per compose project on a host; null if the host cannot be asked right now. */
async function projectCounts(getDocker: () => Docker): Promise<Map<string, { running: number; total: number }> | null> {
  try {
    const docker = getDocker(); // throws for a disabled or unknown server
    const counts = new Map<string, { running: number; total: number }>();
    const containers = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: ['com.docker.compose.project'] })
    });
    for (const c of containers) {
      const project = c.Labels['com.docker.compose.project'];
      const n = counts.get(project) ?? { running: 0, total: 0 };
      n.total++;
      if (c.State === 'running') n.running++;
      counts.set(project, n);
    }
    return counts;
  } catch {
    return null;
  }
}

function publicStack(s: Stack, level: GrantLevel | null) {
  return {
    id: s.id,
    name: s.name,
    trusted: s.trusted,
    allow_build: s.allow_build,
    mcp_env_access: s.mcp_env_access,
    auto_redeploy_cron: s.auto_redeploy_cron,
    auto_redeploy_timezone: s.auto_redeploy_timezone ?? serverTimezone(),
    /** Null without a schedule, or if it never runs (schedules were not checked in earlier versions). */
    next_redeploy_at: s.auto_redeploy_cron
      ? (nextRuns(s.auto_redeploy_cron, s.auto_redeploy_timezone)[0] ?? null)
      : null,
    last_deploy_status: s.last_deploy_status,
    last_deploy_error: s.last_deploy_error,
    last_deployed_at: s.last_deployed_at,
    created_at: s.created_at,
    updated_at: s.updated_at,
    has_manifest: !!s.compose_yaml,
    level
  };
}

/** Resolves `:name` to a stack and asserts the current user holds at least `need` on it. */
async function stackAccess(req: FastifyRequest, need: GrantLevel) {
  const user = requireUser(req);
  const { name } = nameParam.parse(req.params);
  const stack = await getStack(req.envId, name);
  const level = await requireStackLevel(user, stack, need);
  return { user, name, stack, level };
}

/** Resolves `:name` to a stack for an admin-only route. */
async function adminStack(req: FastifyRequest) {
  const admin = requireAdmin(req);
  const { name } = nameParam.parse(req.params);
  const stack = await getStack(req.envId, name);
  return { admin, name, stack };
}

/** Whether someone who is not a global admin may give this user access: only stack members need any. */
const canBeGranted = (target: Pick<PublicUser, 'id' | 'role' | 'is_active'>, by: PublicUser) =>
  target.role === 'stack_member' && target.is_active && target.id !== by.id;

/** Stack admins could lock themselves out, with nobody but a global admin to let them back in. */
function refuseOwnGrant(user: PublicUser, userId: number): void {
  if (user.role === 'stack_member' && user.id === userId) throw badRequest('You cannot change your own access');
}

export default async function stackRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stacks', async (req) => {
    const u = requireUser(req);
    const isGlobal = u.role !== 'stack_member';
    const stacks = await listStacksForUser(u.id, isGlobal, req.envId);
    const counts = await projectCounts(() => dockerFor(req));
    const out = await Promise.all(
      stacks.map(async (s) => ({
        ...publicStack(s, await stackLevelForUser(u, s)),
        // null: the server is not reachable right now, so the counts are unknown.
        containers: counts ? (counts.get(s.name)?.total ?? 0) : null,
        running: counts ? (counts.get(s.name)?.running ?? 0) : null
      }))
    );
    return { stacks: out };
  });

  app.post('/api/stacks', async (req) => {
    const admin = requireAdmin(req);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success)
      throw unprocessable('Invalid stack name (lowercase letters, digits, dash, underscore; max 64)');
    const { name } = parsed.data;
    if (await findStack(req.envId, name)) throw badRequest('A stack with this name already exists here');
    const stack = await createStack({
      environmentId: req.envId,
      name,
      ownerId: admin.id,
      composeYaml: '',
      envEncrypted: null
    });
    await auditUser(req, admin, { action: 'stack.create', resource: 'stack', resourceId: name });
    return publicStack(stack, 'admin');
  });

  app.delete('/api/stacks/:name', async (req) => {
    const { admin, name, stack } = await adminStack(req);
    const parsed = deleteQuery.safeParse(req.query);
    if (!parsed.success) throw invalidInput('Invalid delete options', parsed.error);
    const active = getActiveJob(stack.id);
    if (active && !active.done) throw badRequest('Cannot delete a stack with an active deployment');
    // Containers first: if removing them fails, the stack stays in the list and the delete can be retried.
    const removed = await removeStackResources(stack, {
      data: parsed.data.data === 'true',
      images: parsed.data.images === 'true'
    });
    await dropKeptImages(driverForStack(stack).docker(), stack.id).catch(() => {});
    if (parsed.data.backups === 'true') {
      await removeFolder(stackFolder(stack.environment_id, name));
      await dropOffsite(`${stackFolder(stack.environment_id, name)}/`);
    }
    await deleteStack(stack.id);
    await auditUser(req, admin, {
      action: 'stack.delete',
      resource: 'stack',
      resourceId: name,
      detail: { ...removed }
    });
    return { ok: true, removed };
  });

  app.get('/api/stacks/:name', async (req) => {
    const { stack, level } = await stackAccess(req, 'view');
    const canManage = hasLevel(level, 'manage');
    let env: string | null = null;
    if (canManage && stack.env_encrypted) {
      try {
        env = decryptSecret(stack.env_encrypted, config.appSecret);
      } catch {
        env = null;
      }
    }
    return {
      ...publicStack(stack, level),
      /** Null for those who may not edit it: like the .env, it can hold passwords. */
      manifest: canManage ? stack.compose_yaml : null,
      env,
      files_dir: canManage ? manager.stackDirFor(stack) : null
    };
  });

  /** The files of the last successful deploy, to show what the next one changes; null if none is known. */
  app.get('/api/stacks/:name/deployed', async (req) => {
    const { stack } = await stackAccess(req, 'manage');
    const [version] = await listVersions(stack.id);
    if (!version) return { deployed: null };
    const { composeYaml, env } = filesOf(version);
    return { deployed: { manifest: composeYaml, env: env ?? '' } };
  });

  app.put('/api/stacks/:name/manifest', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'manage');
    const parsed = manifestSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid manifest', parsed.error);
    const { yaml } = parsed.data;
    await manager.validateStackYaml(stack, yaml, manager.envContentFor(stack));
    const updated = await updateStack(stack.id, { compose_yaml: yaml });
    await manager.ensureStackFiles(updated, yaml, manager.envContentFor(updated));
    await auditUser(req, user, { action: 'stack.manifest.update', resource: 'stack', resourceId: name });
    return { ok: true };
  });

  app.put('/api/stacks/:name/env', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'manage');
    const parsed = envSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid env content', parsed.error);
    const { env } = parsed.data;
    const updated = await updateStack(stack.id, { env_encrypted: encryptSecret(env, config.appSecret) });
    await manager.ensureStackFiles(updated, updated.compose_yaml, env);
    await auditUser(req, user, { action: 'stack.env.update', resource: 'stack', resourceId: name });
    return { ok: true };
  });

  /** What the safe-compose policy asks of the saved compose file, and what of it is met, also for trusted stacks. */
  app.get('/api/stacks/:name/requirements', async (req) => {
    const { stack } = await stackAccess(req, 'manage');
    // The setting as it is being edited, if that is not saved yet.
    const { allowBuild } = z.object({ allowBuild: z.enum(['true', 'false']).optional() }).parse(req.query);
    const ctx = await manager.policyContextFor({
      trusted: false,
      allow_build: allowBuild ? allowBuild === 'true' : stack.allow_build
    });
    if (!stack.compose_yaml.trim()) return { error: 'This stack has no compose file yet', requirements: [] };
    return {
      ...policyRequirements(stack.compose_yaml, {
        ...ctx,
        env: parseEnvFile(manager.envContentFor(stack))
      }),
      portRange: ctx.portRange,
      // Docker Hub once, not under each of its names.
      registries: ctx.publicRegistries.filter((r) => r === 'docker.io' || !manager.DOCKER_HUB_HOSTS.includes(r)),
      addedRegistries: ctx.enabledRegistries
        .map(manager.normalizeServer)
        .filter((r) => !ctx.publicRegistries.includes(r))
    };
  });

  /** When a schedule would run next, or why it cannot, while it is being edited. */
  app.get('/api/schedule/preview', async (req) => {
    requireActiveUser(req);
    const parsed = z.object({ cron: z.string().trim().max(200), timezone: z.string().max(100) }).safeParse(req.query);
    if (!parsed.success) throw invalidInput('Invalid schedule', parsed.error);
    const { cron, timezone } = parsed.data;
    assertSchedule(cron, timezone);
    return { nextRuns: nextRuns(cron, timezone, 2) };
  });

  app.put('/api/stacks/:name/flags', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'admin');
    const parsed = flagsSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid flags', parsed.error);
    const { trusted, allowBuild, mcpEnvAccess, autoRedeployCron: cron, autoRedeployTimezone: timezone } = parsed.data;
    // These lift the safe-compose policy, and with it what keeps a stack from taking over the server.
    if (
      user.role !== 'admin' &&
      ((trusted ?? stack.trusted) !== stack.trusted || (allowBuild ?? stack.allow_build) !== stack.allow_build)
    )
      throw forbidden('Only global admins can change whether a stack is trusted or may build images');
    const nextCron = cron === undefined ? stack.auto_redeploy_cron : cron;
    const nextTimezone = timezone === undefined ? stack.auto_redeploy_timezone : timezone;
    const rescheduled = nextCron !== stack.auto_redeploy_cron || nextTimezone !== stack.auto_redeploy_timezone;
    if (rescheduled && nextCron !== null) assertSchedule(nextCron, nextTimezone);
    await updateStack(stack.id, {
      trusted,
      allow_build: allowBuild,
      mcp_env_access: mcpEnvAccess,
      auto_redeploy_cron: cron,
      auto_redeploy_timezone: timezone
    });
    if (rescheduled) await refreshSchedules();
    await auditUser(req, user, {
      action: 'stack.flags.update',
      resource: 'stack',
      resourceId: name,
      detail: { ...parsed.data }
    });
    return { ok: true };
  });

  app.post('/api/stacks/:name/deploy', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'deploy');
    const parsed = deploySchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid action', parsed.error);
    const { action, pull } = parsed.data;
    const job = await startJob(stack, action, { type: 'user', id: user.id, label: user.email, ip: req.ip }, { pull });
    return { jobId: job.id, stack: name, action, running: true };
  });

  app.get('/api/stacks/:name/stream', async (req, reply) => {
    const { stack } = await stackAccess(req, 'view');
    const job = getActiveJob(stack.id);
    reply.raw.writeHead(200, SSE_HEADERS);
    const write = (e: unknown) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    if (!job || job.done) {
      // Over before the viewer got here: what came of it, rather than leaving that to guesswork.
      const [last] = await latestJobs(stack.id, 1);
      const justNow = last?.finished_at && Date.now() - last.finished_at.getTime() < 60_000;
      if (justNow)
        for (const line of last.output.split('\n').filter(Boolean))
          write({ type: 'log', stream: 'stdout', line, ts: 0 });
      write({ type: 'done', ok: !justNow || last.status === 'success', loaded: false });
      reply.raw.end();
      return;
    }
    const off = job.on(write);
    req.raw.on('close', () => {
      off();
      reply.raw.end();
    });
  });

  app.get('/api/stacks/:name/status', async (req) => {
    const { name, stack, level } = await stackAccess(req, 'view');
    const containers = await containerStatusesForProject(driverForStack(stack).docker(), name);
    const job = getActiveJob(stack.id);
    const active = job && !job.done ? job : null;
    return {
      stack: publicStack(stack, level),
      containers,
      deploying: !!active,
      job: active?.action ?? null,
      pullAll: active?.pull === 'always'
    };
  });

  // Found by compose's labels, not through containers: still listed after `down`, when backups are possible.
  app.get('/api/stacks/:name/volumes', async (req) => {
    const { user, name, stack, level } = await stackAccess(req, 'view');
    const volumes = await stackVolumes(driverForStack(stack).docker(), name, {
      manifestVolumes: volumesInManifest(stack),
      showForeignNames: user.role !== 'stack_member'
    });
    // An external volume may belong to another stack, so being admin of this one is not enough for it.
    return { volumes: volumes.map((v) => ({ ...v, files: volumeFilesAccess(user, v.external ? null : level) })) };
  });

  app.get('/api/stacks/:name/grants', async (req) => {
    const { user, stack } = await stackAccess(req, 'admin');
    const [grants, users] = await Promise.all([listGrants(stack.id), listUsers()]);
    return {
      grants,
      /** Whom access can be given to. The full list of users is for global admins only. */
      users: users
        .filter((u) => user.role === 'admin' || canBeGranted(u, user))
        .map((u) => ({ id: u.id, email: u.email, name: u.name }))
    };
  });

  app.post('/api/stacks/:name/grants', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'admin');
    const parsed = grantSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid grant', parsed.error);
    const { userId, level } = parsed.data;
    refuseOwnGrant(user, userId);
    const target = await findUserById(userId);
    if (!target || (user.role !== 'admin' && !canBeGranted(target, user))) throw notFound('User not found');
    await setGrant(stack.id, userId, level, user.id);
    closeSocketsOfUser(userId);
    await auditUser(req, user, {
      action: 'stack.grant',
      resource: 'stack',
      resourceId: name,
      detail: { userId, level }
    });
    return { ok: true };
  });

  app.delete('/api/stacks/:name/grants/:userId', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'admin');
    const { userId } = grantParams.parse(req.params);
    refuseOwnGrant(user, userId);
    await removeGrant(stack.id, userId);
    closeSocketsOfUser(userId);
    await auditUser(req, user, { action: 'stack.grant.revoke', resource: 'stack', resourceId: name });
    return { ok: true };
  });

  app.get('/api/stacks/:name/jobs', async (req) => {
    const { stack } = await stackAccess(req, 'view');
    return { jobs: await latestJobs(stack.id, 30) };
  });

  app.get('/api/stacks/:name/logs', async (req, reply) => {
    const { name, stack } = await stackAccess(req, 'view');
    await streamProjectLogs(req, reply, driverForStack(stack).docker(), name, parseLogQuery(req.query, 200));
  });
}
