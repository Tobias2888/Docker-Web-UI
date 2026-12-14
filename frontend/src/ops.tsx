/**
 * Tracks long-running start/stop/restart operations so the UI can show a progress bar
 * until containers have *really* reached the target state (stopped, or running and healthy),
 * not just until the HTTP request returned.
 *
 * Operations live in a provider above the routes, so they keep running (and stay visible
 * in the tray) when the user navigates to another page.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, errorMessage, getCurrentEnv } from './api';
import type { ContainerInspect, JobEvent, StackContainer, StackJob } from './types';

/** `pull` is a deploy (compose up) that re-pulls every image first. */
export type OpAction = 'start' | 'stop' | 'restart' | 'kill' | 'pull' | StackJob;
export type OpStatus = 'running' | 'done' | 'failed';

export interface Op {
  key: string;
  /** What is being acted on, e.g. a container or stack name. */
  label: string;
  action: OpAction;
  status: OpStatus;
  /** Current step, e.g. "Waiting for healthcheck…". */
  phase: string;
  /** 0..1 */
  progress: number;
  startedAt: number;
  /** How to pick the op up again after a page reload (kept in sessionStorage while it runs). */
  resume?: ResumeInfo;
  error?: string;
}

/** Result of one poll of the target's state. */
export interface OpCheck {
  /** Units that reached the target state. */
  done: number;
  total: number;
  /** Set when a unit can no longer reach the target state (e.g. exited right after start). */
  failed?: string;
  /** Shown while waiting, e.g. "Waiting for healthcheck (1 of 3)". */
  waiting?: string;
  /** Appended to the final "Started" message, e.g. "1 one-shot container exited". */
  note?: string;
}

/** What an op does, in a form that survives a page reload. `env` is the server it runs on. */
export type ResumeInfo =
  | { kind: 'container'; env: string; id: string; name: string; action: ContainerAction }
  | { kind: 'xstack'; env: string; name: string; action: 'start' | 'stop' | 'restart' }
  | { kind: 'stack'; env: string; name: string; action: StackJob; pullAll?: boolean };

export interface OpSpec {
  key: string;
  label: string;
  action: OpAction;
  /** Performs the action. Resolves when the server reports it finished. */
  perform: () => Promise<void>;
  /** Polls the real state. `settling` is true once the action itself has returned. */
  check: (settling: boolean) => Promise<OpCheck>;
  /** Whether `check` is meaningful while `perform` is still in flight (false for restart: still "running"). */
  checkDuringPerform?: boolean;
  /** Typical duration in ms, drives the bar while there is no measurable progress. */
  expectedMs?: number;
  /** Called once the operation is finished, successfully or not. */
  onSettled?: () => void;
  /** Enough to rebuild the spec after a reload; the action is not sent again then, only watched. */
  resume?: ResumeInfo;
}

const POLL_MS = 700;
/** How long to wait after the action returned for the target state (e.g. healthcheck). */
const SETTLE_TIMEOUT_MS = 120_000;
const DONE_LINGER_MS = 2500;

const PRESENT: Record<OpAction, string> = {
  start: 'Starting',
  stop: 'Stopping',
  restart: 'Restarting',
  kill: 'Killing',
  up: 'Deploying',
  pull: 'Pulling images & deploying',
  down: 'Taking down',
  backup: 'Backing up',
  restore: 'Restoring backup',
  rollback: 'Rolling back'
};
const PAST: Record<OpAction, string> = {
  start: 'Started',
  stop: 'Stopped',
  restart: 'Restarted',
  kill: 'Killed',
  up: 'Deployed',
  pull: 'Pulled & deployed',
  down: 'Taken down',
  backup: 'Backed up',
  restore: 'Backup restored',
  rollback: 'Rolled back'
};

interface OpsContextValue {
  ops: Op[];
  run: (spec: OpSpec, resumedAt?: number) => Promise<boolean>;
  get: (key: string) => Op | undefined;
  dismiss: (key: string) => void;
}

const OpsContext = createContext<OpsContextValue | null>(null);

const OPS_KEY = 'dwui.ops';
/** Older saved ops are not resumed: whatever they did is long over. */
const RESUME_MAX_AGE_MS = 15 * 60_000;

interface SavedOp {
  resume: ResumeInfo;
  startedAt: number;
}

function loadSavedOps(): SavedOp[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(OPS_KEY) ?? '[]') as SavedOp[];
    return Array.isArray(saved) ? saved.filter((o) => o?.resume && Date.now() - o.startedAt < RESUME_MAX_AGE_MS) : [];
  } catch {
    return [];
  }
}

/** Rebuilds an op after a reload: it only watches, the action itself was already sent. */
function specFromResume(r: ResumeInfo): OpSpec {
  switch (r.kind) {
    case 'container':
      return containerOp(r.id, r.name, r.action, undefined, { env: r.env, resumed: true });
    case 'xstack':
      return externalStackOp(r.name, r.action, undefined, { env: r.env, resumed: true });
    case 'stack':
      return stackDeployOp(r.name, r.action, { pullAll: r.pullAll, env: r.env, resumed: true });
  }
}

/** An API path on a given server (ops keep the server they started on, whatever is selected later). */
const onEnv = (env: string, path: string) => `/api/envs/${env}${path.slice(4)}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Time-based progress that approaches `cap` but never reaches it. */
const creep = (elapsed: number, expected: number, cap: number) => cap * (1 - Math.exp(-elapsed / expected));

export function OpsProvider({ children }: { children: ReactNode }) {
  const [ops, setOps] = useState<Op[]>([]);
  const active = useRef(new Set<string>());

  const patch = useCallback((key: string, p: Partial<Op>) => {
    setOps((prev) =>
      prev.map((o) => (o.key === key ? { ...o, ...p, progress: Math.max(o.progress, p.progress ?? 0) } : o))
    );
  }, []);

  const dismiss = useCallback((key: string) => setOps((prev) => prev.filter((o) => o.key !== key)), []);

  const run = useCallback(
    async (spec: OpSpec, resumedAt?: number): Promise<boolean> => {
      if (active.current.has(spec.key)) return false;
      active.current.add(spec.key);
      const startedAt = resumedAt ?? Date.now();
      const expected = spec.expectedMs ?? (spec.action === 'stop' || spec.action === 'restart' ? 6000 : 3000);
      setOps((prev) => [
        ...prev.filter((o) => o.key !== spec.key),
        {
          key: spec.key,
          label: spec.label,
          action: spec.action,
          status: 'running',
          phase: `${PRESENT[spec.action]}…`,
          progress: 0.03,
          startedAt,
          resume: spec.resume
        }
      ]);

      let performed = false;
      let performError: unknown = null;
      const performing = spec
        .perform()
        .then(() => {
          performed = true;
        })
        .catch((e: unknown) => {
          performError = e;
        });

      let ok = false;
      try {
        // Phase 1: the action itself. Show measured progress where we can, time-based otherwise.
        while (!performed && performError === null) {
          let measured = 0;
          let waiting: string | undefined;
          if (spec.checkDuringPerform) {
            try {
              const c = await spec.check(false);
              if (c.total > 0) measured = (c.done / c.total) * 0.85;
              waiting = c.total > 1 ? `${PRESENT[spec.action]}… ${c.done} of ${c.total}` : undefined;
            } catch {
              // transient, keep going
            }
          }
          patch(spec.key, {
            progress: Math.max(measured, creep(Date.now() - startedAt, expected, 0.7)),
            phase: waiting ?? `${PRESENT[spec.action]}…`
          });
          await Promise.race([performing, sleep(POLL_MS)]);
        }
        if (performError !== null) throw performError;

        // Phase 2: wait until the state is really reached (e.g. the healthcheck passed).
        const settleStart = Date.now();
        let note: string | undefined;
        for (;;) {
          let c: OpCheck | null = null;
          try {
            c = await spec.check(true);
          } catch {
            // transient
          }
          if (c?.failed) throw new Error(c.failed);
          if (c && c.done >= c.total) {
            note = c.note;
            break;
          }
          if (Date.now() - settleStart > SETTLE_TIMEOUT_MS) {
            throw new Error(c?.waiting ? `Timed out: ${c.waiting}` : 'Timed out waiting for the target state');
          }
          const measured = c && c.total > 0 ? 0.7 + (c.done / c.total) * 0.25 : 0.7;
          patch(spec.key, {
            progress: Math.max(measured, 0.7 + creep(Date.now() - settleStart, 15_000, 0.28)),
            phase: c?.waiting ?? 'Verifying…'
          });
          await sleep(POLL_MS);
        }
        ok = true;
        patch(spec.key, {
          status: 'done',
          progress: 1,
          phase: note ? `${PAST[spec.action]} · ${note}` : PAST[spec.action]
        });
        setTimeout(() => {
          setOps((prev) =>
            prev.filter((o) => !(o.key === spec.key && o.status === 'done' && o.startedAt === startedAt))
          );
        }, DONE_LINGER_MS);
      } catch (e) {
        patch(spec.key, { status: 'failed', phase: 'Failed', error: errorMessage(e) });
      } finally {
        active.current.delete(spec.key);
        spec.onSettled?.();
      }
      return ok;
    },
    [patch]
  );

  // Before the effect that saves: on load that one sees no ops yet and clears what was saved.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    for (const { resume, startedAt } of loadSavedOps()) void run(specFromResume(resume), startedAt);
  }, [run]);

  // Running ops survive a reload (F5) of this tab: saved here, picked up again above.
  useEffect(() => {
    const saved: SavedOp[] = ops
      .filter((o) => o.status === 'running' && o.resume)
      .map((o) => ({ resume: o.resume!, startedAt: o.startedAt }));
    if (saved.length) sessionStorage.setItem(OPS_KEY, JSON.stringify(saved));
    else sessionStorage.removeItem(OPS_KEY);
  }, [ops]);

  const value = useMemo<OpsContextValue>(
    () => ({ ops, run, dismiss, get: (key) => ops.find((o) => o.key === key) }),
    [ops, run, dismiss]
  );

  return (
    <OpsContext.Provider value={value}>
      {children}
      <OpsTray ops={ops} onDismiss={dismiss} />
    </OpsContext.Provider>
  );
}

export function useOps(): OpsContextValue {
  const ctx = useContext(OpsContext);
  if (!ctx) throw new Error('useOps must be used inside <OpsProvider>');
  return ctx;
}

/** Whether an op is in progress (a finished or failed op does not block new actions). */
export const isActive = (op: Op | undefined) => op?.status === 'running';

// ---------- op specs ----------

export const containerKey = (id: string, env = getCurrentEnv()) => `container:${env}:${id.slice(0, 12)}`;

type ContainerAction = 'start' | 'stop' | 'restart' | 'kill';

function reached(action: OpAction, state: string, health: string | null | undefined): boolean {
  if (action === 'stop' || action === 'kill' || action === 'down') return state !== 'running' && state !== 'restarting';
  return state === 'running' && health !== 'starting';
}

/** A single container action, finished once the container is stopped, or running and healthy. */
interface ResumeOpts {
  /** Server the op runs on; the selected one by default. */
  env?: string;
  /** Rebuilt after a reload: do not send the action again, only watch. */
  resumed?: boolean;
}

export function containerOp(
  id: string,
  name: string,
  action: ContainerAction,
  onSettled?: () => void,
  { env = getCurrentEnv(), resumed = false }: ResumeOpts = {}
): OpSpec {
  return {
    key: containerKey(id, env),
    label: name,
    action,
    resume: { kind: 'container', env, id, name, action },
    perform: async () => {
      if (!resumed) await api.post(onEnv(env, `/api/containers/${id}/${action}`));
    },
    checkDuringPerform: false,
    check: async () => {
      // A kill is immediate; with a restart policy Docker may bring the container right back, which is expected.
      if (action === 'kill') return { done: 1, total: 1 };
      const insp = await api.get<ContainerInspect>(onEnv(env, `/api/containers/${id}`));
      const state = insp.State?.Status ?? 'unknown';
      const health = insp.State?.Health?.Status ?? null;
      const wantsRunning = action === 'start' || action === 'restart';
      if (wantsRunning && (state === 'exited' || state === 'dead')) {
        return { done: 0, total: 1, failed: `${name} exited right after starting (exit code ${insp.State?.ExitCode})` };
      }
      if (wantsRunning && state === 'restarting') {
        return { done: 0, total: 1, failed: `${name} keeps crashing (Docker is restarting it)` };
      }
      if (wantsRunning && health === 'unhealthy') {
        return { done: 0, total: 1, failed: `${name} is running but unhealthy` };
      }
      return {
        done: reached(action, state, health) ? 1 : 0,
        total: 1,
        waiting: health === 'starting' ? 'Waiting for healthcheck…' : state === 'restarting' ? 'Restarting…' : undefined
      };
    },
    onSettled
  };
}

/**
 * Counts how many of a stack's containers reached the target state.
 * Once the action has returned, containers that exited again are left out: stacks often have
 * one-shot containers (init, migrations) that exit by design, so they must not block or fail the op.
 */
function stackCheck(action: OpAction, all: StackContainer[], settling: boolean): OpCheck {
  const wantsRunning = action === 'start' || action === 'restart' || action === 'up' || action === 'pull';
  const exited = all.filter((c) => c.state === 'exited' || c.state === 'dead');
  const containers = wantsRunning && settling ? all.filter((c) => !exited.includes(c)) : all;
  const total = containers.length;
  const done = containers.filter((c) => reached(action, c.state, c.health)).length;
  const note =
    wantsRunning && settling && exited.length
      ? `${exited.length} container${exited.length > 1 ? 's' : ''} exited (${exited.map((c) => c.name).join(', ')})`
      : undefined;
  if (wantsRunning) {
    const looping = settling ? containers.find((c) => c.state === 'restarting') : undefined;
    if (looping) return { done, total, failed: `${looping.name} keeps crashing (Docker is restarting it)` };
    const unhealthy = containers.find((c) => c.health === 'unhealthy');
    if (unhealthy) return { done, total, failed: `${unhealthy.name} is unhealthy` };
    const healthWaiting = containers.filter((c) => c.state === 'running' && c.health === 'starting').length;
    if (healthWaiting) return { done, total, note, waiting: `Waiting for healthcheck (${done} of ${total} ready)` };
  }
  return { done, total, note, waiting: `${done} of ${total} containers ready` };
}

export const externalStackKey = (name: string, env = getCurrentEnv()) => `xstack:${env}:${name}`;

/** start/stop/restart of all containers of a compose project created outside this app. */
export function externalStackOp(
  name: string,
  action: 'start' | 'stop' | 'restart',
  onSettled?: () => void,
  { env = getCurrentEnv(), resumed = false }: ResumeOpts = {}
): OpSpec {
  const base = onEnv(env, `/api/external-stacks/${encodeURIComponent(name)}`);
  return {
    key: externalStackKey(name, env),
    label: name,
    action,
    resume: { kind: 'xstack', env, name, action },
    perform: async () => {
      if (!resumed) await api.post(`${base}/${action}`);
    },
    checkDuringPerform: action !== 'restart',
    expectedMs: action === 'start' ? 4000 : 8000,
    check: async (settling) =>
      stackCheck(action, (await api.get<{ containers: StackContainer[] }>(base)).containers, settling),
    onSettled
  };
}

export const stackKey = (name: string, env = getCurrentEnv()) => `stack:${env}:${name}`;

/** A job of a managed stack (compose up/down, a backup …): waits for it, then for the containers. */
export function stackDeployOp(
  name: string,
  action: StackJob,
  opts: {
    onSettled?: () => void;
    onJobStarted?: () => void;
    pullAll?: boolean;
    /** What starts the job, if not a deploy. */
    request?: { path: string; body?: object };
  } & ResumeOpts = {}
): OpSpec {
  const env = opts.env ?? getCurrentEnv();
  const pull = action === 'up' ? (opts.pullAll ? 'always' : 'missing') : undefined;
  return {
    key: stackKey(name, env),
    label: name,
    action: opts.pullAll ? 'pull' : action,
    resume: { kind: 'stack', env, name, action, pullAll: opts.pullAll },
    perform: async () => {
      // After a reload the deploy is already running on the server: just follow it to the end.
      if (!opts.resumed) {
        const { path, body } = opts.request ?? { path: `/api/stacks/${name}/deploy`, body: { action, pull } };
        await api.post(onEnv(env, path), body ?? {});
        opts.onJobStarted?.();
      }
      await new Promise<void>((resolve, reject) => {
        const es = new EventSource(onEnv(env, `/api/stacks/${name}/stream`));
        es.onmessage = (ev) => {
          const msg = JSON.parse(ev.data as string) as JobEvent;
          if (msg.type !== 'done') return;
          es.close();
          if (msg.ok) resolve();
          else
            reject(
              new Error(
                action === 'up' || action === 'down'
                  ? `compose ${action} failed${msg.exitCode !== undefined ? ` (exit code ${msg.exitCode})` : ''}`
                  : `${PRESENT[action]} failed: see the output`
              )
            );
        };
        es.onerror = () => {
          es.close();
          // The stream ended without a result: let the state check decide.
          resolve();
        };
      });
    },
    checkDuringPerform: action === 'down',
    expectedMs: opts.pullAll ? 45_000 : action === 'down' ? 8000 : 15_000,
    check: async (settling) => {
      const r = await api.get<{ containers: StackContainer[]; deploying: boolean }>(
        onEnv(env, `/api/stacks/${name}/status`)
      );
      if (r.deploying) return { done: 0, total: 1, waiting: 'Waiting for compose…' };
      if (action === 'backup') return { done: 1, total: 1 };
      // After "down" the containers are removed, so an empty list means done.
      return stackCheck(action === 'down' ? 'down' : 'up', r.containers, settling);
    },
    onSettled: opts.onSettled
  };
}

// ---------- UI ----------

const BAR_TONE: Record<OpStatus, string> = {
  running: 'bg-gradient-to-r from-cyan-500 to-emerald-500',
  done: 'bg-emerald-500',
  failed: 'bg-rose-500'
};

/** A slim progress bar for an op, for use inline (table rows, headers). */
export function OpBar({ op, className = '' }: { op: Op; className?: string }) {
  return (
    <div className={`h-1.5 w-full overflow-hidden rounded-full bg-slate-800 ${className}`}>
      <div
        className={`relative h-full overflow-hidden rounded-full transition-all duration-700 ease-out ${BAR_TONE[op.status]}`}
        style={{ width: `${Math.round((op.status === 'failed' ? 1 : op.progress) * 100)}%` }}
      >
        {op.status === 'running' && <div className="op-shimmer absolute inset-0" />}
      </div>
    </div>
  );
}

/** Inline status: phase text plus bar. Renders nothing when there is no op. */
export function OpInline({ op, className = '' }: { op: Op | undefined; className?: string }) {
  if (!op) return null;
  const text =
    op.status === 'failed'
      ? (op.error ?? 'Failed')
      : `${op.phase}${op.status === 'running' ? ` ${Math.round(op.progress * 100)}%` : ''}`;
  return (
    <div className={`min-w-[8rem] ${className}`} title={op.error}>
      <div
        className={`mb-1 truncate text-xs ${op.status === 'failed' ? 'text-rose-300' : op.status === 'done' ? 'text-emerald-300' : 'text-cyan-300'}`}
      >
        {text}
      </div>
      <OpBar op={op} />
    </div>
  );
}

function OpsTray({ ops, onDismiss }: { ops: Op[]; onDismiss: (key: string) => void }) {
  if (ops.length === 0) return null;
  return (
    <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-4 right-4 z-[90] space-y-2 sm:left-auto sm:w-80">
      {ops.map((op) => (
        <div key={op.key} className="rounded-lg border border-slate-700 bg-slate-900/95 p-3 shadow-2xl backdrop-blur">
          <div className="mb-1.5 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-slate-100">{op.label}</div>
              <div
                className={`text-xs ${op.status === 'failed' ? 'text-rose-300' : op.status === 'done' ? 'text-emerald-300' : 'text-slate-400'}`}
              >
                {op.status === 'failed' ? op.error : op.phase}
              </div>
            </div>
            {op.status === 'running' ? (
              <span className="shrink-0 font-mono text-xs text-slate-400">{Math.round(op.progress * 100)}%</span>
            ) : (
              <button
                onClick={() => onDismiss(op.key)}
                className="shrink-0 text-slate-500 hover:text-slate-300"
                aria-label="Dismiss"
              >
                ✕
              </button>
            )}
          </div>
          <OpBar op={op} />
        </div>
      ))}
    </div>
  );
}

/** Keeps a page's data fresh while one of the given ops is running, so status badges move along with the bar. */
export function useRefreshWhileRunning(running: boolean, reload: () => void, everyMs = 1500) {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => reloadRef.current(), everyMs);
    return () => clearInterval(t);
  }, [running, everyMs]);
}
