/**
 * Keeps container usage beyond the two minutes held in memory: the readings of each minute are summed up here and
 * written to the database as one row per container, which an hourly job condenses and clears out.
 */
import { config } from '../config';
import { insertMinutes, pruneUsage, rollUpHours, type UsageMinute } from '../db/repos/usage';
import type { NormalizedStats } from './stream';

const MINUTE_MS = 60_000;
const WRITE_EVERY_MS = 5000;
const MAINTAIN_EVERY_MS = 60 * MINUTE_MS;
/** Readings further apart say nothing about the throughput of a given minute. */
const MAX_GAP_MS = 60_000;

export interface RecordedContainer {
  id: string;
  name: string;
  project: string;
}

interface Totals extends RecordedContainer {
  samples: number;
  cpu: number;
  cpuMax: number;
  mem: number;
  memMax: number;
  /** Bytes moved, and the seconds over which that was measured. */
  secs: number;
  netIn: number;
  netOut: number;
  netMax: number;
  blkRead: number;
  blkWrite: number;
  blkMax: number;
}

interface Host {
  minute: number;
  containers: Map<string, Totals>;
  /** The previous reading by container id, to work out throughput from. */
  previous: Map<string, { time: number; stats: NormalizedStats }>;
}

const hosts = new Map<number, Host>();
let finished: UsageMinute[] = [];

const key = (c: RecordedContainer) => `${c.project}\n${c.name}`;

function finishMinute(envId: number, host: Host): void {
  for (const t of host.containers.values()) {
    const perSec = (bytes: number) => (t.secs > 0 ? bytes / t.secs : 0);
    finished.push({
      environmentId: envId,
      project: t.project,
      name: t.name,
      time: host.minute,
      samples: t.samples,
      cpuAvg: t.cpu / t.samples,
      cpuMax: t.cpuMax,
      memAvg: t.mem / t.samples,
      memMax: t.memMax,
      netIn: perSec(t.netIn),
      netOut: perSec(t.netOut),
      netMax: t.netMax,
      blkRead: perSec(t.blkRead),
      blkWrite: perSec(t.blkWrite),
      blkMax: t.blkMax
    });
  }
  host.containers = new Map();
}

/** Adds a reading of a host's running containers to the minute under way. */
export function recordUsage(
  envId: number,
  time: number,
  containers: RecordedContainer[],
  stats: Record<string, NormalizedStats | null>
): void {
  if (config.usageRetentionDays <= 0) return;
  const minute = Math.floor(time / MINUTE_MS) * MINUTE_MS;
  let host = hosts.get(envId);
  if (!host) {
    host = { minute, containers: new Map(), previous: new Map() };
    hosts.set(envId, host);
  }
  if (host.minute !== minute) {
    finishMinute(envId, host);
    host.minute = minute;
  }
  const previous: Host['previous'] = new Map();
  for (const c of containers) {
    const now = stats[c.id];
    if (!now) continue;
    let t = host.containers.get(key(c));
    if (!t) {
      t = {
        ...c,
        samples: 0,
        cpu: 0,
        cpuMax: 0,
        mem: 0,
        memMax: 0,
        secs: 0,
        netIn: 0,
        netOut: 0,
        netMax: 0,
        blkRead: 0,
        blkWrite: 0,
        blkMax: 0
      };
      host.containers.set(key(c), t);
    }
    t.samples++;
    t.cpu += now.cpuPct;
    t.cpuMax = Math.max(t.cpuMax, now.cpuPct);
    t.mem += now.memUsage;
    t.memMax = Math.max(t.memMax, now.memUsage);

    const before = host.previous.get(c.id);
    previous.set(c.id, { time, stats: now });
    if (!before || time <= before.time || time - before.time > MAX_GAP_MS) continue;
    const secs = (time - before.time) / 1000;
    // Counters restart with the container: a drop is not negative traffic.
    const moved = (k: 'netIn' | 'netOut' | 'blkRead' | 'blkWrite') => Math.max(0, now[k] - before.stats[k]);
    const [netIn, netOut, blkRead, blkWrite] = [moved('netIn'), moved('netOut'), moved('blkRead'), moved('blkWrite')];
    t.secs += secs;
    t.netIn += netIn;
    t.netOut += netOut;
    t.netMax = Math.max(t.netMax, (netIn + netOut) / secs);
    t.blkRead += blkRead;
    t.blkWrite += blkWrite;
    t.blkMax = Math.max(t.blkMax, (blkRead + blkWrite) / secs);
  }
  host.previous = previous;
}

/**
 * Writes the minutes that are over; with `all`, also the one under way (on shutdown). Minutes that cannot be
 * written are dropped, so an unreachable database does not fill up the memory.
 */
export async function writeUsage({ all = false, now = Date.now } = {}): Promise<void> {
  for (const [envId, host] of hosts) if (all || now() >= host.minute + MINUTE_MS) finishMinute(envId, host);
  const rows = finished;
  finished = [];
  try {
    await insertMinutes(rows);
  } catch (err) {
    console.error(`[usage] writing ${rows.length} reading(s) failed:`, err);
  }
}

/** Forgets a server that was removed or disabled; its finished minutes are still written. */
export function forgetUsage(envId: number): void {
  const host = hosts.get(envId);
  if (host) finishMinute(envId, host);
  hosts.delete(envId);
}

async function maintain(): Promise<void> {
  try {
    await rollUpHours();
    await pruneUsage(config.usageRetentionDays);
  } catch (err) {
    console.error('[usage] condensing the history failed:', err);
  }
}

/** Starts writing the history (not with USAGE_RETENTION_DAYS=0). */
export function startUsageRecorder(): void {
  if (config.usageRetentionDays <= 0) return;
  void maintain();
  setInterval(() => void maintain(), MAINTAIN_EVERY_MS);
  setInterval(() => void writeUsage(), WRITE_EVERY_MS);
}

/** For tests: forget everything not written yet. */
export function resetUsageRecorder(): void {
  hosts.clear();
  finished = [];
}
