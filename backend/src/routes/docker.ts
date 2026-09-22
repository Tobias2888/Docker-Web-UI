import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { docker, registryAuthFor } from '../dockerclient/client';
import { requireGlobalManage, requireGlobalRead } from '../auth/guard';
import { badRequest, notFound, unprocessable } from '../lib/errors';
import { audit } from '../audit';

const createContainerSchema = z.object({
  name: z.string().min(1).max(63).optional(),
  image: z.string().min(1),
  cmd: z.array(z.string()).optional(),
  entrypoint: z.array(z.string()).optional(),
  env: z.object({ key: z.string(), value: z.string() }).array().optional(),
  ports: z.object({ host: z.number().int().min(0).max(65535), container: z.number().int().min(1).max(65535), protocol: z.enum(['tcp', 'udp']).optional() }).array().optional(),
  volumes: z.object({ source: z.string().optional(), container: z.string().min(1), ro: z.boolean().optional() }).array().optional(),
  restart: z.enum(['no', 'always', 'unless-stopped', 'on-failure']).optional(),
  network: z.string().optional(),
  tty: z.boolean().optional(),
  labels: z.record(z.string()).optional(),
  privileged: z.boolean().optional()
});

const tagSchema = z.object({ repo: z.string().min(1), tag: z.string().min(1) });
const networkSchema = z.object({ name: z.string().min(1), driver: z.string().optional(), internal: z.boolean().optional() });
const volumeSchema = z.object({ name: z.string().min(1).optional(), driver: z.string().optional() });

// Module-level caches
let usageCache: { data: any; timestamp: number } | null = null;
const USAGE_CACHE_TTL = 3000;

let statsCache: { data: Record<string, any>; timestamp: number } | null = null;
const STATS_CACHE_TTL = 2000;

function normalizeContainerStats(raw: any) {
  const cpuDelta = raw.cpu_stats?.cpu_usage?.total_usage ?? 0;
  const sysDelta = raw.cpu_stats?.system_cpu_usage ?? 0;
  const cpuPct = sysDelta > 0 ? (cpuDelta / sysDelta) * (raw.cpu_stats?.online_cpus ?? 1) * 100 : 0;
  const memUsage = raw.memory_stats?.usage ?? 0;
  const memLimit = raw.memory_stats?.limit ?? 0;
  const netIn = raw.networks ? Object.values(raw.networks).reduce((a: number, n: any) => a + (n.rx_bytes ?? 0), 0) : 0;
  const netOut = raw.networks ? Object.values(raw.networks).reduce((a: number, n: any) => a + (n.tx_bytes ?? 0), 0) : 0;
  const blkRead = raw.blkio_stats?.io_service_bytes_recursive?.filter((x: any) => x.op === 'Read').reduce((a: number, x: any) => a + x.value, 0) ?? 0;
  const blkWrite = raw.blkio_stats?.io_service_bytes_recursive?.filter((x: any) => x.op === 'Write').reduce((a: number, x: any) => a + x.value, 0) ?? 0;
  return {
    cpuPct: Math.round(cpuPct * 100) / 100,
    memUsage,
    memLimit,
    memPct: memLimit > 0 ? Math.round((memUsage / memLimit) * 100 * 100) / 100 : 0,
    netIn,
    netOut,
    blkRead,
    blkWrite
  };
}

export default async function dockerRoutes(app: FastifyInstance): Promise<void> {
  // ---- status / overview ----
  app.get('/api/status', async (req) => {
    const u = requireGlobalRead(req);
    void u;
    const [info, containers, images] = await Promise.all([docker.info(), docker.listContainers({ all: true }), docker.listImages()]);
    const counts = {
      running: containers.filter((c) => c.State === 'running').length,
      exited: containers.filter((c) => c.State === 'exited').length,
      paused: containers.filter((c) => c.State === 'paused').length,
      restarting: containers.filter((c) => c.State === 'restarting').length,
      total: containers.length,
      images: images.length
    };
    return { info: { version: info.ServerVersion, os: info.OperatingSystem, arch: info.Architecture, name: info.Name, nCPU: info.NCPU, memTotal: info.MemTotal }, counts };
  });

app.get('/api/system/usage', async (req) => {
    requireGlobalRead(req);
    const now = Date.now();
    if (usageCache && now - usageCache.timestamp < USAGE_CACHE_TTL) {
      return usageCache.data;
    }
    const [df, info] = await Promise.all([docker.df(), docker.info()]);
    const data = {
      ...df,
      info: {
        nCPU: info.NCPU,
        memTotal: info.MemTotal,
        name: info.Name,
        os: info.OperatingSystem,
        arch: info.Architecture,
        version: info.ServerVersion
      }
    };
    usageCache = { data, timestamp: now };
    return data;
  });

  // ---- containers ----
  app.get('/api/containers', async (req) => {
    requireGlobalRead(req);
    return docker.listContainers({ all: true });
  });

  app.get('/api/containers/stats', async (req) => {
    requireGlobalRead(req);
    const now = Date.now();
    if (statsCache && now - statsCache.timestamp < STATS_CACHE_TTL) {
      return statsCache.data;
    }
    const containers = await docker.listContainers({ all: true });
    const runningContainers = containers.filter((c) => c.State === 'running');
    const stats = await Promise.all(
      runningContainers.map(async (c) => {
        try {
          const container = docker.getContainer(c.Id);
          const stream = await container.stats({ stream: false });
          return [c.Id, normalizeContainerStats(stream as any)] as const;
        } catch {
          return [c.Id, null] as const;
        }
      })
    );
    const statsObj = Object.fromEntries(stats);
    statsCache = { data: statsObj, timestamp: now };
    return statsObj;
  });

  app.get('/api/containers/:id', async (req) => {
    requireGlobalRead(req);
    const c = docker.getContainer(String((req.params as any).id));
    try {
      return await c.inspect();
    } catch {
      throw notFound('Container not found');
    }
  });

  app.post('/api/containers', async (req) => {
    const u = requireGlobalManage(req);
    const parsed = createContainerSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid container config');
    const body = parsed.data;
    const env = body.env?.map((e) => `${e.key}=${e.value}`) ?? [];
    const ports = (body.ports ?? []).map((p) => ({ ExposedPorts: { [`${p.container}/${p.protocol ?? 'tcp'}`]: {} }, PortBindings: { [`${p.container}/${p.protocol ?? 'tcp'}`]: [{ HostPort: String(p.host) }] } }));
    const portConfig = ports.reduce((acc, p) => {
      Object.assign(acc.ExposedPorts, p.ExposedPorts);
      Object.assign(acc.PortBindings, p.PortBindings);
      return acc;
    }, { ExposedPorts: {}, PortBindings: {} } as any);
    const volumes = (body.volumes ?? []).map((v) => ({ source: v.source, target: v.container, ro: v.ro }));
    const Bind = volumes.filter((v) => v.source).map((v) => `${v.source}:${v.target}${v.ro ? ':ro' : ''}`);
    const Volumes = volumes.filter((v) => !v.source).reduce((acc, v) => { acc[v.target] = {}; return acc; }, {} as any);
    const create: any = {
      name: body.name,
      Image: body.image,
      Cmd: body.cmd,
      Entrypoint: body.entrypoint,
      Env: env,
      Tty: body.tty,
      ExposedPorts: portConfig.ExposedPorts,
      HostConfig: {
        PortBindings: portConfig.PortBindings,
        Binds: Bind,
        RestartPolicy: { Name: body.restart ?? 'no' },
        Privileged: body.privileged ?? false
      },
      Labels: body.labels
    };
    if (body.network) create.NetworkMode = body.network;
    if (Object.keys(Volumes).length) create.Volumes = Volumes;
    const auth = await registryAuthFor(body.image);
    const opts: any = {};
    if (auth) opts.authconfig = auth;
    try {
      let container;
      try {
        container = await docker.createContainer(create);
      } catch (err: any) {
        if (err && err.statusCode === 404 && body.image) {
          await pullImageWithAuth(body.image, auth, req);
          container = await docker.createContainer(create);
        } else {
          throw err;
        }
      }
      await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'container.create', resource: body.name ?? container.id, ip: req.ip });
      return { id: container.id, warned: false };
    } catch (err: any) {
      if (err && err.statusCode === 404) throw badRequest('Image not found locally and could not be pulled');
      if (err && (err.reason || err.message) && /auth|unauthorized|denied/i.test(err.reason || err.message || '')) throw badRequest('Registry authentication failed for this image');
      throw unprocessable(String(err?.message ?? err));
    }
  });

  async function pullImageWithAuth(image: string, auth: any, req: any) {
    const ux: any = req;

    return new Promise<void>((resolve, reject) => {
      const stream: any = docker.pull(image, auth ? { authconfig: { key: '', ...auth } } : {}, (err: any, s: any) => {
        if (err) return reject(err);
        let data = '';
        s.on('data', (d: Buffer) => (data += d.toString()));
        s.on('end', () => {
          try {
            const last = JSON.parse(data.split('\n').filter(Boolean).pop() ?? '{}');
            if (last.error) return reject(new Error(last.error));
            resolve();
          } catch {
            resolve();
          }
        });
        s.on('error', reject);
      });
      void stream;
      void ux;
    });
  }

  const actionById = z.object({ id: z.string().min(1) });
  for (const action of ['start', 'stop', 'restart', 'pause', 'unpause', 'kill']) {
    app.post(`/api/containers/:id/${action}`, async (req) => {
      const u = requireGlobalManage(req);
      const { id } = actionById.parse(req.params);
      const c = docker.getContainer(id);
      try {
        await (c as any)[action]();
      } catch (err: any) {
        if (err?.statusCode === 304) return { ok: true, already: true };
        throw badRequest(String(err?.reason ?? err?.message ?? 'operation failed'));
      }
      await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: `container.${action}`, resource: id, ip: req.ip });
      return { ok: true };
    });
  }

  app.delete('/api/containers/:id', async (req) => {
    const u = requireGlobalManage(req);
    const { id } = actionById.parse(req.params);
    const c = docker.getContainer(id);
    try {
      await c.remove({ force: true });
    } catch {
      throw notFound('Container not found');
    }
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'container.remove', resource: id, ip: req.ip });
    return { ok: true };
  });

  // ---- images ----
  app.get('/api/images', async (req) => {
    requireGlobalRead(req);
    return docker.listImages({ all: false });
  });

  app.get('/api/images/:id', async (req) => {
    requireGlobalRead(req);
    try {
      return await docker.getImage(String((req.params as any).id)).inspect();
    } catch {
      throw notFound('Image not found');
    }
  });

  app.delete('/api/images/:id', async (req) => {
    const u = requireGlobalManage(req);
    const id = String((req.params as any).id);
    try {
      await docker.getImage(id).remove({ force: true });
    } catch {
      throw notFound('Image not found');
    }
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'image.remove', resource: id, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/images/:id/tag', async (req) => {
    const u = requireGlobalManage(req);
    const id = String((req.params as any).id);
    const parsed = tagSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid tag');
    try {
      await docker.getImage(id).tag({ repo: parsed.data.repo, tag: parsed.data.tag });
    } catch {
      throw notFound('Image not found');
    }
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'image.tag', resource: `${parsed.data.repo}:${parsed.data.tag}`, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/images/prune', async (req) => {
    const u = requireGlobalManage(req);
    const res = await docker.pruneImages({});
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'image.prune', ip: req.ip });
    return res;
  });

  // ---- volumes ----
  app.get('/api/volumes', async (req) => {
    requireGlobalRead(req);
    const [v, df] = await Promise.all([docker.listVolumes(), docker.df()]);
    const volumes = v.Volumes ?? [];
    const volumeInfo = new Map<string, { size: number; refCount: number }>();
    for (const vs of df.Volumes ?? []) {
      volumeInfo.set(vs.Name, {
        size: vs.UsageData?.Size ?? 0,
        refCount: vs.UsageData?.RefCount ?? 0
      });
    }
    return volumes.map((vol) => ({
      ...vol,
      size: volumeInfo.get(vol.Name)?.size ?? 0,
      refCount: volumeInfo.get(vol.Name)?.refCount ?? 0
    }));
  });

  app.get('/api/volumes/:name', async (req) => {
    requireGlobalRead(req);
    try {
      return await docker.getVolume(String((req.params as any).name)).inspect();
    } catch {
      throw notFound('Volume not found');
    }
  });

  app.post('/api/volumes', async (req) => {
    const u = requireGlobalManage(req);
    const parsed = volumeSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid volume');
    const v = await docker.createVolume({ Name: parsed.data.name, Driver: parsed.data.driver ?? 'local' });
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'volume.create', resource: v.Name, ip: req.ip });
    return v;
  });

  app.delete('/api/volumes/:name', async (req) => {
    const u = requireGlobalManage(req);
    const name = String((req.params as any).name);
    try {
      await docker.getVolume(name).remove({ force: true });
    } catch {
      throw notFound('Volume not found');
    }
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'volume.remove', resource: name, ip: req.ip });
    return { ok: true };
  });

  // ---- networks ----
  app.get('/api/networks', async (req) => {
    requireGlobalRead(req);
    return docker.listNetworks();
  });

  app.get('/api/networks/:id', async (req) => {
    requireGlobalRead(req);
    try {
      return await docker.getNetwork(String((req.params as any).id)).inspect();
    } catch {
      throw notFound('Network not found');
    }
  });

  app.post('/api/networks', async (req) => {
    const u = requireGlobalManage(req);
    const parsed = networkSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid network');
    const n = await docker.createNetwork({ Name: parsed.data.name, Driver: parsed.data.driver ?? 'bridge', Internal: parsed.data.internal ?? false });
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'network.create', resource: n.id ?? parsed.data.name, ip: req.ip });
    return n;
  });

  app.delete('/api/networks/:id', async (req) => {
    const u = requireGlobalManage(req);
    const id = String((req.params as any).id);
    try {
      await docker.getNetwork(id).remove();
    } catch {
      throw notFound('Network not found');
    }
    await audit({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'network.remove', resource: id, ip: req.ip });
    return { ok: true };
  });

  // streaming pull via request.foo
  app.get('/api/images/pull', async (req, reply) => {
    requireGlobalManage(req);
    const ref = String((req.query as any).ref ?? '');
    if (!ref) throw badRequest('ref query parameter required');
    const auth = await registryAuthFor(ref);
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const stream = await docker.pull(ref, auth ? { authconfig: auth } : ({} as any));
    stream.on('data', (chunk) => {
      for (const line of (chunk as Buffer).toString().trim().split('\n')) {
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          msg = { status: line };
        }
        const status = msg.status ?? msg.errorDetail?.message ?? '';
        if (msg.id) reply.raw.write(`event: progress\ndata: ${JSON.stringify({ id: msg.id, status: String(status) })}\n\n`);
        else reply.raw.write(`data: ${JSON.stringify({ id: '', status: String(status) })}\n\n`);
      }
    });
    stream.on('end', () => reply.raw.end());
    stream.on('error', () => reply.raw.end());
    req.raw.on('close', () => {
      try {
        (stream as any).destroy?.();
      } catch {}
    });
  });
}