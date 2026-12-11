import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtSize } from './api';
import type { StackContainer, StatsMap } from './types';
import { Card, Progress } from './ui';
import { useContainerStats, type StatsSample } from './ws';

/**
 * Live CPU, memory, network and disk use of one container: a stat tile per measure with the current value and a
 * two-minute sparkline. Hovering (or touching) a sparkline shows the value at that moment in the tile. The charts
 * open with the server's stats history (a reading every 2 s) and go on with the live stream (one a second).
 */

const rate = (bytesPerSec: number) => `${fmtSize(bytesPerSec)}/s`;

export function ContainerUsageCard({ id, memoryLimit }: { id: string; memoryLimit: number }) {
  const { samples: all, connected } = useContainerStats(id);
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
        <span className="flex items-center gap-1.5 text-xs text-slate-500">
          <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400' : 'bg-slate-600'}`} />
          {connected ? 'live · last 2 min' : 'connecting…'}
        </span>
      }
    >
      {!last ? (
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
  memoryExtra,
  cpuCores
}: {
  samples: StatsSample[];
  /** How much time the chart's full width spans. */
  windowMs: number;
  /** Show CPU as a share of the whole host with this many cores, instead of 100% per core. */
  cpuCores?: number;
  memoryFloor?: number;
  memoryDetail: (s: StatsSample) => string;
  memoryExtra?: (s: StatsSample) => ReactNode;
}) {
  // Only what the chart shows: a few older readings are kept so its line reaches the left edge.
  const end = samples[samples.length - 1]?.time ?? 0;
  const peakCpu = Math.max(0, ...samples.filter((x) => end - x.time <= windowMs).map((x) => x.cpuPct));
  return (
    <div className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
      {cpuCores ? (
        <Tile
          label="CPU"
          samples={samples}
          windowMs={windowMs}
          pick={(s) => s.cpuPct / cpuCores}
          // Keep light loads low on the chart without flattening them to nothing.
          floor={10}
          value={(s) => `${(s.cpuPct / cpuCores).toFixed(1)}%`}
          detail={() => `of ${cpuCores} cores · peak ${(peakCpu / cpuCores).toFixed(1)}%`}
          hint="Share of all the host's CPU cores"
        />
      ) : (
        <Tile
          label="CPU"
          samples={samples}
          windowMs={windowMs}
          pick={(s) => s.cpuPct}
          // 100% is one full core; keep that as the scale's floor so small loads look small.
          floor={100}
          value={(s) => `${s.cpuPct.toFixed(1)}%`}
          detail={() => `peak ${peakCpu.toFixed(1)}%`}
          hint="100% = one full CPU core"
        />
      )}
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

function Tile({
  label,
  samples,
  windowMs,
  pick,
  floor,
  value,
  detail,
  extra,
  hint
}: {
  label: string;
  samples: StatsSample[];
  /** How much time the chart's full width spans. */
  windowMs: number;
  pick: (s: StatsSample) => number;
  /** Lowest top of the scale, so a flat line near zero does not fill the chart. */
  floor?: number;
  /** One value, or several shown side by side that wrap onto lines of their own where the tile is narrow. */
  value: (s: StatsSample) => string | string[];
  detail: (s: StatsSample) => string | null;
  extra?: (s: StatsSample) => ReactNode;
  hint?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const last = samples[samples.length - 1];
  const shown = hover !== null ? (samples[hover] ?? last) : last;
  const ago = Math.round((last.time - shown.time) / 1000);

  return (
    <div className="flex min-w-0 flex-col rounded-lg border border-slate-800 bg-slate-950/40 p-2.5 sm:p-3" title={hint}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-slate-500">{label}</span>
        {hover !== null && <span className="text-xs text-slate-500">{ago > 0 ? `${ago}s ago` : 'now'}</span>}
      </div>
      <div className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-sm font-semibold text-slate-100 sm:text-lg">
        {[value(shown)].flat().map((v) => (
          <span key={v.slice(0, 1)} className="whitespace-nowrap">
            {v}
          </span>
        ))}
      </div>
      <div className="min-h-[1rem] break-words text-xs text-slate-500">{detail(shown)}</div>
      {extra?.(shown)}
      <Sparkline
        values={samples.map(pick)}
        times={samples.map((s) => s.time)}
        windowMs={windowMs}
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
  if (values.length < 2) return <div className={compact ? height : `mt-auto pt-2 ${height}`} />;
  // A little headroom, so a steady value (memory, mostly) reads as a line, not as a full chart.
  const top = Math.max(floor, Math.max(...values) * 1.25) || 1;
  const end = times[times.length - 1];
  // Readings older than the window lie left of the chart and are clipped, so the line runs to the edge.
  const x = (i: number) => W - PAD - ((end - times[i]) / windowMs) * (W - 2 * PAD);
  const y = (v: number) => H - PAD - (Math.max(0, v) / top) * (H - 2 * PAD);
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = `${line}L${x(values.length - 1).toFixed(1)},${H - PAD}L${x(0).toFixed(1)},${H - PAD}Z`;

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
    onHover(best);
  }

  const dot = hover !== null && values[hover] !== undefined ? { left: x(hover) / W, top: y(values[hover]) / H } : null;

  return (
    <div className={compact ? 'relative' : 'relative mt-auto pt-2'}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className={`block w-full ${height} ${onHover ? 'touch-none' : ''}`}
        role="img"
        aria-label={`${label}, last two minutes`}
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
      sum.cpuPct += st.cpuPct;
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
export function StackUsageCard({ containers }: { containers: StackContainer[] }) {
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
      action={<span className="text-xs text-slate-500">all containers · last 2 min · every 2 s</span>}
    >
      {!last ? (
        <p className="text-sm text-slate-500">Waiting for the first samples…</p>
      ) : (
        <div className="space-y-4">
          <UsageTiles
            samples={samples}
            windowMs={HISTORY_MS}
            memoryDetail={() => `in ${running.length} running container${running.length === 1 ? '' : 's'}`}
          />
          <div>
            <div className="mb-1 grid grid-cols-[minmax(0,1fr)_5rem_5rem] gap-x-3 text-xs uppercase tracking-wide text-slate-500 sm:grid-cols-[minmax(0,1fr)_9rem_9rem_9rem]">
              <span>Container</span>
              <span className="text-right sm:text-left">CPU</span>
              <span className="text-right sm:text-left">Memory</span>
              <span className="hidden sm:block">Network</span>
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
    <div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem] items-center gap-x-3 border-t border-slate-800 py-1.5 text-sm sm:grid-cols-[minmax(0,1fr)_9rem_9rem_9rem]">
      <Link to={`/containers/${c.id}`} className="truncate text-cyan-300 hover:underline" title={c.name}>
        {c.name}
      </Link>
      {!last ? (
        <span className="col-span-2 text-right text-xs text-slate-500 sm:col-span-3 sm:text-left">{c.state}</span>
      ) : (
        <>
          <UsageCell
            value={`${last.cpuPct.toFixed(1)}%`}
            line={samples.map((s) => s.cpuPct)}
            times={samples.map((s) => s.time)}
            floor={100}
            label="CPU"
          />
          <UsageCell
            value={fmtSize(last.memUsage)}
            line={samples.map((s) => s.memUsage)}
            times={samples.map((s) => s.time)}
            label="Memory"
          />
          <span className="hidden whitespace-nowrap font-mono text-xs text-slate-400 sm:block">
            ↓ {rate(last.netInRate)} ↑ {rate(last.netOutRate)}
          </span>
        </>
      )}
    </div>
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

/** Live use of every container on the host together, for the dashboard. */
export function HostUsageCard({
  snapshots,
  cpuCores,
  memTotal
}: {
  snapshots: StatsSnapshot[];
  cpuCores: number;
  memTotal: number;
}) {
  const samples = groupSeries(snapshots, () => true).slice(1);
  const last = samples[samples.length - 1];
  const memPct = (s: StatsSample) => (memTotal > 0 ? (s.memUsage / memTotal) * 100 : 0);
  return (
    <Card
      title="Resource usage"
      className="mb-6"
      action={<span className="text-xs text-slate-500">all containers · last 2 min · every 2 s</span>}
    >
      {!last ? (
        <p className="text-sm text-slate-500">Waiting for the first samples…</p>
      ) : (
        <UsageTiles
          samples={samples}
          windowMs={HISTORY_MS}
          cpuCores={cpuCores || undefined}
          memoryFloor={memTotal || undefined}
          memoryDetail={(s) => (memTotal > 0 ? `of ${fmtSize(memTotal)} (${memPct(s).toFixed(1)}%)` : '')}
          memoryExtra={(s) => (memTotal > 0 ? <Progress value={memPct(s)} className="mt-2" /> : null)}
        />
      )}
    </Card>
  );
}
