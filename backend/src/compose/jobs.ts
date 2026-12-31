import { EventEmitter } from 'node:events';
import type Docker from 'dockerode';
import { containerHealth, portMappings, type PortMapping } from '../dockerclient/client';
import { driverForStack } from '../environments/registry';
import type { ComposeOperation, ComposeProcess } from '../environments/types';
import { conflict, badRequest, errorMessage } from '../lib/errors';
import { scrubSecretsInText } from '../lib/redact';
import type { Stack } from '../db/repos/stacks';
import { updateStackStatus, findStackById } from '../db/repos/stacks';
import { createJob, appendJobOutput, finishJob, type JobAction } from '../db/repos/jobs';
import { getBackup, listBackups, type Backup, type BackupKind } from '../db/repos/backups';
import { getVersion, type StackVersion } from '../db/repos/versions';
import { backupStack, restoreVolumes } from '../backups/run';
import { fetchArchives, locateArchives } from '../backups/offsite';
import { assertCanEmptyFolders } from '../dockerclient/volumeArchive';
import { hub } from '../streaming/hub';
import * as versions from './versions';
import { config } from '../config';
import { encryptSecret } from '../lib/crypto';
import { updateStack } from '../db/repos/stacks';
import { audit } from '../audit';
import * as manager from './manager';
import { notify } from '../notifications/dispatch';
import { checkProject } from '../updates/checker';
import { pullSizes, type ImagePull } from '../updates/pullSizes';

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
  | { type: 'sizes'; images: ImagePull[] }
  | { type: 'done'; exitCode: number; ok: boolean; durationMs: number };

/** Running (and just finished) deploys, by stack id: names repeat across environments. */
const activeJobs = new Map<number, ActiveJob>();

/** Stacks a job is just being started for, so that two requests at once cannot both start one. */
const starting = new Set<number>();

export function getActiveJob(stackId: number): ActiveJob | null {
  return activeJobs.get(stackId) ?? null;
}

/** Waits until nothing runs for a stack; false if that takes longer than `maxMs`. */
export async function whenIdle(stackId: number, maxMs: number): Promise<boolean> {
  const until = Date.now() + maxMs;
  while (activeJobs.has(stackId) || starting.has(stackId)) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return true;
}

const RUNNING_TEXT: Record<JobAction, string> = {
  up: 'A deployment',
  down: 'Taking down',
  backup: 'A backup',
  restore: 'A restore',
  rollback: 'A rollback'
};

/** Reserves the stack for a job; the job takes over once it exists, or `release` gives it back. */
function reserve(stackId: number): () => void {
  const active = activeJobs.get(stackId);
  if (active || starting.has(stackId))
    throw conflict(
      active && active.action !== 'up'
        ? `${RUNNING_TEXT[active.action]} of this stack is already running: try again when it is finished`
        : 'A deployment for this stack is already running'
    );
  starting.add(stackId);
  return () => starting.delete(stackId);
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
  readonly action: JobAction;
  readonly id: number;
  private emitter = new EventEmitter();
  /** What a viewer joining later (or reloading the page) is sent first. Setting a key again keeps its place. */
  private replay = new Map<string | number, JobEvent>();
  private nextReplayKey = 0;
  private stored: Promise<void> = Promise.resolve();
  private _done = false;
  private _exitCode: number | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private statuses: ContainerStatus[] = [];

  constructor(stack: Stack, action: JobAction, id: number) {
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
      for (const [key, old] of this.replay) {
        if (old.type === 'sizes') continue;
        this.replay.delete(key);
        break;
      }
    }
    this.emitter.emit('event', e);
  }

  log(stream: 'stdout' | 'stderr', line: string) {
    this.emit({ type: 'log', stream, line: scrubSecretsInText(line), ts: Date.now() });
  }

  /** Logs a line and stores it in the job's history. Stored in order; `flush` waits for that. */
  print(line: string, stream: 'stdout' | 'stderr' = 'stdout') {
    this.log(stream, line);
    // Per-layer pull progress is repeated on every update; live viewers render it as bars, history does not need it.
    if (isTransientPullLine(line)) return;
    const text = scrubSecretsInText(line) + '\n';
    this.stored = this.stored.then(() => appendJobOutput(this.id, text).catch(() => {}));
  }

  flush(): Promise<void> {
    return this.stored;
  }

  /** What the pull that just started will download; empty if that is nothing or not known. */
  setSizes(images: ImagePull[]) {
    this.emit({ type: 'sizes', images });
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
  let release = () => {};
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
    await refuseOwnStack(stack);
    release = reserve(stack.id);
    if (action === 'up') {
      if (!stack.compose_yaml || !stack.compose_yaml.trim()) throw badRequest('Stack has no compose manifest yet');
      await manager.validateStackYaml(stack, stack.compose_yaml, withOverrides(manager.envContentFor(stack), opts.env));
    } else if (!stack.compose_yaml || !stack.compose_yaml.trim()) {
      throw badRequest('Stack has no compose manifest; cannot run down');
    }
  } catch (err) {
    release();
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

  const pull = opts.pull ?? 'always';
  return launch(stack, action, actor, release, (job) => runJob(job, action, actor, opts.env ?? null, pull), {
    pull: action === 'up' ? pull : null
  });
}

/** Deploying the stack Docker Web UI runs in replaces the container running the deploy halfway through. */
async function refuseOwnStack(stack: Stack): Promise<void> {
  const driver = driverForStack(stack);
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
}

/** Creates the job and runs `work` in the background; its result is the job's exit code. */
async function launch(
  stack: Stack,
  action: JobAction,
  actor: JobActor,
  release: () => void,
  work: (job: ActiveJob) => Promise<number>,
  opts: { pull?: manager.PullPolicy | null } = {}
): Promise<ActiveJob> {
  try {
    if (action !== 'backup') await updateStackStatus(stack.id, 'running', null);
    const jobRow = await createJob({
      stackId: stack.id,
      action,
      userId: actor.type === 'user' ? actor.id : null,
      label: actor.type === 'token' ? `token:${actor.label}` : actor.label
    });
    const job = new ActiveJob(stack, action, jobRow.id);
    job.actor = actor;
    job.pull = opts.pull ?? null;
    activeJobs.set(stack.id, job);
    // Everyone who has the stack open follows it, whoever started it.
    hub.broadcast({
      type: 'stack.job',
      data: { project: stack.name, env: stack.environment_id, action, pullAll: opts.pull === 'always' }
    });
    void work(job)
      .catch((err: unknown) => {
        job.print(errorMessage(err), 'stderr');
        return 1;
      })
      .then(async (code) => {
        await job.flush();
        await finishUp(job, code);
      })
      .catch((err: unknown) => console.error(`[jobs] finishing job ${job.id} failed:`, err))
      .finally(() => activeJobs.delete(stack.id));
    return job;
  } finally {
    release();
  }
}

function auditJob(job: ActiveJob, detail: Record<string, unknown> = {}): Promise<void> {
  return audit({
    actorType: job.actor.type,
    actorId: job.actor.id,
    actorLabel: job.actor.label,
    ip: job.actor.ip ?? null,
    action: `stack.${job.action}`,
    resource: 'stack',
    resourceId: job.stack.name,
    detail: { job: job.id, ...detail }
  });
}

/** Backs up the stack's volumes now. */
export async function startBackup(target: Pick<Stack, 'id'>, kind: BackupKind, actor: JobActor): Promise<ActiveJob> {
  const stack = await findStackById(target.id);
  if (!stack) throw badRequest('Stack not found');
  driverForStack(stack); // throws for a disabled or unknown server
  return launch(stack, 'backup', actor, reserve(stack.id), async (job) => {
    await auditJob(job, { kind });
    const backup = await backupStack(stack.id, kind, await versionNow(stack), (line) => job.print(line));
    if (!backup)
      job.print('There is nothing to back up: the stack has no volumes or folders of its own, or all are left out.');
    return 0;
  });
}

/** The version a backup belongs to: the one whose images run right now, if it is known. */
async function versionNow(stack: Stack): Promise<number | null> {
  const env = manager.envContentFor(stack);
  const current = await versions.secureCurrentVersion(driverForStack(stack).docker(), stack, env).catch(() => null);
  return current?.id ?? null;
}

/** Puts the volumes of a backup back. The state before that is backed up first, so this can be undone too. */
export async function startRestore(target: Pick<Stack, 'id'>, backupId: number, actor: JobActor): Promise<ActiveJob> {
  const stack = await findStackById(target.id);
  if (!stack) throw badRequest('Stack not found');
  const backup = await getBackup(stack.id, backupId);
  if (backup.status !== 'success') throw badRequest('This backup is not complete');
  await locateArchives(backup.folder, backup.volumes);
  await refuseOwnStack(stack);
  return launch(stack, 'restore', actor, reserve(stack.id), async (job) => {
    await auditJob(job, { backup: backup.id, takenAt: backup.started_at });
    await prepareRestore(stack, backup, (line) => job.print(line));
    const wasUp = (await containerStatusesForProject(driverForStack(stack).docker(), stack.name)).some(
      (c) => c.state === 'running' || c.state === 'restarting'
    );
    await backupStack(stack.id, 'restore', await versionNow(stack), (line) => job.print(line), backup.id);
    const envText = manager.envContentFor(stack);
    await manager.ensureStackFiles(stack, stack.compose_yaml, envText);
    if (!(await takeDownAndRestore(job, backup, envText !== null))) return 1;
    // Again: a backup of the whole stack folder has put back the files from then.
    await manager.ensureStackFiles(stack, stack.compose_yaml, envText);
    if (!wasUp) {
      job.print('The stack was down before, so it stays down. Deploy it to start it.');
      return 0;
    }
    return composeStep(job, { action: 'up', pull: 'missing', withEnvFile: envText !== null });
  });
}

/** What can fail while nothing has been changed yet. */
async function prepareRestore(stack: Stack, backup: Backup, print: (line: string) => void): Promise<void> {
  if (backup.volumes.some((v) => v.kind === 'folder' || v.kind === 'file'))
    await assertCanEmptyFolders(driverForStack(stack).docker());
  await fetchArchives(backup.folder, await locateArchives(backup.folder, backup.volumes), print);
}

async function takeDownAndRestore(job: ActiveJob, backup: Backup, withEnvFile: boolean): Promise<boolean> {
  if ((await composeStep(job, { action: 'down', withEnvFile })) !== 0) return false;
  try {
    await restoreVolumes(job.stack, backup, (line) => job.print(line));
    return true;
  } catch (err) {
    job.print(
      `The volumes could not be restored: ${errorMessage(err)}. The stack is down; its data from just before is in ` +
        'the newest backup.',
      'stderr'
    );
    return false;
  }
}

/** The newest complete backup taken while a version ran: the data that belongs to it. */
export const backupOfVersion = (backups: Backup[], versionId: number): Backup | null =>
  backups.find((b) => b.version_id === versionId && b.status === 'success') ?? null;

/** Goes back to an earlier version: its compose file, .env and images, and with `restoreData` its volumes. */
export async function startRollback(
  target: Pick<Stack, 'id'>,
  opts: { versionId: number; restoreData: boolean },
  actor: JobActor
): Promise<ActiveJob> {
  const stack = await findStackById(target.id);
  if (!stack) throw badRequest('Stack not found');
  const version = await getVersion(stack.id, opts.versionId);
  const files = versions.filesOf(version);
  const backup = opts.restoreData ? backupOfVersion(await listBackups(stack.id), version.id) : null;
  if (opts.restoreData && !backup) throw badRequest('There is no backup from the time of this version');
  if (backup) await locateArchives(backup.folder, backup.volumes);
  await refuseOwnStack(stack);
  const envText = withOverrides(files.env, files.overrides);
  // The rules may have changed since: an old compose file gets no exception.
  await manager.validateStackYaml(stack, files.composeYaml, envText);
  return launch(stack, 'rollback', actor, reserve(stack.id), async (job) => {
    const docker = driverForStack(stack).docker();
    const print = (line: string) => job.print(line);
    await auditJob(job, { version: version.id, from: version.active_at, restoreData: !!backup });
    // First what can fail without having changed anything.
    await versions.fetchImages(docker, version, print);
    if (backup) await prepareRestore(stack, backup, print);
    const current = await versionNow(stack);
    if (stack.backup_before_update || backup)
      await backupStack(stack.id, backup ? 'restore' : 'update', current, print, backup?.id);

    await manager.ensureStackFiles(stack, files.composeYaml, envText);
    await manager.syncDockerConfig();
    await manager.validateResolved({ ...stack, compose_yaml: files.composeYaml }, envText !== null);
    if (backup) {
      if (!(await takeDownAndRestore(job, backup, envText !== null))) return 1;
      await manager.ensureStackFiles(stack, files.composeYaml, envText);
    }
    await versions.applyImages(docker, stack.name, version, print);
    await updateStack(stack.id, {
      compose_yaml: files.composeYaml,
      env_encrypted: files.env === null ? null : encryptSecret(files.env, config.appSecret)
    });
    // Never built again: that would make a new image instead of the old one.
    const code = await composeStep(job, { action: 'up', pull: 'missing', withEnvFile: envText !== null });
    if (code !== 0) return code;
    const wrong = await versions.wrongImages(docker, stack.name, version);
    if (wrong.length) {
      job.print(`These services did not get their old image: ${wrong.join(', ')}`, 'stderr');
      return 1;
    }
    await rememberVersion(job, files);
    return 0;
  });
}

/** Records what runs after a successful deploy. Never fails the deploy: the containers are up. */
async function rememberVersion(job: ActiveJob, files: versions.DeployedFiles): Promise<StackVersion | null> {
  const docker = driverForStack(job.stack).docker();
  try {
    const version = await versions.recordVersion(docker, job.stack, files);
    await versions.tidyVersions(docker, job.stack.id);
    return version;
  } catch (err) {
    job.print(`This version could not be recorded for a rollback: ${errorMessage(err)}`, 'stderr');
    return null;
  }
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
): Promise<number> {
  const stack = job.stack;
  const savedEnv = manager.envContentFor(stack);
  const envText = withOverrides(savedEnv, extraEnv);
  try {
    await manager.ensureStackFiles(stack, stack.compose_yaml, envText);
    await manager.syncDockerConfig();
    if (action === 'up') await manager.validateResolved(stack, envText !== null);
  } catch (err) {
    for (const line of `could not prepare the deploy: ${errorMessage(err)}`.split('\n')) job.print(line, 'stderr');
    return 1;
  }

  notify('deploy.started', { stack: stack.name, action, actor: actor.label });
  await auditJob(job, {
    ...(job.pull ? { pull: job.pull } : {}),
    ...(extraEnv ? { envKeys: Object.keys(extraEnv) } : {})
  });

  if (action === 'up') {
    const docker = driverForStack(stack).docker();
    const current = await versions.secureCurrentVersion(docker, stack, savedEnv).catch((err: unknown) => {
      job.print(`The current version could not be recorded for a rollback: ${errorMessage(err)}`, 'stderr');
      return null;
    });
    if (pull === 'always' && stack.backup_before_update) {
      // Downloaded first: the backup is then from right before the switch, and a failed download costs nothing.
      // Built images are left to `up`, which pulls what they are based on.
      if (!stack.allow_build) {
        const op: ComposeOperation = { action: 'pull', withEnvFile: envText !== null };
        if ((await composeStep(job, op)) !== 0) {
          // An image that has `build` as well may exist on this host only. All others are needed.
          const code = await composeStep(job, { ...op, ignoreBuildable: true });
          if (code !== 0) return code;
          job.print(
            'WARNING: images of services with `build` could not be downloaded, see above. The ones on the host are used.',
            'stderr'
          );
        }
        pull = 'missing';
      }
      try {
        await backupStack(stack.id, 'update', current?.id ?? null, (line) => job.print(line));
      } catch (err) {
        job.print(
          `Not updated, because the backup before it failed: ${errorMessage(err)}. Backups before updates can be ` +
            "switched off under the stack's Backups tab.",
          'stderr'
        );
        return 1;
      }
    }
  }

  const code = await composeStep(job, { action, pull, withEnvFile: envText !== null, build: stack.allow_build });
  if (code === 0 && action === 'up')
    await rememberVersion(job, { composeYaml: stack.compose_yaml, env: savedEnv, overrides: extraEnv });
  return code;
}

/** Runs compose for a job, with its output and the containers' states going to the viewers. */
async function composeStep(job: ActiveJob, op: ComposeOperation): Promise<number> {
  const stack = job.stack;
  let child: ComposeProcess;
  try {
    child = driverForStack(stack).runCompose(stack.name, op);
  } catch (err) {
    job.print(`could not start compose: ${errorMessage(err)}`, 'stderr');
    return 1;
  }
  if (op.action === 'up' || op.action === 'pull') void announceSizes(job, op);
  const stdout = lineSplitter((line) => job.print(line));
  const stderr = lineSplitter((line) => job.print(line, 'stderr'));
  child.stdout?.on('data', (buf: Buffer) => stdout.push(buf.toString()));
  child.stderr?.on('data', (buf: Buffer) => stderr.push(buf.toString()));

  job.startPoller(async () => {
    try {
      job.setStatuses(await containerStatusesForProject(driverForStack(stack).docker(), stack.name));
    } catch {
      // transient errors are fine
    }
  });
  const code = await new Promise<number>((resolve) => {
    child.on('close', (c) => resolve(c ?? 1));
    child.on('error', (err) => {
      job.print(`docker error: ${err.message}`, 'stderr');
      resolve(1);
    });
  });
  job.stopPoller();
  stdout.flush();
  stderr.flush();
  return code;
}

const SIZES_TIMEOUT_MS = 10_000;

/** Tells the viewers how much compose will download. Runs beside compose, so it never holds up a deploy. */
async function announceSizes(job: ActiveJob, op: ComposeOperation): Promise<void> {
  const look = async () =>
    pullSizes(driverForStack(job.stack).docker(), await manager.resolvedConfig(job.stack, op.withEnvFile), {
      onlyMissing: op.action === 'up' && op.pull === 'missing',
      skipBuildable: !!(op.build || op.ignoreBuildable)
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ImagePull[]>((resolve) => {
    timer = setTimeout(() => resolve([]), SIZES_TIMEOUT_MS);
  });
  const images = await Promise.race([look().catch(() => []), timeout]);
  clearTimeout(timer);
  if (!job.done) job.setSizes(images);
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

/** Looks for newer images of a stack that was just deployed, and tells the open pages when that is known. */
async function checkForUpdates(stack: Stack): Promise<void> {
  await checkProject(driverForStack(stack), stack.name);
  hub.broadcast({ type: 'updates.checked', data: { project: stack.name, env: stack.environment_id } });
}

async function finishUp(job: ActiveJob, code: number) {
  try {
    job.setStatuses(await containerStatusesForProject(driverForStack(job.stack).docker(), job.stack.name));
  } catch {
    // best effort: final statuses are refreshed by the next poll anyway
  }
  const ok = code === 0;
  const isBackup = job.action === 'backup';
  job.finish(code);
  // In the background: a slow registry must not hold up the next job. A restore changes no images.
  if (ok && (job.action === 'up' || job.action === 'rollback'))
    void checkForUpdates(job.stack).catch((err: unknown) => console.error('[jobs] update check failed:', err));
  await finishJob(job.id, ok ? 'success' : 'failed');
  // A backup says nothing about whether the stack is deployed.
  if (!isBackup)
    await updateStackStatus(
      job.stack.id,
      ok ? 'success' : 'failed',
      ok
        ? null
        : job.action === 'up' || job.action === 'down'
          ? `deploy exited with code ${code}`
          : `${job.action} failed`
    );
  if (isBackup) {
    if (!ok) notify('backup.failed', { stack: job.stack.name });
  } else if (ok) notify('deploy.succeeded', { stack: job.stack.name, action: job.action });
  else notify('deploy.failed', { stack: job.stack.name, action: job.action, exitCode: code });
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
}
