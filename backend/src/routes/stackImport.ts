import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guard';
import { invalidInput } from '../lib/errors';
import { encryptSecret } from '../lib/crypto';
import { config } from '../config';
import { auditUser } from '../audit';
import { createStack } from '../db/repos/stacks';
import * as manager from '../compose/manager';
import { startJob } from '../compose/jobs';
import { assertImportable, previewImport } from '../compose/importer';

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
    return previewImport(name);
  });

  app.post('/api/external-stacks/:name/import', async (req) => {
    const admin = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const parsed = importSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid import', parsed.error);
    const { composeYaml, env, trusted, allowBuild, deploy } = parsed.data;

    // Re-checked here, not trusted from the preview: the stack may have changed or been imported meanwhile.
    assertImportable(await previewImport(name));
    await manager.validateStackYaml({ trusted, allow_build: allowBuild }, composeYaml);

    const stack = await createStack({
      name,
      ownerId: admin.id,
      composeYaml,
      envEncrypted: env.trim() ? encryptSecret(env, config.appSecret) : null,
      trusted,
      allowBuild
    });
    await manager.ensureStackFiles(stack, composeYaml, env.trim() ? env : null);
    await auditUser(req, admin, {
      action: 'stack.import',
      resource: 'stack',
      resourceId: name,
      detail: { trusted, allowBuild, deploy }
    });
    let jobId: number | null = null;
    if (deploy) {
      const job = await startJob(
        name,
        'up',
        { type: 'user', id: admin.id, label: admin.email, ip: req.ip },
        { pull: 'missing' }
      );
      jobId = job.id;
    }
    return { ok: true, name, jobId };
  });
}
