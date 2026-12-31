import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Duplex, Readable } from 'node:stream';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { normalizeStats, type RawStats } from '../dockerclient/stream';
import { hub } from './hub';
import { trackSocket } from './sockets';
import { followLogs } from '../compose/logs';
import { auditUser } from '../audit';
import { containerFor } from '../auth/access';
import { badRequest } from '../lib/errors';

const containerQuery = z.object({ container: z.string().optional(), cmd: z.string().optional() });

export default async function wsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/ws/events', { websocket: true }, (socket, req) => {
    const user = req.authUser;
    if (!user) {
      socket.close(4001, 'unauthenticated');
      return;
    }
    trackSocket(req.authSessionId, socket, req.authUser?.id);
    const id = hub.add(socket, user, req.envId);
    socket.on('close', () => hub.remove(id));
    socket.send(JSON.stringify({ type: 'ready' }));
  });

  app.get('/api/ws/logs', { websocket: true }, (socket, req) => {
    trackSocket(req.authSessionId, socket, req.authUser?.id);
    void attachLogs(socket, req).catch((err: unknown) => closeWithError(socket, err));
  });

  app.get('/api/ws/stats', { websocket: true }, (socket, req) => {
    trackSocket(req.authSessionId, socket, req.authUser?.id);
    void attachStats(socket, req).catch((err: unknown) => closeWithError(socket, err));
  });

  app.get('/api/ws/terminal', { websocket: true }, (socket, req) => {
    trackSocket(req.authSessionId, socket, req.authUser?.id);
    void attachTerminal(socket, req).catch((err: unknown) => closeWithError(socket, err));
  });
}

function send(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
}

function closeWithError(socket: WebSocket, err: unknown): void {
  if (socket.readyState !== socket.OPEN) return;
  send(socket, { t: 'err', d: err instanceof Error ? err.message : 'stream closed' });
  socket.close();
}

function destroyOnClose(socket: WebSocket, stream: Readable | Duplex): void {
  socket.on('close', () => {
    try {
      stream.destroy();
    } catch {
      // already destroyed
    }
  });
}

function requireContainerId(req: FastifyRequest): string {
  const id = containerQuery.parse(req.query).container ?? '';
  if (!id) throw badRequest('container query parameter required');
  return id;
}

/** The container a stream is for. Stack members only reach those of the stacks they have a grant on. */
async function authorizeContainer(req: FastifyRequest, need: 'terminal' | null = null) {
  return containerFor(req, requireContainerId(req), need);
}

async function attachLogs(socket: WebSocket, req: FastifyRequest): Promise<void> {
  const { id, docker } = await authorizeContainer(req).then((c) => ({ id: c.info.Id, docker: c.driver.docker() }));
  const find = async () => {
    const { Name, State } = await docker.getContainer(id).inspect();
    return [{ id, name: Name.replace(/^\//, ''), running: State.Running || State.Restarting }];
  };
  await find(); // an unknown container is an error, not an empty log
  if (socket.readyState !== socket.OPEN) return;
  const stop = followLogs(docker, find, 500, (_name, s, d) => send(socket, { t: 'o', s, d }));
  socket.on('close', stop);
}

async function attachStats(socket: WebSocket, req: FastifyRequest): Promise<void> {
  const { driver, info } = await authorizeContainer(req);
  const stream = (await driver.docker().getContainer(info.Id).stats({ stream: true })) as Readable;
  let last: RawStats | null = null;
  let lastTime = 0;
  stream.on('data', (buf: Buffer) => {
    try {
      const raw = JSON.parse(buf.toString()) as RawStats;
      // Stamped with this server's clock, like the stats history the page combines it with: a remote host's
      // clock can be off.
      const norm = { ...normalizeStats(raw, last, lastTime), time: Date.now() };
      last = raw;
      lastTime = norm.time;
      send(socket, { t: 'stats', d: norm });
    } catch {
      // ignore partial or malformed frames
    }
  });
  stream.on('error', () => {});
  destroyOnClose(socket, stream);
}

type TerminalMessage = { t: 'd'; d: string } | { t: 'r'; h: number; w: number };

/**
 * Starts the best shell the container has: its $SHELL if set, else bash, else sh. Run by /bin/sh -c.
 * (`exec $SHELL || exec /bin/sh` did not work: with SHELL unset, as in most images, a bare `exec` succeeds
 * without doing anything and the session ended at once.)
 */
export const DEFAULT_SHELL_CMD =
  'if [ -n "$SHELL" ] && [ -x "$SHELL" ]; then exec "$SHELL"; fi; ' +
  'if command -v bash >/dev/null 2>&1; then exec bash; fi; exec sh';

/** Docker's answer when the exec's program does not exist, here /bin/sh: images built FROM scratch or distroless. */
const NO_SHELL_RE = /OCI runtime exec failed.*(no such file|not found)/;
const NO_SHELL_MESSAGE =
  'This container has no shell (/bin/sh not found). Images built FROM scratch or "distroless" contain none.';

async function attachTerminal(socket: WebSocket, req: FastifyRequest): Promise<void> {
  const cmd = containerQuery.parse(req.query).cmd || DEFAULT_SHELL_CMD;
  // The browser sends its terminal size (and maybe keystrokes) right away: keep them until the shell runs.
  const early: TerminalMessage[] = [];
  let handle: ((msg: TerminalMessage) => void) | null = null;
  socket.on('message', (raw) => {
    let msg: TerminalMessage;
    try {
      msg = JSON.parse(raw.toString()) as TerminalMessage;
    } catch {
      return;
    }
    if (handle) handle(msg);
    else if (early.length < 1000) early.push(msg);
  });
  const { user, driver, info, name } = await authorizeContainer(req, 'terminal');
  const id = info.Id;
  const openedAt = Date.now();
  const detail = { id: id.slice(0, 12), cmd };
  await auditUser(req, user, { action: 'container.terminal.open', resource: 'container', resourceId: name, detail });
  socket.on('close', () => {
    void auditUser(req, user, {
      action: 'container.terminal.close',
      resource: 'container',
      resourceId: name,
      detail: { ...detail, durationMs: Date.now() - openedAt }
    });
  });
  const exec = await driver
    .docker()
    .getContainer(id)
    .exec({
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: ['/bin/sh', '-c', cmd]
    });
  // Tty here as well, or Docker frames the output (an 8-byte header per chunk) as for a non-TTY exec.
  const stream = await exec.start({ hijack: true, stdin: true, Tty: true });

  let ended = false;
  const endStream = () => {
    if (ended) return;
    ended = true;
    send(socket, { t: 'c' });
    stream.destroy();
  };
  stream.on('data', (d: Buffer) => {
    const text = d.toString('utf8');
    if (NO_SHELL_RE.test(text)) send(socket, { t: 'err', d: NO_SHELL_MESSAGE });
    else send(socket, { t: 'o', d: text });
  });
  stream.on('end', endStream);
  stream.on('close', endStream);
  stream.on('error', endStream);

  handle = (msg) => {
    try {
      if (msg.t === 'd') stream.write(msg.d);
      else if (msg.t === 'r') void exec.resize({ h: Number(msg.h), w: Number(msg.w) }).catch(() => {});
    } catch {
      // stream already closed
    }
  };
  early.splice(0).forEach(handle);
  destroyOnClose(socket, stream);
}
