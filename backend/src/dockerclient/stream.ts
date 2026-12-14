/** Helpers for Docker's raw log and stats streams. */
import { StringDecoder } from 'node:string_decoder';

export type StreamType = 1 | 2 | number; // 1 = stdout, 2 = stderr

/**
 * Splits Docker's multiplexed stream format (an 8-byte header per frame: stream type + payload size)
 * into complete lines. Empty lines are dropped and a trailing partial line is held back.
 */
export function demux(buffer: Buffer, onLine: (streamType: StreamType, line: string) => void): void {
  let offset = 0;
  let partial = '';
  while (offset + 8 <= buffer.length) {
    const streamType = buffer.readUInt8(offset);
    const size = buffer.readUInt32BE(offset + 4);
    offset += 8;
    const end = Math.min(offset + size, buffer.length);
    partial += buffer.subarray(offset, end).toString('utf8');
    offset = end;
    const pieces = partial.split(/\r?\n/);
    partial = pieces.pop() ?? '';
    for (const piece of pieces) if (piece) onLine(streamType, piece);
  }
}

/**
 * Reads a container's log stream line by line. Unlike `demux` it keeps what a chunk leaves unfinished (a frame, a
 * line, a multi-byte character) for the next one. Containers with a TTY log plain text, without frames.
 */
export function logReader(tty: boolean, onLine: (streamType: StreamType, line: string) => void) {
  let pending: Buffer = Buffer.alloc(0);
  const outputs = new Map<StreamType, { decoder: StringDecoder; rest: string }>();

  const feed = (type: StreamType, payload: Buffer) => {
    let out = outputs.get(type);
    if (!out) outputs.set(type, (out = { decoder: new StringDecoder('utf8'), rest: '' }));
    const parts = (out.rest + out.decoder.write(payload)).split(/\r?\n/);
    out.rest = parts.pop() ?? '';
    for (const part of parts) if (part) onLine(type, part);
  };

  return {
    push(chunk: Buffer) {
      if (tty) return feed(1, chunk);
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let offset = 0;
      while (offset + 8 <= pending.length) {
        const end = offset + 8 + pending.readUInt32BE(offset + 4);
        if (end > pending.length) break;
        feed(pending.readUInt8(offset), pending.subarray(offset + 8, end));
        offset = end;
      }
      pending = pending.subarray(offset);
    },
    /** The stream is over: a last line without a line break counts too. */
    end() {
      for (const [type, out] of outputs) {
        if (out.rest) onLine(type, out.rest);
        out.rest = '';
      }
    }
  };
}

interface CpuStats {
  cpu_usage?: { total_usage?: number };
  system_cpu_usage?: number;
  online_cpus?: number;
}

/** The subset of Docker's container stats payload that we read. */
export interface RawStats {
  read?: { MtimeNano?: number } | string;
  cpu_stats?: CpuStats;
  precpu_stats?: CpuStats;
  memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
  blkio_stats?: { io_service_bytes_recursive?: Array<{ op: string; value: number }> | null };
}

export interface NormalizedStats {
  time: number;
  /** 100 = one full core, so up to 100 × `cpuCores`. */
  cpuPct: number;
  /** How many cores the host has. */
  cpuCores: number;
  memUsage: number;
  memLimit: number;
  memPct: number;
  netIn: number;
  netOut: number;
  blkRead: number;
  blkWrite: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/**
 * Converts a raw stats sample into UI-friendly numbers. CPU % is computed from the delta to `last`
 * (0 when there is no previous sample).
 */
export function normalizeStats(raw: RawStats, last: RawStats | null, lastTime: number): NormalizedStats {
  const read = typeof raw.read === 'string' ? Date.parse(raw.read) : raw.read?.MtimeNano;
  const cpuPct = last?.cpu_stats ? cpuPercent(raw.cpu_stats, last.cpu_stats) : 0;
  const memUsage = memoryInUse(raw.memory_stats);
  const memLimit = raw.memory_stats?.limit ?? 0;
  const networks = Object.values(raw.networks ?? {});
  const blkio = raw.blkio_stats?.io_service_bytes_recursive ?? [];
  // cgroup v1 names the operations Read/Write, cgroup v2 read/write.
  const io = (op: string) => sum(blkio.filter((x) => x.op.toLowerCase() === op).map((x) => x.value));
  return {
    time: Number(read || lastTime),
    cpuPct: round2(cpuPct),
    cpuCores: raw.cpu_stats?.online_cpus ?? 1,
    memUsage,
    memLimit,
    memPct: memLimit > 0 ? round2((memUsage / memLimit) * 100) : 0,
    netIn: sum(networks.map((n) => n.rx_bytes ?? 0)),
    netOut: sum(networks.map((n) => n.tx_bytes ?? 0)),
    blkRead: io('read'),
    blkWrite: io('write')
  };
}

/**
 * Memory in use the way `docker stats` counts it: without the page cache the kernel can drop at any time
 * (`inactive_file` on cgroup v2, `total_inactive_file` on cgroup v1).
 */
function memoryInUse(mem: RawStats['memory_stats']): number {
  const usage = mem?.usage ?? 0;
  const cache = mem?.stats?.inactive_file ?? mem?.stats?.total_inactive_file ?? 0;
  return cache < usage ? usage - cache : usage;
}

function cpuPercent(now: CpuStats | undefined, prev: CpuStats): number {
  const cpuDelta = (now?.cpu_usage?.total_usage ?? 0) - (prev.cpu_usage?.total_usage ?? 0);
  const sysDelta = (now?.system_cpu_usage ?? 0) - (prev.system_cpu_usage ?? 0);
  if (sysDelta <= 0 || cpuDelta < 0) return 0;
  return (cpuDelta / sysDelta) * (now?.online_cpus ?? 1) * 100;
}
