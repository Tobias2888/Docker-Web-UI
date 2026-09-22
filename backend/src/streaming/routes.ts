import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { docker } from '../dockerclient/client';
import { hub } from './hub';
import { requireUser, requireGlobalRead, requireAdmin } from '../auth/guard';
import { forbidden, badRequest, unauthorized } from '../lib/errors';
import { levelForUser } from '../db/repos/stacks';

export default async function wsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/ws/events', { websocket: true }, (socket, req) => {
    const user = (req as any).authUser;
    if (!user) {
      socket.close(4001, 'unauthenticated');
      return;
    }
    const id = hub.add(socket, user);
    socket.on('close', () => hub.remove(id));
    socket.send(JSON.stringify({ type: 'ready' }));
  });

  app.get('/api/ws/logs', { websocket: true }, (socket, req) => {
    void attachContainerStream(socket, req, 'logs').catch((err) => closeSock(socket, err));
  });

  app.get('/api/ws/stats', { websocket: true }, (socket, req) => {
    void attachContainerStream(socket, req, 'stats').catch((err) => closeSock(socket, err));
  });

  app.get('/api/ws/terminal', { websocket: true }, (socket, req) => {
    void attachTerminal(socket, req).catch((err) => closeSock(socket, err));
  });
}

function closeSock(socket: WebSocket, err: any) {
  if ((socket as any).readyState === 1) {
    socket.send(JSON.stringify({ t: 'err', d: String(err?.message ?? 'stream closed') }));
    socket.close();
  }
}

async function authorizeContainer(req: any): Promise<void> {
  const user = (req as any).authUser;
  if (!user) throw unauthorized();
  const id = String((req.query as any).container ?? '');
  if (!id) throw badRequest('container query parameter required');
  if (user.role !== 'stack_member') return;
  // container must belong to a granted stack
  try {
    const insp: any = await docker.getContainer(id).inspect();
    const project = insp?.Config?.Labels?.['com.docker.compose.project'];
    if (!project) throw forbidden('container does not belong to a stack you can access');
    const { findStackByName } = await import('../db/repos/stacks');
    const stack = await findStackByName(project);
    if (!stack) throw forbidden();
    const lvl = await levelForUser(stack.id, user.id);
    if (!lvl) throw forbidden();
  } catch (err: any) {
    if (err && err.status) throw err;
    throw forbidden();
  }
}

async function attachContainerStream(socket: WebSocket, req: any, kind: 'logs' | 'stats') {
  await authorizeContainer(req);
  if (kind === 'logs') requireGlobalRead(req);
  const id = String((req.query as any).container);
  const container = docker.getContainer(id);
  if (kind === 'logs') {
    const stream = await container.logs({ stdout: true, stderr: true, timestamps: true, follow: true, tail: 200 });
    const onData = (buf: Buffer) => demux(buf, (streamType, line) => {
      if ((socket as any).readyState === 1) socket.send(JSON.stringify({ t: 'o', s: streamType === 2 ? 'stderr' : 'stdout', d: line }));
    });
    stream.on('data', onData);
    stream.on('error', () => {});
    socket.on('close', () => {
      try {
        (stream as any).destroy?.();
      } catch {}
    });
  } else {
    const stream = await container.stats({ stream: true });
    let last: any = null;
    let lastTime = 0;
    stream.on('data', (buf: Buffer) => {
      try {
        const raw = JSON.parse(buf.toString());
        const norm = normalizeStats(raw, last, lastTime);
        last = raw;
        lastTime = norm.time;
        if ((socket as any).readyState === 1) socket.send(JSON.stringify({ t: 'stats', d: norm }));
      } catch {}
    });
    stream.on('error', () => {});
    socket.on('close', () => {
      try {
        (stream as any).destroy?.();
      } catch {}
    });
  }
}

export function demux(buffer: Buffer, onLine: (streamType: number, line: string) => void) {
  let offset = 0;
  let partial = '';
  while (offset + 8 <= buffer.length) {
    const streamType = buffer.readUInt8(offset);
    const size = buffer.readUInt32BE(offset + 4);
    offset += 8;
    let end = offset + size;
    if (end > buffer.length) end = buffer.length;
    partial += buffer.subarray(offset, end).toString('utf8');
    offset = end;
    const pieces = partial.split(/\r?\n/);
    partial = pieces.pop() ?? '';
    for (const piece of pieces) if (piece.length) onLine(streamType, piece);
  }
}

export function normalizeStats(raw: any, last: any, lastTime: number) {
  const now = raw.read?.MtimeNano || lastTime;
  const cpuDelta = last ? raw.cpu_stats?.cpu_usage?.total_usage - last.cpu_stats?.cpu_usage?.total_usage : 0;
  const sysDelta = last ? (raw.cpu_stats?.system_cpu_usage ?? 0) - (last.cpu_stats?.system_cpu_usage ?? 0) : 0;
  const cpuPct = last && sysDelta > 0 ? (cpuDelta / sysDelta) * (raw.cpu_stats?.online_cpus ?? 1) * 100 : 0;
  const memUsage = raw.memory_stats?.usage ?? 0;
  const memLimit = raw.memory_stats?.limit ?? 0;
  const netIn = raw.networks ? Object.values(raw.networks).reduce((a: number, n: any) => a + (n.rx_bytes ?? 0), 0) : 0;
  const netOut = raw.networks ? Object.values(raw.networks).reduce((a: number, n: any) => a + (n.tx_bytes ?? 0), 0) : 0;
  const blkRead = raw.blkio_stats?.io_service_bytes_recursive?.filter((x: any) => x.op === 'Read').reduce((a: number, x: any) => a + x.value, 0) ?? 0;
  const blkWrite = raw.blkio_stats?.io_service_bytes_recursive?.filter((x: any) => x.op === 'Write').reduce((a: number, x: any) => a + x.value, 0) ?? 0;
  return {
    time: Number(now),
    cpuPct: Math.round(cpuPct * 100) / 100,
    memUsage,
    memLimit,
    memPct: memLimit > 0 ? (memUsage / memLimit) * 100 : 0,
    netIn,
    netOut,
    blkRead,
    blkWrite
  };
}

async function attachTerminal(socket: WebSocket, req: any) {
  const user = (req as any).authUser;
  if (!user) throw unauthorized();
  requireAdmin(req);
  const id = String((req.query as any).container ?? '');
  if (!id) throw badRequest('container query parameter required');
  const container = docker.getContainer(id);
  const cmd = String((req.query as any).cmd ?? '') || userShell();
  const exec = await new Promise<any>((resolve, reject) => {
    container.exec(
      { AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Cmd: ['/bin/sh', '-c', cmd] },
      (err: any, e: any) => (err ? reject(err) : resolve(e))
    );
  });
  const stream = await new Promise<any>((resolve, reject) => {
    exec.start({ hijack: true, stdin: true }, (err: any, s: any) => (err ? reject(err) : resolve(s)));
  });
  let ended = false;
  const endStream = () => {
    if (ended) return;
    ended = true;
    if ((socket as any).readyState === 1) socket.send(JSON.stringify({ t: 'c' }));
    try {
      (stream as any).destroy?.();
    } catch {}
  };
  stream.on('data', (d: Buffer) => {
    if ((socket as any).readyState === 1) socket.send(JSON.stringify({ t: 'o', d: d.toString('utf8') }));
  });
  stream.on('end', endStream);
  stream.on('close', endStream);
  stream.on('error', endStream);
  socket.on('message', (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.t === 'd') {
      try {
        stream.write(msg.d);
      } catch {}
    } else if (msg.t === 'r') {
      try {
        exec.resize({ h: Number(msg.h), w: Number(msg.w) }, () => {});
      } catch {}
    }
  });
  socket.on('close', () => {
    try {
      (stream as any).destroy?.();
    } catch {}
  });
  setTimeout(() => stream.write('clear\r\n'), 50);
}

function userShell(): string {
  return 'exec $SHELL || exec /bin/sh';
}