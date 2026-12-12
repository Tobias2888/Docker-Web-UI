import type Docker from 'dockerode';
import { badRequest } from '../lib/errors';
import { imagesInManifest, normalizeImageRef } from '../auth/scope';
import { listStacks, type Stack } from '../db/repos/stacks';
import { driverForStack } from '../environments/registry';
import { LOCAL_ENV_ID } from '../environments/types';

const PROJECT_LABEL = 'com.docker.compose.project';

export interface RemovedResources {
  containers: number;
  networks: number;
  volumes: number;
  folder: boolean;
  images: number;
  /** Images kept because another container or stack still uses them. */
  imagesKept: string[];
}

/** Deletes a container. Stops it first, so its processes get SIGTERM and their grace period, as with `compose down`. */
export async function stopAndRemove(docker: Docker, id: string): Promise<void> {
  const container = docker.getContainer(id);
  // Fails for one that is not running (304), which is fine.
  await container.stop().catch(() => {});
  await container.remove({ force: true });
}

/**
 * Removes what a stack left on the host, found by its compose project label rather than through
 * `compose down`, so it also works when the manifest is empty, invalid or was never deployed.
 * Containers and networks always go. Named volumes and the stack folder (compose file, .env and anything
 * its relative bind mounts wrote, such as ./data) only with `data`; the images its containers ran or its
 * compose file names only with `images`, and never one that another container or stack still needs.
 */
export async function removeStackResources(
  stack: Stack,
  opts: { data: boolean; images: boolean }
): Promise<RemovedResources> {
  const name = stack.name;
  const driver = driverForStack(stack);
  const docker = driver.docker();
  const filters = JSON.stringify({ label: [`${PROJECT_LABEL}=${name}`] });

  const containers = await docker.listContainers({ all: true, filters });
  if (containers.some((c) => driver.isOwnContainer(c.Id))) {
    throw badRequest('This stack runs Docker Web UI itself and cannot be deleted from here');
  }
  // Collected before the containers go: afterwards nothing links the stack to its images any more.
  const candidateImages = opts.images ? await stackImages(docker, stack, containers) : null;

  await Promise.all(containers.map((c) => stopAndRemove(docker, c.Id)));

  const networks = await docker.listNetworks({ filters });
  await Promise.all(networks.map((n) => docker.getNetwork(n.Id).remove()));

  let volumes = 0;
  let folder = false;
  if (opts.data) {
    const found = (await docker.listVolumes({ filters })).Volumes ?? [];
    await Promise.all(found.map((v) => docker.getVolume(v.Name).remove()));
    volumes = found.length;
    await driver.removeStackFiles(name);
    folder = true;
  }

  const { removed: images, kept: imagesKept } = candidateImages
    ? await removeUnusedImages(docker, candidateImages, stack)
    : { removed: 0, kept: [] };
  return { containers: containers.length, networks: networks.length, volumes, folder, images, imagesKept };
}

interface StackImages {
  /** Image ids the stack's containers run or its compose file names. */
  ids: Set<string>;
  /** The references (tags) the stack uses for them, normalized. */
  refs: Set<string>;
}

async function stackImages(
  docker: Docker,
  stack: Stack,
  containers: Array<{ ImageID: string; Image: string }>
): Promise<StackImages> {
  const refs = new Set(imagesInManifest(stack));
  for (const c of containers) {
    const ref = c.Image.startsWith('sha256:') ? null : normalizeImageRef(c.Image);
    if (ref) refs.add(ref);
  }
  const ids = new Set(containers.map((c) => c.ImageID));
  for (const im of await docker.listImages()) {
    if ((im.RepoTags ?? []).some((t) => refs.has(normalizeImageRef(t) ?? ''))) ids.add(im.Id);
  }
  return { ids, refs };
}

/**
 * Removes the stack's images that no remaining container uses (running or stopped) and no other managed
 * stack's compose file names, since that stack would otherwise have to download them again. Only the tags
 * the stack itself uses are removed: an image that also carries another tag keeps it (and so stays), and
 * Docker deletes an image once its last tag is gone. Untagged images go by id.
 */
async function removeUnusedImages(
  docker: Docker,
  stackImages: StackImages,
  stack: Stack
): Promise<{ removed: number; kept: string[] }> {
  const envId = stack.environment_id ?? LOCAL_ENV_ID;
  const [remaining, images, stacks] = await Promise.all([
    docker.listContainers({ all: true }),
    docker.listImages(),
    listStacks()
  ]);
  const inUseIds = new Set(remaining.map((c) => c.ImageID));
  // Tags other containers were started with: removing one would leave them pointing at a bare id.
  const inUseRefs = new Set(remaining.map((c) => normalizeImageRef(c.Image) ?? ''));
  // Only stacks on the same host share its images.
  const otherRefs = new Set(
    stacks.filter((s) => s.id !== stack.id && (s.environment_id ?? LOCAL_ENV_ID) === envId).flatMap(imagesInManifest)
  );
  let removed = 0;
  const kept: string[] = [];
  for (const im of images.filter((i) => stackImages.ids.has(i.Id))) {
    const tags = (im.RepoTags ?? []).filter((t) => t !== '<none>:<none>');
    const own = tags.filter((t) => stackImages.refs.has(normalizeImageRef(t) ?? ''));
    const label = own[0] ?? tags[0] ?? im.Id.replace('sha256:', '').slice(0, 12);
    const ownNeeded = own.some((t) => {
      const ref = normalizeImageRef(t) ?? '';
      return otherRefs.has(ref) || inUseRefs.has(ref);
    });
    // Removing every tag (or an untagged image) deletes the image itself, so then no container may use it.
    const deletesImage = own.length === tags.length;
    if (ownNeeded || (deletesImage && inUseIds.has(im.Id))) {
      kept.push(label);
      continue;
    }
    // Tagged, but under names the stack does not use: someone else's image, leave it alone.
    if (tags.length && !own.length) continue;
    try {
      // Without force: Docker refuses if something still depends on it, and then the image just stays.
      for (const ref of own.length ? own : [im.Id]) await docker.getImage(ref).remove();
      removed++;
    } catch {
      kept.push(label);
    }
  }
  return { removed, kept };
}
