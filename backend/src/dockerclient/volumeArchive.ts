/**
 * Backup and restore of a volume's files. A helper container that mounts the volume is created but never
 * started: Docker's archive API reads and writes the files of a stopped container, volumes included, so this
 * works the same over SSH as locally and needs no shell or tools in the helper image.
 */
import type { Readable } from 'node:stream';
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
 */
export async function activeVolumeUsers(docker: Docker, volume: string): Promise<string[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ volume: [volume], status: ACTIVE_STATES })
  });
  // The `volume` filter also matches a mount *destination* of that name: keep real uses of the volume.
  // The volume explorer's own helper does not count: it only acts when asked to.
  return containers.filter((c) => usesVolume(c, volume) && !c.Labels?.['dwui.volume-explorer']).map(containerLabel);
}

const removeQuietly = (c: Docker.Container) => c.remove({ force: true, v: false }).catch(() => undefined);

/**
 * The volume's files as an (uncompressed) tar stream, entries relative to the volume's root (`./…`).
 * The helper container is removed once the stream ends, fails or is destroyed; `removed` settles after that,
 * so callers can finish only then (until it is gone, the volume counts as in use and cannot be deleted).
 */
export async function exportVolume(docker: Docker, volume: string): Promise<{ tar: Readable; removed: Promise<void> }> {
  const helper = await createHelper(docker, volume, true);
  let tar: Readable;
  try {
    // A trailing `/.` archives the folder's contents rather than the folder itself.
    tar = (await helper.getArchive({ path: `${MOUNT}/.` })) as Readable;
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

/**
 * Unpacks a tar archive (plain, gzip, bzip2 or xz: Docker detects it) into the volume. Files in the archive
 * replace those with the same path; other files of the volume are kept.
 */
export async function importVolume(docker: Docker, volume: string, archive: Readable): Promise<void> {
  const helper = await createHelper(docker, volume, false);
  try {
    await helper.putArchive(archive, { path: MOUNT });
  } finally {
    await removeQuietly(helper);
  }
}
