/**
 * Backup and restore of a volume's files. A helper container that mounts the volume is created but never
 * started: Docker's archive API reads and writes the files of a stopped container, volumes included, so this
 * works the same over SSH as locally and needs no shell or tools in the helper image.
 */
import path from 'node:path';
import { pipeline, Transform, type Readable } from 'node:stream';
import { constants, gunzipSync } from 'node:zlib';
import type Docker from 'dockerode';
import { pullImage } from './client';

/** Small and on almost every host; any other image would do as well, since the helper never runs. */
const HELPER_IMAGE = 'busybox:latest';
const MOUNT = '/volume';

async function helperImage(docker: Docker): Promise<string> {
  try {
    await docker.getImage(HELPER_IMAGE).inspect();
    return HELPER_IMAGE;
  } catch {
    // not on the host yet
  }
  try {
    await pullImage(docker, HELPER_IMAGE, null);
    return HELPER_IMAGE;
  } catch {
    // offline host: any local image works, its program is never run
  }
  const local = (await docker.listImages()).find((i) => i.RepoTags?.some((t) => t !== '<none>:<none>'));
  if (!local) throw new Error(`No image to create a helper container from; pull ${HELPER_IMAGE} on the host`);
  return local.Id;
}

/** Downloads the helper image if the host does not have it, so that later steps do not have to wait for it. */
export async function ensureHelperImage(docker: Docker): Promise<void> {
  await helperImage(docker);
}

async function createHelper(docker: Docker, volume: string, readOnly: boolean): Promise<Docker.Container> {
  return docker.createContainer({
    Image: await helperImage(docker),
    // Never run, but Docker refuses to create a container without a command.
    Cmd: ['true'],
    Labels: { 'dwui.volume-helper': volume },
    HostConfig: { Binds: [`${volume}:${MOUNT}${readOnly ? ':ro' : ''}`], NetworkMode: 'none' }
  });
}

/** Container states in which a container may be writing to its volumes (paused ones can resume any time). */
export const ACTIVE_STATES = ['running', 'restarting', 'paused'];

/** Whether the container mounts this volume. */
export const usesVolume = (c: Pick<Docker.ContainerInfo, 'Mounts'>, volume: string): boolean =>
  !!c.Mounts?.some((m) => m.Type === 'volume' && m.Name === volume);

export const containerLabel = (c: Pick<Docker.ContainerInfo, 'Id' | 'Names'>): string =>
  c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);

/**
 * Names of containers that use the volume and may be writing to it (running, restarting or paused). A backup
 * taken under them can be inconsistent, e.g. a database caught halfway through writing its files, and a
 * restore under them can damage their live data.
 * @param project for those who may only know this compose project: others' containers appear as "another container".
 */
export async function activeVolumeUsers(docker: Docker, volume: string, project?: string): Promise<string[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ volume: [volume], status: ACTIVE_STATES })
  });
  // The `volume` filter also matches a mount *destination* of that name: keep real uses of the volume.
  // The volume explorer's own helper does not count: it only acts when asked to.
  return containers
    .filter((c) => usesVolume(c, volume) && !c.Labels?.['dwui.volume-explorer'])
    .map((c) =>
      project === undefined || c.Labels?.['com.docker.compose.project'] === project
        ? containerLabel(c)
        : 'another container'
    );
}

const removeQuietly = (c: Docker.Container) => c.remove({ force: true, v: false }).catch(() => undefined);

/**
 * The volume's files as an (uncompressed) tar stream, entries relative to the volume's root (`./…`).
 * The helper container is removed once the stream ends, fails or is destroyed; `removed` settles after that,
 * so callers can finish only then (until it is gone, the volume counts as in use and cannot be deleted).
 */
export async function exportVolume(docker: Docker, volume: string): Promise<{ tar: Readable; removed: Promise<void> }> {
  // A trailing `/.` archives the folder's contents rather than the folder itself.
  return archiveOf(await createHelper(docker, volume, true), `${MOUNT}/.`);
}

async function archiveOf(helper: Docker.Container, path: string): Promise<{ tar: Readable; removed: Promise<void> }> {
  let tar: Readable;
  try {
    tar = (await helper.getArchive({ path })) as Readable;
  } catch (err) {
    await removeQuietly(helper);
    throw err;
  }
  let markRemoved = () => {};
  const removed = new Promise<void>((resolve) => (markRemoved = resolve));
  let started = false;
  const cleanup = () => {
    if (started) return;
    started = true;
    void removeQuietly(helper).then(markRemoved);
  };
  tar.once('end', cleanup);
  tar.once('error', cleanup);
  tar.once('close', cleanup);
  return { tar, removed };
}

const BLOCK = 512;
/** Enough for the first entry, with whatever comes before it. */
const START = 64 * 1024;

/**
 * Docker leaves the owner and permissions of the folder it unpacks into as they are, which for a new volume means
 * root's: a program that runs as another user could not write to it. This makes an archive that sets them, to be
 * unpacked into `/`, from the beginning of an (optionally gzipped) archive. Null if that does not start with the
 * folder itself.
 */
export function topFolderArchive(start: Buffer): Buffer | null {
  let tar = start;
  try {
    if (start[0] === 0x1f && start[1] === 0x8b) tar = gunzipSync(start, { finishFlush: constants.Z_SYNC_FLUSH });
  } catch {
    return null;
  }
  for (let at = 0; at + BLOCK <= tar.length;) {
    const header = Buffer.from(tar.subarray(at, at + BLOCK));
    const type = String.fromCharCode(header[156]);
    if (type === 'x' || type === 'g') {
      // Extra information about the next entry.
      const size = parseInt(header.toString('latin1', 124, 136), 8) || 0;
      at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
      continue;
    }
    const name = header.toString('latin1', 0, 100).replace(/\0.*$/s, '');
    if (type !== '5' || (name !== './' && name !== '.')) return null;
    header.fill(0, 0, 100).write(`${MOUNT.slice(1)}/`, 0, 'latin1');
    header.fill(' ', 148, 156);
    const sum = header.reduce((a, b) => a + b, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    return Buffer.concat([header, Buffer.alloc(2 * BLOCK)]);
  }
  return null;
}

/** Unpacks an archive in the helper; returns what sets the owner and permissions of the folder itself. */
async function unpack(helper: Docker.Container, archive: Readable, into: string): Promise<Buffer | null> {
  const start: Buffer[] = [];
  let length = 0;
  const watched = new Transform({
    transform(chunk: Buffer, _enc, next) {
      if (length < START) start.push(chunk);
      length += chunk.length;
      next(null, chunk);
    }
  });
  await new Promise<unknown>((resolve, reject) => {
    // Docker would wait for the rest of an archive that cannot be read to its end.
    const body = pipeline(archive, watched, (err) => err && reject(err));
    helper.putArchive(body, { path: into }).then(resolve, reject);
  });
  return topFolderArchive(Buffer.concat(start));
}

/**
 * Unpacks a tar archive (plain, gzip, bzip2 or xz: Docker detects it) into the volume. Files in the archive
 * replace those with the same path; other files of the volume are kept. `isNew`: the volume's own folder gets the
 * owner and permissions it has in the archive, too.
 */
export async function importVolume(docker: Docker, volume: string, archive: Readable, isNew = false): Promise<void> {
  const helper = await createHelper(docker, volume, false);
  try {
    const top = await unpack(helper, archive, MOUNT);
    if (isNew && top) await helper.putArchive(top, { path: '/' });
  } finally {
    await removeQuietly(helper);
  }
}

// ---- host folders ----

const MODE_DIR = 2 ** 31;
/** Go's bits for everything that is neither a folder nor a regular file: links, devices, sockets, pipes. */
const MODE_SPECIAL = 2 ** 27 + 2 ** 26 + 2 ** 25 + 2 ** 24 + 2 ** 21 + 2 ** 19;

/** A never started container that mounts a host path, which must exist: unlike `Binds`, this does not create it. */
async function createFolderHelper(docker: Docker, source: string): Promise<Docker.Container> {
  return docker.createContainer({
    Image: await helperImage(docker),
    Cmd: ['true'],
    Labels: { 'dwui.volume-helper': source },
    HostConfig: {
      NetworkMode: 'none',
      Mounts: [{ Type: 'bind', Source: source, Target: MOUNT, ReadOnly: true }]
    }
  });
}

/** What is at a host path; null if there is nothing (or nothing a backup could hold). */
export async function hostPathType(docker: Docker, source: string): Promise<'folder' | 'file' | null> {
  let helper: Docker.Container;
  try {
    helper = await createFolderHelper(docker, source);
  } catch (err) {
    if (/bind source path does not exist/i.test((err as Error).message)) return null;
    throw err;
  }
  try {
    const res = (await helper.infoArchive({ path: MOUNT })) as unknown as {
      headers: Record<string, string>;
      resume?: () => void;
    };
    res.resume?.();
    const stat = res.headers['x-docker-container-path-stat'];
    const { mode } = JSON.parse(Buffer.from(stat, 'base64').toString()) as { mode: number };
    if (mode >= MODE_DIR) return 'folder';
    return (BigInt(mode) & BigInt(MODE_SPECIAL)) === 0n ? 'file' : null;
  } finally {
    await removeQuietly(helper);
  }
}

/**
 * A host folder's contents, or a single file, as a tar stream. Read by the Docker engine, so whoever owns the files.
 * A file is read through its folder: a mounted file cannot be replaced when it is restored.
 */
export async function exportHostPath(
  docker: Docker,
  source: string,
  type: 'folder' | 'file'
): Promise<{ tar: Readable; removed: Promise<void> }> {
  const helper = await createFolderHelper(docker, type === 'folder' ? source : path.posix.dirname(source));
  return archiveOf(helper, type === 'folder' ? `${MOUNT}/.` : `${MOUNT}/${path.posix.basename(source)}`);
}

/** Refuses if folders could not be emptied on this host, which takes a program that can do it. */
export async function assertCanEmptyFolders(docker: Docker): Promise<void> {
  if ((await helperImage(docker)) !== HELPER_IMAGE)
    throw new Error(`folders can only be restored with the image ${HELPER_IMAGE}, which could not be downloaded`);
}

const EMPTY = `find ${MOUNT} -mindepth 1 -maxdepth 1 -exec rm -rf {} +`;
/** A folder of the helper image, for `importHostPath` when it cannot unpack in place. */
const STAGING = '/tmp';

/**
 * Puts a folder back exactly as it was (what was added since is deleted), or a single file. `open` may be called
 * twice. Returns whether all owners could be set.
 *
 * Docker stops unpacking at the first file whose owner it cannot set. Docker Desktop's shared folders refuse that for
 * every symbolic link, network shares often for everything. Then the archive is unpacked in the helper itself and
 * copied from there, which takes the space twice for a moment but leaves such files with the owner they get.
 */
export async function importHostPath(
  docker: Docker,
  source: string,
  type: 'folder' | 'file',
  open: () => Readable
): Promise<boolean> {
  await assertCanEmptyFolders(docker);
  const restore = async (into: string, before: string | null, after: string | null): Promise<boolean> => {
    const helper = await docker.createContainer({
      Image: HELPER_IMAGE,
      Cmd: ['sh', '-c', before ?? after ?? 'true', 'sh', path.posix.basename(source)],
      User: '0:0',
      Labels: { 'dwui.volume-helper': source },
      // `Binds` creates the folder if it is gone.
      HostConfig: {
        Binds: [`${type === 'folder' ? source : path.posix.dirname(source)}:${MOUNT}`],
        NetworkMode: 'none'
      }
    });
    const archive = open();
    try {
      if (before) await runHelper(helper, 'the folder could not be emptied');
      const top = await unpack(helper, archive, into);
      const printed = after ? await runHelper(helper, 'the files could not be copied') : '';
      let owners = !/can't preserve ownership/.test(printed);
      if (type === 'folder' && top)
        await helper.putArchive(top, { path: '/' }).catch((err: Error) => {
          if (!isOwnerError(err)) throw err;
          owners = false;
        });
      return owners;
    } finally {
      archive.destroy();
      await removeQuietly(helper);
    }
  };
  try {
    // For a single file there is nothing to empty: the one in the archive replaces it.
    return await restore(MOUNT, type === 'folder' ? EMPTY : null, null);
  } catch (err) {
    if (!isOwnerError(err)) throw err;
  }
  const copy =
    type === 'folder'
      ? `${EMPTY} && find ${STAGING} -mindepth 1 -maxdepth 1 -exec sh -c 'cp -a "$@" ${MOUNT}/' sh {} +`
      : `cp -a "${STAGING}/$1" ${MOUNT}/`;
  return restore(STAGING, null, copy);
}

const isOwnerError = (err: unknown) => /chown/i.test((err as Error).message);

/** Runs the helper's program to its end and returns what it printed. */
async function runHelper(helper: Docker.Container, failure: string): Promise<string> {
  await helper.start();
  const { StatusCode } = (await helper.wait()) as { StatusCode: number };
  const out = ((await helper.logs({ stdout: true, stderr: true, tail: 5 })) as unknown as Buffer)
    .toString('utf8')
    .replace(/[^\x20-\x7e\n]/g, '')
    .trim();
  if (StatusCode !== 0) throw new Error(`${failure}: ${out}`);
  return out;
}
