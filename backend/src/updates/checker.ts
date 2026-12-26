/**
 * Image update checks. Every few hours, when asked, and for a stack right after it was deployed, each image tag that a container uses is looked up in
 * its registry; only those remote digests are kept. Whether a container is out of date is worked out on every
 * request from the host's current containers and images, so a redeploy shows as up to date at once.
 */
import type Docker from 'dockerode';
import { config } from '../config';
import { connectedDrivers } from '../environments/registry';
import type { EnvironmentDriver } from '../environments/types';
import { PROJECT_LABEL } from '../auth/scope';
import { remoteDigest } from './registryClient';
import { cachedVersion, knownTag, resolveVersions } from './versions';

const SERVICE_LABEL = 'com.docker.compose.service';
const CONCURRENCY = 4;
/** A check asked for within this time of the last one returns that one's results. */
const MIN_GAP_MS = 30_000;
/** How often the background loop looks for servers whose next check is due. */
const TICK_MS = 60_000;
/** A background check that failed (host or network down) is tried again after this, not a whole interval later. */
const RETRY_MS = 15 * 60_000;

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
  /** The version the container runs when its tag does not say (`latest` → `v2.12.1`), if it could be found. */
  version?: string;
  /** The version the tag points to in the registry now, if it could be found. */
  latestVersion?: string;
}

interface Remote {
  digest?: string;
  error?: string;
  /** The registry could not be reached at all, as opposed to it refusing or not knowing the image. */
  unreachable?: boolean;
}

interface EnvState {
  checkedAt: Date | null;
  /** When the last check ended, successful or not (ms). */
  attemptedAt: number | null;
  /** The last check learned nothing: the host failed, or no registry could be reached. */
  failed: boolean;
  remote: Map<string, Remote>;
  running: Promise<void> | null;
  /** Looking up the versions behind moving tags, after a check. */
  resolving: Promise<void> | null;
  lastError: string | null;
}

const states = new Map<number, EnvState>();

function stateFor(envId: number): EnvState {
  let s = states.get(envId);
  if (!s) {
    s = {
      checkedAt: null,
      attemptedAt: null,
      failed: false,
      remote: new Map(),
      running: null,
      resolving: null,
      lastError: null
    };
    states.set(envId, s);
  }
  return s;
}

const isImageId = (ref: string) => ref.startsWith('sha256:') || /^[0-9a-f]{12,64}$/.test(ref);
const digestOf = (repoDigest: string) => repoDigest.slice(repoDigest.indexOf('@') + 1);

interface ContainerRef {
  c: Docker.ContainerInfo;
  ref: string;
}

/**
 * Each container with the image reference it was created from. When its tag has since moved to another image,
 * Docker lists the container's image as an id: then the reference comes from inspecting it. With `project`, only
 * that compose project's containers.
 */
async function containersWithRefs(docker: Docker, project?: string): Promise<ContainerRef[]> {
  const containers = await docker.listContainers({
    all: true,
    ...(project ? { filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${project}`] }) } : {})
  });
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

/** Runs `work` for every item, at most CONCURRENCY at a time. */
async function eachLimited<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    })
  );
}

/** The tags the containers use, each once; images named by id or digest have nothing to look up. */
const tagsOf = (withRefs: ContainerRef[]) => [
  ...new Set(withRefs.map((x) => x.ref).filter((r) => !isImageId(r) && !r.includes('@')))
];

/** Asks the registries which image each tag points to now. */
async function lookUp(refs: string[]): Promise<Map<string, Remote>> {
  const remote = new Map<string, Remote>();
  await eachLimited(refs, async (ref) => {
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
      remote.set(ref, { error: message, unreachable: e.name === 'TimeoutError' || !!e.cause?.code });
    }
  });
  return remote;
}

/**
 * Versions behind moving tags are extra information: looked up after the check has answered, shown once
 * found, never an error. A lookup still running from an earlier check is waited for, then this one's digests too.
 */
function resolveInBackground(
  state: EnvState,
  remote: Map<string, Remote>,
  withRefs: ContainerRef[],
  images: Docker.ImageInfo[]
): void {
  const localDigests = new Map(images.map((i) => [i.Id, (i.RepoDigests ?? []).map(digestOf)]));
  const resolving: Promise<void> = (state.resolving ?? Promise.resolve())
    .then(() =>
      eachLimited([...remote], async ([ref, { digest: now }]) => {
        if (!now) return;
        const running = withRefs.filter((x) => x.ref === ref).flatMap((x) => localDigests.get(x.c.ImageID) ?? []);
        await resolveVersions(ref, [now, ...new Set(running)]).catch(() => {});
      })
    )
    .finally(() => {
      if (state.resolving === resolving) state.resolving = null;
    });
  state.resolving = resolving;
}

async function runCheck(driver: EnvironmentDriver, state: EnvState): Promise<void> {
  const docker = driver.docker();
  const [withRefs, images] = await Promise.all([containersWithRefs(docker), docker.listImages()]);
  const remote = await lookUp(tagsOf(withRefs));
  state.remote = remote;
  state.checkedAt = new Date();
  const results = [...remote.values()];
  state.failed = results.some((x) => x.unreachable) && !results.some((x) => x.digest);
  resolveInBackground(state, remote, withRefs, images);
}

/**
 * Looks up the images of one compose project now, for right after it was deployed: what the last check found is
 * older than what the deploy may have pulled. The other containers keep their results, and the next full check
 * comes when it would have anyway. Never throws: the deploy it follows is done.
 */
export async function checkProject(driver: EnvironmentDriver, project: string): Promise<void> {
  const state = stateFor(driver.id);
  try {
    // A full check that began before the deploy ended would replace these results with older ones.
    await state.running;
    const docker = driver.docker();
    const [withRefs, images] = await Promise.all([containersWithRefs(docker, project), docker.listImages()]);
    const remote = await lookUp(tagsOf(withRefs));
    for (const [ref, result] of remote) state.remote.set(ref, result);
    resolveInBackground(state, remote, withRefs, images);
  } catch (err) {
    console.error(`[updates] checking ${project} after its deploy failed:`, (err as Error).message);
  }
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
      state.failed = true;
    })
    .finally(() => {
      state.attemptedAt = Date.now();
      state.running = null;
    });
  return state.running;
}

export interface UpdateReport {
  checkedAt: string | null;
  checking: boolean;
  /** The versions behind moving tags are still being looked up: asking again soon may name them. */
  resolvingVersions: boolean;
  /** Hours between automatic checks; 0 = only when asked and after deploys. */
  intervalHours: number;
  error: string | null;
  containers: ContainerUpdate[];
}

const OCI_VERSION = 'org.opencontainers.image.version';

/**
 * The version a container runs: the version tag found for one of its image's digests, else the image's own
 * `org.opencontainers.image.version` label when it looks like a version and the repository has a tag of that name.
 */
function runningVersion(ref: string, digests: Set<string>, labels: Record<string, string> | undefined) {
  for (const d of digests) {
    const v = cachedVersion(ref, d);
    if (v) return v;
  }
  const label = labels?.[OCI_VERSION];
  return label && /^v?\d+(\.\d+)+/.test(label) ? knownTag(ref, label) : undefined;
}

/** The containers' update status from the last check, against what the host runs right now. */
export async function updateReport(driver: EnvironmentDriver): Promise<UpdateReport> {
  const state = stateFor(driver.id);
  const docker = driver.docker();
  const [containers, images] = await Promise.all([containersWithRefs(docker), docker.listImages()]);
  const digests = new Map(images.map((i) => [i.Id, new Set((i.RepoDigests ?? []).map(digestOf))]));
  const labels = new Map(images.map((i) => [i.Id, i.Labels ?? {}]));
  return {
    checkedAt: state.checkedAt?.toISOString() ?? null,
    checking: !!state.running,
    resolvingVersions: !!state.resolving,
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
      const upToDate = local.has(remote.digest);
      const latestVersion = cachedVersion(ref, remote.digest);
      const version = upToDate ? latestVersion : runningVersion(ref, local, labels.get(c.ImageID));
      return {
        ...base,
        status: upToDate ? 'up_to_date' : 'update_available',
        ...(version ? { version } : {}),
        ...(latestVersion ? { latestVersion } : {})
      };
    })
  };
}

/** Whether the background loop should check now: never checked, the interval has passed, or a retry is due. */
export function checkDue(
  state: Pick<EnvState, 'attemptedAt' | 'failed'>,
  intervalMs: number,
  now = Date.now()
): boolean {
  if (state.attemptedAt === null) return true;
  return now - state.attemptedAt >= (state.failed ? Math.min(RETRY_MS, intervalMs) : intervalMs);
}

/**
 * Keeps every environment checked in the background, each `updateCheckHours` after its own last check (0 = only
 * when asked). A server that is offline when its check is due gets it as soon as it is connected again.
 */
export function startUpdateChecks(): void {
  const intervalMs = config.updateCheckHours * 60 * 60_000;
  if (intervalMs <= 0) return;
  setInterval(() => {
    for (const driver of connectedDrivers()) {
      if (checkDue(stateFor(driver.id), intervalMs)) void checkEnvironment(driver);
    }
  }, TICK_MS).unref();
}
