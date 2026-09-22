import { EventEmitter } from 'node:events';
import { docker } from '../dockerclient/client';
import { conflict, badRequest } from '../lib/errors';
import { scrubSecretsInText } from '../lib/redact';
import type { Stack } from '../db/repos/stacks';
import { updateStackStatus, findStackByName } from '../db/repos/stacks';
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
  ports: string[];
}

export type JobEvent =
  | { type: 'log'; stream: 'stdout' | 'stderr'; line: string; ts: number }
  | { type: 'status'; containers: ContainerStatus[]; ts: number }
  | { type: 'done'; exitCode: number; ok: boolean; durationMs: number };

const activeJobs = new Map<string, ActiveJob>();

export function getActiveJob(stackName: string): ActiveJob | null {
  return activeJobs.get(stackName) ?? null;
}

export class ActiveJob {
  readonly stack: Stack;
  readonly action: 'up' | 'down';
  readonly id: number;
  private emitter = new EventEmitter();
  private buffer: JobEvent[] = [];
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
    for (const e of this.buffer) listener(e);
    return () => {
      this.emitter.off('event', listener);
      if (this.emitter.listenerCount('event') === 0) this.stopPoller();
    };
  }

  private emit(e: JobEvent) {
    this.buffer.push(e);
    if (this.buffer.length > 1200) this.buffer.splice(0, this.buffer.length - 1200);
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

export async function containerStatusesForProject(stackName: string): Promise<ContainerStatus[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`com.docker.compose.project=${stackName}`] })
  });
  const out: ContainerStatus[] = [];
  for (const c of containers) {
    let health: string | null = null;
    if (c.State === 'running' || c.State === 'restarting') {
      try {
        const insp: any = await docker.getContainer(c.Id).inspect();
        health = insp.State?.Health?.Status ?? null;
      } catch {
        health = null;
      }
    }
    out.push({
      id: c.Id.slice(0, 12),
      name: c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12),
      image: c.Image,
      state: c.State,
      health,
      restarting: c.State === 'restarting',
      ports: (c.Ports ?? []).map((p: any) => (p.PublicPort ? `${p.IP ?? ''}:${p.PublicPort}->${p.PrivatePort}/${p.Type}` : `${p.PrivatePort}/${p.Type}`))
    });
  }
  return out;
}

export async function startJob(
  stackName: string,
  action: 'up' | 'down',
  actor: { id: number | null; label: string | null },
  opts: { env?: Record<string, string> } = {}
): Promise<ActiveJob> {
  if (activeJobs.has(stackName)) throw conflict('A deployment for this stack is already running');
  const stack = await findStackByName(stackName);
  if (!stack) throw badRequest('Stack not found');

  if (action === 'up') {
    if (!stack.compose_yaml || !stack.compose_yaml.trim()) throw badRequest('Stack has no compose manifest yet');
    await manager.validateStackYaml(stack, stack.compose_yaml);
  } else if (!stack.compose_yaml || !stack.compose_yaml.trim()) {
    throw badRequest('Stack has no compose manifest; cannot run down');
  }

  await updateStackStatus(stack.id, 'running', null);
  const jobRow = await createJob({ stackId: stack.id, action, userId: actor.id, label: actor.label });
  const job = new ActiveJob(stack, action, jobRow.id);
  activeJobs.set(stackName, job);

  void runJob(stackName, job, action, actor, opts.env ?? null);

  return job;
}

async function runJob(stackName: string, job: ActiveJob, action: 'up' | 'down', actor: { id: number | null; label: string | null }, extraEnv: Record<string, string> | null) {
  const stack = job.stack;
  let envText = manager.envContentFor(stack);
  if (extraEnv && Object.keys(extraEnv).length) {
    const lines = envText ? envText.split('\n').filter((l) => l.trim()) : [];
    const keys = Object.keys(extraEnv);
    const filtered = lines.filter((l) => {
      const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      return !m || !keys.includes(m[1]);
    });
    for (const [k, v] of Object.entries(extraEnv)) filtered.push(`${k}=${v}`);
    envText = filtered.join('\n') + '\n';
  }
  let preflightOk = false;
  try {
    await manager.ensureStackFiles(stack, stack.compose_yaml, envText);
    await manager.syncDockerConfig();
    preflightOk = true;
  } catch (err: any) {
    job.log('stderr', `failed to prepare stack files: ${err.message}`);
  }

  if (!preflightOk) {
    await finishUp(job, 1);
    return;
  }

  notify('deploy.started', { stack: stack.name, action, actor: actor.label });
  await audit({ actorType: 'system', actorId: actor.id, actorLabel: actor.label, action: `stack.${action}`, resource: 'stack', resourceId: stack.name, detail: { started: true } });

  const cmd = action === 'up' ? manager.buildUpCommand(stack) : manager.buildDownCommand(stack);
  const child = manager.runCommand(cmd);

  child.stdout?.on('data', (buf: Buffer) => {
    for (const line of buf.toString().split(/\r?\n/)) if (line) job.log('stdout', line);
    appendJobOutput(job.id, buf.toString()).catch(() => {});
  });
  child.stderr?.on('data', (buf: Buffer) => {
    for (const line of buf.toString().split(/\r?\n/)) if (line) job.log('stderr', line);
    appendJobOutput(job.id, buf.toString()).catch(() => {});
  });

  job.startPoller(async () => {
    try {
      job.setStatuses(await containerStatusesForProject(stack.name));
    } catch {
      // transient errors are fine
    }
  });

  const close = async (code: number) => {
    await finishUp(job, code ?? 1);
  };
  child.on('close', close);
  child.on('error', (err) => {
    job.log('stderr', `docker error: ${err.message}`);
    void close(1);
  });
}

async function finishUp(job: ActiveJob, code: number) {
  try {
    job.setStatuses(await containerStatusesForProject(job.stack.name));
  } catch {}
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
  await audit({ actorType: 'system', actorId: job.id, actorLabel: `${job.stack.name}:${job.action}`, action: `stack.${job.action}`, resource: 'stack', resourceId: job.stack.name, detail: { exitCode: code } });
  activeJobs.delete(job.stack.name);
}