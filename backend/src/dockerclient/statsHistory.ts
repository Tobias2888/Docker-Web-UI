/**
 * The last two minutes of container stats per Docker host, so the usage charts open already filled in.
 *
 * The local host is read in the background every STATS_INTERVAL_SECONDS, other servers only when an admin switched
 * that on for them. Every host is also read when a page asks and the newest reading is older than `FRESH_MS`, so a
 * page that is open keeps its charts going on any host, and its readings join the history too.
 *
 * Readings of hosts that are read in the background also go to the usage recorder, which keeps them for longer.
 */
import { PROJECT_LABEL } from '../auth/scope';
import { config } from '../config';
import { listEnvironments } from '../db/repos/environments';
import { activeDrivers } from '../environments/registry';
import { LOCAL_ENV_ID, type EnvironmentDriver } from '../environments/types';
import { sampleStats } from './statsSampler';
import type { NormalizedStats } from './stream';
import { forgetUsage, recordUsage } from './usageRecorder';

export interface StatsSnapshot {
  /** Milliseconds since the epoch, when the reading was taken. */
  time: number;
  stats: Record<string, NormalizedStats | null>;
}

export const HISTORY_MS = 120_000;
/** Kept a little longer than the charts show, so their line runs to the left edge. */
export const KEEP_MS = HISTORY_MS + 10_000;
/** A reading younger than this is handed out again instead of taking a new one (pages poll every 2 s). */
export const FRESH_MS = 1500;
/** How often the list of servers with background readings is reloaded from the database. */
const SETTINGS_RELOAD_MS = 30_000;

interface Host {
  snapshots: StatsSnapshot[];
  /** The reading under way, shared by everyone who asks meanwhile. */
  pending: Promise<StatsSnapshot> | null;
}

const hosts = new Map<number, Host>();

function hostFor(envId: number): Host {
  let host = hosts.get(envId);
  if (!host) {
    host = { snapshots: [], pending: null };
    hosts.set(envId, host);
  }
  return host;
}

/** Reads the stats of the host's running containers and adds them to its history. */
export function takeSnapshot(driver: EnvironmentDriver, now = Date.now): Promise<StatsSnapshot> {
  const host = hostFor(driver.id);
  if (host.pending) return host.pending;
  host.pending = (async () => {
    try {
      const docker = driver.docker();
      const containers = await docker.listContainers({ all: false });
      const running = containers.filter((c) => c.State === 'running');
      const stats = await sampleStats(
        docker,
        running.map((c) => c.Id)
      );
      const snapshot = { time: now(), stats };
      host.snapshots = [...host.snapshots.filter((s) => snapshot.time - s.time < KEEP_MS), snapshot];
      if (isRecorded(driver.id)) {
        recordUsage(
          driver.id,
          snapshot.time,
          running.map((c) => ({
            id: c.Id,
            name: c.Names?.[0]?.replace(/^\//, '') ?? c.Id,
            project: c.Labels?.[PROJECT_LABEL] ?? ''
          })),
          stats
        );
      }
      return snapshot;
    } finally {
      host.pending = null;
    }
  })();
  return host.pending;
}

/** The newest reading of the host, taking one if there is none from the last `FRESH_MS`. */
export async function latestSnapshot(driver: EnvironmentDriver, now = Date.now): Promise<StatsSnapshot> {
  const last = hostFor(driver.id).snapshots.at(-1);
  if (last && now() - last.time < FRESH_MS) return last;
  return takeSnapshot(driver, now);
}

/**
 * The host's readings taken after `since` (all of the last two minutes without it). The newest reading is
 * brought up to date first, so polling with the last time seen gets what is new.
 */
export async function snapshotsSince(
  driver: EnvironmentDriver,
  since?: number,
  now = Date.now
): Promise<StatsSnapshot[]> {
  await latestSnapshot(driver, now);
  const cutoff = now() - KEEP_MS;
  return hostFor(driver.id).snapshots.filter((s) => s.time > (since ?? cutoff) && s.time > cutoff);
}

/** Drops the history of a server that was removed or disabled. */
export function forgetHost(envId: number): void {
  hosts.delete(envId);
  forgetUsage(envId);
}

let backgroundEnvs = new Set<number>([LOCAL_ENV_ID]);

/** Whether the host's usage is kept beyond the last two minutes: only where it is read all the time. */
export function isRecorded(envId: number): boolean {
  return config.usageRetentionDays > 0 && config.statsIntervalSeconds > 0 && backgroundEnvs.has(envId);
}

async function reloadBackgroundSettings(): Promise<void> {
  const envs = await listEnvironments();
  backgroundEnvs = new Set([LOCAL_ENV_ID, ...envs.filter((e) => e.enabled && e.background_stats).map((e) => e.id)]);
  // Servers that were removed or disabled keep no history around.
  for (const id of hosts.keys()) if (!envs.some((e) => e.id === id && e.enabled)) forgetHost(id);
}

/** Call after an admin changed a server's background setting, so it applies at once. */
export function backgroundSettingsChanged(): void {
  void reloadBackgroundSettings().catch((err: unknown) => console.error('[stats] loading settings failed', err));
}

let started = false;

/** Starts the background readings (none with STATS_INTERVAL_SECONDS=0). */
export function startStatsHistory(): void {
  if (started || config.statsIntervalSeconds <= 0) return;
  started = true;
  backgroundSettingsChanged();
  setInterval(backgroundSettingsChanged, SETTINGS_RELOAD_MS);
  const tick = () => {
    for (const driver of activeDrivers()) {
      if (!backgroundEnvs.has(driver.id) || driver.status().state !== 'connected') continue;
      // A host that does not answer is tried again on the next tick.
      void latestSnapshot(driver).catch(() => {});
    }
  };
  tick();
  setInterval(tick, config.statsIntervalSeconds * 1000);
}

/** For tests: forget all history. */
export function resetStatsHistory(): void {
  hosts.clear();
}
