import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { demux } from '../dockerclient/stream';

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

/** Streams the logs of every container in a compose project as server-sent events. */
export async function streamProjectLogs(
  req: FastifyRequest,
  reply: FastifyReply,
  docker: Docker,
  project: string,
  opts: LogOptions
): Promise<void> {
  reply.raw.writeHead(200, SSE_HEADERS);
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
  });
  const targets = opts.service
    ? containers.filter((c) => c.Labels?.['com.docker.compose.service'] === opts.service)
    : containers;
  if (targets.length === 0) {
    reply.raw.end();
    return;
  }

  const streams: Readable[] = [];
  const cleanup = () => {
    streams.forEach(tryDestroy);
    reply.raw.end();
  };
  const onStreamEnd = () => {
    if (!opts.follow) setTimeout(cleanup, 300);
  };

  for (const c of targets) {
    const container = docker.getContainer(c.Id);
    const displayName = c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
    try {
      // dockerode's overloads return a Buffer when follow=false and a stream when follow=true.
      const logs = (await container.logs({
        stdout: true,
        stderr: true,
        timestamps: true,
        tail: opts.tail,
        follow: opts.follow as true
      })) as Readable | Buffer;
      if (Buffer.isBuffer(logs)) {
        emitDemuxed(logs, displayName, reply);
        continue;
      }
      streams.push(logs);
      logs.on('data', (buf: Buffer) => emitDemuxed(buf, displayName, reply));
      logs.on('end', onStreamEnd);
      logs.on('error', () => {});
    } catch {
      // skip containers whose logs cannot be read
    }
  }
  req.raw.on('close', cleanup);
  reply.raw.on('close', cleanup);
}

function tryDestroy(s: Readable): void {
  try {
    s.destroy();
  } catch {
    // already destroyed
  }
}

function emitDemuxed(buffer: Buffer, containerName: string, reply: FastifyReply): void {
  const lines: string[] = [];
  demux(buffer, (streamType, line) => {
    lines.push(
      JSON.stringify({ name: containerName, stream: streamType === 2 ? 'stderr' : 'stdout', line, ts: Date.now() })
    );
  });
  if (lines.length) {
    reply.raw.write(`data: ${lines.join('\ndata: ')}\n\n`);
  }
}
