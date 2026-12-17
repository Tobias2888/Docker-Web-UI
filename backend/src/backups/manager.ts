/**
 * Where every backup is: here (in BACKUP_DIR) and at each storage location. Backups can be copied from wherever they
 * are to another place, deleted at one place, and a place can be given everything it lacks. A check looks at what
 * the locations really hold, and puts right what is recorded.
 */
import path from 'node:path';
import * as repo from '../db/repos/backupTargets';
import { findBackupByFolder, listAllBackups } from '../db/repos/backups';
import { badRequest, conflict, errorMessage, notFound } from '../lib/errors';
import { deleteAppBackup, infoOf } from './app';
import { expectedFiles, fetchToHere, isHere, kick, openTarget } from './offsite';
import { withStore, type RemoteStore } from './remote';
import { deleteBackup } from './run';
import { APP_ROOT, filesIn, foldersIn, removeFolder } from './storage';

/** `local` is this server. */
export type Place = 'local' | number;
export type PlaceState = 'present' | 'missing' | 'waiting' | 'copying' | 'failed' | 'deleting' | 'downloading';

export interface ManagedBackup {
  folder: string;
  /** Docker Web UI, a stack (with its server if there are several), or not known here. */
  group: string;
  kind: string | null;
  createdAt: string | null;
  /** Of its archives, if known. */
  bytes: number | null;
  /** Known to this installation; others can only be deleted. */
  known: boolean;
  /** A stack's backups can be kept from being copied off-site; a sync leaves those out. */
  offsite: boolean;
  places: Record<string, { state: PlaceState; error?: string }>;
}

const OWN = 'Docker Web UI';
const UNKNOWN = 'Not known here';

/** Backups being downloaded here, in order; one after the other. */
const downloads = new Map<string, string | null>();
let downloading: Promise<void> | null = null;

/** When each location was last checked, and what went wrong if it could not be. */
const checks = new Map<number, { at: string; error: string | null }>();

export async function overview() {
  const [targets, stackBackups, copies, appHere] = await Promise.all([
    repo.listTargets(),
    listAllBackups(),
    repo.allCopies(),
    foldersIn(APP_ROOT)
  ]);
  const items = new Map<string, ManagedBackup>();
  const add = (b: Omit<ManagedBackup, 'places'>) => items.set(b.folder, { ...b, places: {} });

  // The server a stack runs on only matters when there is more than one.
  const servers = new Set(stackBackups.map((b) => b.environment)).size;
  for (const b of stackBackups)
    add({
      folder: b.folder,
      group: servers > 1 ? `${b.stack} (on ${b.environment})` : b.stack,
      kind: b.kind,
      createdAt: b.started_at.toISOString(),
      bytes: b.volumes.reduce((sum, v) => sum + v.bytes, 0),
      known: b.volumes.length > 0,
      offsite: b.backup_offsite
    });
  const ownFolders = [...appHere.map((n) => path.posix.join(APP_ROOT, n)), ...copies.map((c) => c.folder)];
  for (const folder of ownFolders) {
    const info = folder.startsWith(`${APP_ROOT}/`) ? infoOf(folder.slice(APP_ROOT.length + 1)) : null;
    if (info && !items.has(folder))
      add({ folder, group: OWN, kind: info.kind, createdAt: info.createdAt, bytes: null, known: true, offsite: true });
  }
  for (const c of copies)
    if (!items.has(c.folder))
      add({ folder: c.folder, group: UNKNOWN, kind: null, createdAt: null, bytes: null, known: false, offsite: false });

  for (const item of items.values()) {
    const here = item.group === UNKNOWN ? (await filesIn(item.folder)).length > 0 : await isHere(item.folder);
    if (item.group === OWN && here) item.bytes = (await filesIn(item.folder)).reduce((sum, f) => sum + f.size, 0);
    item.places.local = {
      state: downloads.has(item.folder) ? 'downloading' : here ? 'present' : 'missing',
      ...(downloads.get(item.folder) ? { error: downloads.get(item.folder)! } : {})
    };
    for (const t of targets) item.places[t.id] = { state: 'missing' };
  }
  for (const c of copies) {
    const item = items.get(c.folder)!;
    const state: PlaceState =
      c.status === 'done'
        ? 'present'
        : c.status === 'running'
          ? 'copying'
          : c.status === 'pending'
            ? 'waiting'
            : c.status === 'failed'
              ? 'failed'
              : 'deleting';
    item.places[c.target_id] = { state, ...(c.error ? { error: c.error } : {}) };
  }

  const backups = [...items.values()].filter((b) => b.known || b.group === UNKNOWN);
  backups.sort(
    (a, b) =>
      Number(a.group === UNKNOWN) - Number(b.group === UNKNOWN) ||
      Number(b.group === OWN) - Number(a.group === OWN) ||
      a.group.localeCompare(b.group) ||
      b.folder.localeCompare(a.folder)
  );
  return {
    places: [
      { id: 'local' as Place, name: 'This server', enabled: true, checkedAt: null, error: null },
      ...targets.map((t) => ({
        id: t.id as Place,
        name: t.name,
        enabled: t.enabled,
        checkedAt: checks.get(t.id)?.at ?? null,
        error: checks.get(t.id)?.error ?? null
      }))
    ],
    backups
  };
}

// ---- checking what the locations hold ----

const STAMP = /^\d{4}-\d\d-\d\d_/;

/** Folders of backups at a location, with the files in each. Only what Docker Web UI puts there. */
async function walk(store: RemoteStore): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const note = (file: string) => {
    const parts = file.split('/');
    const own = parts[0] === APP_ROOT && parts.length === 3;
    const stack = /^\d+$/.test(parts[0]) && parts.length === 4;
    if ((!own && !stack) || !STAMP.test(parts[parts.length - 2]) || parts[parts.length - 1].endsWith('.part')) return;
    const folder = parts.slice(0, -1).join('/');
    found.set(folder, [...(found.get(folder) ?? []), parts[parts.length - 1]]);
  };
  if (store.tree) {
    for (const file of await store.tree('')) note(file);
    return found;
  }
  // Folder by folder: the servers, their stacks, the backups, their files.
  const below = async (folder: string, depth: number): Promise<void> => {
    for (const name of await store.list(folder)) {
      const p = folder ? `${folder}/${name}` : name;
      if (depth === 0) note(p);
      else await below(p, depth - 1);
    }
  };
  for (const top of await store.list('')) {
    if (top === APP_ROOT) await below(APP_ROOT, 1);
    else if (/^\d+$/.test(top)) await below(top, 2);
  }
  return found;
}

/** Looks at every location that is switched on, and records what is really there. */
export async function check(): Promise<void> {
  const targets = (await repo.listTargets()).filter((t) => t.enabled);
  const copies = await repo.allCopies();
  await Promise.all(
    targets.map(async (t) => {
      try {
        const found = await withStore(openTarget(t), walk);
        for (const [folder, files] of found) {
          const expected = await expectedFiles(folder);
          const complete =
            !expected || expected.every((e) => files.includes(e.file) || files.includes(`${e.file}.age`));
          if (complete) await repo.markCopied(folder, t.id, files);
        }
        for (const c of copies.filter((x) => x.target_id === t.id && x.status === 'done'))
          if (!found.has(c.folder)) await repo.forgetCopy(c.folder, t.id);
        checks.set(t.id, { at: new Date().toISOString(), error: null });
      } catch (err) {
        checks.set(t.id, { at: new Date().toISOString(), error: errorMessage(err) });
      }
    })
  );
}

// ---- copying and deleting ----

async function find(folder: string): Promise<ManagedBackup> {
  const item = (await overview()).backups.find((b) => b.folder === folder);
  if (!item) throw notFound('Backup not found');
  return item;
}

async function target(id: number) {
  const t = await repo.getTarget(id);
  if (!t.enabled) throw badRequest(`${t.name} is switched off`);
  return t;
}

/** Downloads one after the other, in the background. */
function download(folder: string): void {
  if (downloads.has(folder)) return;
  downloads.set(folder, null);
  downloading ??= (async () => {
    for (const [next, error] of downloads) {
      if (error) continue;
      try {
        await fetchToHere(next);
        downloads.delete(next);
      } catch (err) {
        // Shown until it is asked for again.
        downloads.set(next, errorMessage(err));
      }
    }
  })().finally(() => (downloading = null));
}

/** Has a backup copied to a place, from wherever it is. */
export async function copyTo(folder: string, to: Place): Promise<void> {
  const item = await find(folder);
  if (!item.known) throw badRequest('This backup is not known here: it can only be deleted');
  const sources = Object.entries(item.places).filter(([, p]) => p.state === 'present');
  if (!sources.length) throw conflict('It is nowhere complete to copy it from');
  if (to === 'local') {
    if (item.places.local.state === 'present') return;
    downloads.delete(folder); // tried before and failed: again
    return download(folder);
  }
  await target(to);
  const state = item.places[to]?.state;
  if (state === 'present' || state === 'copying') return;
  if (state === 'deleting') throw conflict('It is being deleted there: copy it again once that is done');
  await repo.queueCopyAt(folder, to);
  kick();
}

/** Deletes a backup at one place; the last complete one is kept, so that nothing is lost by mistake. */
export async function deleteFrom(folder: string, from: Place, everywhere = false): Promise<void> {
  const item = await find(folder);
  const complete = Object.entries(item.places).filter(([, p]) => p.state === 'present');
  if (!everywhere && complete.length === 1 && complete[0][0] === String(from))
    throw conflict('This is its only complete copy: delete the backup itself instead');
  if (from === 'local') {
    if (downloads.has(folder)) throw conflict('It is being downloaded: wait until that is done');
    await removeFolder(folder);
    return;
  }
  const copy = (await repo.allCopies()).find((c) => c.folder === folder && c.target_id === from);
  await repo.dropCopyAt(folder, (await repo.getTarget(from)).id, copy?.files ?? []);
  kick();
}

/** Deletes a backup everywhere. */
export async function deleteEverywhere(folder: string): Promise<void> {
  const item = await find(folder);
  if (item.group === OWN) return deleteAppBackup(folder.slice(APP_ROOT.length + 1));
  const backup = await findBackupByFolder(folder);
  if (backup) return deleteBackup(backup);
  // Not known here: only its copies.
  for (const [id, p] of Object.entries(item.places))
    if (id !== 'local' && p.state !== 'deleting' && p.state !== 'missing') await deleteFrom(folder, Number(id), true);
  await removeFolder(folder);
}

/** Copies to a place what it lacks; with `all`, to every place. Returns how many copies were started. */
export async function sync(to: Place | 'all'): Promise<number> {
  const { places, backups } = await overview();
  const wanted = places.filter((p) => p.enabled && (to === 'all' || p.id === to));
  let started = 0;
  for (const b of backups) {
    if (!b.known || !Object.values(b.places).some((p) => p.state === 'present')) continue;
    for (const p of wanted) {
      const state = b.places[String(p.id)]?.state;
      if (state !== 'missing' && state !== 'failed') continue;
      // A stack whose backups stay here keeps them here.
      if (p.id !== 'local' && !b.offsite) continue;
      await copyTo(b.folder, p.id);
      started++;
    }
  }
  return started;
}
