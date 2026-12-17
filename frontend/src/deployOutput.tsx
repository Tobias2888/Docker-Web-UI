import { useEffect, useMemo, useRef, useState } from 'react';
import { PullProgress, type Layers } from './pullProgress';
import { Badge, Button, Card } from './ui';
import type { StackJob } from './types';

/**
 * The output of a deploy. `docker compose` prints a line for every step of every container, network, volume and
 * image; here each of them is one tile that shows where it is. Anything else compose says is kept as text.
 */

/** How the deploy went; `lost` if the connection broke before its end was known. */
export type DeployResult = 'running' | 'ok' | 'failed' | 'lost';

type Kind = 'Image' | 'Network' | 'Volume' | 'Folder' | 'File' | 'Container';
type Tone = 'active' | 'pending' | 'done' | 'failed';

interface Resource {
  kind: Kind;
  name: string;
  status: string;
  tone: Tone;
  /** Why it failed. */
  detail: string;
}

const KINDS: { kind: Kind; title: string }[] = [
  { kind: 'Image', title: 'Images' },
  { kind: 'Network', title: 'Networks' },
  { kind: 'Volume', title: 'Volumes' },
  { kind: 'Folder', title: 'Folders' },
  { kind: 'File', title: 'Files' },
  { kind: 'Container', title: 'Containers' }
];

/** Compose's words for a step, with the tone of each and, where compose is terse, a clearer word. */
const STEPS: Record<string, { tone: Tone; label?: string }> = {
  Pulling: { tone: 'active' },
  Pulled: { tone: 'done' },
  Building: { tone: 'active' },
  Built: { tone: 'done' },
  Creating: { tone: 'active' },
  Created: { tone: 'done' },
  Recreate: { tone: 'active', label: 'Recreating' },
  Recreated: { tone: 'pending' },
  Starting: { tone: 'active' },
  Started: { tone: 'done' },
  Restarting: { tone: 'active' },
  Running: { tone: 'done' },
  Waiting: { tone: 'active', label: 'Waiting until healthy' },
  Healthy: { tone: 'done' },
  Exited: { tone: 'done', label: 'Finished' },
  Stopping: { tone: 'active' },
  Stopped: { tone: 'done' },
  Killing: { tone: 'active' },
  Killed: { tone: 'done' },
  Removing: { tone: 'active' },
  Removed: { tone: 'done' },
  // Docker Web UI's own, in the same form.
  'Backing up': { tone: 'active' },
  'Backed up': { tone: 'done' },
  Restoring: { tone: 'active' },
  Restored: { tone: 'done' },
  Skipped: { tone: 'done' },
  Interrupted: { tone: 'failed' },
  Error: { tone: 'failed', label: 'Failed' }
};

/** ` Container shop-db-1  Started`, ` Image x Error failed to resolve …`; older versions: ` web Pulled`. */
const STEP_RE = new RegExp(
  `^\\s*(?:(Image|Network|Volume|Folder|File|Container|Service)\\s+)?"?([^\\s"]+)"?\\s+(${Object.keys(STEPS).join('|')})(?:\\s+(.*))?$`
);

function parseStep(line: string): Resource | null {
  const m = STEP_RE.exec(line);
  if (!m) return null;
  const [, kind, name, word, rest = ''] = m;
  const step = STEPS[word];
  // Without a kind only the steps of an image count, and nothing may follow: it could be any sentence.
  if (!kind && (rest || !/^(Pull|Buil)/.test(word))) return null;
  return {
    kind: !kind || kind === 'Service' ? 'Image' : (kind as Kind),
    name,
    status: word === 'Backed up' && rest ? `${word} · ${rest}` : (step.label ?? word),
    // A created container still has to be started, the others are ready with that.
    tone: kind === 'Container' && word === 'Created' ? 'pending' : step.tone,
    detail: step.tone === 'failed' ? rest.trim() : ''
  };
}

/** The latest state of every resource, in the order they first came up, and the lines that are about none. */
function parseOutput(lines: string[]) {
  const resources = new Map<string, Resource>();
  const other: string[] = [];
  for (const line of lines) {
    const step = parseStep(line);
    if (step) resources.set(`${step.kind} ${step.name}`, step);
    else other.push(line);
  }
  return { resources: [...resources.values()], other };
}

const TITLES: Record<StackJob, string> = {
  up: 'Deploy output',
  down: 'Taking down',
  backup: 'Backup',
  restore: 'Restore',
  rollback: 'Rollback'
};

export function DeployOutput({
  lines,
  layers,
  result,
  project,
  job,
  onClose
}: {
  lines: string[];
  layers: Layers;
  result: DeployResult;
  project: string;
  job: StackJob;
  onClose: () => void;
}) {
  const [raw, setRaw] = useState(false);
  const { resources, other } = useMemo(() => parseOutput(lines), [lines]);
  const finished = resources.filter((r) => r.tone === 'done').length;

  return (
    <Card
      title={
        <span className="flex items-center gap-2.5">
          {TITLES[job]}
          {result === 'running' && <Badge tone="cyan">running</Badge>}
          {result === 'ok' && <Badge tone="green">finished</Badge>}
          {result === 'failed' && <Badge tone="rose">failed</Badge>}
        </span>
      }
      action={
        <div className="flex items-center gap-1">
          {lines.length > 0 && (
            <Button
              variant="ghost"
              onClick={() => setRaw(!raw)}
              title={raw ? 'One tile per container, network, volume and image' : 'Everything docker compose printed'}
            >
              {raw ? 'Tiles' : 'Raw'}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <PullProgress layers={layers} />
      {raw ? (
        <OutputBox lines={lines} />
      ) : (
        <div className="space-y-4">
          {lines.length === 0 && (
            <p className="text-sm text-slate-500">{result === 'running' ? 'Starting…' : 'No output.'}</p>
          )}
          {KINDS.map(({ kind, title }) => {
            const items = resources.filter((r) => r.kind === kind);
            if (items.length === 0) return null;
            return (
              <section key={kind}>
                <h4 className="mb-1.5 text-xs uppercase tracking-wide text-slate-500">{title}</h4>
                <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                  {items.map((r) => (
                    <Tile key={r.name} resource={r} result={result} project={project} />
                  ))}
                </ul>
              </section>
            );
          })}
          {other.length > 0 && <OutputBox lines={other} failed={result === 'failed'} />}
          {result === 'running' && resources.length > 0 && (
            <p className="text-xs text-slate-500" role="status">
              {finished} of {resources.length} done
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

const TILE_TONE: Record<Tone, string> = {
  active: 'border-cyan-500/40 bg-cyan-500/5',
  pending: 'border-slate-800 bg-slate-950/40',
  done: 'border-slate-800 bg-slate-950/40',
  failed: 'border-rose-500/50 bg-rose-500/10'
};

const STATUS_TONE: Record<Tone, string> = {
  active: 'text-cyan-300',
  pending: 'text-slate-400',
  done: 'text-emerald-400',
  failed: 'text-rose-300'
};

function Tile({ resource: r, result, project }: { resource: Resource; result: DeployResult; project: string }) {
  // Once the deploy is over nothing is in progress anymore: a step without an end was cut off, or not reported.
  const tone = r.tone === 'active' && result !== 'running' ? (result === 'ok' ? 'done' : 'pending') : r.tone;
  // "shop-db-1" of the stack "shop" is just "db-1".
  const own = r.kind !== 'Image' && (r.name.startsWith(`${project}-`) || r.name.startsWith(`${project}_`));
  return (
    <li className={`min-w-0 rounded-lg border px-3 py-2 transition-colors duration-300 ${TILE_TONE[tone]}`}>
      <div className="flex items-center gap-2.5">
        <StatusIcon tone={tone} />
        <span className="min-w-0 flex-1 truncate text-sm text-slate-200" title={r.name}>
          {own ? r.name.slice(project.length + 1) : r.name}
        </span>
        <span className={`shrink-0 text-xs ${STATUS_TONE[tone]}`}>{r.status}</span>
      </div>
      {r.detail && <p className="mt-1 break-words pl-6.5 text-xs text-rose-200">{r.detail}</p>}
    </li>
  );
}

function StatusIcon({ tone }: { tone: Tone }) {
  if (tone === 'active')
    return (
      <span
        aria-hidden
        className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-slate-600 border-t-cyan-400"
      />
    );
  if (tone === 'pending')
    return <span aria-hidden className="h-4 w-4 shrink-0 rounded-full border-2 border-slate-600" />;
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className={`h-4 w-4 shrink-0 fill-none stroke-2 ${tone === 'done' ? 'stroke-emerald-400' : 'stroke-rose-400'}`}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={tone === 'done' ? 'M3 8.5 6.5 12 13 4.5' : 'M4 4l8 8M12 4l-8 8'} />
    </svg>
  );
}

/** Plain text that stays at its newest line. */
function OutputBox({ lines, failed = false }: { lines: string[]; failed?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={ref}
      className={`max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border p-3 font-mono text-xs leading-5 [overflow-wrap:anywhere] ${
        failed ? 'border-rose-500/40 bg-rose-500/5 text-rose-100' : 'border-slate-800 bg-slate-950 text-slate-300'
      }`}
    >
      {lines.join('\n')}
    </div>
  );
}
