/**
 * Backups of a stack's volumes, and restoring them. While the files are read, the stack's containers that use
 * them are paused (frozen, not stopped): all files are from the same moment, as after a power cut, which is what
 * databases are built to recover from. Nothing has to start up again afterwards.
 */
import type Docker from 'dockerode';
import { PROJECT_LABEL } from '../auth/scope';
import * as repo from '../db/repos/backups';
import { findStackById, type Stack } from '../db/repos/stacks';
import { listVersions } from '../db/repos/versions';
import {
  ACTIVE_STATES,
  assertCanEmptyFolders,
  containerLabel,
  ensureHelperImage,
  exportHostPath,
  exportVolume,
  hostPathType,
  importHostPath,
  importVolume,
  usesVolume
} from '../dockerclient/volumeArchive';
import { releaseExplorer } from '../dockerclient/volumeExplorer';
import { driverForStack } from '../environments/registry';
import { errorMessage } from '../lib/errors';
import { archiveNameFor, folderChoices, outermost, usesFolder } from './folders';
import { healthBeforePause, waitUntilHealthy, type HealthCheck } from './health';
import { copyOffsite, dropOffsite } from './offsite';
import { assertSpace, createFolder, folderFor, mb, readArchive, removeFolder, writeArchive } from './storage';

/** Writes a line to the job's output. ` Volume x Backing up` and the like are shown as tiles. */
export type Print = (line: string) => void;

interface VolumeInfo {
  Name: string;
  Driver: string;
  Labels?: Record<string, string> | null;
  Options?: Record<string, string> | null;
}

/** Why a volume is never part of a backup; null if it can be. */
function notBackedUp(v: VolumeInfo): string | null {
  if (v.Driver !== 'local') return `uses the volume driver ${v.Driver}`;
  const type = v.Options?.type?.toLowerCase() ?? '';
  if (type === 'tmpfs') return 'is kept in memory';
  if (/^(nfs|cifs|smb)/.test(type)) return 'is a network share';
  return null;
}

/** The volumes compose created for a stack (not `external` ones, which belong to someone else). */
export async function ownVolumes(docker: Docker, stack: string): Promise<VolumeInfo[]> {
  const found = await docker.listVolumes({ filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${stack}`] }) });
  return ((found.Volumes ?? []) as VolumeInfo[]).sort((a, b) => a.Name.localeCompare(b.Name));
}

/** Everything of a stack that a backup could hold, and whether it does. */
export async function backupVolumeChoice(stack: Stack) {
  const docker = driverForStack(stack).docker();
  const [volumes, folders] = await Promise.all([ownVolumes(docker, stack.name), folderChoices(docker, stack)]);
  return [
    ...volumes.map((v) => ({
      kind: 'volume',
      name: v.Name,
      excluded: stack.backup_exclude.includes(v.Name),
      reason: notBackedUp(v)
    })),
    ...folders.map((f) => ({ kind: 'folder', name: f.path, own: f.own, excluded: !f.included, reason: f.reason }))
  ];
}

/** One volume, folder or file of a backup. */
type Item = Pick<repo.BackupVolume, 'name' | 'file' | 'driver' | 'options' | 'labels'> & {
  kind: NonNullable<repo.BackupVolume['kind']>;
};

const TITLE = { volume: 'Volume', folder: 'Folder', file: 'File' } as const;

const uses = (c: Docker.ContainerInfo, item: Pick<repo.BackupVolume, 'kind' | 'name'>) =>
  item.kind === 'folder' || item.kind === 'file' ? usesFolder(c, item.name) : usesVolume(c, item.name);

async function folderItems(docker: Docker, stack: Stack, print: Print): Promise<Item[]> {
  const last = (await repo.listBackups(stack.id)).find((b) => b.status === 'success');
  const chosen = (await folderChoices(docker, stack, last)).filter((f) => f.included).map((f) => f.path);
  const items: Item[] = [];
  for (const name of outermost(chosen)) {
    const kind = await hostPathType(docker, name);
    if (kind) items.push({ kind, name, file: archiveNameFor(name), driver: '', options: {}, labels: {} });
    else print(`${name} is not backed up: there is no such folder or file on the host`);
  }
  return items;
}

/** An estimate from the last backup if there is one, else the uncompressed size. */
async function spaceNeeded(docker: Docker, stack: Stack, items: Item[]): Promise<number> {
  const last = (await repo.listBackups(stack.id)).find((b) => b.status === 'success');
  const before = new Map(last?.volumes.map((v) => [v.name, v.bytes]));
  const unknown = items.some((v) => v.kind === 'volume' && !before.has(v.name));
  const df = unknown ? ((await docker.df()) as { Volumes?: { Name: string; UsageData?: { Size?: number } }[] }) : {};
  const sizes = new Map((df.Volumes ?? []).map((v) => [v.Name, Math.max(0, v.UsageData?.Size ?? 0)]));
  // How much a folder holds is not known the first time; writing stops before the disk is full.
  return items.reduce((sum, v) => sum + (before.has(v.name) ? before.get(v.name)! * 1.2 : (sizes.get(v.name) ?? 0)), 0);
}

async function unpause(docker: Docker, ids: string[]): Promise<string[]> {
  const stuck: string[] = [];
  for (const id of ids) {
    for (let attempt = 1; ; attempt++) {
      const c = docker.getContainer(id);
      const paused = await c.inspect().then(
        (i) => i.State.Paused,
        (err: { statusCode?: number }) => err.statusCode !== 404
      );
      if (!paused) break;
      try {
        await c.unpause();
        break;
      } catch {
        if (attempt >= 5) {
          stuck.push(id);
          break;
        }
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  return stuck;
}

/**
 * Backs up a stack's volumes and host folders. Returns null if there are none to back up; throws (after cleaning up) if any of
 * them could not be: a backup is complete or it is not one.
 */
export async function backupStack(
  stackId: number,
  kind: repo.BackupKind,
  versionId: number | null,
  print: Print,
  /** A backup that is about to be restored and must not be cleaned up now. */
  protect?: number
): Promise<repo.Backup | null> {
  const stack = await findStackById(stackId);
  if (!stack) throw new Error('the stack no longer exists');
  const driver = driverForStack(stack);
  const docker = driver.docker();
  const volumes = (await ownVolumes(docker, stack.name)).filter((v) => {
    if (stack.backup_exclude.includes(v.Name)) return false;
    const reason = notBackedUp(v);
    if (reason) print(`${v.Name} is not backed up: it ${reason}`);
    return !reason;
  });
  await ensureHelperImage(docker); // before anything is paused: it may have to be downloaded
  const items: Item[] = [
    ...volumes.map((v) => ({
      kind: 'volume' as const,
      name: v.Name,
      file: `${v.Name}.tar.gz`,
      driver: v.Driver,
      options: v.Options ?? {},
      labels: v.Labels ?? {}
    })),
    ...(await folderItems(docker, stack, print))
  ];
  if (items.length === 0) return null;

  const folder = folderFor(stack.environment_id, stack.name, kind);
  const backup = await repo.createBackup({ stackId, kind, folder, versionId });
  const done: repo.BackupVolume[] = [];
  let paused: string[] = [];
  let checks: HealthCheck[] = [];
  try {
    await createFolder(folder);
    await assertSpace(folder, await spaceNeeded(docker, stack, items));

    try {
      if (stack.backup_pause)
        ({ paused, checks } = await pauseWriters(
          docker,
          stack,
          items,
          backup.id,
          print,
          driver.isOwnContainer.bind(driver)
        ));
      for (const item of items) {
        const label = `${TITLE[item.kind]} ${item.name}`;
        print(` ${label} Backing up`);
        const { tar, removed } =
          item.kind === 'volume'
            ? await exportVolume(docker, item.name)
            : await exportHostPath(docker, item.name, item.kind);
        try {
          const bytes = await writeArchive(folder, item.file, tar);
          done.push({ ...item, bytes });
          print(` ${label} Backed up ${mb(bytes)}`);
        } catch (err) {
          print(` ${label} Error ${errorMessage(err)}`);
          throw new Error(`${item.name}: ${errorMessage(err)}`);
        } finally {
          tar.destroy();
          await removed;
        }
      }
    } finally {
      const stuck = await unpause(docker, paused);
      if (stuck.length) print(`WARNING: could not resume ${stuck.join(', ')}; run "docker unpause" on the host`);
    }
    await repo.finishBackup(backup.id, { status: 'success', volumes: done });
  } catch (err) {
    await removeFolder(folder).catch(() => {});
    await repo.finishBackup(backup.id, { status: 'failed', error: errorMessage(err) }).catch(() => {});
    throw err;
  }
  if (stack.backup_offsite) {
    const names = await copyOffsite(folder).catch((err: unknown) => {
      print(`The backup could not be queued for copying: ${errorMessage(err)}`);
      return [];
    });
    if (names.length) print(`Copying it to ${names.join(', ')} in the background`);
  }
  await dropOldBackups(stack, protect).catch((err: unknown) =>
    print(`Could not delete old backups: ${errorMessage(err)}`)
  );
  // What gets restored is taken down next anyway.
  if (checks.length && kind !== 'restore') {
    print(`Waiting until ${checks.map((c) => c.name).join(', ')} passed a health check again`);
    const late = await waitUntilHealthy(docker, checks);
    if (late.length) print(`WARNING: ${late.join(', ')} did not get healthy again after the backup`);
  }
  return { ...backup, status: 'success', volumes: done };
}

async function pauseWriters(
  docker: Docker,
  stack: Stack,
  items: Item[],
  backupId: number,
  print: Print,
  isOwn: (id: string) => boolean
): Promise<{ paused: string[]; checks: HealthCheck[] }> {
  const containers = await docker.listContainers({
    filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${stack.name}`], status: ['running'] })
  });
  // Docker Web UI's own stack: pausing it or its database would leave nobody to resume them.
  if (containers.some((c) => isOwn(c.Id))) {
    print('This stack runs Docker Web UI itself: backed up without pausing its containers');
    return { paused: [], checks: [] };
  }
  const writers = containers.filter((c) => items.some((item) => uses(c, item)));
  // Written down first: if the app is cut off now, its next start resumes them.
  await repo.setPaused(
    backupId,
    writers.map((c) => c.Id)
  );
  const paused: string[] = [];
  const checks: HealthCheck[] = [];
  await Promise.all(
    writers.map(async (c) => {
      try {
        const check = await healthBeforePause(docker, c.Id);
        await docker.getContainer(c.Id).pause();
        paused.push(c.Id);
        if (check) checks.push(check);
      } catch (err) {
        print(`Could not pause ${containerLabel(c)}, backing up while it runs: ${errorMessage(err)}`);
      }
    })
  );
  if (paused.length) print(`Paused while their files are read: ${writers.map(containerLabel).join(', ')}`);
  return { paused, checks };
}

/**
 * Deletes the oldest backups of each kind beyond what the stack keeps. Those made by hand stay, and so does the
 * newest one of the version before the current one: a rollback needs it, however many redeploys came since.
 */
async function dropOldBackups(stack: Stack, protect?: number): Promise<void> {
  const all = await repo.listBackups(stack.id);
  const complete = all.filter((b) => b.status === 'success');
  const recent = (await listVersions(stack.id)).slice(0, 2);
  const needed = new Set([protect, ...recent.map((v) => complete.find((b) => b.version_id === v.id)?.id)]);
  const limits: [repo.BackupKind, number][] = [
    ['scheduled', stack.backup_keep],
    ['update', stack.backup_keep_updates],
    ['restore', stack.backup_keep_updates]
  ];
  const old = limits.flatMap(([kind, keep]) =>
    complete
      .filter((b) => b.kind === kind)
      .slice(Math.max(1, keep))
      .filter((b) => !needed.has(b.id))
  );
  const failed = all.filter((b) => b.status === 'failed').slice(5);
  for (const b of [...old, ...failed]) await deleteBackup(b);
}

export async function deleteBackup(backup: repo.Backup): Promise<void> {
  await removeFolder(backup.folder);
  await dropOffsite(backup.folder);
  await repo.deleteBackupRow(backup.id);
}

/**
 * Puts volumes and folders back exactly as they were: volumes are deleted and created anew, folders emptied first, so
 * nothing written since is left.
 * The stack must be down (no containers): checked before the first volume is touched.
 */
export async function restoreVolumes(stack: Stack, backup: repo.Backup, print: Print): Promise<void> {
  const driver = driverForStack(stack);
  const docker = driver.docker();
  await ensureHelperImage(docker);
  const isVolume = (v: repo.BackupVolume) => !v.kind || v.kind === 'volume';
  if (!backup.volumes.every(isVolume)) await assertCanEmptyFolders(docker);
  for (const v of backup.volumes.filter(isVolume)) await releaseExplorer(driver, v.name);
  // A volume cannot be replaced while any container has it; a folder only must not be in use.
  const users = (await docker.listContainers({ all: true })).filter((c) =>
    backup.volumes.some((v) => uses(c, v) && (isVolume(v) || ACTIVE_STATES.includes(c.State)))
  );
  if (users.length) throw new Error(`still used by ${users.map(containerLabel).join(', ')}`);

  for (const v of backup.volumes) {
    const label = `${TITLE[v.kind ?? 'volume']} ${v.name}`;
    print(` ${label} Restoring`);
    try {
      if (v.kind === 'folder' || v.kind === 'file') {
        const owners = await importHostPath(docker, v.name, v.kind, () => readArchive(backup.folder, v.file));
        print(` ${label} Restored`);
        if (!owners) print(`Note: this host does not let the owner of some files or links in ${v.name} be set`);
        continue;
      }
      const volume = docker.getVolume(v.name);
      await volume.remove().catch((err: { statusCode?: number }) => {
        if (err.statusCode !== 404) throw err;
      });
      await docker.createVolume({ Name: v.name, Driver: v.driver, DriverOpts: v.options, Labels: v.labels });
      await importVolume(docker, v.name, readArchive(backup.folder, v.file), true);
      print(` ${label} Restored`);
    } catch (err) {
      print(` ${label} Error ${errorMessage(err)}`);
      throw new Error(`${v.name}: ${errorMessage(err)}`);
    }
  }
}

/**
 * Backups the app was stopped in the middle of: marks them failed and resumes the containers they had paused.
 * Other servers may still be connecting at that point, so this keeps trying for a while.
 */
export async function recoverInterruptedBackups(): Promise<void> {
  for (const b of await repo.listUnfinishedBackups()) {
    void (async () => {
      const stack = await findStackById(b.stack_id);
      for (let attempt = 0; stack && b.paused.length && attempt < 30; attempt++) {
        try {
          const docker = driverForStack(stack).docker();
          await docker.ping();
          const stuck = await unpause(docker, b.paused);
          if (stuck.length)
            console.error(`[backups] could not resume containers of ${stack.name}: ${stuck.join(', ')}`);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 20_000));
        }
      }
      await removeFolder(b.folder).catch(() => {});
      await repo.finishBackup(b.id, {
        status: 'failed',
        error: 'interrupted: Docker Web UI restarted during this backup'
      });
    })().catch((err: unknown) => console.error('[backups] recovery failed:', err));
  }
}
