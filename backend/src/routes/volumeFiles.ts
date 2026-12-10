/**
 * The volume explorer: list, read, write, create, move and delete files inside a volume. A volume's files can
 * hold anything (secrets included), so even reading them needs the same role as backups and changes.
 */
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { driverFor } from '../environments/registry';
import { requireGlobalManage } from '../auth/guard';
import { activeVolumeUsers } from '../dockerclient/volumeArchive';
import {
  cleanName,
  cleanPath,
  ExplorerError,
  listDir,
  makeDir,
  movePath,
  readFile,
  removePath,
  writeFile
} from '../dockerclient/volumeExplorer';
import { AppError, badRequest, conflict, invalidInput, notFound, unprocessable } from '../lib/errors';
import { auditUser } from '../audit';

const volumeParam = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/, 'Invalid volume name')
});
const pathQuery = z.object({ path: z.string().max(4096).default('') });
const contentQuery = pathQuery.extend({ download: z.enum(['0', '1']).optional() });
const writeQuery = pathQuery.extend({
  expectMtime: z.coerce.number().int().nonnegative().optional(),
  create: z.enum(['0', '1']).optional()
});
const mkdirBody = z.object({ path: z.string().min(1).max(4096) });
const moveBody = z.object({ from: z.string().min(1).max(4096), to: z.string().min(1).max(4096) });

function toHttp(err: unknown): unknown {
  if (!(err instanceof ExplorerError)) return err;
  switch (err.kind) {
    case 'not_found':
      return notFound(err.message);
    case 'exists':
      return conflict(err.message, 'EXISTS');
    case 'changed':
      return conflict(err.message, 'CHANGED');
    case 'invalid':
    case 'not_dir':
    case 'is_dir':
      return badRequest(err.message);
    default:
      return unprocessable(err.message);
  }
}

async function explorerCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw toHttp(err);
  }
}

async function target(req: FastifyRequest) {
  const user = requireGlobalManage(req);
  const parsed = volumeParam.safeParse(req.params);
  if (!parsed.success) throw invalidInput('Invalid volume', parsed.error);
  const driver = driverFor(req);
  try {
    await driver.docker().getVolume(parsed.data.name).inspect();
  } catch {
    throw notFound('Volume not found');
  }
  return { user, driver, volume: parsed.data.name };
}

/** `a b/ü.txt` → a Content-Disposition header that works for any file name. */
function attachment(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export default async function volumeFileRoutes(app: FastifyInstance) {
  app.get('/api/volumes/:name/files', async (req) => {
    const { driver, volume } = await target(req);
    const p = await explorerCall(async () => cleanPath(pathQuery.parse(req.query).path));
    const [entries, users] = await Promise.all([
      explorerCall(() => listDir(driver, volume, p)),
      activeVolumeUsers(driver.docker(), volume)
    ]);
    return { path: p, entries, activeUsers: users };
  });

  app.get('/api/volumes/:name/files/content', async (req, reply) => {
    const { user, driver, volume } = await target(req);
    const q = contentQuery.parse(req.query);
    const rel = await explorerCall(async () => cleanPath(q.path));
    const { entry, content } = await explorerCall(() => readFile(driver, volume, rel));
    reply.raw.once('close', () => {
      if (!content.readableEnded) content.destroy();
    });
    if (q.download === '1') {
      await auditUser(req, user, {
        action: 'volume.file.download',
        resource: 'volume',
        resourceId: volume,
        detail: { path: rel }
      });
      reply.header('Content-Disposition', attachment(entry.name));
    }
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Length', String(entry.size))
      .header('X-File-Mtime', String(entry.mtime))
      .header('Cache-Control', 'no-store')
      .send(content);
  });

  // The file is the raw request body (no size limit, like volume imports), streamed on to Docker.
  app.register(async (raw) => {
    raw.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    raw.put('/api/volumes/:name/files/content', async (req) => {
      const { user, driver, volume } = await target(req);
      const q = writeQuery.parse(req.query);
      const rel = await explorerCall(async () => cleanPath(q.path));
      if (!rel) throw badRequest('Give the path of the file');
      cleanName(rel.split('/').pop() ?? '');
      const body = req.body as Readable | undefined;
      if (!body || typeof body.pipe !== 'function') throw badRequest('Send the file as the request body');
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size < 0) throw badRequest('The request needs a Content-Length');
      const entry = await explorerCall(() =>
        writeFile(driver, volume, rel, body, size, { expectMtime: q.expectMtime, create: q.create === '1' })
      );
      await auditUser(req, user, {
        action: 'volume.file.write',
        resource: 'volume',
        resourceId: volume,
        detail: { path: rel, size }
      });
      return entry;
    });
  });

  app.post('/api/volumes/:name/files/mkdir', async (req) => {
    const { user, driver, volume } = await target(req);
    const parsed = mkdirBody.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid folder', parsed.error);
    const rel = await explorerCall(async () => {
      const p = cleanPath(parsed.data.path);
      cleanName(p.split('/').pop() ?? '');
      return p;
    });
    await explorerCall(() => makeDir(driver, volume, rel));
    await auditUser(req, user, {
      action: 'volume.file.mkdir',
      resource: 'volume',
      resourceId: volume,
      detail: { path: rel }
    });
    return { ok: true };
  });

  app.post('/api/volumes/:name/files/move', async (req) => {
    const { user, driver, volume } = await target(req);
    const parsed = moveBody.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid move', parsed.error);
    const [from, to] = await explorerCall(async () => {
      const f = cleanPath(parsed.data.from);
      const t = cleanPath(parsed.data.to);
      cleanName(t.split('/').pop() ?? '');
      return [f, t];
    });
    await explorerCall(() => movePath(driver, volume, from, to));
    await auditUser(req, user, {
      action: 'volume.file.move',
      resource: 'volume',
      resourceId: volume,
      detail: { from, to }
    });
    return { ok: true };
  });

  app.delete('/api/volumes/:name/files', async (req) => {
    const { user, driver, volume } = await target(req);
    const rel = await explorerCall(async () => cleanPath(pathQuery.parse(req.query).path));
    await explorerCall(() => removePath(driver, volume, rel));
    await auditUser(req, user, {
      action: 'volume.file.delete',
      resource: 'volume',
      resourceId: volume,
      detail: { path: rel }
    });
    return { ok: true };
  });
}
