/**
 * Copies of backups at other places. Every finished backup is queued for each storage location; one worker uploads
 * them in the background, one after the other, and tries again later if a location cannot be reached. Deleting a
 * backup deletes its copies as well.
 */
import { config } from '../config';
import * as repo from '../db/repos/backupTargets';
import type { BackupTarget } from '../db/repos/backupTargets';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { errorMessage } from '../lib/errors';
import { notify } from '../notifications/dispatch';
import { download, remoteName, upload, withStore, type Target, type TargetSecrets } from './remote';
import { findBackupByFolder } from '../db/repos/backups';
import {
  APP_FILE,
  APP_ROOT,
  assertArchives,
  filesIn,
  missingFiles,
  readArchive,
  removeFile,
  removeFolder,
  saveArchive
} from './storage';

/** Minutes until the next try; after the last one it counts as failed. */
const RETRY_MINUTES = [1, 5, 30, 120, 360, 720];

/** With an id: what changes in its secrets while it is used is saved. */
export function openTarget(t: Pick<BackupTarget, 'kind' | 'config' | 'secrets_enc'> & { id?: number }): Target {
  let secrets: TargetSecrets = {};
  if (t.secrets_enc) {
    try {
      secrets = JSON.parse(decryptSecret(t.secrets_enc, config.appSecret)) as TargetSecrets;
    } catch {
      throw new Error('its password cannot be read: APP_SECRET is not the one it was saved with. Enter it again');
    }
  }
  const { id } = t;
  const onChange =
    id === undefined
      ? undefined
      : (changed: TargetSecrets) => repo.setTargetSecrets(id, encryptSecret(JSON.stringify(changed), config.appSecret));
  return { kind: t.kind, config: t.config, secrets, onChange };
}

/** Has a finished backup copied to every location, in the background; returns their names. */
export async function copyOffsite(folder: string): Promise<string[]> {
  const names = await repo.queueCopies(folder);
  if (names.length) kick();
  return names;
}

/** Has the copies of a backup deleted. With a trailing slash: of every backup below that folder. */
export async function dropOffsite(folder: string): Promise<void> {
  await repo.dropCopies(folder);
  kick();
}

let working: Promise<void> | null = null;

/** Starts the worker unless it runs already. */
export function kick(): void {
  working ??= work()
    .catch((err: unknown) => console.error('[offsite]', err))
    .finally(() => (working = null));
}

async function work(): Promise<void> {
  for (let copy = await repo.nextCopy(); copy; copy = await repo.nextCopy()) {
    const target = await repo.getTarget(copy.target_id).catch(() => null);
    if (!target) continue; // deleted just now, and its copies with it
    if (copy.status === 'deleting') await remove(copy, target);
    else await store(copy, target);
  }
}

/** The archives a backup consists of; null if this installation does not know it. */
export async function expectedFiles(folder: string): Promise<{ file: string; bytes?: number }[] | null> {
  if (folder.startsWith(`${APP_ROOT}/`)) return [{ file: APP_FILE }];
  const backup = await findBackupByFolder(folder);
  return backup && backup.volumes.map((v) => ({ file: v.file, bytes: v.bytes }));
}

/** Whether all of a backup's archives are here, complete. */
export async function isHere(folder: string): Promise<boolean> {
  const expected = await expectedFiles(folder);
  const here = await filesIn(folder);
  if (!expected) return here.length > 0;
  return expected.every((e) => here.some((f) => f.name === e.file && (e.bytes === undefined || f.size === e.bytes)));
}

const plain = (name: string) => name.replace(/\.age$/, '');

/**
 * Downloads the archives of a backup that are not here from a location that has them; `except`: not from that one.
 * Returns the names of those it downloaded.
 */
export async function fetchToHere(folder: string, except?: number): Promise<string[]> {
  const expected = await expectedFiles(folder);
  const sources = (await repo.targetsWith(folder)).filter((t) => t.id !== except);
  let last: unknown = new Error('no other location has it');
  for (const row of sources) {
    try {
      const target = openTarget(row);
      return await withStore(target, async (s) => {
        const there = await s.list(folder);
        const wanted: { file: string; bytes?: number }[] =
          expected ?? there.filter((n) => !n.endsWith('.part')).map((n) => ({ file: plain(n) }));
        const here = await filesIn(folder);
        const fetched: string[] = [];
        for (const f of wanted) {
          if (here.some((h) => h.name === f.file && (f.bytes === undefined || h.size === f.bytes))) continue;
          const name = [f.file, `${f.file}.age`].find((n) => there.includes(n));
          if (!name) throw new Error(`${f.file} is not there`);
          await saveArchive(folder, f.file, await download(target, s, `${folder}/${name}`), f.bytes);
          fetched.push(f.file);
        }
        return fetched;
      });
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`it could not be downloaded: ${errorMessage(last)}`);
}

async function store(copy: repo.BackupCopy, row: BackupTarget): Promise<void> {
  let files = await filesIn(copy.folder);
  const elsewhere = (await repo.targetsWith(copy.folder)).some((t) => t.id !== row.id);
  // Deleted before it could be copied.
  if (!files.length && !elsewhere) return repo.deleteCopyRow(copy.id);
  // Fetched here first if it is not (all) here: from one location to another.
  let staged: string[] = [];
  try {
    if (elsewhere && !(await isHere(copy.folder))) {
      staged = await fetchToHere(copy.folder, row.id);
      files = await filesIn(copy.folder);
    }
    const target = openTarget(row);
    await repo.setCopyFiles(
      copy.id,
      files.map((f) => remoteName(target, f.name))
    );
    await withStore(target, async (s) => {
      for (const f of files)
        await upload(
          target,
          s,
          `${copy.folder}/${remoteName(target, f.name)}`,
          readArchive(copy.folder, f.name),
          f.size
        );
    });
    await repo.finishCopy(copy.id, { status: 'done' });
    await repo.setTargetResult(row.id, null);
  } catch (err) {
    const error = errorMessage(err);
    await repo.setTargetResult(row.id, error);
    const retryInMinutes = RETRY_MINUTES[copy.attempts - 1];
    if (retryInMinutes) return repo.finishCopy(copy.id, { status: 'pending', error, retryInMinutes });
    await repo.finishCopy(copy.id, { status: 'failed', error });
    void notify('backup.copy_failed', { backup: copy.folder, target: row.name, error });
  } finally {
    // What was only fetched for the copy does not stay here.
    for (const f of staged) await removeFile(copy.folder, f).catch(() => {});
    if (staged.length && !(await filesIn(copy.folder)).length) await removeFolder(copy.folder).catch(() => {});
  }
}

async function remove(copy: repo.BackupCopy, row: BackupTarget): Promise<void> {
  try {
    if (copy.files.length) await withStore(openTarget(row), (s) => s.remove(copy.folder, copy.files));
    await repo.deleteCopyRow(copy.id);
  } catch (err) {
    const error = errorMessage(err);
    await repo.setTargetResult(row.id, `could not delete ${copy.folder}: ${error}`);
    // Kept trying: otherwise the files would stay there for good.
    await repo.postponeDeletion(copy.id, error, RETRY_MINUTES[copy.attempts - 1] ?? 24 * 60);
  }
}

/**
 * Whether a backup can be restored: its archives are here, or at a storage location. Throws, with the reason, if
 * neither; otherwise returns what has to be fetched first.
 */
export async function locateArchives(
  folder: string,
  files: { name: string; file: string; bytes: number }[]
): Promise<{ file: string; bytes: number }[]> {
  const missing = await missingFiles(folder, files);
  if (missing.length && !(await repo.targetsWith(folder)).length) await assertArchives(folder, files);
  return missing;
}

/** Fetches archives that are not here (any more) from the first location that has them. */
export async function fetchArchives(
  folder: string,
  files: { file: string; bytes: number }[],
  print: (line: string) => void
): Promise<void> {
  if (!files.length) return;
  const targets = await repo.targetsWith(folder);
  let last: unknown = new Error('no storage location has a copy');
  for (const row of targets) {
    try {
      const target = openTarget(row);
      print(`Downloading the backup from ${row.name}`);
      await withStore(target, async (s) => {
        for (const f of files) {
          // The password may have been set or removed since: look for both names.
          const names = [f.file, `${f.file}.age`];
          const there = await s.list(folder);
          const name = names.find((n) => there.includes(n));
          if (!name) throw new Error(`${f.file} is not there`);
          await saveArchive(folder, f.file, await download(target, s, `${folder}/${name}`), f.bytes);
        }
      });
      return;
    } catch (err) {
      print(`That failed: ${errorMessage(err)}`);
      last = err;
    }
  }
  throw new Error(`the backup could not be downloaded: ${errorMessage(last)}`);
}

export async function startOffsiteCopies(): Promise<void> {
  await repo.requeueInterruptedCopies();
  kick();
  setInterval(kick, 60_000).unref();
}
