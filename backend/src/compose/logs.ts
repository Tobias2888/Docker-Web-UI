import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { logReader } from '../dockerclient/stream';

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no'
} as const;

export interface LogOptions {
  follow: boolean;
  service: string | null;
  tail: number;
}

/** Parses `?follow=&service=&tail=` from an untrusted query object, clamping tail to 10..2000. */
export function parseLogQuery(query: unknown, defaultTail: number): LogOptions {
  const q = (query ?? {}) as Record<string, unknown>;
  return {
    follow: q.follow === '1' || q.follow === 'true',
    service: typeof q.service === 'string' && q.service ? q.service : null,
    tail: Math.min(Math.max(Number(q.tail) || defaultTail, 10), 2000)
  };
}

export interface LogTarget {
  id: string;
  name: string;
  running: boolean;
}

type OnLogLine = (container: string, stream: 'stdout' | 'stderr', line: string) => void;

const WATCH_MS = 3000;

/** Docker starts every line with a timestamp of fixed width, so they sort and compare as text. */
const TIMESTAMP_RE = /^\d{4}-\d\d-\d\dT\S+/;

async function readerFor(docker: Docker, target: LogTarget, onLine: OnLogLine) {
  const info = await docker.getContainer(target.id).inspect();
  return logReader(info.Config?.Tty ?? false, (type, line) =>
    onLine(target.name, type === 2 ? 'stderr' : 'stdout', line)
  );
}

/**
 * Follows the logs of the containers `find` returns until the returned function is called. Docker ends a log
 * stream when its container stops, so `find` is asked again every few seconds: restarted containers go on where
 * they left off, and new ones (after a redeploy) join in.
 */
export function followLogs(
  docker: Docker,
  find: () => Promise<LogTarget[]>,
  tail: number,
  onLine: OnLogLine
): () => void {
  /** Containers being followed; null while their stream is still opening. */
  const open = new Map<string, Readable | null>();
  /** The newest timestamp read from each container that was followed before ('' if it logged nothing). */
  const seen = new Map<string, string>();
  let stopped = false;

  const attach = async (target: LogTarget) => {
    const { id } = target;
    const last = seen.get(id) ?? '';
    open.set(id, null);
    try {
      const reader = await readerFor(docker, target, (name, stream, line) => {
        const time = TIMESTAMP_RE.exec(line)?.[0] ?? '';
        // `since` only knows whole seconds: skip what was sent before the stream ended.
        if (stopped || (last && time && time <= last)) return;
        if (time > (seen.get(id) ?? '')) seen.set(id, time);
        onLine(name, stream, line);
      });
      const stream = (await docker.getContainer(id).logs({
        stdout: true,
        stderr: true,
        timestamps: true,
        follow: true,
        ...(last ? { since: Math.floor(Date.parse(last) / 1000) } : { tail })
      })) as Readable;
      if (stopped) return tryDestroy(stream);
      open.set(id, stream);
      if (!seen.has(id)) seen.set(id, '');
      const ended = () => {
        if (open.get(id) !== stream) return;
        open.delete(id);
        reader.end();
      };
      stream.on('data', (buf: Buffer) => reader.push(buf));
      stream.on('end', ended);
      stream.on('close', ended);
      stream.on('error', ended);
    } catch {
      open.delete(id); // logs cannot be read (right now): tried again with the next look
    }
  };

  const watch = async () => {
    const targets = await find().catch((): LogTarget[] => []);
    if (stopped) return;
    for (const t of targets) {
      // A stopped container is read once, for what it logged before.
      if (!open.has(t.id) && (t.running || !seen.has(t.id))) void attach(t);
    }
    timer = setTimeout(() => void watch(), WATCH_MS);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  void watch();

  return () => {
    stopped = true;
    clearTimeout(timer);
    open.forEach((s) => s && tryDestroy(s));
    open.clear();
  };
}

/** Streams the logs of every container in a compose project as server-sent events, one per line. */
export async function streamProjectLogs(
  req: FastifyRequest,
  reply: FastifyReply,
  docker: Docker,
  project: string,
  opts: LogOptions
): Promise<void> {
  const find = async (): Promise<LogTarget[]> => {
    const containers = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
    });
    return containers
      .filter((c) => !opts.service || c.Labels?.['com.docker.compose.service'] === opts.service)
      .map((c) => ({
        id: c.Id,
        name: c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12),
        running: c.State === 'running' || c.State === 'restarting'
      }));
  };
  const send: OnLogLine = (name, stream, line) =>
    reply.raw.write(`data: ${JSON.stringify({ name, stream, line, ts: Date.now() })}\n\n`);

  reply.raw.writeHead(200, SSE_HEADERS);
  if (opts.follow) {
    // Sent at once, so the browser knows it is connected even if nothing is logged for a while.
    reply.raw.write(': connected\n\n');
    const stop = followLogs(docker, find, opts.tail, send);
    req.raw.on('close', stop);
    reply.raw.on('close', stop);
    return;
  }
  for (const target of await find().catch((): LogTarget[] => [])) {
    try {
      const reader = await readerFor(docker, target, send);
      reader.push(
        await docker
          .getContainer(target.id)
          .logs({ stdout: true, stderr: true, timestamps: true, tail: opts.tail, follow: false })
      );
      reader.end();
    } catch {
      // skip containers whose logs cannot be read
    }
  }
  reply.raw.end();
}

function tryDestroy(s: Readable): void {
  try {
    s.destroy();
  } catch {
    // already destroyed
  }
}
