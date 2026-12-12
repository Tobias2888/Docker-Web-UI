import { query } from '../pool';

/** Average and peak use of one container over a minute. CPU in % of one core, memory in bytes, rates in bytes/s. */
export interface UsageMinute {
  environmentId: number;
  /** Compose project, '' outside one. */
  project: string;
  name: string;
  /** Start of the minute, in milliseconds since the epoch. */
  time: number;
  /** Readings this is made of. */
  samples: number;
  cpuAvg: number;
  cpuMax: number;
  memAvg: number;
  memMax: number;
  netIn: number;
  netOut: number;
  /** Peak of both directions together. */
  netMax: number;
  blkRead: number;
  blkWrite: number;
  blkMax: number;
}

/** A point of a usage chart. The peaks are null for several containers together, as they do not peak at once. */
export interface UsagePoint {
  time: number;
  cpu: number;
  cpuMax: number | null;
  mem: number;
  memMax: number | null;
  netIn: number;
  netOut: number;
  netMax: number | null;
  blkRead: number;
  blkWrite: number;
  blkMax: number | null;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The ranges the charts offer; from a week on they are drawn from the hourly rows. */
export const USAGE_RANGES = {
  '1h': { spanMs: HOUR_MS, stepMs: MINUTE_MS, hourly: false },
  '24h': { spanMs: 24 * HOUR_MS, stepMs: 5 * MINUTE_MS, hourly: false },
  '7d': { spanMs: 7 * 24 * HOUR_MS, stepMs: HOUR_MS, hourly: true },
  '30d': { spanMs: 30 * 24 * HOUR_MS, stepMs: HOUR_MS, hourly: true }
} as const;
export type UsageRange = keyof typeof USAGE_RANGES;

const COLUMNS = 'samples, cpu_avg, cpu_max, mem_avg, mem_max, net_in, net_out, net_max, blk_read, blk_write, blk_max';

/** Several rows of a series as one: averages weighted by their readings, and the highest peaks. */
const COMBINED = `sum(samples)::int AS samples,
  sum(cpu_avg::float8 * samples) / sum(samples) AS cpu_avg, max(cpu_max) AS cpu_max,
  sum(mem_avg::float8 * samples) / sum(samples) AS mem_avg, max(mem_max) AS mem_max,
  sum(net_in::float8 * samples) / sum(samples) AS net_in,
  sum(net_out::float8 * samples) / sum(samples) AS net_out, max(net_max) AS net_max,
  sum(blk_read::float8 * samples) / sum(samples) AS blk_read,
  sum(blk_write::float8 * samples) / sum(samples) AS blk_write, max(blk_max) AS blk_max`;

export async function insertMinutes(rows: UsageMinute[]): Promise<void> {
  if (rows.length === 0) return;
  const col = (key: keyof UsageMinute) => rows.map((r) => r[key]);
  await query(
    `WITH input AS (
       SELECT i.* FROM unnest($1::bigint[], $2::text[], $3::text[], $4::timestamptz[], $5::int[], $6::real[],
         $7::real[], $8::real[], $9::real[], $10::real[], $11::real[], $12::real[], $13::real[], $14::real[],
         $15::real[]) AS i(environment_id, project, name, time, ${COLUMNS})
       -- A server removed in the meantime must not fail the whole batch.
       JOIN environments e ON e.id = i.environment_id
     ), known AS (
       SELECT id, environment_id, project, name FROM usage_series
     ), added AS (
       INSERT INTO usage_series (environment_id, project, name)
       SELECT DISTINCT environment_id, project, name FROM input
       EXCEPT SELECT environment_id, project, name FROM known
       RETURNING id, environment_id, project, name
     )
     INSERT INTO usage_minutes (time, series_id, ${COLUMNS})
     SELECT time, s.id, ${COLUMNS}
     FROM input JOIN (SELECT * FROM known UNION ALL SELECT * FROM added) s USING (environment_id, project, name)
     -- A minute cut in two by a restart keeps its first part.
     ON CONFLICT DO NOTHING`,
    [
      col('environmentId'),
      col('project'),
      col('name'),
      rows.map((r) => new Date(r.time)),
      col('samples'),
      col('cpuAvg'),
      col('cpuMax'),
      col('memAvg'),
      col('memMax'),
      col('netIn'),
      col('netOut'),
      col('netMax'),
      col('blkRead'),
      col('blkWrite'),
      col('blkMax')
    ]
  );
}

/** Condenses every finished hour into one row per container. Safe to repeat: hours already there stay. */
export async function rollUpHours(): Promise<void> {
  // The last minutes of an hour are written a few seconds after it ends: leave it two minutes.
  await query(
    `INSERT INTO usage_hours (time, series_id, ${COLUMNS})
     SELECT date_trunc('hour', time, 'UTC') AS hour, series_id, ${COMBINED}
     FROM usage_minutes
     WHERE time < date_trunc('hour', now() - interval '2 minutes', 'UTC')
     GROUP BY hour, series_id
     ON CONFLICT DO NOTHING`
  );
}

/** Deletes what is past its time. Call after `rollUpHours`, or minutes are lost before they are condensed. */
export async function pruneUsage(retentionDays: number): Promise<void> {
  // An hour more than the 24 h chart needs.
  await query(`DELETE FROM usage_minutes WHERE time < now() - interval '25 hours'`);
  await query(`DELETE FROM usage_hours WHERE time < now() - make_interval(days => $1)`, [retentionDays]);
  await query(
    `DELETE FROM usage_series s
     WHERE NOT EXISTS (SELECT 1 FROM usage_minutes WHERE series_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM usage_hours WHERE series_id = s.id)`
  );
}

export interface UsageFilter {
  /** Only this container. Its points are averages while it ran, and have peaks. */
  container?: { project: string; name: string };
  /** Only containers of these compose projects; all without it. */
  projects?: string[];
}

/** Use over time of one container, or of several added up. Times without any reading have no point. */
export async function usageHistory(
  environmentId: number,
  range: UsageRange,
  { container, projects }: UsageFilter = {}
): Promise<UsagePoint[]> {
  const { spanMs, stepMs, hourly } = USAGE_RANGES[range];
  const source = hourly
    ? `SELECT time, series_id, ${COLUMNS} FROM usage_hours WHERE time > $2
       UNION ALL
       -- What has not been condensed yet: the hour under way, and the last one until the next roll-up.
       SELECT time, series_id, ${COLUMNS} FROM usage_minutes m
       WHERE time > now() - interval '3 hours' AND NOT EXISTS (
         SELECT 1 FROM usage_hours h WHERE h.series_id = m.series_id AND h.time = date_trunc('hour', m.time, 'UTC')
       )`
    : `SELECT time, series_id, ${COLUMNS} FROM usage_minutes WHERE time > $2`;
  const rows = await query<Omit<UsagePoint, 'time'> & { time: Date }>(
    `WITH source AS (${source}),
     buckets AS (
       SELECT date_bin($3::interval, time, 'epoch') AS bucket, series_id, project, name, ${COMBINED}
       FROM source JOIN usage_series s ON s.id = series_id AND s.environment_id = $1
       GROUP BY bucket, series_id, project, name
     ),
     -- In a sum, a container that ran for part of the time counts for that part only. The container with the most
     -- readings tells how many there were to be had.
     weighted AS (
       SELECT *, CASE WHEN $4::text IS NULL
         THEN samples::float8 / max(samples) OVER (PARTITION BY bucket) ELSE 1 END AS w
       FROM buckets
     )
     SELECT bucket AS time,
       sum(cpu_avg * w) AS cpu, sum(mem_avg * w) AS mem,
       sum(net_in * w) AS "netIn", sum(net_out * w) AS "netOut",
       sum(blk_read * w) AS "blkRead", sum(blk_write * w) AS "blkWrite",
       CASE WHEN $4::text IS NOT NULL THEN max(cpu_max) END AS "cpuMax",
       CASE WHEN $4::text IS NOT NULL THEN max(mem_max) END AS "memMax",
       CASE WHEN $4::text IS NOT NULL THEN max(net_max) END AS "netMax",
       CASE WHEN $4::text IS NOT NULL THEN max(blk_max) END AS "blkMax"
     FROM weighted
     WHERE ($4::text IS NULL OR (name = $4 AND project = $5)) AND ($6::text[] IS NULL OR project = ANY ($6))
     GROUP BY bucket ORDER BY bucket`,
    [
      environmentId,
      new Date(Date.now() - spanMs),
      `${stepMs} milliseconds`,
      container?.name ?? null,
      container?.project ?? null,
      projects ?? null
    ]
  );
  return rows.map((r) => ({ ...r, time: r.time.getTime() }));
}
