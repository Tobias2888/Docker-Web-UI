import { EventEmitter } from 'node:events';
import type Docker from 'dockerode';
import { containerHealth, portMappings, type PortMapping } from '../dockerclient/client';
import { driverForStack } from '../environments/registry';
import type { ComposeProcess } from '../environments/types';
import { conflict, badRequest, errorMessage } from '../lib/errors';
import { scrubSecretsInText } from '../lib/redact';
import type { Stack } from '../db/repos/stacks';
import { updateStackStatus, findStackById } from '../db/repos/stacks';
import { createJob, appendJobOutput, finishJob } from '../db/repos/jobs';
import { audit } from '../audit';
import * as manager from './manager';
import { notify } from '../notifications/dispatch';

export interface ContainerStatus {
  id: string;
  name: string;
  image: string;
  state: string;
  health: string | null;
  restarting: boolean;
  ports: PortMapping[];
  mounts: ContainerMount[];
}

/** A volume or host folder mounted into a container. */
export interface ContainerMount {
  type: string;
  /** Volume name (volumes only). */
  name: string | null;
  /** Host path (bind mounts) or the volume's folder on the host. */
  source: string;
  destination: string;
  readOnly: boolean;
}

export function containerMounts(mounts: Docker.ContainerInfo['Mounts'] | undefined): ContainerMount[] {
  return (mounts ?? [])
    .map((m) => ({
      type: m.Type,
      name: m.Name ?? null,
      source: m.Source,
      destination: m.Destination,
      readOnly: !m.RW
    }))
    .sort((a, b) => a.destination.localeCompare(b.destination));
}

export type JobEvent =
  | { type: 'log'; stream: 'stdout' | 'stderr'; line: string; ts: number }
  | { type: 'status'; containers: ContainerStatus[]; ts: number }
  | { type: 'done'; exitCode: number; ok: boolean; durationMs: number };

/** Running (and just finished) deploys, by stack id: names repeat across environments. */
const activeJobs = new Map<number, ActiveJob>();

export function getActiveJob(stackId: number): ActiveJob | null {
  return activeJobs.get(stackId) ?? null;
}

/** Who started a deploy job, recorded in the audit log for its start and its outcome. */
export interface JobActor {
  type: 'user' | 'token' | 'system';
  /** User or token id; null for system actors. */
  id: number | null;
  label: string | null;
  ip?: string | null;
}

const MAX_REPLAY = 5000;

const PULL_LINE_RE =
  /^\s*([0-9a-f]{12})\s+(Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)\b/;

/**
 * Events with the same key replace each other in the replay: only the latest container statuses and the latest
 * line per layer and pull phase matter. Pulls repeat those so often that they would push out everything else.
 */
function replayKey(e: JobEvent): string | null {
  if (e.type === 'status') return 'status';
  const m = e.type === 'log' ? PULL_LINE_RE.exec(e.line) : null;
  return m && `${m[1]} ${m[2]}`;
}

export class ActiveJob {
  readonly stack: Stack;
  actor: JobActor = { type: 'system', id: null, label: null };
  pull: manager.PullPolicy | null = null;
  readonly startedAt = Date.now();
  readonly action: 'up' | 'down';
  readonly id: number;
  private emitter = new EventEmitter();
  /** What a viewer joining later (or reloading the page) is sent first. Setting a key again keeps its place. */
  private replay = new Map<string | number, JobEvent>();
  private nextReplayKey = 0;
  private _done = false;
  private _exitCode: number | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private statuses: ContainerStatus[] = [];

  constructor(stack: Stack, action: 'up' | 'down', id: number) {
    this.stack = stack;
    this.action = action;
    this.id = id;
  }

  get done() {
    return this._done;
  }
  get exitCode() {
    return this._exitCode;
  }

  on(listener: (e: JobEvent) => void): () => void {
    this.emitter.on('event', listener);
    for (const e of this.replay.values()) listener(e);
    return () => {
      this.emitter.off('event', listener);
      if (this.emitter.listenerCount('event') === 0) this.stopPoller();
    };
  }

  private emit(e: JobEvent) {
    this.replay.set(replayKey(e) ?? this.nextReplayKey++, e);
    if (this.replay.size > MAX_REPLAY) {
      const [oldest] = this.replay.keys();
      this.replay.delete(oldest);
    }
    this.emitter.emit('event', e);
  }

  log(stream: 'stdout' | 'stderr', line: string) {
    this.emit({ type: 'log', stream, line: scrubSecretsInText(line), ts: Date.now() });
  }

  setStatuses(containers: ContainerStatus[]) {
    this.statuses = containers;
    this.emit({ type: 'status', containers, ts: Date.now() });
  }

  lastStatuses() {
    return this.statuses;
  }

  finish(exitCode: number) {
    this._done = true;
    this._exitCode = exitCode;
    this.stopPoller();
    this.emit({ type: 'done', exitCode, ok: exitCode === 0, durationMs: Date.now() });
  }

  startPoller(fn: () => void, ms = 1000) {
    const t = setInterval(fn, ms);
    t.unref?.();
    this.timers.push(t);
  }

  stopPoller() {
    this.timers.forEach((t) => clearInterval(t));
    this.timers = [];
  }
}

export async function containerStatusesForProject(docker: Docker, stackName: string): Promise<ContainerStatus[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`com.docker.compose.project=${stackName}`] })
  });
  const out: ContainerStatus[] = [];
  for (const c of containers) {
    const health = await containerHealth(docker, c);
    out.push({
      id: c.Id.slice(0, 12),
      name: c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12),
      image: c.Image,
      state: c.State,
      health,
      restarting: c.State === 'restarting',
      ports: portMappings(c.Ports),
      mounts: containerMounts(c.Mounts)
    });
  }
  return out;
}

export async function startJob(
  target: Pick<Stack, 'id'>,
  action: 'up' | 'down',
  actor: JobActor,
  opts: { env?: Record<string, string>; pull?: manager.PullPolicy } = {}
): Promise<ActiveJob> {
  // Re-read: the caller's copy may predate a compose file or flag change.
  const stack = await findStackById(target.id);
  if (!stack) throw badRequest('Stack not found');
  try {
    // Overrides are written into the stack's .env: a line break or bad name would smuggle in other variables.
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        throw badRequest(`Invalid environment variable name '${k.slice(0, 64)}'`);
      if (/[\r\n\0]/.test(String(v))) throw badRequest(`Value of ${k} contains a line break`);
    }
    const driver = driverForStack(stack); // throws for a disabled or unknown server
    if (action === 'up' && stack.allow_build && driver.kind !== 'local')
      throw badRequest('Building images is only supported on the local server so far');
    // Deploying the stack Docker Web UI runs in replaces the container running the deploy halfway through.
    const own = await driver
      .docker()
      .listContainers({ all: true, filters: JSON.stringify({ label: [`com.docker.compose.project=${stack.name}`] }) })
      .then((cs) => cs.some((c) => driver.isOwnContainer(c.Id)))
      .catch(() => false);
    if (own)
      throw badRequest(
        'This stack runs Docker Web UI itself: deploying it from here would stop Docker Web UI in the middle of ' +
          'the deploy. Update it under Admin → Updates, or on the host: docker compose pull && docker compose up -d'
      );
    if (activeJobs.has(stack.id)) throw conflict('A deployment for this stack is already running');
    if (action === 'up') {
      if (!stack.compose_yaml || !stack.compose_yaml.trim()) throw badRequest('Stack has no compose manifest yet');
      await manager.validateStackYaml(stack, stack.compose_yaml, withOverrides(manager.envContentFor(stack), opts.env));
    } else if (!stack.compose_yaml || !stack.compose_yaml.trim()) {
      throw badRequest('Stack has no compose manifest; cannot run down');
    }
  } catch (err) {
    // A refused deploy (policy violation, one already running) is still an attempt worth recording.
    await audit({
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
      ip: actor.ip ?? null,
      action: `stack.${action}.rejected`,
      resource: 'stack',
      resourceId: stack.name,
      detail: { reason: errorMessage(err) }
    });
    throw err;
  }

  await updateStackStatus(stack.id, 'running', null);
  const jobRow = await createJob({
    stackId: stack.id,
    action,
    userId: actor.type === 'user' ? actor.id : null,
    label: actor.type === 'token' ? `token:${actor.label}` : actor.label
  });
  const job = new ActiveJob(stack, action, jobRow.id);
  job.actor = actor;
  job.pull = action === 'up' ? (opts.pull ?? 'always') : null;
  activeJobs.set(stack.id, job);

  void runJob(job, action, actor, opts.env ?? null, opts.pull ?? 'always');

  return job;
}

/** The stack's .env with the variables a deploy was started with in place of its own. */
function withOverrides(envText: string | null, extra?: Record<string, string> | null): string | null {
  const keys = Object.keys(extra ?? {});
  if (!extra || keys.length === 0) return envText;
  const lines = (envText ?? '').split('\n').filter((l) => {
    const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    return l.trim() && (!m || !keys.includes(m[1]));
  });
  return [...lines, ...keys.map((k) => `${k}=${extra[k]}`)].join('\n') + '\n';
}

async function runJob(
  job: ActiveJob,
  action: 'up' | 'down',
  actor: JobActor,
  extraEnv: Record<string, string> | null,
  pull: manager.PullPolicy
) {
  const stack = job.stack;
  const envText = withOverrides(manager.envContentFor(stack), extraEnv);
  let preflightOk = false;
  try {
    await manager.ensureStackFiles(stack, stack.compose_yaml, envText);
    await manager.syncDockerConfig();
    if (action === 'up') await manager.validateResolved(stack, envText !== null);
    preflightOk = true;
  } catch (err) {
    const text = `could not prepare the deploy: ${errorMessage(err)}`;
    for (const line of text.split('\n')) job.log('stderr', line);
    await appendJobOutput(job.id, `${scrubSecretsInText(text)}\n`).catch(() => {});
  }

  if (!preflightOk) {
    await finishUp(job, 1);
    return;
  }

  notify('deploy.started', { stack: stack.name, action, actor: actor.label });
  await audit({
    actorType: actor.type,
    actorId: actor.id,
    actorLabel: actor.label,
    ip: actor.ip ?? null,
    action: `stack.${action}`,
    resource: 'stack',
    resourceId: stack.name,
    detail: {
      job: job.id,
      ...(job.pull ? { pull: job.pull } : {}),
      ...(extraEnv ? { envKeys: Object.keys(extraEnv) } : {})
    }
  });

  let child: ComposeProcess;
  try {
    child = driverForStack(stack).runCompose(stack.name, {
      action,
      pull,
      withEnvFile: envText !== null,
      build: stack.allow_build
    });
  } catch (err) {
    job.log('stderr', `could not start compose: ${errorMessage(err)}`);
    await finishUp(job, 1);
    return;
  }

  // Stored output is written in order, one append at a time, and awaited before the job finishes.
  let persisted: Promise<void> = Promise.resolve();
  const persist = (line: string) => {
    // Per-layer pull progress is repeated on every update; live viewers render it as bars, history does not need it.
    if (isTransientPullLine(line)) return;
    const text = scrubSecretsInText(line) + '\n';
    persisted = persisted.then(() => appendJobOutput(job.id, text).catch(() => {}));
  };
  const stdout = lineSplitter((line) => {
    job.log('stdout', line);
    persist(line);
  });
  const stderr = lineSplitter((line) => {
    job.log('stderr', line);
    persist(line);
  });
  child.stdout?.on('data', (buf: Buffer) => stdout.push(buf.toString()));
  child.stderr?.on('data', (buf: Buffer) => stderr.push(buf.toString()));

  job.startPoller(async () => {
    try {
      job.setStatuses(await containerStatusesForProject(driverForStack(stack).docker(), stack.name));
    } catch {
      // transient errors are fine
    }
  });

  let closed = false;
  const close = async (code: number | null) => {
    if (closed) return;
    closed = true;
    stdout.flush();
    stderr.flush();
    await persisted;
    await finishUp(job, code ?? 1);
  };
  child.on('close', close);
  child.on('error', (err) => {
    job.log('stderr', `docker error: ${err.message}`);
    void close(1);
  });
}

/** Calls `onLine` for each complete line; output chunks can end mid-line. */
export function lineSplitter(onLine: (line: string) => void) {
  let rest = '';
  return {
    push(chunk: string) {
      const parts = (rest + chunk).split(/\r?\n|\r/);
      rest = parts.pop() ?? '';
      for (const p of parts) if (p.trim()) onLine(p);
    },
    flush() {
      if (rest.trim()) onLine(rest);
      rest = '';
    }
  };
}

const TRANSIENT_PULL_RE = /^\s*[0-9a-f]{12}\s+(Pulling fs layer|Waiting|Downloading|Verifying Checksum|Extracting)\b/;

/** Layer progress lines compose repeats while pulling (the final "Pull complete" etc. are kept). */
export const isTransientPullLine = (line: string) => TRANSIENT_PULL_RE.test(line);

async function finishUp(job: ActiveJob, code: number) {
  try {
    job.setStatuses(await containerStatusesForProject(driverForStack(job.stack).docker(), job.stack.name));
  } catch {
    // best effort: final statuses are refreshed by the next poll anyway
  }
  const ok = code === 0;
  job.finish(code);
  if (ok) {
    await updateStackStatus(job.stack.id, 'success', null);
    await finishJob(job.id, 'success');
    notify('deploy.succeeded', { stack: job.stack.name, action: job.action });
  } else {
    await updateStackStatus(job.stack.id, 'failed', 'deploy exited with code ' + code);
    await finishJob(job.id, 'failed');
    notify('deploy.failed', { stack: job.stack.name, action: job.action, exitCode: code });
  }
  // The outcome is attributed to whoever started the job.
  await audit({
    actorType: job.actor.type,
    actorId: job.actor.id,
    actorLabel: job.actor.label,
    ip: job.actor.ip ?? null,
    action: `stack.${job.action}.${ok ? 'succeeded' : 'failed'}`,
    resource: 'stack',
    resourceId: job.stack.name,
    detail: { job: job.id, exitCode: code, durationMs: Date.now() - job.startedAt }
  });
  activeJobs.delete(job.stack.id);
}
