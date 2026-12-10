/**
 * Browsing and editing the files of a volume. A small busybox container that mounts the volume runs while
 * someone works in it: folders are listed and files moved, created and deleted with busybox tools run in it
 * (exec), and file contents travel through Docker's archive API. Everything goes through the Engine API, so
 * local and SSH environments behave the same.
 *
 * One helper per volume and environment is reused between requests and removed after a short idle time.
 * Its command is a bounded `sleep` with auto-remove, so a helper left behind by a crash goes away by itself.
 */
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import type Docker from 'dockerode';
import type { EnvironmentDriver } from '../environments/types';
import { pullImage } from './client';
import { firstFileContent, singleFileTar } from './tarStream';

export const EXPLORER_IMAGE = 'busybox:latest';
export const EXPLORER_LABEL = 'dwui.volume-explorer';
const MOUNT = '/volume';
const IDLE_MS = 2 * 60_000;
/** Upper bound on a helper's life even if this server is killed before it can remove it. */
const MAX_LIFE_S = 6 * 60 * 60;
const EXEC_TIMEOUT_MS = 60_000;

export class ExplorerError extends Error {
  constructor(
    public readonly kind: 'not_found' | 'exists' | 'invalid' | 'not_dir' | 'is_dir' | 'changed' | 'failed',
    message: string
  ) {
    super(message);
  }
}

export interface FileEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  /** Seconds since the epoch. */
  mtime: number;
  /** Permission bits, e.g. 0o644. */
  mode: number;
  uid: number;
  gid: number;
}

// ---- paths ----

/**
 * A path inside the volume, as given by the client (`a/b.txt`, `/a/b.txt`, `` for the root), in normal form
 * relative to the root: `` or `a/b.txt`. `..` cannot climb above the root.
 */
export function cleanPath(p: string): string {
  if (p.includes('\0')) throw new ExplorerError('invalid', 'Invalid path');
  return path.posix.normalize(`/${p}`).replace(/^\/+|\/+$/g, '');
}

const abs = (rel: string) => (rel ? `${MOUNT}/${rel}` : MOUNT);

/** A single file or folder name, as for creating or renaming. */
export function cleanName(name: string): string {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0') || name.length > 255) {
    throw new ExplorerError('invalid', 'Invalid name');
  }
  return name;
}

// ---- helper containers ----

interface Helper {
  container: Promise<Docker.Container>;
  timer: NodeJS.Timeout;
  driver: EnvironmentDriver;
}

const helpers = new Map<string, Helper>();
const keyOf = (driver: EnvironmentDriver, volume: string) => `${driver.id}:${volume}`;

async function ensureImage(docker: Docker): Promise<void> {
  try {
    await docker.getImage(EXPLORER_IMAGE).inspect();
  } catch {
    try {
      await pullImage(docker, EXPLORER_IMAGE, null);
    } catch (err) {
      throw new ExplorerError(
        'failed',
        `Browsing volumes needs the ${EXPLORER_IMAGE} image, which could not be pulled: ${(err as Error).message}`
      );
    }
  }
}

async function removeLeftovers(docker: Docker, volume: string): Promise<void> {
  const old = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`${EXPLORER_LABEL}=${volume}`] })
  });
  await Promise.all(
    old.map((c) =>
      docker
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => undefined)
    )
  );
}

async function startHelper(docker: Docker, volume: string): Promise<Docker.Container> {
  await ensureImage(docker);
  await removeLeftovers(docker, volume);
  const container = await docker.createContainer({
    Image: EXPLORER_IMAGE,
    Cmd: ['sleep', String(MAX_LIFE_S)],
    Labels: { [EXPLORER_LABEL]: volume },
    WorkingDir: MOUNT,
    HostConfig: { Binds: [`${volume}:${MOUNT}`], NetworkMode: 'none', AutoRemove: true }
  });
  try {
    await container.start();
  } catch (err) {
    await container.remove({ force: true }).catch(() => undefined);
    throw err;
  }
  return container;
}

function touch(key: string, helper: Helper): void {
  clearTimeout(helper.timer);
  helper.timer = setTimeout(() => void dropHelper(key), IDLE_MS);
  helper.timer.unref();
}

async function dropHelper(key: string): Promise<void> {
  const helper = helpers.get(key);
  if (!helper) return;
  helpers.delete(key);
  clearTimeout(helper.timer);
  const container = await helper.container.catch(() => null);
  await container?.remove({ force: true }).catch(() => undefined);
}

function helperFor(driver: EnvironmentDriver, volume: string): Promise<Docker.Container> {
  const key = keyOf(driver, volume);
  let helper = helpers.get(key);
  if (!helper) {
    const container = startHelper(driver.docker(), volume);
    helper = { container, driver, timer: setTimeout(() => undefined, 0) };
    helpers.set(key, helper);
    const created = helper;
    container.catch(() => {
      if (helpers.get(key) === created) {
        helpers.delete(key);
        clearTimeout(created.timer);
      }
    });
  }
  touch(key, helper);
  return helper.container;
}

/**
 * Removes the volume's helper, if any: before a backup, restore or delete, which need the volume free.
 */
export async function releaseExplorer(driver: EnvironmentDriver, volume: string): Promise<void> {
  await dropHelper(keyOf(driver, volume));
}

/** Removes every helper (on shutdown). */
export async function releaseAllExplorers(): Promise<void> {
  await Promise.all([...helpers.keys()].map(dropHelper));
}

/** Runs `fn` on the volume's helper; if that one is gone (stopped, removed by hand), once more on a new one. */
async function withHelper<T>(
  driver: EnvironmentDriver,
  volume: string,
  fn: (c: Docker.Container) => Promise<T>
): Promise<T> {
  const container = await helperFor(driver, volume);
  try {
    return await fn(container);
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode;
    if (code !== 404 && code !== 409) throw err;
    await dropHelper(keyOf(driver, volume));
    return fn(await helperFor(driver, volume));
  }
}

// ---- commands ----

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(container: Docker.Container, script: string, args: string[]): Promise<ExecResult> {
  const exec = await container.exec({
    Cmd: ['sh', '-c', script, 'sh', ...args],
    AttachStdout: true,
    AttachStderr: true,
    WorkingDir: MOUNT
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  const err = new PassThrough();
  const chunks: { out: Buffer[]; err: Buffer[] } = { out: [], err: [] };
  out.on('data', (d: Buffer) => chunks.out.push(d));
  err.on('data', (d: Buffer) => chunks.err.push(d));
  container.modem.demuxStream(stream, out, err);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stream.destroy();
      reject(new ExplorerError('failed', 'The command in the volume took too long'));
    }, EXEC_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  const info = await exec.inspect();
  return {
    code: info.ExitCode ?? -1,
    stdout: Buffer.concat(chunks.out).toString('utf8'),
    stderr: Buffer.concat(chunks.err).toString('utf8').trim()
  };
}

/** Exit codes the scripts below use to say what went wrong. */
const EXIT: Record<number, ExplorerError['kind']> = {
  10: 'not_found',
  11: 'exists',
  12: 'not_dir',
  13: 'is_dir',
  14: 'invalid'
};
const MESSAGES: Record<ExplorerError['kind'], string> = {
  not_found: 'No such file or folder',
  exists: 'A file or folder with that name already exists',
  not_dir: 'Not a folder',
  is_dir: 'That is a folder',
  invalid: 'Not allowed',
  changed: 'The file was changed since it was opened',
  failed: 'The command failed'
};

function check(res: ExecResult): ExecResult {
  if (res.code === 0) return res;
  const kind = EXIT[res.code];
  if (kind) throw new ExplorerError(kind, MESSAGES[kind]);
  throw new ExplorerError('failed', res.stderr || `The command failed (exit code ${res.code})`);
}

/** `type|size|mtime|mode(octal)|uid|gid|name`, one line per path; `%n` comes last as it may hold `|`. */
const STAT_FORMAT = '%F|%s|%Y|%a|%u|%g|%n';

function parseStatLine(line: string): FileEntry | null {
  const parts = line.split('|');
  if (parts.length < 7) return null;
  const [type, size, mtime, mode, uid, gid] = parts;
  const name = parts.slice(6).join('|');
  return {
    name: path.posix.basename(name),
    type:
      type === 'directory' ? 'dir' : type === 'symbolic link' ? 'symlink' : type.includes('regular') ? 'file' : 'other',
    size: Number(size) || 0,
    mtime: Number(mtime) || 0,
    mode: parseInt(mode, 8) || 0,
    uid: Number(uid) || 0,
    gid: Number(gid) || 0
  };
}

/** The folder's entries (names with a line break in them cannot be listed this way and are left out). */
export async function listDir(driver: EnvironmentDriver, volume: string, rel: string): Promise<FileEntry[]> {
  const script = `[ -e "$1" ] || exit 10; [ -d "$1" ] || exit 12
find "$1" -mindepth 1 -maxdepth 1 -print0 | xargs -0 -r stat -c '${STAT_FORMAT}' --`;
  const res = check(await withHelper(driver, volume, (c) => run(c, script, [abs(rel)])));
  return res.stdout
    .split('\n')
    .map(parseStatLine)
    .filter((e): e is FileEntry => e !== null);
}

/** Facts about one path (without following a final symlink), or null if there is nothing there. */
export async function statPath(driver: EnvironmentDriver, volume: string, rel: string): Promise<FileEntry | null> {
  const script = `[ -e "$1" ] || [ -L "$1" ] || exit 10; stat -c '${STAT_FORMAT}' -- "$1"`;
  const res = await withHelper(driver, volume, (c) => run(c, script, [abs(rel)]));
  if (res.code === 10) return null;
  const entry = parseStatLine(check(res).stdout.trim());
  if (!entry) throw new ExplorerError('failed', 'Could not read the file information');
  return entry;
}

/** The file's content as a stream. */
export async function readFile(
  driver: EnvironmentDriver,
  volume: string,
  rel: string
): Promise<{ entry: FileEntry; content: Readable }> {
  const entry = await statPath(driver, volume, rel);
  if (!entry) throw new ExplorerError('not_found', MESSAGES.not_found);
  if (entry.type === 'dir') throw new ExplorerError('is_dir', MESSAGES.is_dir);
  if (entry.type !== 'file') throw new ExplorerError('invalid', 'Only regular files can be opened');
  const tar = await withHelper(driver, volume, (c) => c.getArchive({ path: abs(rel) }) as Promise<Readable>);
  const content = tar.pipe(firstFileContent());
  tar.once('error', (err) => content.destroy(err));
  return { entry, content };
}

/**
 * Writes a file (new or replacing one), `size` bytes from `body`. An existing file keeps its owner and
 * permissions; a new one gets the owner of its folder and mode 644. With `expectMtime`, an existing file
 * that has changed since (another mtime) is left alone.
 */
export async function writeFile(
  driver: EnvironmentDriver,
  volume: string,
  rel: string,
  body: Readable,
  size: number,
  opts: { expectMtime?: number; create?: boolean } = {}
): Promise<FileEntry> {
  if (!rel) throw new ExplorerError('invalid', 'Invalid path');
  const dir = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
  const name = path.posix.basename(rel);
  const [existing, parent] = await Promise.all([statPath(driver, volume, rel), statPath(driver, volume, dir)]);
  if (!parent) throw new ExplorerError('not_found', 'The folder does not exist');
  if (parent.type !== 'dir') throw new ExplorerError('not_dir', MESSAGES.not_dir);
  if (existing && opts.create) throw new ExplorerError('exists', MESSAGES.exists);
  if (existing && existing.type !== 'file') throw new ExplorerError('is_dir', 'Only regular files can be replaced');
  if (opts.expectMtime !== undefined && existing && existing.mtime !== opts.expectMtime) {
    throw new ExplorerError('changed', MESSAGES.changed);
  }
  const owner = existing ?? { uid: parent.uid, gid: parent.gid, mode: 0o644 };
  const tar = singleFileTar(
    { name, size, mode: owner.mode, uid: owner.uid, gid: owner.gid, mtime: Date.now() / 1000 },
    body
  );
  await withHelper(driver, volume, (c) => c.putArchive(tar, { path: abs(dir) }));
  const written = await statPath(driver, volume, rel);
  if (!written) throw new ExplorerError('failed', 'The file was not written');
  return written;
}

/** Creates a folder, owned like its parent. */
export async function makeDir(driver: EnvironmentDriver, volume: string, rel: string): Promise<void> {
  if (!rel) throw new ExplorerError('invalid', 'Invalid path');
  const script = `p=$(dirname -- "$1"); [ -d "$p" ] || exit 10; [ -e "$1" ] || [ -L "$1" ] && exit 11
mkdir -- "$1" && chown "$(stat -c %u:%g -- "$p")" -- "$1"`;
  check(await withHelper(driver, volume, (c) => run(c, script, [abs(rel)])));
}

/** Renames or moves within the volume; never replaces an existing target. */
export async function movePath(driver: EnvironmentDriver, volume: string, from: string, to: string): Promise<void> {
  if (!from || !to) throw new ExplorerError('invalid', 'The volume root cannot be moved');
  if (to === from || to.startsWith(`${from}/`)) throw new ExplorerError('invalid', 'Cannot move a folder into itself');
  const script = `[ -e "$1" ] || [ -L "$1" ] || exit 10; [ -d "$(dirname -- "$2")" ] || exit 12
[ -e "$2" ] || [ -L "$2" ] && exit 11; mv -- "$1" "$2"`;
  check(await withHelper(driver, volume, (c) => run(c, script, [abs(from), abs(to)])));
}

/** Deletes a file, or a folder with everything in it. */
export async function removePath(driver: EnvironmentDriver, volume: string, rel: string): Promise<void> {
  if (!rel) throw new ExplorerError('invalid', 'The volume root cannot be deleted');
  const script = `[ -e "$1" ] || [ -L "$1" ] || exit 10; rm -rf -- "$1"`;
  check(await withHelper(driver, volume, (c) => run(c, script, [abs(rel)])));
}
