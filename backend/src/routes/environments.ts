import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth/guard';
import { listEnvironments } from '../db/repos/environments';
import { getDriver } from '../environments/registry';
import type { DriverStatus } from '../environments/types';

/** Connection state without letting one broken host fail the whole list. */
function statusOf(id: number): DriverStatus {
  try {
    return getDriver(id).status();
  } catch (err) {
    return { state: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

export default async function environmentRoutes(app: FastifyInstance): Promise<void> {
  /** The Docker hosts, for the environment switcher. Connection details stay admin-only. */
  app.get('/api/environments', async (req) => {
    requireUser(req);
    const envs = await listEnvironments();
    return {
      environments: envs
        .filter((e) => e.enabled)
        .map((e) => ({ id: e.id, slug: e.slug, name: e.name, kind: e.kind, status: statusOf(e.id) }))
    };
  });
}
