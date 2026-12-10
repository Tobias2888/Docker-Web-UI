/**
 * Image update checks. Every few hours (and when asked) each image tag that a container uses is looked up in
 * its registry; only those remote digests are kept. Whether a container is out of date is worked out on every
 * request from the host's current containers and images, so a redeploy shows as up to date at once.
 */
import type Docker from 'dockerode';
import { config } from '../config';
import { connectedDrivers } from '../environments/registry';
import type { EnvironmentDriver } from '../environments/types';
import { PROJECT_LABEL } from '../auth/scope';
import { remoteDigest } from './registryClient';

const SERVICE_LABEL = 'com.docker.compose.service';
const CONCURRENCY = 4;
/** A check asked for within this time of the last one returns that one's results. */
const MIN_GAP_MS = 30_000;

export type UpdateStatus = 'up_to_date' | 'update_available' | 'unknown';

export interface ContainerUpdate {
  id: string;
  name: string;
  image: string;
  project: string | null;
  service: string | null;
  status: UpdateStatus;
  /** Why the status is unknown (local build, registry error, …). */
  reason?: string;
}

interface Remote {
  digest?: string;
  error?: string;
}

interface EnvState {
  checkedAt: Date | null;
  remote: Map<string, Remote>;
  running: Promise<void> | null;
  lastError: string | null;
}

const states = new Map<number, EnvState>();

function stateFor(envId: number): EnvState {
  let s = states.get(envId);
  if (!s) {
    s = { checkedAt: null, remote: new Map(), running: null, lastError: null };
    states.set(envId, s);
  }
  return s;
}

const isImageId = (ref: string) => ref.startsWith('sha256:') || /^[0-9a-f]{12,64}$/.test(ref);
const digestOf = (repoDigest: string) => repoDigest.slice(repoDigest.indexOf('@') + 1);

/**
 * Each container with the image reference it was created from. When its tag has since moved to another image,
 * Docker lists the container's image as an id: then the reference comes from inspecting it.
 */
async function containersWithRefs(docker: Docker): Promise<Array<{ c: Docker.ContainerInfo; ref: string }>> {
  const containers = await docker.listContainers({ all: true });
  return Promise.all(
    containers.map(async (c) => {
      if (!isImageId(c.Image)) return { c, ref: c.Image };
      try {
        const info = await docker.getContainer(c.Id).inspect();
        return { c, ref: info.Config?.Image ?? c.Image };
      } catch {
        return { c, ref: c.Image };
      }
    })
  );
}

async function runCheck(driver: EnvironmentDriver, state: EnvState): Promise<void> {
  const refs = [
    ...new Set(
      (await containersWithRefs(driver.docker())).map((x) => x.ref).filter((r) => !isImageId(r) && !r.includes('@'))
    )
  ];
  const remote = new Map<string, Remote>();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, refs.length) }, async () => {
      while (next < refs.length) {
        const ref = refs[next++];
        try {
          remote.set(ref, { digest: await remoteDigest(ref) });
        } catch (err) {
          const e = err as Error & { cause?: { code?: string } };
          const message =
            e.name === 'TimeoutError'
              ? 'the registry did not answer in time'
              : e.cause?.code
                ? `could not reach the registry (${e.cause.code})`
                : e.message;
          remote.set(ref, { error: message });
        }
      }
    })
  );
  state.remote = remote;
  state.checkedAt = new Date();
}

/** Looks up the registries now (or joins a check already running). */
export async function checkEnvironment(driver: EnvironmentDriver, opts: { force?: boolean } = {}): Promise<void> {
  const state = stateFor(driver.id);
  if (state.running) return state.running;
  if (!opts.force && state.checkedAt && Date.now() - state.checkedAt.getTime() < MIN_GAP_MS) return;
  state.running = runCheck(driver, state)
    .then(() => {
      state.lastError = null;
    })
    .catch((err: Error) => {
      state.lastError = err.message;
    })
    .finally(() => {
      state.running = null;
    });
  return state.running;
}

export interface UpdateReport {
  checkedAt: string | null;
  checking: boolean;
  /** Hours between automatic checks; 0 = only when asked. */
  intervalHours: number;
  error: string | null;
  containers: ContainerUpdate[];
}

/** The containers' update status from the last check, against what the host runs right now. */
export async function updateReport(driver: EnvironmentDriver): Promise<UpdateReport> {
  const state = stateFor(driver.id);
  const docker = driver.docker();
  const [containers, images] = await Promise.all([containersWithRefs(docker), docker.listImages()]);
  const digests = new Map(images.map((i) => [i.Id, new Set((i.RepoDigests ?? []).map(digestOf))]));
  return {
    checkedAt: state.checkedAt?.toISOString() ?? null,
    checking: !!state.running,
    intervalHours: config.updateCheckHours,
    error: state.lastError,
    containers: containers.map(({ c, ref }) => {
      const base = {
        id: c.Id,
        name: c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12),
        image: ref,
        project: c.Labels?.[PROJECT_LABEL] ?? null,
        service: c.Labels?.[SERVICE_LABEL] ?? null
      };
      const unknown = (reason: string): ContainerUpdate => ({ ...base, status: 'unknown', reason });
      if (ref.includes('@')) return unknown('pinned to a digest');
      if (isImageId(ref)) return unknown('created from an image id, not a tag');
      const local = digests.get(c.ImageID);
      if (!local || local.size === 0) return unknown('built locally or not pulled from a registry');
      const remote = state.remote.get(ref);
      if (!remote) return unknown(state.checkedAt ? 'not checked yet' : 'no check has run yet');
      if (remote.error || !remote.digest) {
        // With the containerd image store every image, a local build too, lists its own id as a repo digest.
        const ownIdOnly = local.size === 1 && local.has(c.ImageID);
        return unknown(ownIdOnly ? 'built locally or not in a registry' : (remote.error ?? 'unknown'));
      }
      return { ...base, status: local.has(remote.digest) ? 'up_to_date' : 'update_available' };
    })
  };
}

/** Checks every connected environment now and then every `updateCheckHours` (unless that is 0). */
export function startUpdateChecks(): void {
  const hours = config.updateCheckHours;
  if (hours <= 0) return;
  const all = () => {
    for (const driver of connectedDrivers()) void checkEnvironment(driver);
  };
  // Shortly after start, once environments have connected.
  setTimeout(all, 2 * 60_000).unref();
  setInterval(all, hours * 60 * 60_000).unref();
}
