/** Where every backup is, and copying and deleting them place by place (admins only). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditUser } from '../audit';
import { requireAdmin } from '../auth/guard';
import * as manager from '../backups/manager';
import { AppError, errorMessage, unprocessable } from '../lib/errors';

const place = z.union([z.literal('local'), z.number().int().positive()]);
const action = z.object({ folder: z.string().min(1).max(500), place });

/** Errors of the storage itself are no server errors: they are shown as they are. */
async function attempt<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unprocessable(errorMessage(err));
  }
}

export default async function backupManagerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/backup-manager', async (req) => {
    requireAdmin(req);
    return manager.overview();
  });

  // Can take a while: every location is listed.
  app.post('/api/backup-manager/check', async (req) => {
    requireAdmin(req);
    await manager.check();
    return manager.overview();
  });

  app.post('/api/backup-manager/copy', async (req) => {
    const admin = requireAdmin(req);
    const { folder, place: to } = action.parse(req.body);
    await attempt(() => manager.copyTo(folder, to));
    await auditUser(req, admin, { action: 'backup.copy', resource: 'backup', resourceId: folder, detail: { to } });
    return manager.overview();
  });

  app.post('/api/backup-manager/delete', async (req) => {
    const admin = requireAdmin(req);
    const { folder, place: from } = action.parse(req.body);
    await attempt(() => manager.deleteFrom(folder, from));
    await auditUser(req, admin, {
      action: 'backup.delete_copy',
      resource: 'backup',
      resourceId: folder,
      detail: { from }
    });
    return manager.overview();
  });

  app.post('/api/backup-manager/delete-everywhere', async (req) => {
    const admin = requireAdmin(req);
    const { folder } = z.object({ folder: z.string().min(1).max(500) }).parse(req.body);
    await attempt(() => manager.deleteEverywhere(folder));
    await auditUser(req, admin, { action: 'backup.delete', resource: 'backup', resourceId: folder });
    return manager.overview();
  });

  app.post('/api/backup-manager/sync', async (req) => {
    const admin = requireAdmin(req);
    const { to } = z.object({ to: z.union([place, z.literal('all')]) }).parse(req.body);
    const started = await attempt(() => manager.sync(to));
    await auditUser(req, admin, { action: 'backup.sync', resource: 'backup', detail: { to, started } });
    return { started, ...(await manager.overview()) };
  });
}
