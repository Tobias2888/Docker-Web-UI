import { useState, type ReactNode } from 'react';
import { fmtSize } from './api';
import { Card, Progress } from './ui';
import { useContainerStats, type StatsSample } from './ws';

/**
 * Live CPU, memory, network and disk use of one container: a stat tile per measure with the current value and a
 * two-minute sparkline. Hovering (or touching) a sparkline shows the value at that moment in the tile.
 */

const rate = (bytesPerSec: number) => `${fmtSize(bytesPerSec)}/s`;

export function ContainerUsageCard({ id, memoryLimit }: { id: string; memoryLimit: number }) {
  const { samples: all, connected } = useContainerStats(id);
  // The first sample after connecting has no previous one, so its CPU and rates read 0: leave it out.
  const samples = all.slice(1);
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
        <div className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
          <Tile
            label="CPU"
            samples={samples}
            pick={(s) => s.cpuPct}
            // 100% is one full core; keep that as the scale's floor so small loads look small.
            floor={100}
            value={(s) => `${s.cpuPct.toFixed(1)}%`}
            detail={() => `peak ${Math.max(...samples.map((x) => x.cpuPct)).toFixed(1)}%`}
            hint="100% = one full CPU core"
          />
          <Tile
            label="Memory"
            samples={samples}
            pick={(s) => s.memUsage}
            floor={memoryLimit > 0 ? memoryLimit : undefined}
            value={(s) => fmtSize(s.memUsage)}
            detail={(s) =>
              memoryLimit > 0
                ? `of ${fmtSize(s.memLimit)} limit (${s.memPct.toFixed(1)}%)`
                : `no limit · ${s.memPct.toFixed(1)}% of the host's ${fmtSize(s.memLimit)}`
            }
            extra={(s) => (memoryLimit > 0 ? <Progress value={s.memPct} className="mt-2" /> : null)}
          />
          <Tile
            label="Network"
            samples={samples}
            pick={(s) => s.netInRate + s.netOutRate}
            value={(s) => [`↓ ${rate(s.netInRate)}`, `↑ ${rate(s.netOutRate)}`]}
            detail={(s) => `${fmtSize(s.netIn)} in · ${fmtSize(s.netOut)} out in total`}
            hint="Received and sent per second; the line shows both together"
          />
          <Tile
            label="Disk I/O"
            samples={samples}
            pick={(s) => s.blkReadRate + s.blkWriteRate}
            value={(s) => [`R ${rate(s.blkReadRate)}`, `W ${rate(s.blkWriteRate)}`]}
            detail={(s) => `${fmtSize(s.blkRead)} read · ${fmtSize(s.blkWrite)} written in total`}
            hint="Read and written per second; the line shows both together"
          />
        </div>
      )}
    </Card>
  );
}

function Tile({
  label,
  samples,
  pick,
  floor,
  value,
  detail,
  extra,
  hint
}: {
  label: string;
  samples: StatsSample[];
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
      <Sparkline values={samples.map(pick)} floor={floor} hover={hover} onHover={setHover} label={label} />
    </div>
  );
}

const W = 240;
const H = 48;
const PAD = 2;

/** A single-series line on a zero baseline, with a hairline and dot at the hovered sample. */
function Sparkline({
  values,
  floor = 0,
  hover,
  onHover,
  label
}: {
  values: number[];
  floor?: number;
  hover: number | null;
  onHover: (i: number | null) => void;
  label: string;
}) {
  if (values.length < 2) return <div className="mt-auto h-10 pt-2 sm:h-12" />;
  // Spread over the full two minutes, so the line grows in from the right while history fills up.
  const slots = 120;
  const top = Math.max(floor, ...values) || 1;
  const x = (i: number) => W - PAD - ((values.length - 1 - i) / (slots - 1)) * (W - 2 * PAD);
  const y = (v: number) => H - PAD - (Math.max(0, v) / top) * (H - 2 * PAD);
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = `${line}L${x(values.length - 1).toFixed(1)},${H - PAD}L${x(0).toFixed(1)},${H - PAD}Z`;

  function pointAt(clientX: number, rect: DOMRect) {
    const px = ((clientX - rect.left) / rect.width) * W;
    const i = Math.round(values.length - 1 - ((W - PAD - px) / (W - 2 * PAD)) * (slots - 1));
    onHover(i < 0 || i >= values.length ? null : i);
  }

  const dot = hover !== null && values[hover] !== undefined ? { left: x(hover) / W, top: y(values[hover]) / H } : null;

  return (
    <div className="relative mt-auto pt-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="block h-10 w-full touch-none sm:h-12"
        role="img"
        aria-label={`${label}, last two minutes`}
        onPointerMove={(e) => pointAt(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerDown={(e) => pointAt(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerLeave={() => onHover(null)}
      >
        <line x1={PAD} x2={W - PAD} y1={H - PAD} y2={H - PAD} className="stroke-slate-800" strokeWidth={1} />
        <path d={area} className="fill-cyan-400/10" />
        <path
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
