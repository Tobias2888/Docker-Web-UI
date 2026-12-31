import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { auditUser } from '../audit';
import { hasLevel, requireStackLevel, requireUser } from '../auth/guard';
import type { PublicUser } from '../db/repos/users';
import { deleteBackup, backupVolumeChoice } from '../backups/run';
import { copiesBelow, listTargets, type CopyInfo } from '../db/repos/backupTargets';
import { assertArchives, readArchive, resolveInside, stackFolder } from '../backups/storage';
import {
  backupOfVersion,
  getActiveJob,
  startBackup,
  startRestore,
  startRollback,
  type JobActor
} from '../compose/jobs';
import { getBackup, listBackups, type Backup } from '../db/repos/backups';
import { getStack, updateStack, type GrantLevel } from '../db/repos/stacks';
import { listVersions } from '../db/repos/versions';
import { conflict, invalidInput, notFound } from '../lib/errors';
import { assertSchedule, serverTimezone } from '../lib/schedule';
import { refreshSchedules } from '../scheduler';

const nameParam = z.object({ name: z.string().min(1).max(64) });
const idParams = nameParam.extend({ id: z.coerce.number().int().positive() });
const settingsSchema = z.object({
  cron: z.string().trim().max(200).nullable(),
  timezone: z.string().max(100).nullable(),
  beforeUpdate: z.boolean(),
  pause: z.boolean(),
  keep: z.number().int().min(1).max(365),
  keepUpdates: z.number().int().min(1).max(100),
  exclude: z.array(z.string().max(4096)).max(200),
  /** Host folders outside the stack's own one. */
  include: z.array(z.string().startsWith('/').max(4096)).max(200).default([]),
  /** Also copy them to the storage locations. */
  offsite: z.boolean().default(true)
});
const rollbackSchema = z.object({
  versionId: z.number().int().positive(),
  restoreData: z.boolean().default(false),
  /** Stack admins only: also switch off the schedule that would install the newer version again. */
  stopSchedule: z.boolean().default(false)
});

async function stackAccess(req: FastifyRequest, need: GrantLevel) {
  const user = requireUser(req);
  const { name } = nameParam.parse(req.params);
  const stack = await getStack(req.envId, name);
  const level = await requireStackLevel(user, stack, need);
  return { user, name, stack, level };
}

const actorOf = (req: FastifyRequest, user: PublicUser): JobActor => ({
  type: 'user',
  id: user.id,
  label: user.email,
  ip: req.ip
});

const publicBackup = (b: Backup, copies: CopyInfo[]) => ({
  id: b.id,
  kind: b.kind,
  status: b.status,
  error: b.error,
  started_at: b.started_at,
  finished_at: b.finished_at,
  version_id: b.version_id,
  volumes: b.volumes.map((v) => ({ name: v.name, kind: v.kind ?? 'volume', file: v.file, bytes: v.bytes })),
  /** Where else it is, or is on its way to. */
  copies: copies.filter((c) => c.folder === b.folder).map(({ target, status, error }) => ({ target, status, error }))
});

const isLeftOut = (v: { excluded: boolean; reason: string | null }) => v.excluded || !!v.reason;

export default async function backupRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stacks/:name/backups', async (req) => {
    const { stack, level } = await stackAccess(req, 'view');
    const [backups, versions, copies, targets, volumes] = await Promise.all([
      listBackups(stack.id),
      listVersions(stack.id),
      copiesBelow(`${stackFolder(stack.environment_id, stack.name)}/`),
      listTargets(),
      // Null while the server cannot be reached: the backups themselves are kept here.
      backupVolumeChoice(stack).catch(() => null)
    ]);
    return {
      /** Null for those who cannot change them. */
      config: hasLevel(level, 'admin')
        ? {
            settings: {
              cron: stack.backup_cron,
              timezone: stack.backup_timezone ?? serverTimezone(),
              beforeUpdate: stack.backup_before_update,
              pause: stack.backup_pause,
              keep: stack.backup_keep,
              keepUpdates: stack.backup_keep_updates,
              exclude: stack.backup_exclude,
              include: stack.backup_include,
              offsite: stack.backup_offsite
            },
            volumes,
            /** Names of the storage locations in use. */
            targets: targets.filter((t) => t.enabled).map((t) => t.name)
          }
        : null,
      /** Whether a backup now would hold anything: `none` without volumes and folders, `excluded` if all are left out. */
      content: !volumes ? 'unknown' : !volumes.length ? 'none' : volumes.every(isLeftOut) ? 'excluded' : 'some',
      folder: hasLevel(level, 'manage') ? resolveInside(String(stack.environment_id), stack.name) : null,
      backups: backups.map((b) => publicBackup(b, copies)),
      versions: versions.map((v, i) => ({
        id: v.id,
        current: i === 0,
        active_at: v.active_at,
        created_at: v.created_at,
        images: v.images.map(({ service, ref, imageId, digest }) => ({ service, ref, imageId, digest })),
        /** Whether going back also changes the compose file or .env. */
        configChanged: v.compose_yaml !== stack.compose_yaml,
        backup: backupOfVersion(backups, v.id)?.started_at ?? null
      }))
    };
  });

  app.put('/api/stacks/:name/backups/settings', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'admin');
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid backup settings', parsed.error);
    const s = parsed.data;
    if (s.cron !== null) assertSchedule(s.cron, s.timezone);
    await updateStack(stack.id, {
      backup_cron: s.cron,
      backup_timezone: s.timezone,
      backup_before_update: s.beforeUpdate,
      backup_pause: s.pause,
      backup_keep: s.keep,
      backup_keep_updates: s.keepUpdates,
      backup_exclude: s.exclude,
      backup_include: s.include,
      backup_offsite: s.offsite
    });
    await refreshSchedules();
    const { exclude, include, ...detail } = s;
    await auditUser(req, user, {
      action: 'stack.backup.settings',
      resource: 'stack',
      resourceId: name,
      detail: { ...detail, excluded: exclude.length, folders: include }
    });
    return { ok: true };
  });

  app.post('/api/stacks/:name/backups', async (req) => {
    const { user, stack } = await stackAccess(req, 'deploy');
    const job = await startBackup(stack, 'manual', actorOf(req, user));
    return { jobId: job.id };
  });

  // Replaces live data, so it takes more than the right to deploy.
  app.post('/api/stacks/:name/backups/:id/restore', async (req) => {
    const { user, stack } = await stackAccess(req, 'manage');
    const { id } = idParams.parse(req.params);
    const job = await startRestore(stack, id, actorOf(req, user));
    return { jobId: job.id };
  });

  app.post('/api/stacks/:name/rollback', async (req) => {
    const parsed = rollbackSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid rollback', parsed.error);
    const { versionId, restoreData, stopSchedule } = parsed.data;
    const { user, name, stack, level } = await stackAccess(req, restoreData ? 'manage' : 'deploy');
    const job = await startRollback(stack, { versionId, restoreData }, actorOf(req, user));
    if (stopSchedule && hasLevel(level, 'admin') && stack.auto_redeploy_cron) {
      await updateStack(stack.id, { auto_redeploy_cron: null });
      await refreshSchedules();
      await auditUser(req, user, { action: 'stack.flags.update', resource: 'stack', resourceId: name });
    }
    return { jobId: job.id };
  });

  app.get('/api/stacks/:name/backups/:id/files/:volume', async (req, reply) => {
    const { user, name, stack } = await stackAccess(req, 'manage');
    const { id, volume } = idParams.extend({ volume: z.string().max(255) }).parse(req.params);
    const backup = await getBackup(stack.id, id);
    const file = backup.volumes.find((v) => v.file === volume || v.name === volume);
    if (!file) throw notFound('This backup has no such volume');
    await assertArchives(backup.folder, [file]);
    await auditUser(req, user, {
      action: 'stack.backup.download',
      resource: 'stack',
      resourceId: name,
      detail: { backup: id, volume: file.name }
    });
    const stamp = backup.started_at.toISOString().slice(0, 19).replace(/[T:]/g, '-');
    return reply
      .header('Content-Type', 'application/gzip')
      .header('Content-Length', file.bytes)
      .header('Content-Disposition', `attachment; filename="${file.file.replace(/\.tar\.gz$/, '')}-${stamp}.tar.gz"`)
      .header('Cache-Control', 'no-store')
      .send(readArchive(backup.folder, file.file));
  });

  app.delete('/api/stacks/:name/backups/:id', async (req) => {
    const { user, name, stack } = await stackAccess(req, 'manage');
    const { id } = idParams.parse(req.params);
    const backup = await getBackup(stack.id, id);
    if (backup.status === 'running' || getActiveJob(stack.id)) throw conflict('Wait until the running job is finished');
    await deleteBackup(backup);
    await auditUser(req, user, {
      action: 'stack.backup.delete',
      resource: 'stack',
      resourceId: name,
      detail: { backup: id, takenAt: backup.started_at }
    });
    return { ok: true };
  });
}
