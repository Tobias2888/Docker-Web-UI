/** Docker Web UI's own version and updating it from the UI (admins only). */
import type { FastifyInstance } from 'fastify';
import { requireAdmin } from '../auth/guard';
import { auditUser } from '../audit';
import { selfInfo, startSelfUpdate } from '../selfupdate';
import { checkEnvironment } from '../updates/checker';
import { getDriver } from '../environments/registry';
import { LOCAL_ENV_ID } from '../environments/types';

export default async function selfUpdateRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/self', async (req) => {
    requireAdmin(req);
    return selfInfo();
  });

  // Asks the registry for this host's images now: the server picker may point at another host.
  app.post('/api/self/check', async (req) => {
    requireAdmin(req);
    await checkEnvironment(getDriver(LOCAL_ENV_ID));
    return selfInfo();
  });

  app.post('/api/self/update', async (req) => {
    const user = requireAdmin(req);
    try {
      const result = await startSelfUpdate();
      await auditUser(req, user, {
        action: 'system.self_update',
        resource: 'system',
        resourceId: result.image,
        detail: {
          started: result.started,
          upToDate: result.upToDate,
          services: result.services,
          skipped: result.skipped
        }
      });
      return result;
    } catch (err) {
      await auditUser(req, user, {
        action: 'system.self_update.failed',
        resource: 'system',
        detail: { reason: (err as Error).message }
      });
      throw err;
    }
  });
}
