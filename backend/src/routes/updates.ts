/** Which containers run an older image than their registry now has for the same tag. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { driverFor } from '../environments/registry';
import { hostScope, inScope, PROJECT_LABEL } from '../auth/scope';
import { checkEnvironment, updateReport } from '../updates/checker';

async function scopedReport(req: FastifyRequest) {
  const scope = await hostScope(req);
  const report = await updateReport(driverFor(req));
  if (scope.all) return report;
  return {
    ...report,
    containers: report.containers.filter((c) => inScope(scope, c.project ? { [PROJECT_LABEL]: c.project } : null))
  };
}

export default async function updateRoutes(app: FastifyInstance) {
  app.get('/api/updates', async (req) => scopedReport(req));

  // Any signed-in user may ask; checks closer together than half a minute return the last one's results.
  app.post('/api/updates/check', async (req) => {
    await hostScope(req);
    await checkEnvironment(driverFor(req));
    return scopedReport(req);
  });
}
