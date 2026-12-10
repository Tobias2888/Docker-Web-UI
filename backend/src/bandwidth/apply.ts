/**
 * Applies bandwidth limits to containers. tc settings live in the container's network namespace and are lost
 * whenever it stops, so limits are stored in the database and applied again on every start (see the monitor).
 * The work is done by short-lived helper containers with NET_ADMIN, one in the target's network namespace
 * (upload) and one in the host's (download, on the host end of the target's veth pairs; see script.ts). They
 * go through the host's Engine API, so local and SSH environments behave the same.
 */
import type Docker from 'dockerode';
import type { EnvironmentDriver } from '../environments/types';
import { getLimit, listForEnv, type Rates } from '../db/repos/bandwidth';
import { buildContainerScript, buildHostScript, buildPoliceScript, parseIfaces, unshaped } from './script';
import { tarFiles } from './tar';

export const HELPER_IMAGE = 'dwui-nettools:1';
export const HELPER_LABEL = 'dwui.helper';
const HELPER_DOCKERFILE = 'FROM alpine:3.21\nRUN apk add --no-cache iproute2\n';
const HELPER_TIMEOUT_MS = 60_000;

export interface ApplyStatus {
  state: 'applied' | 'removed' | 'skipped' | 'error';
  message: string;
  at: string;
}

export interface EffectiveLimit extends Rates {
  /** Where the limit comes from: the container's own setting or its stack's default. */
  source: 'container' | 'stack';
}

/** Keyed by `<environment id>:<full container id>`. */
const statuses = new Map<string, ApplyStatus>();
/** Serializes work per container, so a burst of start events does not run helpers side by side. */
const locks = new Map<string, Promise<unknown>>();
/** Image builds in progress, per environment. */
const imageBuilds = new Map<number, Promise<void>>();

export const containerName = (info: Pick<Docker.ContainerInspectInfo, 'Name'>) => info.Name.replace(/^\//, '');
export const composeProject = (labels: Record<string, string> | null | undefined) =>
  labels?.['com.docker.compose.project'] ?? null;

export function statusFor(envId: number, containerId: string): ApplyStatus | null {
  return statuses.get(`${envId}:${containerId}`) ?? null;
}

/** Why a container's network cannot be limited, or null if it can. */
export function skipReason(info: Docker.ContainerInspectInfo): string | null {
  if (info.Config?.Labels?.[HELPER_LABEL]) return 'helper container';
  const mode = info.HostConfig?.NetworkMode ?? '';
  if (mode === 'host') return 'uses the host network: limiting it would throttle the whole server';
  if (mode === 'none') return 'has no network';
  if (mode.startsWith('container:')) return 'shares the network of another container: set the limit there';
  return null;
}

/** The container's own limit, or its stack's default. */
export async function effectiveLimit(
  envId: number,
  name: string,
  project: string | null
): Promise<EffectiveLimit | null> {
  const own = await getLimit(envId, 'container', name);
  if (own) return { ...own, source: 'container' };
  if (project) {
    const stack = await getLimit(envId, 'stack', project);
    if (stack) return { ...stack, source: 'stack' };
  }
  return null;
}

async function ensureHelperImage(driver: EnvironmentDriver): Promise<void> {
  const docker = driver.docker();
  try {
    await docker.getImage(HELPER_IMAGE).inspect();
    return;
  } catch {
    // missing: build it
  }
  let build = imageBuilds.get(driver.id);
  if (!build) {
    build = (async () => {
      const stream = await docker.buildImage(
        tarFiles({ Dockerfile: HELPER_DOCKERFILE }) as unknown as NodeJS.ReadableStream,
        {
          t: HELPER_IMAGE,
          labels: { [HELPER_LABEL]: 'nettools' }
        }
      );
      await new Promise<void>((resolve, reject) => {
        docker.modem.followProgress(stream, (err: Error | null, out: Array<{ error?: string }>) => {
          const failed = err?.message ?? out.find((e) => e.error)?.error;
          if (failed) reject(new Error(`building ${HELPER_IMAGE} failed: ${failed}`));
          else resolve();
        });
      });
    })().finally(() => imageBuilds.delete(driver.id));
    imageBuilds.set(driver.id, build);
  }
  await build;
}

/**
 * Runs a tc script in the container's network namespace, or with `host` in the host's; resolves with the
 * helper's output.
 */
async function runHelper(
  driver: EnvironmentDriver,
  containerId: string,
  script: string,
  where: 'container' | 'host' = 'container'
): Promise<string> {
  await ensureHelperImage(driver);
  const docker = driver.docker();
  const helper = await docker.createContainer({
    Image: HELPER_IMAGE,
    name: `dwui-nettools-${containerId.slice(0, 12)}-${where}-${Date.now().toString(36)}`,
    Cmd: ['sh', '-c', script],
    Tty: true,
    Labels: { [HELPER_LABEL]: 'nettools' },
    HostConfig: {
      NetworkMode: where === 'host' ? 'host' : `container:${containerId}`,
      CapAdd: ['NET_ADMIN'],
      AutoRemove: false
    }
  });
  try {
    await helper.start();
    const result = (await Promise.race([
      helper.wait(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('helper timed out')), HELPER_TIMEOUT_MS))
    ])) as { StatusCode: number };
    const logs = (await helper.logs({ stdout: true, stderr: true, follow: false })) as unknown as Buffer;
    const output = logs.toString('utf8').trim();
    if (result.StatusCode !== 0) throw new Error(output || `tc exited with code ${result.StatusCode}`);
    return output;
  } finally {
    await helper.remove({ force: true }).catch(() => undefined);
  }
}

/**
 * Upload in the container's namespace; download on the host's end of its veth pairs, falling back to policing
 * in the container for interfaces without one (or when the host's namespace cannot be changed, e.g. rootless).
 */
async function applyRates(driver: EnvironmentDriver, containerId: string, rates: Rates): Promise<string> {
  const ifaces = parseIfaces(await runHelper(driver, containerId, buildContainerScript(rates.upKbit)));
  if (ifaces.length === 0) return 'the container has no network interfaces to limit';
  let fallback = new Set(ifaces.map((i) => i.ifindex));
  let hostNote = '';
  try {
    fallback = unshaped(await runHelper(driver, containerId, buildHostScript(rates.downKbit, ifaces), 'host'));
  } catch (err) {
    hostNote = ` (could not shape on the host: ${(err as Error).message})`;
  }
  const names = ifaces.map((i) => i.name);
  if (rates.downKbit === null && rates.upKbit === null) return 'bandwidth limit removed';
  const policed = ifaces.filter((i) => fallback.has(i.ifindex)).map((i) => i.name);
  if (rates.downKbit !== null && policed.length > 0) {
    await runHelper(driver, containerId, buildPoliceScript(rates.downKbit, policed));
  }
  const how = policed.length > 0 && rates.downKbit !== null ? `; download policed on ${policed.join(', ')}` : '';
  return `bandwidth limit applied on: ${names.join(', ')}${how}${hostNote}`;
}

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(key, next);
  void next
    .finally(() => {
      if (locks.get(key) === next) locks.delete(key);
    })
    .catch(() => undefined);
  return next;
}

/**
 * Brings the container's shaping in line with its stored limit. With `clear`, a container without a limit has
 * any old shaping removed (used after a limit is deleted); otherwise such containers are left alone.
 */
export function applyToContainer(
  driver: EnvironmentDriver,
  containerId: string,
  opts: { clear?: boolean } = {}
): Promise<ApplyStatus | null> {
  return withLock(`${driver.id}:${containerId}`, async () => {
    let info: Docker.ContainerInspectInfo;
    try {
      info = await driver.docker().getContainer(containerId).inspect();
    } catch {
      return null;
    }
    const key = `${driver.id}:${info.Id}`;
    const set = (state: ApplyStatus['state'], message: string) => {
      const s = { state, message, at: new Date().toISOString() };
      statuses.set(key, s);
      return s;
    };
    if (info.Config?.Labels?.[HELPER_LABEL]) return null;
    const limit = await effectiveLimit(driver.id, containerName(info), composeProject(info.Config?.Labels));
    if (!limit && !opts.clear) {
      statuses.delete(key);
      return null;
    }
    const skip = skipReason(info);
    if (skip) return limit ? set('skipped', skip) : null;
    if (!info.State?.Running) {
      if (!limit) statuses.delete(key);
      return limit ? set('skipped', 'not running: the limit is applied when it starts') : null;
    }
    try {
      const out = await applyRates(driver, info.Id, limit ?? { downKbit: null, upKbit: null });
      if (!limit) {
        statuses.delete(key);
        return { state: 'removed', message: out, at: new Date().toISOString() };
      }
      return set('applied', out);
    } catch (err) {
      return set('error', (err as Error).message);
    }
  });
}

/** Applies (or, with `clear`, removes) limits on every container of a compose project. */
export async function applyToStack(
  driver: EnvironmentDriver,
  project: string,
  opts: { clear?: boolean } = {}
): Promise<void> {
  const containers = await driver.docker().listContainers({
    filters: JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
  });
  await Promise.all(containers.map((c) => applyToContainer(driver, c.Id, opts)));
}

/** Applies stored limits to every running container of the environment that has one. */
export async function sweepEnvironment(driver: EnvironmentDriver): Promise<void> {
  const limits = await listForEnv(driver.id);
  if (limits.length === 0) return;
  const names = new Set(limits.filter((l) => l.scope === 'container').map((l) => l.name));
  const projects = new Set(limits.filter((l) => l.scope === 'stack').map((l) => l.name));
  const containers = await driver.docker().listContainers();
  await Promise.all(
    containers
      .filter((c) => {
        const name = c.Names[0]?.replace(/^\//, '') ?? '';
        const project = composeProject(c.Labels);
        return names.has(name) || (project !== null && projects.has(project));
      })
      .map((c) => applyToContainer(driver, c.Id))
  );
}

/** Called on a container start event: cheap when the environment has no limits at all. */
export async function onContainerStart(driver: EnvironmentDriver, containerId: string): Promise<void> {
  const limits = await listForEnv(driver.id);
  if (limits.length === 0) return;
  await applyToContainer(driver, containerId);
}
