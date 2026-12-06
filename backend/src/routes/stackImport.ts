import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guard';
import { invalidInput } from '../lib/errors';
import { auditUser } from '../audit';
import { startJob } from '../compose/jobs';
import { importExternalStack, previewImport } from '../compose/importer';
import { driverFor } from '../environments/registry';

const nameParam = z.object({ name: z.string().min(1).max(200) });
const importSchema = z.object({
  composeYaml: z
    .string()
    .min(1)
    .max(512 * 1024),
  env: z
    .string()
    .max(256 * 1024)
    .default(''),
  trusted: z.boolean().default(false),
  allowBuild: z.boolean().default(false),
  /** Run `compose up` right away, so compose takes over the containers (recreating changed ones). */
  deploy: z.boolean().default(false)
});

/** Turning an external compose project (terminal, Portainer, …) into a managed stack. Admins only, like creating one. */
export default async function stackImportRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/external-stacks/:name/import', async (req) => {
    requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return previewImport(driverFor(req), name);
  });

  app.post('/api/external-stacks/:name/import', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const parsed = importSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid import', parsed.error);
    const { composeYaml, env, trusted, allowBuild, deploy } = parsed.data;

    const stack = await importExternalStack({
      driver: driverFor(req),
      name,
      composeYaml,
      env,
      trusted,
      allowBuild,
      ownerId: admin.id
    });
    await auditUser(req, admin, {
      action: 'stack.import',
      resource: 'stack',
      resourceId: name,
      detail: { trusted, allowBuild, deploy }
    });
    let jobId: number | null = null;
    if (deploy) {
      const job = await startJob(
        stack,
        'up',
        { type: 'user', id: admin.id, label: admin.email, ip: req.ip },
        { pull: 'missing' }
      );
      jobId = job.id;
    }
    return { ok: true, name, jobId };
  });
}
