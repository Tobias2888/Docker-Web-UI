/** Where backups are kept: BACKUP_DIR/<environment>/<stack>/<time>-<kind>/<volume>.tar.gz */
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { config } from '../config';
import { unprocessable } from '../lib/errors';
import type { BackupKind } from '../db/repos/backups';

/** Left free on the disk whatever happens: a full disk stops databases. */
const RESERVE_BYTES = 500 * 1024 * 1024;

export const stackFolder = (environmentId: number, stack: string) => path.join(String(environmentId), stack);

/** A time as it starts folder names: `2026-01-31_04-00-00-000` (UTC). */
export const stampOf = (at: Date) => at.toISOString().slice(0, 23).replace('T', '_').replace(/[:.]/g, '-');

export const folderFor = (environmentId: number, stack: string, kind: BackupKind, at = new Date()) =>
  path.join(stackFolder(environmentId, stack), `${stampOf(at)}-${kind}`);

/** A path below BACKUP_DIR; refuses anything that would lead out of it. */
export function resolveInside(...parts: string[]): string {
  const root = path.resolve(config.backupDir);
  const full = path.resolve(root, ...parts);
  if (!full.startsWith(root + path.sep)) throw unprocessable('Backup path outside the backup folder');
  return full;
}

export async function createFolder(folder: string): Promise<void> {
  try {
    await fs.mkdir(resolveInside(folder), { recursive: true, mode: 0o700 });
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    throw new Error(
      code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
        ? `the backup folder ${config.backupDir} is not writable for Docker Web UI`
        : `could not create the backup folder: ${message}`
    );
  }
}

/** Refuses to start a backup that would fill the disk. `needed`: an estimate in bytes. */
export async function assertSpace(folder: string, needed: number): Promise<void> {
  const { bavail, bsize } = await fs.statfs(resolveInside(folder));
  const free = bavail * bsize;
  if (free < needed + RESERVE_BYTES)
    throw new Error(
      `not enough space in the backup folder: about ${mb(needed)} needed, ${mb(free)} free ` +
        `(${mb(RESERVE_BYTES)} is kept free). Delete old backups, keep fewer, or leave a volume out`
    );
}

export const mb = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;

/** Every tar archive ends in 1024 zero bytes: without them, the stream was cut off. */
class TarEndCheck extends Transform {
  private tail: Buffer = Buffer.alloc(0);

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: (err: Error | null, data: Buffer) => void) {
    this.tail = chunk.length >= 1024 ? chunk.subarray(-1024) : Buffer.concat([this.tail, chunk]).subarray(-1024);
    done(null, chunk);
  }

  override _flush(done: (err?: Error) => void) {
    const complete = this.tail.length === 1024 && this.tail.every((b) => b === 0);
    done(complete ? undefined : new Error('the archive is incomplete'));
  }
}

/** Stops a write before the disk is full: the estimate beforehand does not know everything. */
class SpaceGuard extends Transform {
  private unchecked = 0;

  constructor(private readonly folder: string) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: (err: Error | null, data?: Buffer) => void) {
    this.unchecked += chunk.length;
    if (this.unchecked < RESERVE_BYTES / 10) return done(null, chunk);
    this.unchecked = 0;
    fs.statfs(resolveInside(this.folder)).then(
      ({ bavail, bsize }) =>
        bavail * bsize < RESERVE_BYTES / 2
          ? done(new Error('the disk of the backup folder is almost full'))
          : done(null, chunk),
      () => done(null, chunk)
    );
  }
}

/** Writes a file that has its name only once it is complete; returns its size. */
async function writeWhole(folder: string, file: string, ...streams: [Readable, ...Transform[]]): Promise<number> {
  const target = resolveInside(folder, file);
  const part = `${target}.part`;
  try {
    await pipeline([...streams, new SpaceGuard(folder), createWriteStream(part, { mode: 0o600 })]);
    const { size } = await fs.stat(part);
    await fs.rename(part, target);
    return size;
  } catch (err) {
    await fs.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

/** Compresses a tar stream into the backup's folder. */
export const writeArchive = (folder: string, file: string, tar: Readable): Promise<number> =>
  // A low level: containers are paused meanwhile, so speed matters more than the last few percent.
  writeWhole(folder, file, tar, new TarEndCheck(), createGzip({ level: 3 }));

export const writeCompressed = (folder: string, file: string, data: Readable): Promise<number> =>
  writeWhole(folder, file, data, createGzip());

/** Stores an archive that came from elsewhere, as it is. `bytes`: how long it must be, if that is known. */
export async function saveArchive(folder: string, file: string, data: Readable, bytes?: number): Promise<number> {
  await createFolder(folder);
  const size = await writeWhole(folder, file, data);
  if (bytes !== undefined && size !== bytes) {
    await fs.rm(resolveInside(folder, file), { force: true });
    throw new Error(`${file} has ${size} instead of ${bytes} bytes`);
  }
  return size;
}

const sizeOf = (folder: string, file: string) =>
  fs.stat(resolveInside(folder, file)).then(
    (s) => s.size,
    () => -1
  );

export async function assertArchives(
  folder: string,
  files: { name: string; file: string; bytes: number }[]
): Promise<void> {
  for (const f of files) {
    const size = await sizeOf(folder, f.file);
    if (size !== f.bytes)
      throw unprocessable(`The archive of ${f.name} is ${size < 0 ? 'missing' : 'damaged'} in the backup folder`);
  }
}

/** Those that are not there, or not as long as they should be. */
export async function missingFiles<T extends { file: string; bytes: number }>(
  folder: string,
  files: T[]
): Promise<T[]> {
  const sizes = await Promise.all(files.map((f) => sizeOf(folder, f.file)));
  return files.filter((f, i) => sizes[i] !== f.bytes);
}

/** The complete files of a backup; none if it does not exist. */
export async function filesIn(folder: string): Promise<{ name: string; size: number }[]> {
  const names = await fs.readdir(resolveInside(folder)).catch(() => [] as string[]);
  const files = await Promise.all(
    names.filter((n) => !n.endsWith('.part')).map(async (name) => ({ name, size: await sizeOf(folder, name) }))
  );
  return files.filter((f) => f.size >= 0);
}

/** Names of the folders in a folder, newest first (they start with the time). */
export async function foldersIn(folder: string): Promise<string[]> {
  const entries = await fs.readdir(resolveInside(folder), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
}

/** Backups of Docker Web UI itself: their folder below BACKUP_DIR, and the file each of them has. */
export const APP_ROOT = 'app';
export const APP_FILE = 'docker-web-ui.json.gz';

export async function removeFile(folder: string, file: string): Promise<void> {
  await fs.rm(resolveInside(folder, file), { force: true });
}

export const readArchive = (folder: string, file: string): Readable => createReadStream(resolveInside(folder, file));

export async function removeFolder(folder: string): Promise<void> {
  await fs.rm(resolveInside(folder), { recursive: true, force: true });
}
