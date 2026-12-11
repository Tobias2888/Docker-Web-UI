import type Docker from 'dockerode';
import { normalizeStats, type NormalizedStats, type RawStats } from './stream';

/**
 * Stats of many containers at once, fast. A plain `stream: false` request makes Docker wait about two seconds per
 * container for a second CPU reading. `one-shot` answers at once but without that reading, so CPU % is worked out
 * here instead: from this container's previous answer, or, the first time, from a second answer half a second later.
 */

type CpuStats = NonNullable<RawStats['cpu_stats']>;

/** A previous CPU reading older than this is too stale to measure against. */
const MAX_BASELINE_AGE_MS = 60_000;
/** How long to wait between the two readings when there is no earlier one. */
const FIRST_SAMPLE_GAP_MS = 500;

const previous = new Map<string, { cpu: CpuStats; at: number }>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function oneShot(docker: Docker, id: string): Promise<RawStats | null> {
  try {
    // `one-shot` needs API 1.41 (Docker 20.10); older engines ignore it and send `precpu_stats` as before.
    return (await docker.getContainer(id).stats({ stream: false, 'one-shot': true } as never)) as unknown as RawStats;
  } catch {
    return null;
  }
}

/** Docker filled in the previous reading itself (an engine without `one-shot`). */
const hasOwnBaseline = (raw: RawStats) => (raw.precpu_stats?.system_cpu_usage ?? 0) > 0;

export async function sampleStats(
  docker: Docker,
  ids: string[],
  { gapMs = FIRST_SAMPLE_GAP_MS, now = Date.now } = {}
): Promise<Record<string, NormalizedStats | null>> {
  const first = await Promise.all(ids.map((id) => oneShot(docker, id)));
  const baselines = new Map<string, CpuStats>();
  const needSecond: number[] = [];
  ids.forEach((id, i) => {
    const raw = first[i];
    if (!raw) return;
    const prev = previous.get(id);
    if (hasOwnBaseline(raw) && raw.precpu_stats) baselines.set(id, raw.precpu_stats);
    else if (prev && now() - prev.at < MAX_BASELINE_AGE_MS) baselines.set(id, prev.cpu);
    else needSecond.push(i);
  });

  const latest = [...first];
  if (needSecond.length) {
    await sleep(gapMs);
    await Promise.all(
      needSecond.map(async (i) => {
        const raw = await oneShot(docker, ids[i]);
        if (!raw) return;
        if (first[i]?.cpu_stats) baselines.set(ids[i], first[i].cpu_stats);
        latest[i] = raw;
      })
    );
  }

  const at = now();
  for (const [id, entry] of previous) if (at - entry.at > MAX_BASELINE_AGE_MS) previous.delete(id);
  return Object.fromEntries(
    ids.map((id, i): [string, NormalizedStats | null] => {
      const raw = latest[i];
      if (!raw) return [id, null];
      if (raw.cpu_stats) previous.set(id, { cpu: raw.cpu_stats, at });
      const baseline = baselines.get(id);
      return [id, normalizeStats(raw, baseline ? { cpu_stats: baseline } : null, at)];
    })
  );
}

/** For tests: forget every earlier reading. */
export function resetStatsBaselines(): void {
  previous.clear();
}
