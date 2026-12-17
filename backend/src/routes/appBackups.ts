/** Backups of Docker Web UI's own database (admins only). */
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, auditUser } from '../audit';
import { requireAdmin } from '../auth/guard';
import * as app from '../backups/app';
import { resolveInside } from '../backups/storage';
import { badRequest, errorMessage, invalidInput, unprocessable } from '../lib/errors';
import { assertSchedule, nextRuns, serverTimezone } from '../lib/schedule';
import { refreshSchedules } from '../scheduler';

const nameParam = z.object({ name: z.string().max(100) });
const settingsSchema = z.object({
  cron: z.string().trim().max(200).nullable(),
  timezone: z.string().max(100).nullable(),
  beforeUpdate: z.boolean(),
  keep: z.number().int().min(1).max(365)
});
/** Room for years of activity log; compressed, so more than enough. */
const MAX_UPLOAD = 2 * 1024 ** 3;

export default async function appBackupRoutes(server: FastifyInstance): Promise<void> {
  server.get('/api/app-backups', async (req) => {
    requireAdmin(req);
    const settings = await app.appBackupSettings();
    return {
      settings: { ...settings, timezone: settings.timezone ?? serverTimezone() },
      nextRun: settings.cron ? (nextRuns(settings.cron, settings.timezone)[0] ?? null) : null,
      lastError: await app.lastAppBackupError(),
      folder: resolveInside('app'),
      backups: await app.listAppBackups()
    };
  });

  server.put('/api/app-backups/settings', async (req) => {
    const admin = requireAdmin(req);
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid backup settings', parsed.error);
    const s = parsed.data;
    if (s.cron !== null) assertSchedule(s.cron, s.timezone);
    await app.saveAppBackupSettings(s);
    await refreshSchedules();
    await auditUser(req, admin, { action: 'system.backup.settings', resource: 'system', detail: s });
    return { ok: true };
  });

  server.post('/api/app-backups', async (req) => {
    const admin = requireAdmin(req);
    try {
      const name = await app.backupApp('manual');
      await auditUser(req, admin, { action: 'system.backup', resource: 'system', resourceId: name });
      return { name };
    } catch (err) {
      const reason = errorMessage(err);
      await auditUser(req, admin, { action: 'system.backup.failed', resource: 'system', detail: { reason } });
      throw unprocessable(`The backup failed: ${reason}`);
    }
  });

  server.get('/api/app-backups/:name/file', async (req, reply) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const { file, bytes } = await app.openAppBackup(name);
    await auditUser(req, admin, { action: 'system.backup.download', resource: 'system', resourceId: name });
    return reply
      .header('Content-Type', 'application/gzip')
      .header('Content-Length', bytes)
      .header('Content-Disposition', `attachment; filename="docker-web-ui-${name}.json.gz"`)
      .header('Cache-Control', 'no-store')
      .send(file);
  });

  server.delete('/api/app-backups/:name', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    await app.deleteAppBackup(name);
    await auditUser(req, admin, { action: 'system.backup.delete', resource: 'system', resourceId: name });
    return { ok: true };
  });

  server.post('/api/app-backups/:name/restore', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const { otherSecret } = z.object({ otherSecret: z.boolean().default(false) }).parse(req.body ?? {});
    const header = await app.restoreApp(name, { otherSecret });
    // Written into the restored database, where this user may not exist.
    await audit({
      actorType: 'user',
      actorLabel: admin.email,
      ip: req.ip,
      action: 'system.restore',
      resource: 'system',
      resourceId: name,
      detail: { version: header.version, createdAt: header.createdAt }
    });
    // Schedules, connections to servers and the like are still the old ones: Docker starts the app again.
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 500);
    return { ok: true, restarting: true };
  });

  await server.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    raw.post('/api/app-backups/upload', { bodyLimit: MAX_UPLOAD }, async (req) => {
      const admin = requireAdmin(req);
      const body = req.body as Readable | undefined;
      if (!body || typeof body.pipe !== 'function') throw badRequest('Send the backup as the request body');
      const { name, header } = await app.addAppBackup(body);
      await auditUser(req, admin, { action: 'system.backup.upload', resource: 'system', resourceId: name });
      return { name, version: header.version, createdAt: header.createdAt };
    });
  });
}
