import type { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import type Docker from 'dockerode';
import { z } from 'zod';
import { containerNameFor, pullImage, registryAuthFor } from '../dockerclient/client';
import { dockerFor, driverFor } from '../environments/registry';
import { activeVolumeUsers, exportVolume, importVolume } from '../dockerclient/volumeArchive';
import { releaseExplorer } from '../dockerclient/volumeExplorer';
import { isRecorded, latestSnapshot, snapshotsSince } from '../dockerclient/statsHistory';
import { USAGE_RANGES, usageHistory, type UsageFilter, type UsageRange } from '../db/repos/usage';
import { requireGlobalManage, requireGlobalRead } from '../auth/guard';
import { hostScope, inScope, PROJECT_LABEL, visibleContainers, visibleRefs, type HostScope } from '../auth/scope';
import { badRequest, conflict, forbidden, invalidInput, notFound, unprocessable } from '../lib/errors';
import { auditUser } from '../audit';
import { SSE_HEADERS } from '../compose/logs';
import { stopAndRemove } from '../compose/remove';

const createContainerSchema = z.object({
  name: z.string().min(1).max(63).optional(),
  image: z.string().min(1),
  cmd: z.array(z.string()).optional(),
  entrypoint: z.array(z.string()).optional(),
  env: z.object({ key: z.string(), value: z.string() }).array().optional(),
  ports: z
    .object({
      host: z.number().int().min(0).max(65535),
      container: z.number().int().min(1).max(65535),
      protocol: z.enum(['tcp', 'udp']).optional()
    })
    .array()
    .optional(),
  volumes: z
    .object({ source: z.string().optional(), container: z.string().min(1), ro: z.boolean().optional() })
    .array()
    .optional(),
  restart: z.enum(['no', 'always', 'unless-stopped', 'on-failure']).optional(),
  network: z.string().optional(),
  tty: z.boolean().optional(),
  labels: z.record(z.string()).optional(),
  privileged: z.boolean().optional()
});

const usageQuery = z.object({
  range: z.enum(Object.keys(USAGE_RANGES) as [UsageRange, ...UsageRange[]]),
  container: z.string().min(1).optional(),
  project: z.string().min(1).optional()
});
const idParam = z.object({ id: z.string().min(1) });
const nameParam = z.object({ name: z.string().min(1) });
/** Docker's rule for volume names; it also keeps the name from changing the meaning of a bind (`name:/path`). */
const volumeNameParam = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/, 'Invalid volume name')
});
const importQuery = z.object({
  create: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true')
});
const pullQuery = z.object({ ref: z.string().optional() });
const tagSchema = z.object({ repo: z.string().min(1), tag: z.string().min(1) });
const networkSchema = z.object({
  name: z.string().min(1),
  driver: z.string().optional(),
  internal: z.boolean().optional()
});
const volumeSchema = z.object({ name: z.string().min(1).optional(), driver: z.string().optional() });

const CONTAINER_ACTIONS: Record<string, (c: Docker.Container) => Promise<unknown>> = {
  start: (c) => c.start(),
  stop: (c) => c.stop(),
  restart: (c) => c.restart(),
  pause: (c) => c.pause(),
  unpause: (c) => c.unpause(),
  kill: (c) => c.kill()
};

/** The fields we read from errors thrown by dockerode / docker-modem. */
interface DockerError {
  statusCode?: number;
  reason?: string;
  message?: string;
}
const asDockerError = (err: unknown): DockerError =>
  typeof err === 'object' && err !== null ? (err as DockerError) : {};

/** Small time-based cache for expensive Docker calls that the UI polls, one entry per Docker host. */
function cached<T>(ttlMs: number, load: (docker: Docker) => Promise<T>): (docker: Docker) => Promise<T> {
  const entries = new WeakMap<Docker, { data: T; timestamp: number }>();
  return async (docker) => {
    const now = Date.now();
    const entry = entries.get(docker);
    if (entry && now - entry.timestamp < ttlMs) return entry.data;
    const data = await load(docker);
    entries.set(docker, { data, timestamp: now });
    return data;
  };
}

interface BuildCacheEntry {
  ID: string;
  Type?: string;
  Description?: string;
  Size?: number;
  InUse?: boolean;
  Shared?: boolean;
  CreatedAt?: string;
  LastUsedAt?: string | null;
  UsageCount?: number;
}

/** Without `unusedForDays` everything goes that no running build uses. */
const pruneCacheSchema = z.object({ unusedForDays: z.number().int().min(1).max(3650).optional() });

interface DfResponse {
  LayersSize?: number;
  Containers?: Array<{ SizeRw?: number }>;
  Volumes?: Array<{ UsageData?: { Size?: number } }>;
  BuildCache?: Array<{ Size?: number }>;
}

const sumOf = <T>(items: T[] | undefined, pick: (item: T) => number | undefined) =>
  (items ?? []).reduce((total, item) => total + Math.max(pick(item) ?? 0, 0), 0);

const systemUsage = cached(3000, async (docker) => {
  const [df, info] = await Promise.all([docker.df() as Promise<DfResponse>, docker.info()]);
  return {
    disk: {
      images: df.LayersSize ?? 0,
      containers: sumOf(df.Containers, (c) => c.SizeRw),
      volumes: sumOf(df.Volumes, (v) => v.UsageData?.Size),
      buildCache: sumOf(df.BuildCache, (b) => b.Size)
    },
    info: {
      nCPU: info.NCPU,
      memTotal: info.MemTotal,
      name: info.Name,
      os: info.OperatingSystem,
      arch: info.Architecture,
      version: info.ServerVersion
    }
  };
});

function visibleStats<T>(stats: Record<string, T>, visible: Set<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(stats).filter(([id]) => visible.has(id)));
}

function buildCreateOptions(body: z.infer<typeof createContainerSchema>): Docker.ContainerCreateOptions {
  const exposedPorts: Record<string, object> = {};
  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  for (const p of body.ports ?? []) {
    const key = `${p.container}/${p.protocol ?? 'tcp'}`;
    exposedPorts[key] = {};
    portBindings[key] = [{ HostPort: String(p.host) }];
  }

  const binds: string[] = [];
  const anonymousVolumes: Record<string, object> = {};
  for (const v of body.volumes ?? []) {
    if (v.source) binds.push(`${v.source}:${v.container}${v.ro ? ':ro' : ''}`);
    else anonymousVolumes[v.container] = {};
  }

  const create: Docker.ContainerCreateOptions = {
    name: body.name,
    Image: body.image,
    Cmd: body.cmd,
    Entrypoint: body.entrypoint,
    Env: body.env?.map((e) => `${e.key}=${e.value}`) ?? [],
    Tty: body.tty,
    ExposedPorts: exposedPorts,
    HostConfig: {
      PortBindings: portBindings,
      Binds: binds,
      RestartPolicy: { Name: body.restart ?? 'no' },
      Privileged: body.privileged ?? false,
      ...(body.network ? { NetworkMode: body.network } : {})
    },
    Labels: body.labels
  };
  if (Object.keys(anonymousVolumes).length) create.Volumes = anonymousVolumes;
  return create;
}

async function inspectVisible(docker: Docker, scope: HostScope, id: string): Promise<Docker.ContainerInspectInfo> {
  let info: Docker.ContainerInspectInfo;
  try {
    info = await docker.getContainer(id).inspect();
  } catch {
    throw notFound('Container not found');
  }
  // Out of scope looks the same as missing, so names of other containers do not leak.
  if (!inScope(scope, info.Config?.Labels)) throw notFound('Container not found');
  return info;
}

export default async function dockerRoutes(app: FastifyInstance): Promise<void> {
  // ---- status / overview ----
  app.get('/api/status', async (req) => {
    const docker = dockerFor(req);
    const scope = await hostScope(req);
    const [info, containers, images, refs] = await Promise.all([
      docker.info(),
      visibleContainers(docker, scope),
      docker.listImages(),
      visibleRefs(docker, scope)
    ]);
    const countState = (state: string) => containers.filter((c) => c.State === state).length;
    return {
      info: {
        version: info.ServerVersion,
        os: info.OperatingSystem,
        arch: info.Architecture,
        name: info.Name,
        nCPU: info.NCPU,
        memTotal: info.MemTotal
      },
      counts: {
        running: countState('running'),
        exited: countState('exited'),
        paused: countState('paused'),
        restarting: countState('restarting'),
        total: containers.length,
        images: refs ? refs.images.size : images.length
      }
    };
  });

  app.get('/api/system/usage', async (req) => {
    const docker = dockerFor(req);
    requireGlobalRead(req);
    return systemUsage(docker);
  });

  // ---- containers ----
  // `Self` marks the container Docker Web UI runs in, so the UI can keep it out of bulk actions.
  app.get('/api/containers', async (req) => {
    const driver = driverFor(req);
    return (await visibleContainers(driver.docker(), await hostScope(req))).map((c) =>
      driver.isOwnContainer(c.Id) ? { ...c, Self: true } : c
    );
  });

  app.get('/api/containers/stats', async (req) => {
    const driver = driverFor(req);
    const refs = await visibleRefs(driver.docker(), await hostScope(req));
    const { stats } = await latestSnapshot(driver);
    return refs ? visibleStats(stats, refs.containers) : stats;
  });

  /**
   * The last two minutes of stats, for the usage charts: every reading after `since` (milliseconds since the
   * epoch, the `time` of the newest reading the page has), or all of them without it.
   */
  app.get('/api/containers/stats/history', async (req) => {
    const driver = driverFor(req);
    const { since } = z.object({ since: z.coerce.number().int().nonnegative().optional() }).parse(req.query);
    const refs = await visibleRefs(driver.docker(), await hostScope(req));
    const snapshots = await snapshotsSince(driver, since);
    return {
      snapshots: refs
        ? snapshots.map((s) => ({ time: s.time, stats: visibleStats(s.stats, refs.containers) }))
        : snapshots
    };
  });

  /**
   * Usage over a longer time, from the database: of one container, of a compose project, or of everything the user
   * may see. `recording` is false where the server is not read in the background, so nothing new is stored.
   */
  app.get('/api/usage/history', async (req) => {
    const driver = driverFor(req);
    const { range, container, project } = usageQuery.parse(req.query);
    const scope = await hostScope(req);
    const filter: UsageFilter = {};
    if (container) {
      const info = await inspectVisible(driver.docker(), scope, container);
      filter.container = {
        project: info.Config?.Labels?.[PROJECT_LABEL] ?? '',
        name: info.Name.replace(/^\//, '')
      };
    } else if (project) {
      if (!scope.all && !scope.projects.has(project)) throw notFound('Stack not found');
      filter.projects = [project];
    } else if (!scope.all) {
      filter.projects = [...scope.projects];
    }
    const { spanMs, stepMs } = USAGE_RANGES[range];
    return {
      recording: isRecorded(driver.id),
      spanMs,
      stepMs,
      points: await usageHistory(driver.id, range, filter)
    };
  });

  app.get('/api/containers/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return inspectVisible(dockerFor(req), await hostScope(req), id);
  });

  app.post('/api/containers', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const parsed = createContainerSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid container config', parsed.error);
    const body = parsed.data;
    const create = buildCreateOptions(body);
    const auth = await registryAuthFor(body.image);
    try {
      let container: Docker.Container;
      try {
        container = await docker.createContainer(create);
      } catch (err) {
        if (asDockerError(err).statusCode !== 404) throw err;
        await pullImage(docker, body.image, auth);
        container = await docker.createContainer(create);
      }
      await auditUser(req, u, {
        action: 'container.create',
        resource: 'container',
        resourceId: body.name ?? container.id
      });
      return { id: container.id, warned: false };
    } catch (err) {
      const e = asDockerError(err);
      if (e.statusCode === 404) throw badRequest('Image not found locally and could not be pulled');
      if (/auth|unauthorized|denied/i.test(e.reason || e.message || ''))
        throw badRequest('Registry authentication failed for this image');
      throw unprocessable(e.message ?? String(err));
    }
  });

  for (const [action, run] of Object.entries(CONTAINER_ACTIONS)) {
    app.post(`/api/containers/:id/${action}`, async (req) => {
      const docker = dockerFor(req);
      const u = requireGlobalManage(req);
      const { id } = idParam.parse(req.params);
      const name = await containerNameFor(docker, id);
      try {
        await run(docker.getContainer(id));
      } catch (err) {
        const e = asDockerError(err);
        if (e.statusCode === 304) return { ok: true, already: true };
        const message = e.reason ?? e.message ?? 'operation failed';
        await auditUser(req, u, {
          action: `container.${action}.failed`,
          resource: 'container',
          resourceId: name,
          detail: { id: id.slice(0, 12), error: message }
        });
        throw badRequest(message);
      }
      await auditUser(req, u, {
        action: `container.${action}`,
        resource: 'container',
        resourceId: name,
        detail: { id: id.slice(0, 12) }
      });
      return { ok: true };
    });
  }

  app.delete('/api/containers/:id', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const { id } = idParam.parse(req.params);
    const name = await containerNameFor(docker, id);
    let fullId: string;
    try {
      fullId = (await docker.getContainer(id).inspect()).Id;
    } catch {
      throw notFound('Container not found');
    }
    if (driverFor(req).isOwnContainer(fullId)) throw forbidden('This container runs Docker Web UI itself');
    try {
      await stopAndRemove(docker, fullId);
    } catch (err) {
      const { statusCode, reason, message } = asDockerError(err);
      if (statusCode === 404) throw notFound('Container not found');
      throw conflict(`The container could not be deleted: ${reason ?? message ?? 'unknown error'}`);
    }
    await auditUser(req, u, {
      action: 'container.remove',
      resource: 'container',
      resourceId: name,
      detail: { id: id.slice(0, 12) }
    });
    return { ok: true };
  });

  // ---- images ----
  app.get('/api/images', async (req) => {
    const docker = dockerFor(req);
    const refs = await visibleRefs(docker, await hostScope(req));
    const images = await docker.listImages({ all: false });
    return refs ? images.filter((i) => refs.images.has(i.Id)) : images;
  });

  app.get('/api/images/pull', async (req, reply) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const ref = pullQuery.parse(req.query).ref ?? '';
    if (!ref) throw badRequest('ref query parameter required');
    const auth = await registryAuthFor(ref);
    reply.raw.writeHead(200, SSE_HEADERS);
    const stream = await docker.pull(ref, auth ? { authconfig: auth } : {});
    // Events: `progress` (per layer), default messages (overall status), then exactly one of `done` / `failed`.
    const send = (event: string | null, data: object) =>
      reply.raw.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    let failed = false;
    let lastError: string | null = null;
    stream.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        if (!line) continue;
        let msg: { id?: string; status?: string; error?: string; errorDetail?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          msg = { status: line };
        }
        const error = msg.errorDetail?.message ?? msg.error;
        if (error) {
          failed = true;
          lastError = error;
          send('failed', { message: error });
          continue;
        }
        send(msg.id ? 'progress' : null, { id: msg.id ?? '', status: String(msg.status ?? '') });
      }
    });
    let audited = false;
    const finished = () => {
      if (audited) return;
      audited = true;
      void auditUser(req, u, {
        action: lastError ? 'image.pull.failed' : 'image.pull',
        resource: 'image',
        resourceId: ref,
        ...(lastError ? { detail: { error: lastError } } : {})
      });
    };
    stream.on('end', () => {
      if (!failed) send('done', {});
      reply.raw.end();
      finished();
    });
    stream.on('error', (err: Error) => {
      lastError = err.message;
      if (!failed) send('failed', { message: err.message });
      reply.raw.end();
      finished();
    });
    req.raw.on('close', () => {
      try {
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      } catch {
        // already closed
      }
    });
  });

  app.get('/api/images/:id', async (req) => {
    const docker = dockerFor(req);
    const refs = await visibleRefs(docker, await hostScope(req));
    const { id } = idParam.parse(req.params);
    let info: Docker.ImageInspectInfo;
    try {
      info = await docker.getImage(id).inspect();
    } catch {
      throw notFound('Image not found');
    }
    if (refs && !refs.images.has(info.Id)) throw notFound('Image not found');
    return info;
  });

  app.delete('/api/images/:id', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const { id } = idParam.parse(req.params);
    try {
      await docker.getImage(id).remove({ force: true });
    } catch {
      throw notFound('Image not found');
    }
    await auditUser(req, u, { action: 'image.remove', resource: 'image', resourceId: id });
    return { ok: true };
  });

  app.post('/api/images/:id/tag', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const { id } = idParam.parse(req.params);
    const parsed = tagSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid tag', parsed.error);
    const { repo, tag } = parsed.data;
    try {
      await docker.getImage(id).tag({ repo, tag });
    } catch {
      throw notFound('Image not found');
    }
    await auditUser(req, u, { action: 'image.tag', resource: 'image', resourceId: `${repo}:${tag}` });
    return { ok: true };
  });

  app.post('/api/images/prune', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const res = await docker.pruneImages({});
    await auditUser(req, u, { action: 'image.prune' });
    return res;
  });

  // ---- build cache ----
  app.get('/api/system/build-cache', async (req) => {
    requireGlobalRead(req);
    const df = (await dockerFor(req).df()) as { BuildCache?: BuildCacheEntry[] | null };
    const entries = (df.BuildCache ?? []).map((b) => ({
      id: b.ID,
      type: b.Type ?? 'regular',
      description: b.Description ?? '',
      size: Math.max(0, b.Size ?? 0),
      inUse: !!b.InUse,
      shared: !!b.Shared,
      createdAt: b.CreatedAt ?? null,
      lastUsedAt: b.LastUsedAt ?? null,
      usageCount: b.UsageCount ?? 0
    }));
    return { entries: entries.sort((a, b) => b.size - a.size) };
  });

  app.post('/api/system/build-cache/prune', async (req) => {
    const u = requireGlobalManage(req);
    const parsed = pruneCacheSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw invalidInput('Invalid prune options', parsed.error);
    const { unusedForDays } = parsed.data;
    const query = {
      all: 'true',
      ...(unusedForDays ? { filters: JSON.stringify({ until: [`${unusedForDays * 24}h`] }) } : {})
    };
    const docker = dockerFor(req);
    // dockerode's pruneBuilder() takes no options.
    const res = await new Promise<{ SpaceReclaimed?: number; CachesDeleted?: string[] | null }>((resolve, reject) =>
      docker.modem.dial(
        {
          // The library appends the query to a path that ends in "?"; from any other it cuts the last character.
          path: '/build/prune?',
          method: 'POST',
          options: { _query: query, _body: {} },
          statusCodes: { 200: true, 400: 'bad parameter', 500: 'server error' }
        },
        (err: unknown, data: unknown) =>
          err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve((data ?? {}) as object)
      )
    );
    const freed = res.SpaceReclaimed ?? 0;
    const deleted = res.CachesDeleted?.length ?? 0;
    await auditUser(req, u, { action: 'build_cache.prune', detail: { unusedForDays: unusedForDays ?? null, freed } });
    return { freed, deleted };
  });

  // ---- volumes ----
  app.get('/api/volumes', async (req) => {
    const docker = dockerFor(req);
    const scope = await hostScope(req);
    const refs = await visibleRefs(docker, scope);
    const [v, df] = await Promise.all([docker.listVolumes(), docker.df()]);
    const usage = new Map<string, { size: number; refCount: number }>();
    for (const vs of (df.Volumes ?? []) as Array<{ Name: string; UsageData?: { Size?: number; RefCount?: number } }>) {
      usage.set(vs.Name, { size: vs.UsageData?.Size ?? 0, refCount: vs.UsageData?.RefCount ?? 0 });
    }
    const volumes = (v.Volumes ?? []).filter(
      (vol) => !refs || refs.volumes.has(vol.Name) || inScope(scope, vol.Labels)
    );
    return volumes.map((vol) => ({
      ...vol,
      size: usage.get(vol.Name)?.size ?? 0,
      refCount: usage.get(vol.Name)?.refCount ?? 0
    }));
  });

  app.get('/api/volumes/:name', async (req) => {
    const docker = dockerFor(req);
    const scope = await hostScope(req);
    const refs = await visibleRefs(docker, scope);
    const { name } = nameParam.parse(req.params);
    let info: Docker.VolumeInspectInfo;
    try {
      info = await docker.getVolume(name).inspect();
    } catch {
      throw notFound('Volume not found');
    }
    if (refs && !refs.volumes.has(info.Name) && !inScope(scope, info.Labels)) throw notFound('Volume not found');
    return info;
  });

  app.post('/api/volumes', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const parsed = volumeSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid volume', parsed.error);
    const v = await docker.createVolume({ Name: parsed.data.name, Driver: parsed.data.driver ?? 'local' });
    await auditUser(req, u, { action: 'volume.create', resource: 'volume', resourceId: v.Name });
    return v;
  });

  // Backups: the volume's files as .tar.gz, and restoring such an archive into an existing or a new volume.
  app.get('/api/volumes/:name/export', async (req, reply) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const { name } = volumeNameParam.parse(req.params);
    try {
      await docker.getVolume(name).inspect();
    } catch {
      throw notFound('Volume not found');
    }
    await releaseExplorer(driverFor(req), name);
    const users = await activeVolumeUsers(docker, name);
    if (users.length > 0) {
      throw conflict(`Stop the containers using this volume before exporting it: ${users.join(', ')}`, 'VOLUME_IN_USE');
    }
    let exported: Awaited<ReturnType<typeof exportVolume>>;
    try {
      exported = await exportVolume(docker, name);
    } catch (err) {
      throw unprocessable(`Could not read the volume: ${asDockerError(err).message ?? String(err)}`);
    }
    const { tar, removed } = exported;
    const gzip = createGzip();
    tar.on('error', (err) => gzip.destroy(err));
    // The download ends only once the helper container is gone, so the volume is free again by then
    // (e.g. for deleting the stack with its data right after the backup).
    tar.pipe(gzip, { end: false });
    tar.once('end', () => void removed.then(() => gzip.end()));
    // Aborted download: stop reading the volume (which also removes the helper container).
    reply.raw.once('close', () => {
      if (!tar.readableEnded) tar.destroy();
    });
    await auditUser(req, u, { action: 'volume.export', resource: 'volume', resourceId: name });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    return reply
      .header('Content-Type', 'application/gzip')
      .header('Content-Disposition', `attachment; filename="${name}-${stamp}.tar.gz"`)
      .header('Cache-Control', 'no-store')
      .send(gzip);
  });

  // The archive is the raw request body (no size limit: volumes can be large), streamed on to Docker.
  app.register(async (raw) => {
    raw.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    raw.post('/api/volumes/:name/import', async (req) => {
      const docker = dockerFor(req);
      const u = requireGlobalManage(req);
      const { name } = volumeNameParam.parse(req.params);
      const { create } = importQuery.parse(req.query);
      const body = req.body as Readable | undefined;
      if (!body || typeof body.pipe !== 'function') throw badRequest('Send the archive as the request body');

      let exists = true;
      try {
        await docker.getVolume(name).inspect();
      } catch {
        exists = false;
      }
      if (create && exists) throw conflict(`A volume named ${name} already exists`);
      if (!create && !exists) throw notFound('Volume not found');
      // Replacing files under a running container (e.g. a database) can damage its live data.
      if (!create) {
        await releaseExplorer(driverFor(req), name);
        const users = await activeVolumeUsers(docker, name);
        if (users.length > 0) {
          throw conflict(
            `Stop the containers using this volume before restoring into it: ${users.join(', ')}`,
            'VOLUME_IN_USE'
          );
        }
      }
      if (create) await docker.createVolume({ Name: name, Driver: 'local' });

      try {
        await importVolume(docker, name, body, create);
      } catch (err) {
        if (create)
          await docker
            .getVolume(name)
            .remove({ force: true })
            .catch(() => undefined);
        const message = asDockerError(err).message ?? String(err);
        await auditUser(req, u, {
          action: 'volume.import.failed',
          resource: 'volume',
          resourceId: name,
          detail: { error: message }
        });
        throw badRequest(`Could not restore the archive (is it a .tar or .tar.gz?): ${message}`);
      }
      await auditUser(req, u, {
        action: 'volume.import',
        resource: 'volume',
        resourceId: name,
        detail: { created: create }
      });
      return { ok: true, created: create };
    });
  });

  app.delete('/api/volumes/:name', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const { name } = nameParam.parse(req.params);
    await releaseExplorer(driverFor(req), name);
    try {
      await docker.getVolume(name).remove({ force: true });
    } catch {
      throw notFound('Volume not found');
    }
    await auditUser(req, u, { action: 'volume.remove', resource: 'volume', resourceId: name });
    return { ok: true };
  });

  // ---- networks ----
  app.get('/api/networks', async (req) => {
    const docker = dockerFor(req);
    const scope = await hostScope(req);
    const refs = await visibleRefs(docker, scope);
    const networks = await docker.listNetworks();
    return refs ? networks.filter((n) => refs.networks.has(n.Id) || inScope(scope, n.Labels)) : networks;
  });

  app.get('/api/networks/:id', async (req) => {
    const docker = dockerFor(req);
    const scope = await hostScope(req);
    const refs = await visibleRefs(docker, scope);
    const { id } = idParam.parse(req.params);
    let info: Docker.NetworkInspectInfo;
    try {
      info = (await docker.getNetwork(id).inspect()) as Docker.NetworkInspectInfo;
    } catch {
      throw notFound('Network not found');
    }
    if (refs && !refs.networks.has(info.Id) && !inScope(scope, info.Labels)) throw notFound('Network not found');
    return info;
  });

  app.post('/api/networks', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const parsed = networkSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid network', parsed.error);
    const { name, driver, internal } = parsed.data;
    const n = await docker.createNetwork({ Name: name, Driver: driver ?? 'bridge', Internal: internal ?? false });
    await auditUser(req, u, { action: 'network.create', resource: 'network', resourceId: n.id ?? name });
    return n;
  });

  app.delete('/api/networks/:id', async (req) => {
    const docker = dockerFor(req);
    const u = requireGlobalManage(req);
    const { id } = idParam.parse(req.params);
    try {
      await docker.getNetwork(id).remove();
    } catch {
      throw notFound('Network not found');
    }
    await auditUser(req, u, { action: 'network.remove', resource: 'network', resourceId: id });
    return { ok: true };
  });
}
