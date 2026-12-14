import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, cpuShare, errorMessage, fmtCpu, fmtSize } from './api';
import type { StackContainer, StatsMap } from './types';
import { Card, Progress } from './ui';
import { useContainerStats, type StatsSample } from './ws';

/**
 * Live CPU, memory, network and disk use of one container: a stat tile per measure with the current value and a
 * two-minute sparkline. Hovering (or touching) a sparkline shows the value at that moment in the tile. The charts
 * open with the server's stats history (a reading every 2 s) and go on with the live stream (one a second). The
 * longer ranges come from the database, see `HistoryTiles`.
 */

/** Lowest top of a CPU scale, in percent: a light load stays low on the chart without being flattened to nothing. */
const CPU_FLOOR = 5;

const rate = (bytesPerSec: number) => `${fmtSize(bytesPerSec)}/s`;

export function ContainerUsageCard({ id, memoryLimit }: { id: string; memoryLimit: number }) {
  const { samples: all, connected } = useContainerStats(id);
  const [range, setRange] = useState<Range>('live');
  const [history, setHistory] = useState<StatsSample[]>([]);
  useEffect(() => {
    let stale = false;
    api
      .get<{ snapshots: StatsSnapshot[] }>('/api/containers/stats/history')
      .then(({ snapshots }) => {
        // The first reading has none before it to work out throughput from: leave it out.
        if (!stale) setHistory(groupSeries(snapshots, (key) => key.startsWith(id)).slice(1));
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [id]);
  // Likewise the first live sample after connecting.
  const live = all.slice(1);
  const liveStart = live[0]?.time ?? Infinity;
  const end = (live[live.length - 1] ?? history[history.length - 1])?.time ?? 0;
  // History up to where the live samples take over (half a second apart at least, so the two do not overlap).
  const samples = [...history.filter((h) => h.time < liveStart - 500 && end - h.time < KEEP_MS), ...live];
  const last = samples[samples.length - 1];

  return (
    <Card
      title="Resource usage"
      action={
        <RangePicker range={range} onChange={setRange}>
          <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400' : 'bg-slate-600'}`} />
          {connected ? 'last 2 min' : 'connecting…'}
        </RangePicker>
      }
    >
      {range !== 'live' ? (
        <HistoryTiles
          range={range}
          filter={`container=${encodeURIComponent(id)}`}
          cpuCores={last?.cpuCores}
          memoryFloor={memoryLimit > 0 ? memoryLimit : undefined}
        />
      ) : !last ? (
        <p className="text-sm text-slate-500">Waiting for the first samples…</p>
      ) : (
        <UsageTiles
          samples={samples}
          windowMs={120_000}
          memoryFloor={memoryLimit > 0 ? memoryLimit : undefined}
          memoryDetail={(s) =>
            memoryLimit > 0
              ? `of ${fmtSize(s.memLimit)} limit (${s.memPct.toFixed(1)}%)`
              : `no limit · ${s.memPct.toFixed(1)}% of the host's ${fmtSize(s.memLimit)}`
          }
          memoryExtra={(s) => (memoryLimit > 0 ? <Progress value={s.memPct} className="mt-2" /> : null)}
        />
      )}
    </Card>
  );
}

/** The four stat tiles: CPU, memory, network and disk, each with a sparkline over the last `windowMs`. */
function UsageTiles({
  samples,
  windowMs,
  memoryFloor,
  memoryDetail,
  memoryExtra
}: {
  samples: StatsSample[];
  /** How much time the chart's full width spans. */
  windowMs: number;
  memoryFloor?: number;
  memoryDetail: (s: StatsSample) => string;
  memoryExtra?: (s: StatsSample) => ReactNode;
}) {
  // Only what the chart shows: a few older readings are kept so its line reaches the left edge.
  const end = samples[samples.length - 1]?.time ?? 0;
  const peakCpu = Math.max(0, ...samples.filter((x) => end - x.time <= windowMs).map((x) => x.cpuPct));
  return (
    <div className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
      <Tile
        label="CPU"
        samples={samples}
        windowMs={windowMs}
        pick={(s) => s.cpuPct}
        floor={CPU_FLOOR}
        value={(s) => fmtCpu(s.cpuPct)}
        detail={(s) => `${s.cpuCores ? `of ${s.cpuCores} cores · ` : ''}peak ${fmtCpu(peakCpu)}`}
        hint="Share of all the host's CPU cores"
      />
      <Tile
        label="Memory"
        samples={samples}
        windowMs={windowMs}
        pick={(s) => s.memUsage}
        floor={memoryFloor}
        value={(s) => fmtSize(s.memUsage)}
        detail={memoryDetail}
        extra={memoryExtra}
      />
      <Tile
        label="Network"
        samples={samples}
        windowMs={windowMs}
        pick={(s) => s.netInRate + s.netOutRate}
        value={(s) => [`↓ ${rate(s.netInRate)}`, `↑ ${rate(s.netOutRate)}`]}
        detail={(s) => `${fmtSize(s.netIn)} in · ${fmtSize(s.netOut)} out in total`}
        hint="Received and sent per second; the line shows both together"
      />
      <Tile
        label="Disk I/O"
        samples={samples}
        windowMs={windowMs}
        pick={(s) => s.blkReadRate + s.blkWriteRate}
        value={(s) => [`R ${rate(s.blkReadRate)}`, `W ${rate(s.blkWriteRate)}`]}
        detail={(s) => `${fmtSize(s.blkRead)} read · ${fmtSize(s.blkWrite)} written in total`}
        hint="Read and written per second; the line shows both together"
      />
    </div>
  );
}

function Tile<T extends { time: number }>({
  label,
  samples,
  windowMs,
  end,
  gapMs,
  span,
  pick,
  floor,
  value,
  detail,
  extra,
  hint,
  summary,
  when
}: {
  label: string;
  samples: T[];
  /** How much time the chart's full width spans. */
  windowMs: number;
  /** See `Sparkline`. */
  end?: number;
  gapMs?: number;
  span?: string;
  pick: (s: T) => number;
  /** Lowest top of the scale, so a flat line near zero does not fill the chart. */
  floor?: number;
  /** One value, or several shown side by side that wrap onto lines of their own where the tile is narrow. */
  value: (s: T) => string | string[];
  detail: (s: T) => string | null;
  extra?: (s: T) => ReactNode;
  hint?: string;
  /** Shown while nothing is hovered, instead of the newest sample. */
  summary?: { value: string | string[]; detail: string };
  /** The time of the hovered sample in words, instead of how many seconds ago it was. */
  when?: (time: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const last = samples[samples.length - 1];
  const shown = hover !== null ? (samples[hover] ?? last) : last;
  const ago = Math.round((last.time - shown.time) / 1000);
  const total = hover === null ? summary : undefined;

  return (
    <div className="flex min-w-0 flex-col rounded-lg border border-slate-800 bg-slate-950/40 p-2.5 sm:p-3" title={hint}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-slate-500">{label}</span>
        {hover !== null && (
          <span className="whitespace-nowrap text-xs text-slate-500">
            {when ? when(shown.time) : ago > 0 ? `${ago}s ago` : 'now'}
          </span>
        )}
      </div>
      <div className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-sm font-semibold text-slate-100 sm:text-lg">
        {[total?.value ?? value(shown)].flat().map((v) => (
          <span key={v.slice(0, 1)} className="whitespace-nowrap">
            {v}
          </span>
        ))}
      </div>
      <div className="min-h-[1rem] break-words text-xs text-slate-500">{total?.detail ?? detail(shown)}</div>
      {extra?.(shown)}
      <Sparkline
        values={samples.map(pick)}
        times={samples.map((s) => s.time)}
        windowMs={windowMs}
        end={end}
        gapMs={gapMs}
        span={span}
        floor={floor}
        hover={hover}
        onHover={setHover}
        label={label}
      />
    </div>
  );
}

const W = 240;
const H = 48;
const PAD = 2;

/**
 * A single-series line on a zero baseline, with a hairline and dot at the hovered sample. Points sit by their
 * time, the newest at the right edge, so the line grows in from the right while history fills up and a gap
 * between readings shows as one.
 */
function Sparkline({
  values,
  times,
  windowMs,
  end = times[times.length - 1],
  gapMs = Infinity,
  span = 'last two minutes',
  floor = 0,
  hover = null,
  onHover,
  label,
  compact = false
}: {
  values: number[];
  /** When each value was read, in milliseconds. */
  times: number[];
  /** How much time the chart's full width spans. */
  windowMs: number;
  /** The time at the right edge; the newest value's without it. */
  end?: number;
  /** Values further apart than this are not joined: nothing is known about the time between them. */
  gapMs?: number;
  /** The time shown, in words, for screen readers. */
  span?: string;
  floor?: number;
  hover?: number | null;
  /** Without it the line does not react to the pointer. */
  onHover?: (i: number | null) => void;
  label: string;
  /** A small inline line, for a row in a list. */
  compact?: boolean;
}) {
  const clipId = useId();
  const height = compact ? 'h-6' : 'h-10 sm:h-12';
  if (values.length < (gapMs === Infinity ? 2 : 1))
    return <div className={compact ? height : `mt-auto pt-2 ${height}`} />;
  // A little headroom, so a steady value (memory, mostly) reads as a line, not as a full chart.
  const top = Math.max(floor, Math.max(...values) * 1.25) || 1;
  // Readings older than the window lie left of the chart and are clipped, so the line runs to the edge.
  const x = (i: number) => W - PAD - ((end - times[i]) / windowMs) * (W - 2 * PAD);
  const y = (v: number) => H - PAD - (Math.max(0, v) / top) * (H - 2 * PAD);
  // One run of values after another, split at the gaps.
  const runs: number[][] = [];
  values.forEach((_, i) => {
    if (i > 0 && times[i] - times[i - 1] <= gapMs) runs[runs.length - 1].push(i);
    else runs.push([i]);
  });
  const path = (run: number[]) => {
    const d = run.map((i, n) => `${n ? 'L' : 'M'}${x(i).toFixed(1)},${y(values[i]).toFixed(1)}`).join('');
    // A value on its own: a line of no length, which the round caps draw as a dot.
    return run.length > 1 ? d : `${d}h0.01`;
  };
  const line = runs.map(path).join('');
  const area = runs
    .filter((run) => run.length > 1)
    .map((run) => `${path(run)}L${x(run[run.length - 1]).toFixed(1)},${H - PAD}L${x(run[0]).toFixed(1)},${H - PAD}Z`)
    .join('');

  function pointAt(clientX: number, rect: DOMRect) {
    if (!onHover) return;
    const px = ((clientX - rect.left) / rect.width) * W;
    const t = end - ((W - PAD - px) / (W - 2 * PAD)) * windowMs;
    // Left of the first reading there is nothing to show.
    if (t < times[0] - 1000) return onHover(null);
    let best = 0;
    times.forEach((ti, i) => {
      if (Math.abs(ti - t) < Math.abs(times[best] - t)) best = i;
    });
    onHover(Math.abs(times[best] - t) > gapMs ? null : best);
  }

  const dot = hover !== null && values[hover] !== undefined ? { left: x(hover) / W, top: y(values[hover]) / H } : null;

  return (
    <div className={compact ? 'relative' : 'relative mt-auto pt-2'}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className={`block w-full ${height} ${onHover ? 'touch-none' : ''}`}
        role="img"
        aria-label={`${label}, ${span}`}
        onPointerMove={(e) => pointAt(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerDown={(e) => pointAt(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerLeave={() => onHover?.(null)}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={PAD} y={0} width={W - 2 * PAD} height={H} />
          </clipPath>
        </defs>
        <line x1={PAD} x2={W - PAD} y1={H - PAD} y2={H - PAD} className="stroke-slate-800" strokeWidth={1} />
        <path d={area} className="fill-cyan-400/10" clipPath={`url(#${clipId})`} />
        <path
          clipPath={`url(#${clipId})`}
          d={line}
          className="fill-none stroke-cyan-400"
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        {dot && hover !== null && (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={PAD}
            y2={H - PAD}
            className="stroke-slate-500"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {dot && (
        // A div, not an SVG circle: the stretched viewBox would draw a circle as an ellipse.
        <span
          className="pointer-events-none absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-slate-950 bg-cyan-300"
          // The wrapper has 0.5rem of padding above the chart.
          style={{ left: `${dot.left * 100}%`, top: `calc(0.5rem + (100% - 0.5rem) * ${dot.top})` }}
        />
      )}
    </div>
  );
}

// ---- Usage of several containers together (a stack, the host), from the server's stats history ----

/** One reading of every visible running container's stats, as the server keeps them. */
export interface StatsSnapshot {
  /** Milliseconds since the epoch, when the server took the reading. */
  time: number;
  stats: StatsMap;
}

const POLL_MS = 2000;
const HISTORY_MS = 120_000;
/** Readings kept a little longer than the charts show, so their line runs to the left edge. */
const KEEP_MS = HISTORY_MS + 10_000;

/**
 * The last two minutes of stats of every visible running container. The server keeps that history, so the first
 * answer fills the charts at once; after that only newer readings are fetched, every two seconds.
 */
export function useStatsHistory(enabled = true): StatsSnapshot[] {
  const [snapshots, setSnapshots] = useState<StatsSnapshot[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let newest: number | undefined;
    const poll = async () => {
      try {
        const query = newest ? `?since=${newest}` : '';
        const { snapshots: fresh } = await api.get<{ snapshots: StatsSnapshot[] }>(
          `/api/containers/stats/history${query}`
        );
        if (!stopped && fresh.length) {
          const end = fresh[fresh.length - 1].time;
          newest = end;
          setSnapshots((prev) =>
            [...prev, ...fresh.filter((f) => !prev.some((p) => p.time === f.time))].filter(
              (p) => end - p.time < KEEP_MS
            )
          );
        }
      } catch (e) {
        console.error('Failed to load container stats:', e);
      }
      if (!stopped) timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled]);
  return snapshots;
}

/**
 * The summed use of the containers `match` picks, one sample per snapshot. Throughput is worked out per container
 * and then added up, so a container that starts or stops does not read as a burst of traffic.
 */
export function groupSeries(snapshots: StatsSnapshot[], match: (id: string) => boolean): StatsSample[] {
  return snapshots.map((snap, i) => {
    const prev = snapshots[i - 1];
    const secs = prev ? (snap.time - prev.time) / 1000 : 0;
    const rate = (now: number, before: number | undefined) =>
      secs > 0 && before !== undefined && now >= before ? (now - before) / secs : 0;
    const sum: StatsSample = {
      time: snap.time,
      cpuPct: 0,
      cpuCores: 0,
      memUsage: 0,
      memLimit: 0,
      memPct: 0,
      netIn: 0,
      netOut: 0,
      blkRead: 0,
      blkWrite: 0,
      netInRate: 0,
      netOutRate: 0,
      blkReadRate: 0,
      blkWriteRate: 0
    };
    for (const [id, st] of Object.entries(snap.stats)) {
      if (!st || !match(id)) continue;
      const before = prev?.stats[id] ?? undefined;
      sum.cpuPct = Math.min(100, sum.cpuPct + cpuShare(st));
      sum.cpuCores = st.cpuCores;
      sum.memUsage += st.memUsage;
      sum.memLimit += st.memLimit;
      sum.netIn += st.netIn;
      sum.netOut += st.netOut;
      sum.blkRead += st.blkRead;
      sum.blkWrite += st.blkWrite;
      sum.netInRate += rate(st.netIn, before?.netIn);
      sum.netOutRate += rate(st.netOut, before?.netOut);
      sum.blkReadRate += rate(st.blkRead, before?.blkRead);
      sum.blkWriteRate += rate(st.blkWrite, before?.blkWrite);
    }
    // Meaningful for one container (of its limit, or of the host's memory); a group's figure is not shown.
    sum.memPct = sum.memLimit > 0 ? (sum.memUsage / sum.memLimit) * 100 : 0;
    return sum;
  });
}

/** Stack pages list containers by their short id, the stats by the full one. */
const isContainer = (shortId: string) => (id: string) => id.startsWith(shortId);

/** Live use of a whole stack, and of each of its containers. */
export function StackUsageCard({ containers, project }: { containers: StackContainer[]; project: string }) {
  const [range, setRange] = useState<Range>('live');
  const running = containers.filter((c) => c.state === 'running');
  const snapshots = useStatsHistory(running.length > 0);
  if (running.length === 0) return null;

  const ids = running.map((c) => c.id);
  // The first poll has no earlier one, so its throughput reads 0: leave it out of the charts.
  const samples = groupSeries(snapshots, (id) => ids.some((short) => id.startsWith(short))).slice(1);
  const last = samples[samples.length - 1];

  return (
    <Card
      title="Resource usage"
      action={
        <RangePicker range={range} onChange={setRange}>
          all containers · last 2 min
        </RangePicker>
      }
    >
      {!last && range === 'live' ? (
        <p className="text-sm text-slate-500">Waiting for the first samples…</p>
      ) : (
        <div className="space-y-4">
          {range === 'live' ? (
            <UsageTiles
              samples={samples}
              windowMs={HISTORY_MS}
              memoryDetail={() => `in ${running.length} running container${running.length === 1 ? '' : 's'}`}
            />
          ) : (
            <HistoryTiles
              range={range}
              filter={`project=${encodeURIComponent(project)}`}
              cpuCores={last?.cpuCores || undefined}
            />
          )}
          <div>
            {range !== 'live' && <p className="mb-2 text-xs text-slate-500">Right now:</p>}
            <div className="mb-1 grid grid-cols-[minmax(0,1fr)_5rem_5rem] gap-x-3 text-xs uppercase tracking-wide text-slate-500 sm:grid-cols-[minmax(0,1fr)_9rem_9rem] lg:grid-cols-[minmax(0,1fr)_9rem_9rem_12.5rem]">
              <span>Container</span>
              <span className="text-right sm:text-left">CPU</span>
              <span className="text-right sm:text-left">Memory</span>
              <span className="hidden lg:block">Network</span>
            </div>
            {containers.map((c) => (
              <ContainerUsageRow key={c.id} container={c} snapshots={snapshots} />
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

function ContainerUsageRow({ container: c, snapshots }: { container: StackContainer; snapshots: StatsSnapshot[] }) {
  const samples = groupSeries(snapshots, isContainer(c.id)).slice(1);
  const last = c.state === 'running' ? samples[samples.length - 1] : undefined;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem] items-center gap-x-3 border-t border-slate-800 py-1.5 text-sm sm:grid-cols-[minmax(0,1fr)_9rem_9rem] lg:grid-cols-[minmax(0,1fr)_9rem_9rem_12.5rem]">
      <Link to={`/containers/${c.id}`} className="truncate text-cyan-300 hover:underline" title={c.name}>
        {c.name}
      </Link>
      {!last ? (
        <span className="col-span-2 text-right text-xs text-slate-500 sm:text-left lg:col-span-3">{c.state}</span>
      ) : (
        <>
          <UsageCell
            value={fmtCpu(last.cpuPct)}
            line={samples.map((s) => s.cpuPct)}
            times={samples.map((s) => s.time)}
            floor={CPU_FLOOR}
            label="CPU"
          />
          <UsageCell
            value={fmtSize(last.memUsage)}
            line={samples.map((s) => s.memUsage)}
            times={samples.map((s) => s.time)}
            label="Memory"
          />
          <span className="hidden whitespace-nowrap font-mono text-xs text-slate-400 lg:block">
            ↓ {rate(last.netInRate)} ↑ {rate(last.netOutRate)}
          </span>
        </>
      )}
    </div>
  );
}

/** CPU and memory of one container, each with its last two minutes as a small line, for a table row. */
export function ContainerSparkCells({ id, snapshots }: { id: string; snapshots: StatsSnapshot[] }) {
  const samples = groupSeries(snapshots, (key) => key === id).slice(1);
  const last = samples[samples.length - 1];
  const times = samples.map((s) => s.time);
  return (
    <>
      <td className="py-2 sm:min-w-40">
        {last ? (
          <UsageCell
            value={fmtCpu(last.cpuPct)}
            line={samples.map((s) => s.cpuPct)}
            times={times}
            floor={CPU_FLOOR}
            label="CPU"
          />
        ) : (
          '—'
        )}
      </td>
      <td className="py-2 sm:min-w-40">
        {last ? (
          <UsageCell
            value={fmtSize(last.memUsage)}
            line={samples.map((s) => s.memUsage)}
            times={times}
            label="Memory"
          />
        ) : (
          '—'
        )}
      </td>
    </>
  );
}

const TOP_COUNT = 6;

/**
 * A container's average CPU share over the last two minutes. It jumps from one reading to the next: ranked by
 * the average, containers do not keep changing places.
 */
export function averageCpu(snapshots: StatsSnapshot[], id: string): number {
  const read = snapshots.flatMap((s) => (s.stats[id] ? [cpuShare(s.stats[id])] : []));
  return read.length ? read.reduce((a, b) => a + b, 0) / read.length : 0;
}

/** The containers that use the most CPU and memory as ranked bars; the rest is added up in a last, grey one. */
export function TopContainers({
  containers,
  snapshots
}: {
  containers: { id: string; name: string }[];
  snapshots: StatsSnapshot[];
}) {
  const latest = snapshots[snapshots.length - 1]?.stats ?? {};
  const measured = containers.filter((c) => latest[c.id]);
  return (
    <>
      <Card title="CPU by container" action={<span className="text-xs text-slate-500">2 min average</span>}>
        <RankedBars
          items={measured.map((c) => ({ ...c, value: averageCpu(snapshots, c.id) }))}
          // Almost idle containers should look that way.
          floor={1}
          format={fmtCpu}
        />
        <p className="mt-3 text-xs text-slate-500">Share of all the host&apos;s CPU cores</p>
      </Card>
      <Card title="Memory by container" action={<span className="text-xs text-slate-500">right now</span>}>
        <RankedBars
          items={measured.map((c) => ({ ...c, value: latest[c.id]?.memUsage ?? 0 }))}
          format={(v) => fmtSize(v)}
        />
      </Card>
    </>
  );
}

function RankedBars({
  items,
  floor = 0,
  format
}: {
  items: { id: string; name: string; value: number }[];
  /** Lowest value a full bar stands for. */
  floor?: number;
  format: (value: number) => string;
}) {
  if (items.length === 0) return <p className="text-sm text-slate-500">No running containers.</p>;
  const ranked = [...items].sort((a, b) => b.value - a.value);
  // "1 other" would take the same room as the container itself.
  const cut = ranked.length > TOP_COUNT + 1 ? TOP_COUNT : ranked.length;
  const rest = ranked.slice(cut);
  const restValue = rest.reduce((sum, i) => sum + i.value, 0);
  const max = Math.max(floor, ranked[0].value, restValue) || 1;
  const bar = (value: number, tone: string) => (
    <div className="mt-1 h-2 rounded bg-slate-800/60">
      <div
        className={`h-full rounded transition-[width] duration-500 ${tone}`}
        style={{ width: `${(value / max) * 100}%` }}
      />
    </div>
  );
  return (
    <ul className="space-y-2.5">
      {ranked.slice(0, cut).map((i) => (
        <li key={i.id}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <Link to={`/containers/${i.id}`} className="truncate text-slate-200 hover:underline" title={i.name}>
              {i.name}
            </Link>
            <span className="whitespace-nowrap font-mono text-xs text-slate-300">{format(i.value)}</span>
          </div>
          {bar(i.value, 'bg-[#0891b2]')}
        </li>
      ))}
      {rest.length > 0 && (
        <li>
          <div className="flex items-baseline justify-between gap-3 text-sm text-slate-400">
            <span>{rest.length} others</span>
            <span className="whitespace-nowrap font-mono text-xs">{format(restValue)}</span>
          </div>
          {bar(restValue, 'bg-slate-600')}
        </li>
      )}
    </ul>
  );
}

/** A value, with a small line of its last two minutes beside it where there is room. */
function UsageCell({
  value,
  line,
  times,
  floor,
  label
}: {
  value: string;
  line: number[];
  times: number[];
  floor?: number;
  label: string;
}) {
  return (
    <span className="flex items-center justify-end gap-2 sm:justify-start">
      <span className="whitespace-nowrap font-mono text-xs text-slate-200 sm:w-16">{value}</span>
      <span className="hidden flex-1 sm:block">
        <Sparkline values={line} times={times} windowMs={HISTORY_MS} floor={floor} label={label} compact />
      </span>
    </span>
  );
}

/** Use of every container on the host together, live or over a longer time. */
export function HostUsageCard({
  snapshots,
  cpuCores,
  memTotal,
  className
}: {
  snapshots: StatsSnapshot[];
  cpuCores: number;
  memTotal: number;
  className?: string;
}) {
  const [range, setRange] = useState<Range>('live');
  const samples = groupSeries(snapshots, () => true).slice(1);
  const last = samples[samples.length - 1];
  const memPct = (s: StatsSample) => (memTotal > 0 ? (s.memUsage / memTotal) * 100 : 0);
  return (
    <Card
      title="Resource usage"
      className={className}
      action={
        <RangePicker range={range} onChange={setRange}>
          all containers · last 2 min
        </RangePicker>
      }
    >
      {range !== 'live' ? (
        <HistoryTiles range={range} cpuCores={cpuCores || undefined} memoryFloor={memTotal || undefined} />
      ) : !last ? (
        <p className="text-sm text-slate-500">Waiting for the first samples…</p>
      ) : (
        <UsageTiles
          samples={samples}
          windowMs={HISTORY_MS}
          memoryFloor={memTotal || undefined}
          memoryDetail={(s) => (memTotal > 0 ? `of ${fmtSize(memTotal)} (${memPct(s).toFixed(1)}%)` : '')}
          memoryExtra={(s) => (memTotal > 0 ? <Progress value={memPct(s)} className="mt-2" /> : null)}
        />
      )}
    </Card>
  );
}

// ---- Usage over a longer time, from the database ----

/** The stretch of time each button shows; `busiest` names one point of it, for the peak of a sum. */
const RANGES = {
  live: { label: 'Live', span: 'last two minutes', busiest: '' },
  '1h': { label: '1h', span: 'last hour', busiest: 'busiest minute' },
  '24h': { label: '24h', span: 'last 24 hours', busiest: 'busiest 5 min' },
  '7d': { label: '7d', span: 'last 7 days', busiest: 'busiest hour' },
  '30d': { label: '30d', span: 'last 30 days', busiest: 'busiest hour' }
} as const;
type Range = keyof typeof RANGES;

/** Picks how far back the charts go. The children say what the live view shows, where there is room. */
function RangePicker({
  range,
  onChange,
  children
}: {
  range: Range;
  onChange: (range: Range) => void;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      {range === 'live' && (
        <span className="hidden items-center gap-1.5 text-xs text-slate-500 sm:flex">{children}</span>
      )}
      <div className="flex rounded-md bg-slate-950/60 p-0.5" role="group" aria-label="Time range">
        {(Object.keys(RANGES) as Range[]).map((r) => (
          <button
            key={r}
            type="button"
            aria-pressed={r === range}
            title={RANGES[r].span}
            onClick={() => onChange(r)}
            className={`rounded px-2.5 py-1.5 text-xs font-medium sm:px-2 sm:py-1 ${
              r === range ? 'bg-cyan-600 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {RANGES[r].label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Average use over one step of the chart. The peaks are null for several containers: they do not peak at once. */
interface UsagePoint {
  /** Start of the step, in milliseconds since the epoch. */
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

interface UsageHistory {
  /** Whether this server's usage is being stored at all. */
  recording: boolean;
  spanMs: number;
  stepMs: number;
  points: UsagePoint[];
}

const HISTORY_POLL_MS = 60_000;

function useUsageHistory(query: string) {
  const [state, setState] = useState<{ query: string; end: number; data?: UsageHistory; error?: string }>();
  useEffect(() => {
    let stale = false;
    const load = () =>
      api
        .get<UsageHistory>(`/api/usage/history?${query}`)
        .then((data) => {
          if (!stale) setState({ query, end: Date.now(), data });
        })
        .catch((e: unknown) => {
          // A failed refresh leaves the charts as they are; the next one is a minute away.
          if (!stale)
            setState((prev) => (prev?.query === query && prev.data ? prev : { query, end: 0, error: errorMessage(e) }));
        });
    void load();
    const timer = setInterval(() => void load(), HISTORY_POLL_MS);
    return () => {
      stale = true;
      clearInterval(timer);
    };
  }, [query]);
  // What was loaded for another range must not be drawn on this one's scale.
  return state?.query === query ? state : undefined;
}

/** The four stat tiles over a longer time: the average and peak, and on hover the figures of that moment. */
function HistoryTiles({
  range,
  filter = '',
  cpuCores,
  memoryFloor
}: {
  range: Exclude<Range, 'live'>;
  /** Whose usage, as a query string (`container=…` or `project=…`); everything visible without it. */
  filter?: string;
  /** The history counts 100% per core; shown is the share of all of them. Undefined until known. */
  cpuCores?: number;
  memoryFloor?: number;
}) {
  const loaded = useUsageHistory(`range=${range}${filter && `&${filter}`}`);
  const data = loaded?.data;
  if (loaded?.error) return <p className="text-sm text-rose-400">Could not load the history: {loaded.error}</p>;
  // As tall as the tiles, so the page does not jump while switching.
  if (!data || !cpuCores) return <p className="min-h-[8rem] text-sm text-slate-500">Loading…</p>;
  const { points, recording, stepMs, spanMs } = data;
  const off = !recording && (
    <p className="text-sm text-slate-500">
      Usage history is not being recorded for this server. An admin can switch on background readings for it under
      Servers, unless they are turned off for every server.
    </p>
  );
  if (points.length === 0)
    return off || <p className="text-sm text-slate-500">Nothing recorded in the {RANGES[range].span} yet.</p>;

  const avg = (pick: (p: UsagePoint) => number) => points.reduce((sum, p) => sum + pick(p), 0) / points.length;
  /** The peak over the range: the highest reading of one container, or the busiest step of a sum. */
  const peak = (max: (p: UsagePoint) => number | null, pick: (p: UsagePoint) => number, fmt: (v: number) => string) => {
    const exact = points.every((p) => max(p) !== null);
    const top = Math.max(...points.map((p) => max(p) ?? pick(p)));
    return `avg · ${exact ? 'peak' : RANGES[range].busiest} ${fmt(top)}`;
  };
  const peakAt = (v: number | null, fmt: (v: number) => string) => (v === null ? 'avg' : `avg · peak ${fmt(v)}`);
  const share = (v: number) => cpuShare({ cpuPct: v, cpuCores });
  const cpu = (v: number) => fmtCpu(share(v));
  const net = (p: UsagePoint) => p.netIn + p.netOut;
  const blk = (p: UsagePoint) => p.blkRead + p.blkWrite;
  const common = {
    samples: points,
    windowMs: spanMs,
    end: loaded.end,
    // A step or two can be missing around a restart.
    gapMs: stepMs * 2.5,
    span: RANGES[range].span,
    when: (time: number) =>
      new Date(time).toLocaleString(undefined, {
        ...(range === '1h' ? {} : { month: 'short', day: 'numeric' }),
        hour: '2-digit',
        minute: '2-digit'
      })
  };

  return (
    <div className="space-y-3">
      {off}
      <div className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
        <Tile
          {...common}
          label="CPU"
          pick={(p) => share(p.cpu)}
          floor={CPU_FLOOR}
          value={(p) => cpu(p.cpu)}
          detail={(p) => peakAt(p.cpuMax, cpu)}
          summary={{
            value: cpu(avg((p) => p.cpu)),
            detail: peak(
              (p) => p.cpuMax,
              (p) => p.cpu,
              cpu
            )
          }}
          hint="Share of all the host's CPU cores"
        />
        <Tile
          {...common}
          label="Memory"
          pick={(p) => p.mem}
          floor={memoryFloor}
          value={(p) => fmtSize(p.mem)}
          detail={(p) => peakAt(p.memMax, fmtSize)}
          summary={{
            value: fmtSize(avg((p) => p.mem)),
            detail: peak(
              (p) => p.memMax,
              (p) => p.mem,
              fmtSize
            )
          }}
        />
        <Tile
          {...common}
          label="Network"
          pick={net}
          value={(p) => [`↓ ${rate(p.netIn)}`, `↑ ${rate(p.netOut)}`]}
          detail={(p) => peakAt(p.netMax, rate)}
          summary={{
            value: [`↓ ${rate(avg((p) => p.netIn))}`, `↑ ${rate(avg((p) => p.netOut))}`],
            detail: peak((p) => p.netMax, net, rate)
          }}
          hint="Received and sent per second; the line and the peak are both together"
        />
        <Tile
          {...common}
          label="Disk I/O"
          pick={blk}
          value={(p) => [`R ${rate(p.blkRead)}`, `W ${rate(p.blkWrite)}`]}
          detail={(p) => peakAt(p.blkMax, rate)}
          summary={{
            value: [`R ${rate(avg((p) => p.blkRead))}`, `W ${rate(avg((p) => p.blkWrite))}`],
            detail: peak((p) => p.blkMax, blk, rate)
          }}
          hint="Read and written per second; the line and the peak are both together"
        />
      </div>
    </div>
  );
}
