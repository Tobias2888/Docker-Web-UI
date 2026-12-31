/**
 * Turns `docker compose pull/up` layer progress lines, which compose prints again on every update
 * when not attached to a terminal, e.g.
 *   ` c795bf66a383 Downloading [=====>     ]  70.25MB/112.6MB`
 *   ` 2013d9003084 Download complete 0B`
 * into one state per layer, shown as progress bars instead of hundreds of log lines.
 */
import { useState } from 'react';
import type { ImagePull } from './types';

type Phase = 'waiting' | 'downloading' | 'verifying' | 'downloaded' | 'extracting' | 'done';

export interface LayerState {
  id: string;
  phase: Phase;
  /** Bytes of the current phase (download or extract), when compose reports them. */
  current: number | null;
  total: number | null;
  /** Largest size seen for this layer, used to weight the overall bar. */
  size: number | null;
}

export type Layers = Record<string, LayerState>;

export interface PullState {
  layers: Layers;
  /** Images (services with older compose versions) that are still being pulled. */
  pulling: string[];
  /** Images, or services, that were pulled. */
  pulled: string[];
  /** What will be downloaded, as the registries say; null until the server has asked them. */
  expected: ImagePull[] | null;
}

export const NO_PULL: PullState = { layers: {}, pulling: [], pulled: [], expected: null };

const LAYER_RE =
  /^\s*([0-9a-f]{12})\s+(Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)\b(.*)$/;
/** ` Image nginx:latest Pulling` / `… Pulled`; older compose versions name the service: ` web Pulled`. */
const IMAGE_RE = /^\s*(?:Image\s+)?(\S+)\s+(Pulling|Pulled)\s*$/;
/** Compose starts on the containers once all images are there. */
const PULLS_OVER_RE = /^\s*Container\s+\S+\s+(Creat|Recreat|Start|Running)/;
const BYTES_RE = /([\d.]+)\s*([kMGT]?B)\s*\/\s*([\d.]+)\s*([kMGT]?B)/;
const UNITS: Record<string, number> = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };

const PHASES: Record<string, Phase> = {
  'Pulling fs layer': 'waiting',
  Waiting: 'waiting',
  Downloading: 'downloading',
  'Verifying Checksum': 'verifying',
  'Download complete': 'downloaded',
  Extracting: 'extracting',
  'Pull complete': 'done',
  'Already exists': 'done'
};

const ORDER: Phase[] = ['waiting', 'downloading', 'verifying', 'downloaded', 'extracting', 'done'];

/** Whether a log line is layer pull progress (shown as bars rather than text). */
export const isPullLine = (line: string) => LAYER_RE.test(line);

const toBytes = (n: string, unit: string) => Number(n) * (UNITS[unit] ?? 1);

/** Applies a log line to the pull state; lines that say nothing about pulls leave it as it is. */
export function applyPullLine(state: PullState, line: string): PullState {
  const image = IMAGE_RE.exec(line);
  if (image) return applyImageLine(state, image[1], image[2] === 'Pulled');
  if (PULLS_OVER_RE.test(line)) return settlePull(state);
  const layers = applyLayerLine(state.layers, line);
  return layers === state.layers ? state : { ...state, layers };
}

const isFor = (names: string[], p: ImagePull) => names.includes(p.image) || p.services.some((s) => names.includes(s));

/** Forgets the layers of these images that never came up: Docker had them already after all. */
function dropUnseen({ layers }: PullState, images: ImagePull[], which: (p: ImagePull) => boolean): ImagePull[] {
  return images.map((p) =>
    which(p) ? { ...p, layers: Object.fromEntries(Object.entries(p.layers).filter(([id]) => layers[id])) } : p
  );
}

/** Adds what a pull that just started will download; an earlier step may have pulled the same images. */
export function applySizes(state: PullState, images: ImagePull[]): PullState {
  const expected = [...(state.expected ?? [])];
  for (const p of dropUnseen(state, images, (i) => isFor(state.pulled, i))) {
    const at = expected.findIndex((e) => e.image === p.image);
    if (at < 0) expected.push(p);
    else expected[at] = { ...p, layers: { ...expected[at].layers, ...p.layers } };
  }
  return { ...state, expected };
}

/** Whether the registries named the sizes for every image that is being or was pulled. */
export const sizesKnown = ({ expected, pulling, pulled }: PullState) =>
  !!expected?.length && [...pulling, ...pulled].every((name) => expected.some((p) => isFor([name], p)));

/** No more layers will come. */
export function settlePull(state: PullState): PullState {
  return { ...state, expected: dropUnseen(state, state.expected ?? [], () => true) };
}

const expectedSizes = (expected: ImagePull[] | null): Record<string, number> =>
  Object.assign({}, ...(expected ?? []).map((p) => p.layers));

/** Every layer that was or will be pulled, with its size from the registry where that is known. */
export function allLayers(state: PullState): LayerState[] {
  const { layers, expected } = state;
  const sizes = expectedSizes(expected);
  // Anything else that comes along is information about an image, not part of it.
  const known = sizesKnown(state);
  const toCome = Object.keys(sizes).filter((id) => !layers[id]);
  return [
    ...Object.values(layers).map((l) => ({ ...l, size: sizes[l.id] ?? (known ? null : l.size) })),
    ...toCome.map((id): LayerState => ({ id, phase: 'waiting', current: null, total: null, size: sizes[id] }))
  ];
}

/**
 * Some downloads (image config, attestations) only ever report "Download complete", never "Pull complete".
 * Lines do not say which image a layer belongs to, so all layers are done once no image is being pulled anymore.
 */
function applyImageLine(state: PullState, image: string, isPulled: boolean): PullState {
  const { layers } = state;
  const others = state.pulling.filter((i) => i !== image);
  const pulled = state.pulled.filter((i) => i !== image);
  if (!isPulled) return { ...state, pulling: [...others, image], pulled };
  const expected = state.expected && dropUnseen(state, state.expected, (p) => isFor([image], p));
  const next = { ...state, pulling: others, pulled: [...pulled, image], expected };
  if (others.length > 0 || Object.keys(expectedSizes(expected)).some((id) => !layers[id])) return next;
  const done = Object.values(layers).map((l): LayerState => ({ ...l, phase: 'done', current: null, total: null }));
  return { ...next, layers: Object.fromEntries(done.map((l) => [l.id, l])) };
}

function applyLayerLine(layers: Layers, line: string): Layers {
  const m = LAYER_RE.exec(line);
  if (!m) return layers;
  const [, id, status, rest] = m;
  const prev = layers[id];
  const bytes = BYTES_RE.exec(rest);
  const current = bytes ? toBytes(bytes[1], bytes[2]) : null;
  const total = bytes ? toBytes(bytes[3], bytes[4]) : null;
  const phase = PHASES[status];
  // Lines can arrive out of order across layers but not within one; never move a layer backwards.
  if (prev && ORDER.indexOf(phase) < ORDER.indexOf(prev.phase)) return layers;
  return {
    ...layers,
    [id]: {
      id,
      phase,
      current,
      total,
      size: phase === 'downloading' && total ? total : (prev?.size ?? total)
    }
  };
}

/** 0..1 for one layer: download is 70% of the work, extraction 30%. */
function layerFraction(l: LayerState): number {
  const part = l.current !== null && l.total ? Math.min(1, l.current / l.total) : 0;
  switch (l.phase) {
    case 'waiting':
      return 0;
    case 'downloading':
      return 0.7 * part;
    case 'verifying':
    case 'downloaded':
      return 0.7;
    case 'extracting':
      return 0.7 + 0.3 * part;
    case 'done':
      return 1;
  }
}

/** `known`: the registries named the sizes, so a layer without one is no part of the download. */
export function pullSummary(list: LayerState[], known = false) {
  const sizes = list.map((l) => l.size).filter((s): s is number => !!s);
  const average = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 1;
  let weighted = 0;
  let weights = 0;
  for (const l of list) {
    const w = l.size ?? (known ? 0 : average);
    weighted += w * layerFraction(l);
    weights += w;
  }
  const downloaded = list.reduce(
    (sum, l) =>
      sum + (l.phase === 'downloading' ? (l.current ?? 0) : ORDER.indexOf(l.phase) > 1 && l.size ? l.size : 0),
    0
  );
  return {
    fraction: weights ? weighted / weights : 0,
    done: list.filter((l) => l.phase === 'done').length,
    total: list.length,
    downloaded,
    size: sizes.reduce((a, b) => a + b, 0)
  };
}

export function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} kB`;
  return `${n} B`;
}

const PHASE_LABEL: Record<Phase, string> = {
  waiting: 'Waiting',
  downloading: 'Downloading',
  verifying: 'Verifying',
  downloaded: 'Downloaded',
  extracting: 'Extracting',
  done: 'Done'
};

export function PullProgress({ pull }: { pull: PullState }) {
  const [showAll, setShowAll] = useState(false);
  const list = allLayers(pull);
  if (list.length === 0) return null;
  const s = pullSummary(list, sizesKnown(pull));
  const complete = s.done === s.total;
  const active = list.filter((l) => l.phase !== 'done' && l.phase !== 'waiting');
  const shown = showAll ? list : active;

  return (
    <div className="mb-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <div className="mb-1.5 flex items-baseline justify-between gap-3 text-xs">
        <span className={complete ? 'text-emerald-300' : 'text-slate-300'}>
          {complete ? 'Images pulled' : 'Pulling images'} · {s.done} of {s.total} layers
        </span>
        <span className="shrink-0 whitespace-nowrap font-mono text-slate-500">
          {/* Until the registries answered, the sizes known so far would look like the whole download. */}
          {s.size > 0 && (pull.expected ? `${fmtBytes(s.downloaded)} / ${fmtBytes(s.size)} · ` : 'Adding up sizes… ')}
          {Math.round(s.fraction * 100)}%
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
        <div
          className={`relative h-full overflow-hidden rounded-full transition-all duration-500 ease-out ${
            complete ? 'bg-emerald-500' : 'bg-gradient-to-r from-cyan-500 to-emerald-500'
          }`}
          style={{ width: `${Math.round(s.fraction * 100)}%` }}
        >
          {!complete && <div className="op-shimmer absolute inset-0" />}
        </div>
      </div>

      {shown.length > 0 && (
        <div className="mt-2.5 space-y-1">
          {shown.map((l) => {
            // The row's bar fills cyan with the download, then fills green over it as the layer is extracted.
            const part = l.current !== null && l.total ? Math.min(1, l.current / l.total) : 0;
            const idx = ORDER.indexOf(l.phase);
            const dlPct = l.phase === 'downloading' ? Math.round(part * 100) : idx > 1 ? 100 : 0;
            const exPct = l.phase === 'extracting' ? Math.round(part * 100) : l.phase === 'done' ? 100 : 0;
            return (
              <div
                key={l.id}
                className="grid grid-cols-[4.5rem_1fr_auto] items-center gap-x-2 gap-y-0.5 font-mono text-[11px] sm:grid-cols-[7rem_5.5rem_1fr_9rem]"
              >
                <span className="truncate text-slate-500">{l.id}</span>
                <span className={l.phase === 'done' ? 'text-emerald-400' : 'text-cyan-300'}>
                  {PHASE_LABEL[l.phase]}
                </span>
                <div className="relative col-span-3 row-start-2 h-1 overflow-hidden rounded-full bg-slate-800 sm:col-span-1 sm:row-start-auto">
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-cyan-500 transition-all duration-300"
                    style={{ width: `${dlPct}%` }}
                  />
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-emerald-500 transition-all duration-300"
                    style={{ width: `${exPct}%` }}
                  />
                </div>
                <span className="text-right text-slate-500">
                  {l.current !== null && l.total
                    ? `${fmtBytes(l.current)} / ${fmtBytes(l.total)}`
                    : l.size
                      ? fmtBytes(l.size)
                      : ''}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {list.length > active.length && (
        <button onClick={() => setShowAll((v) => !v)} className="mt-2 text-[11px] text-slate-500 hover:text-slate-300">
          {showAll ? 'Show active layers only' : `Show all ${list.length} layers`}
        </button>
      )}
    </div>
  );
}
