/**
 * Backups of Docker Web UI itself: its database with the stacks' compose files and .env, users, settings and
 * activity log. They are known by their folders below BACKUP_DIR/app rather than from a table: after a restore, or
 * with a new database, they are all still there.
 */
import path from 'node:path';
import { Readable } from 'node:stream';
import { pool } from '../db/pool';
import { copiesBelow, getTarget, type CopyInfo } from '../db/repos/backupTargets';
import { getSetting, setSetting } from '../db/repos/settings';
import { badRequest, errorMessage, notFound, unprocessable } from '../lib/errors';
import { notify } from '../notifications/dispatch';
import { assertRestorable, checkDump, dumpDatabase, restoreDatabase, type DumpHeader } from './dump';
import { copyOffsite, dropOffsite, openTarget } from './offsite';
import { download, withStore } from './remote';
import {
  createFolder,
  filesIn,
  foldersIn,
  readArchive,
  removeFolder,
  saveArchive,
  stampOf,
  writeCompressed,
  APP_FILE,
  APP_ROOT
} from './storage';

/** `restore`: taken before another one was restored; `uploaded`: brought in from elsewhere. */
export type AppBackupKind = 'manual' | 'scheduled' | 'update' | 'restore' | 'uploaded';

const ROOT = APP_ROOT;
const FILE = APP_FILE;
const NAME_RE = /^(\d{4}-\d\d-\d\d)_(\d\d)-(\d\d)-(\d\d)-(\d{3})-(manual|scheduled|update|restore|uploaded)$/;
/** Backups before updates and restores that are kept. */
const KEEP_OTHERS = 5;

const folderOf = (name: string) => {
  if (!NAME_RE.test(name)) throw notFound('Backup not found');
  return path.join(ROOT, name);
};

export function infoOf(name: string): { name: string; kind: AppBackupKind; createdAt: string } | null {
  const m = NAME_RE.exec(name);
  return m && { name, kind: m[6] as AppBackupKind, createdAt: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` };
}

export interface AppBackupSettings {
  cron: string | null;
  /** Null: the server's. */
  timezone: string | null;
  beforeUpdate: boolean;
  /** Scheduled ones to keep. */
  keep: number;
}

const DEFAULTS: AppBackupSettings = { cron: '30 3 * * *', timezone: null, beforeUpdate: true, keep: 14 };

export const appBackupSettings = async (): Promise<AppBackupSettings> => ({
  ...DEFAULTS,
  ...(await getSetting<Partial<AppBackupSettings>>('app_backup'))
});
export const saveAppBackupSettings = (s: AppBackupSettings) => setSetting('app_backup', s);

/** Why the last one failed; null if it did not. */
export const lastAppBackupError = async () =>
  (await getSetting<{ error: string | null }>('app_backup_result'))?.error ?? null;

export async function listAppBackups() {
  const copies = await copiesBelow(`${ROOT}/`);
  const found = (await foldersIn(ROOT)).map(infoOf).filter((i) => i !== null);
  const all = await Promise.all(
    found.map(async (info) => ({
      ...info,
      bytes: (await filesIn(path.join(ROOT, info.name))).find((f) => f.name === FILE)?.size ?? null,
      copies: copies
        .filter((c: CopyInfo) => c.folder === path.join(ROOT, info.name))
        .map(({ target, status, error }) => ({ target, status, error }))
    }))
  );
  return all.filter((b) => b.bytes !== null);
}

let running: Promise<string> | null = null;

/** Backs up the database now; returns the backup's name. A second one at the same time joins the first. */
export function backupApp(kind: AppBackupKind): Promise<string> {
  running ??= create(kind).finally(() => (running = null));
  return running;
}

async function create(kind: AppBackupKind): Promise<string> {
  const name = `${stampOf(new Date())}-${kind}`;
  const folder = folderOf(name);
  try {
    await createFolder(folder);
    await writeCompressed(folder, FILE, dumpDatabase());
    await setSetting('app_backup_result', { error: null });
  } catch (err) {
    await removeFolder(folder).catch(() => {});
    await setSetting('app_backup_result', { error: errorMessage(err) }).catch(() => {});
    void notify('backup.failed', { stack: 'Docker Web UI', error: errorMessage(err) }).catch(() => {});
    throw err;
  }
  await copyOffsite(folder).catch((err: unknown) => console.error('[backups] could not queue copies:', err));
  await dropOld().catch((err: unknown) => console.error('[backups] could not delete old backups:', err));
  return name;
}

/** Those made by hand or uploaded stay until somebody deletes them. */
async function dropOld(): Promise<void> {
  const { keep } = await appBackupSettings();
  const all = (await foldersIn(ROOT)).map(infoOf).filter((i) => i !== null);
  for (const [kind, limit] of [
    ['scheduled', keep],
    ['update', KEEP_OTHERS],
    ['restore', KEEP_OTHERS]
  ] as const)
    for (const b of all.filter((x) => x.kind === kind).slice(limit)) await deleteAppBackup(b.name);
}

export async function deleteAppBackup(name: string): Promise<void> {
  const folder = folderOf(name);
  await removeFolder(folder);
  await dropOffsite(folder);
}

/** Before Docker Web UI or its database is updated; throws if that is wanted but fails. */
export async function backupBeforeUpdate(): Promise<void> {
  if (!(await appBackupSettings()).beforeUpdate) return;
  try {
    await backupApp('update');
  } catch (err) {
    throw badRequest(
      `Not updated, because the backup before it failed: ${errorMessage(err)}. Backups before updates can be ` +
        'switched off under Admin → Backups'
    );
  }
}

export async function openAppBackup(name: string): Promise<{ file: Readable; bytes: number }> {
  const folder = folderOf(name);
  const found = (await filesIn(folder)).find((f) => f.name === FILE);
  if (!found) throw notFound('Backup not found');
  return { file: readArchive(folder, FILE), bytes: found.size };
}

/** Takes in a backup from a file. It is checked, and can then be restored like any other. */
export async function addAppBackup(data: Readable): Promise<{ name: string; header: DumpHeader }> {
  const name = `${stampOf(new Date())}-uploaded`;
  const folder = folderOf(name);
  try {
    await saveArchive(folder, FILE, data);
    return { name, header: await checkDump(readArchive(folder, FILE)) };
  } catch (err) {
    await removeFolder(folder).catch(() => {});
    throw err;
  }
}

/** The backups at a storage location, which a new installation does not know of. */
export async function listRemoteAppBackups(targetId: number) {
  const target = openTarget(await getTarget(targetId));
  const names = await withStore(target, (s) => s.list(ROOT));
  return names
    .map(infoOf)
    .filter((i) => i !== null)
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** Fetches one of them; it is then in the list here. */
export async function fetchAppBackup(targetId: number, name: string): Promise<void> {
  const folder = folderOf(name);
  if ((await filesIn(folder)).length) return;
  const target = openTarget(await getTarget(targetId));
  try {
    await withStore(target, async (s) => {
      const file = (await s.list(folder)).find((f) => f === FILE || f === `${FILE}.age`);
      if (!file) throw notFound('This backup is not there any more');
      await saveArchive(folder, FILE, await download(target, s, `${folder}/${file}`));
    });
    await checkDump(readArchive(folder, FILE));
  } catch (err) {
    await removeFolder(folder).catch(() => {});
    throw err;
  }
}

let restoring = false;

/**
 * Replaces everything Docker Web UI knows with a backup. What is there now is backed up first. The caller restarts
 * the app afterwards.
 */
export async function restoreApp(name: string, opts: { otherSecret: boolean }): Promise<DumpHeader> {
  const folder = folderOf(name);
  if (!(await filesIn(folder)).some((f) => f.name === FILE)) throw notFound('Backup not found');
  if (restoring) throw unprocessable('A restore is already running');
  const { rows } = await pool.query(`SELECT 1 FROM deploy_jobs WHERE status = 'running' LIMIT 1`);
  if (rows.length) throw unprocessable('A deploy or backup of a stack is running: try again when it is finished');
  restoring = true;
  try {
    const open = () => readArchive(folder, FILE);
    await assertRestorable(await checkDump(open()), opts);
    await backupApp('restore');
    return await restoreDatabase(open, opts);
  } finally {
    restoring = false;
  }
}
