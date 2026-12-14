/** Where backups are kept: BACKUP_DIR/<environment>/<stack>/<time>-<kind>/<volume>.tar.gz */
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { config } from '../config';
import { unprocessable } from '../lib/errors';
import type { Backup, BackupKind } from '../db/repos/backups';

/** Left free on the disk whatever happens: a full disk stops databases. */
const RESERVE_BYTES = 500 * 1024 * 1024;

export const stackFolder = (environmentId: number, stack: string) => path.join(String(environmentId), stack);

export const folderFor = (environmentId: number, stack: string, kind: BackupKind, at = new Date()) =>
  path.join(
    stackFolder(environmentId, stack),
    `${at.toISOString().slice(0, 23).replace('T', '_').replace(/[:.]/g, '-')}-${kind}`
  );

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

/** Compresses a tar stream into the backup's folder. The file has its name only once it is complete. */
export async function writeArchive(folder: string, file: string, tar: Readable): Promise<number> {
  const target = resolveInside(folder, file);
  const part = `${target}.part`;
  try {
    // A low level: containers are paused meanwhile, so speed matters more than the last few percent.
    await pipeline(tar, new TarEndCheck(), createGzip({ level: 3 }), createWriteStream(part, { mode: 0o600 }));
    await fs.rename(part, target);
    return (await fs.stat(target)).size;
  } catch (err) {
    await fs.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

export async function assertArchives(backup: Pick<Backup, 'folder' | 'volumes'>): Promise<void> {
  for (const v of backup.volumes) {
    const size = await fs.stat(resolveInside(backup.folder, v.file)).then(
      (s) => s.size,
      () => -1
    );
    if (size !== v.bytes)
      throw unprocessable(`The archive of ${v.name} is ${size < 0 ? 'missing' : 'damaged'} in the backup folder`);
  }
}

export const readArchive = (folder: string, file: string): Readable => createReadStream(resolveInside(folder, file));

export async function removeFolder(folder: string): Promise<void> {
  await fs.rm(resolveInside(folder), { recursive: true, force: true });
}
