/**
 * What a pull will download, from the registries' manifests. Docker names the size of a layer only once it starts
 * to download it, so without this the total grows while images are being pulled.
 */
import type Docker from 'dockerode';
import { imageConfigDiffIds, manifestFor, remoteDigest, type Platform } from './registryClient';

/** The layers of one image that are not on the host yet: short digest, as compose prints it, to bytes. */
export interface ImagePull {
  image: string;
  /** The services using it: older compose versions name those when an image is pulled. */
  services: string[];
  layers: Record<string, number>;
}

interface Service {
  image?: string;
  build?: unknown;
  platform?: string;
  profiles?: string[];
  pull_policy?: string;
}

interface Wanted {
  image: string;
  platform: string | null;
  services: string[];
}

export interface PullPlan {
  /** Pull only what is not on the host at all, rather than everything that is newer in the registry. */
  onlyMissing: boolean;
  /** Images that can be built are not pulled. */
  skipBuildable: boolean;
}

const CONCURRENCY = 6;

/** Same order as the input; what fails is null. */
async function mapSettled<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = items.map(() => null);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]).catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return out;
}

/** The images compose will pull for a resolved compose file (JSON), each once. */
export function wantedImages(resolvedConfig: string, skipBuildable: boolean): Wanted[] {
  const { services } = JSON.parse(resolvedConfig) as { services?: Record<string, Service> | null };
  const wanted = new Map<string, Wanted>();
  for (const [name, s] of Object.entries(services ?? {})) {
    if (!s.image || (s.build && skipBuildable)) continue;
    // Services of a profile are off unless it is switched on; the total then grows as they turn up.
    if (s.profiles?.length || s.pull_policy === 'never' || s.pull_policy === 'build') continue;
    const key = `${s.image} ${s.platform ?? ''}`;
    const entry = wanted.get(key) ?? { image: s.image, platform: s.platform ?? null, services: [] };
    entry.services.push(name);
    wanted.set(key, entry);
  }
  return [...wanted.values()];
}

/** `linux/arm64/v8` → its parts. */
function parsePlatform(platform: string): Platform {
  const [os, architecture, variant] = platform.split('/');
  return { os, architecture, variant };
}

async function hostPlatform(docker: Docker): Promise<Platform> {
  const [{ Os, Arch }, info] = await Promise.all([
    docker.version(),
    docker.info() as Promise<{ Architecture?: string }>
  ]);
  // 32-bit ARM comes in versions, which only `Architecture` names: armv7l → v7.
  return { os: Os, architecture: Arch, variant: /^arm(v\d)/.exec(info.Architecture ?? '')?.[1] };
}

/** Each layer of an image together with all below it: Docker reuses a layer only on top of the same ones. */
const chains = (diffIds: string[]) => diffIds.map((_, i) => diffIds.slice(0, i + 1).join(' '));

/** The layers of every image on the host. */
async function layersOnHost(docker: Docker, images: Docker.ImageInfo[]): Promise<Set<string>> {
  const all = await mapSettled(images, async (i) => (await docker.getImage(i.Id).inspect()).RootFS?.Layers ?? []);
  return new Set(all.flatMap((diffIds) => chains(diffIds ?? [])));
}

/** Whether the host has the image and, unless that is enough, whether it is the registry's newest. */
async function isUpToDate(docker: Docker, image: string, onlyMissing: boolean): Promise<boolean> {
  const local = await docker
    .getImage(image)
    .inspect()
    .catch(() => null);
  if (!local) return false;
  if (onlyMissing || image.includes('@')) return true;
  // Only asks for the digest, which does not count against Docker Hub's pull limit.
  const digest = await remoteDigest(image);
  return (local.RepoDigests ?? []).some((d) => d.endsWith(`@${digest}`));
}

/** What compose is about to download, for up-to-date images nothing. Images whose registry does not tell are left out. */
export async function pullSizes(docker: Docker, resolvedConfig: string, plan: PullPlan): Promise<ImagePull[]> {
  const wanted = wantedImages(resolvedConfig, plan.skipBuildable);
  const current = await mapSettled(wanted, (w) => isUpToDate(docker, w.image, plan.onlyMissing));
  // Null: the registry could not be asked.
  const outdated = wanted.filter((_, i) => current[i] === false);
  const upToDate = wanted
    .filter((_, i) => current[i])
    .map(({ image, services }): ImagePull => ({ image, services, layers: {} }));
  if (outdated.length === 0) return upToDate;

  const [host, onHost] = await Promise.all([
    hostPlatform(docker),
    docker.listImages().then((images) => layersOnHost(docker, images))
  ]);
  const pulls = await mapSettled(outdated, async ({ image, platform, services }): Promise<ImagePull | null> => {
    const manifest = await manifestFor(image, platform ? parsePlatform(platform) : host);
    if (!manifest) return null;
    // Without the config (which says what the layers unpack to) all layers count as missing.
    const diffIds = await imageConfigDiffIds(image, manifest.config).catch(() => []);
    const chain = chains(diffIds);
    const missing = manifest.layers.filter((_, i) => !(chain[i] && onHost.has(chain[i])));
    return { image, services, layers: Object.fromEntries(missing.map((l) => [l.digest.slice(7, 19), l.size])) };
  });
  return [...upToDate, ...pulls.filter((p): p is ImagePull => !!p)];
}
