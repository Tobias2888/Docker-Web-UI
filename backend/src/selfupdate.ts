/**
 * Updating Docker Web UI from Docker Web UI. A container cannot recreate itself (it would be stopped halfway),
 * so after the new images are pulled a short-lived helper container from the app image runs
 * `docker compose up -d --no-deps <services>` for the project the app was started in, using the compose files
 * on the host. Every running service of that project is covered (the database too), and only those whose image
 * changed are recreated. If the helper fails while this app still runs, its output is kept as `lastError`; helpers that
 * have exited are removed when the (new) app starts.
 */
import os from 'node:os';
import path from 'node:path';
import type Docker from 'dockerode';
import { config } from './config';
import { getDriver } from './environments/registry';
import { LOCAL_ENV_ID } from './environments/types';
import { pullImage, registryAuthFor } from './dockerclient/client';
import { checkProject, updateReport, type ContainerUpdate, type UpdateStatus } from './updates/checker';
import { badRequest, conflict } from './lib/errors';
import { audit } from './audit';
import { appVersion } from './version';
import { backupBeforeUpdate } from './backups/app';

export const SELF_UPDATE_LABEL = 'dwui.self-update';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const WORKDIR_LABEL = 'com.docker.compose.project.working_dir';
const CONFIG_LABEL = 'com.docker.compose.project.config_files';
/** How long a started update blocks another one (the app is normally replaced well before). */
const UPDATE_LOCK_MS = 5 * 60_000;
const ONEOFF_LABEL = 'com.docker.compose.oneoff';
const HOST_COMMAND = 'docker compose pull && docker compose up -d';

export interface SelfInfo {
  version: string;
  containerId: string | null;
  image: string | null;
  project: string | null;
  service: string | null;
  workingDir: string | null;
  configFiles: string[];
  /** `update_available` when any service of the app's project has one, else the app's own status. */
  updateStatus: UpdateStatus;
  updateReason?: string;
  /** The app and the other running services of its project, which are updated with it. */
  services: ContainerUpdate[];
  /** The versions of new images are still being looked up: asking again soon may name them. */
  resolvingVersions: boolean;
  /** Whether the app can update itself; otherwise `reason` says why and what to run instead. */
  supported: boolean;
  reason?: string;
  hostCommand: string;
  updating: boolean;
  /** Output of the last update that failed while this app kept running. */
  lastError: string | null;
}

/** A container an update covers: the app itself or another running service of its project. */
export interface ProjectContainer {
  id: string;
  service: string;
  image: string;
  imageId: string;
}

export interface SelfUpdateResult {
  started: boolean;
  upToDate: boolean;
  image: string;
  /** Services that are recreated because their image changed. */
  services: string[];
  /** Services left alone because their image could not be pulled. */
  skipped: Array<{ service: string; image: string; error: string }>;
}

/** What self-update needs to know about the container, from `docker inspect`. */
export interface OwnContainer {
  id: string;
  image: string;
  imageId: string;
  labels: Record<string, string>;
  /** Host path of the Docker socket mounted into the app. */
  socketSource: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isImageId = (ref: string) => ref.startsWith('sha256:') || /^[0-9a-f]{12,64}$/.test(ref);

/** Whether the reference is a tag, which can move to a newer image (not a digest or an image id). */
const isTag = (ref: string) => !!ref && !ref.includes('@') && !isImageId(ref);

export function ownFromInspect(info: Docker.ContainerInspectInfo, socketPath = config.dockerSocket): OwnContainer {
  const socketMount = (info.Mounts ?? []).find((m) => m.Destination === socketPath);
  return {
    id: info.Id,
    image: info.Config?.Image ?? '',
    imageId: info.Image,
    labels: info.Config?.Labels ?? {},
    socketSource: socketMount?.Source || '/var/run/docker.sock'
  };
}

/** Why this container cannot update itself, or null if it can. */
export function unsupportedReason(own: OwnContainer | null): string | null {
  if (!own) return 'Docker Web UI does not seem to run in a container on this host.';
  const l = own.labels;
  if (!l[PROJECT_LABEL] || !l[SERVICE_LABEL] || !l[WORKDIR_LABEL] || !l[CONFIG_LABEL])
    return 'Docker Web UI was not started with Docker Compose, so it cannot recreate itself.';
  if (!isTag(own.image))
    return 'The app image is pinned to a digest or an image id; change the tag on the host to update.';
  return null;
}

/** Waits for the app to answer the update request, then runs compose with a clean environment. */
export const HELPER_SCRIPT = 'sleep 3 && exec env -i PATH="$PATH" HOME=/root docker compose "$@"';

/** The helper container that recreates `services` with compose. Values go in as argv, never as shell code. */
export function helperOptions(own: OwnContainer, services: string[]): Docker.ContainerCreateOptions {
  const l = own.labels;
  const workingDir = l[WORKDIR_LABEL];
  const configFiles = l[CONFIG_LABEL].split(',').filter(Boolean);
  // The working dir (with .env) and every folder holding a compose file, at the same path as on the host.
  const dirs = [...new Set([workingDir, ...configFiles.map((f) => path.posix.dirname(f))])];
  const args = [
    '-p',
    l[PROJECT_LABEL],
    '--project-directory',
    workingDir,
    ...configFiles.flatMap((f) => ['-f', f]),
    'up',
    '-d',
    '--no-deps',
    ...services
  ];
  return {
    name: `dwui-self-update-${Date.now()}`,
    Image: own.image,
    // `env -i`: compose takes variables from its environment over the project's .env, and this image sets some
    // of its own (PORT=3000, …). Without them compose sees what it sees on the host: the .env alone.
    Entrypoint: ['sh', '-c', HELPER_SCRIPT, 'dwui-self-update'],
    Cmd: args,
    WorkingDir: workingDir,
    // A TTY gives plain-text logs (no stream multiplexing) for `lastError`.
    Tty: true,
    Labels: { [SELF_UPDATE_LABEL]: own.id },
    HostConfig: {
      Binds: [`${own.socketSource}:/var/run/docker.sock`, ...dirs.map((d) => `${d}:${d}:ro`)]
    }
  };
}

async function inspectOwn(docker: Docker): Promise<OwnContainer | null> {
  const host = os.hostname();
  if (host.length < 12) return null;
  try {
    return ownFromInspect(await docker.getContainer(host).inspect());
  } catch {
    return null;
  }
}

/**
 * The other running services of the app's project. Containers started with other compose files are left out:
 * the helper uses the app's files, where those services may not exist.
 */
async function siblingsOf(docker: Docker, own: OwnContainer): Promise<ProjectContainer[]> {
  const project = own.labels[PROJECT_LABEL];
  if (!project) return [];
  const listed = await docker.listContainers({
    filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${project}`] })
  });
  const siblings = listed.filter((c) => {
    const service = c.Labels[SERVICE_LABEL];
    return (
      service &&
      service !== own.labels[SERVICE_LABEL] &&
      c.Labels[ONEOFF_LABEL] !== 'True' &&
      c.Labels[CONFIG_LABEL] === own.labels[CONFIG_LABEL]
    );
  });
  // Inspected, because the list shows an image id instead of the tag once the tag has moved.
  const found = await Promise.all(
    siblings.map(async (c): Promise<ProjectContainer | null> => {
      try {
        const info = await docker.getContainer(c.Id).inspect();
        return { id: c.Id, service: c.Labels[SERVICE_LABEL], image: info.Config?.Image ?? '', imageId: info.Image };
      } catch {
        return null; // removed meanwhile
      }
    })
  );
  return found.filter((c) => c !== null);
}

let updatingSince = 0;
let lastError: string | null = null;
const isUpdating = () => Date.now() - updatingSince < UPDATE_LOCK_MS;

export async function selfInfo(): Promise<SelfInfo> {
  const driver = getDriver(LOCAL_ENV_ID);
  const own = await inspectOwn(driver.docker());
  const reason = unsupportedReason(own);
  let updateStatus: UpdateStatus = 'unknown';
  let updateReason: string | undefined;
  let services: ContainerUpdate[] = [];
  let resolvingVersions = false;
  if (own) {
    const [report, siblings] = await Promise.all([
      updateReport(driver).catch(() => null),
      siblingsOf(driver.docker(), own).catch(() => [])
    ]);
    resolvingVersions = !!report?.resolvingVersions;
    const find = (id: string) => report?.containers.find((c) => c.id === id);
    const mine = find(own.id);
    services = [mine, ...siblings.map((c) => find(c.id))].filter((c) => c !== undefined);
    if (mine) {
      updateStatus = mine.status;
      updateReason = mine.reason;
    }
    if (services.some((c) => c.status === 'update_available')) updateStatus = 'update_available';
  }
  return {
    version: appVersion,
    containerId: own?.id ?? null,
    image: own?.image || null,
    project: own?.labels[PROJECT_LABEL] ?? null,
    service: own?.labels[SERVICE_LABEL] ?? null,
    workingDir: own?.labels[WORKDIR_LABEL] ?? null,
    configFiles: (own?.labels[CONFIG_LABEL] ?? '').split(',').filter(Boolean),
    updateStatus,
    updateReason,
    services,
    resolvingVersions,
    supported: !reason,
    reason: reason ?? undefined,
    hostCommand: HOST_COMMAND,
    updating: isUpdating(),
    lastError
  };
}

/**
 * Pulls the images of the app and the other services of its project and starts the helper that recreates those
 * whose image changed. A service whose image cannot be pulled (a local build, say) is skipped; only the app's own
 * must succeed. Resolves before anything goes down; the caller should expect the app or its database to restart
 * shortly after.
 */
export async function startSelfUpdate(docker: Docker = getDriver(LOCAL_ENV_ID).docker()): Promise<SelfUpdateResult> {
  if (isUpdating()) throw conflict('An update of Docker Web UI is already running');
  const own = await inspectOwn(docker);
  const reason = unsupportedReason(own);
  if (reason || !own) throw badRequest(`${reason} Update it on the host instead: ${HOST_COMMAND}`);
  updatingSince = Date.now();
  try {
    const pull = async (image: string) => {
      await pullImage(docker, image, await registryAuthFor(image));
      return (await docker.getImage(image).inspect()).Id;
    };
    const changed = new Set<string>();
    const skipped: SelfUpdateResult['skipped'] = [];
    if ((await pull(own.image)) !== own.imageId) changed.add(own.labels[SERVICE_LABEL]);
    for (const c of await siblingsOf(docker, own)) {
      if (!isTag(c.image)) continue;
      try {
        if ((await pull(c.image)) !== c.imageId) changed.add(c.service);
      } catch (err) {
        skipped.push({ service: c.service, image: c.image, error: errorText(err) });
      }
    }
    const services = [...changed];
    if (services.length === 0) {
      updatingSince = 0;
      return { started: false, upToDate: skipped.length === 0, image: own.image, services, skipped };
    }
    // The last step that can fail without having changed anything.
    await backupBeforeUpdate();
    lastError = null;
    const helper = await docker.createContainer(helperOptions(own, services));
    await helper.start();
    void watchHelper(helper, own.labels[PROJECT_LABEL]);
    return { started: true, upToDate: false, image: own.image, services, skipped };
  } catch (err) {
    updatingSince = 0;
    throw err;
  }
}

/**
 * Still running when the helper exits means the update did not replace this app: it failed, or only other
 * services had a new image. Keeps why it failed, then cleans up.
 */
async function watchHelper(helper: Docker.Container, project: string): Promise<void> {
  try {
    const { StatusCode } = (await helper.wait()) as { StatusCode: number };
    // Give the old container a moment to be stopped by a successful run before calling it a failure.
    await new Promise((r) => setTimeout(r, 5000));
    if (StatusCode !== 0) {
      const out = (await helper.logs({ stdout: true, stderr: true, tail: 40 })) as unknown as Buffer;
      lastError = out.toString('utf8').trim() || `The update helper exited with code ${StatusCode}`;
      await audit({
        actorType: 'system',
        action: 'system.self_update.failed',
        resource: 'system',
        detail: { exitCode: StatusCode, output: lastError.slice(-2000) }
      });
    } else {
      // Only other services were replaced. A replaced app checks everything soon after it starts, unless that is off.
      await checkProject(getDriver(LOCAL_ENV_ID), project);
    }
    await helper.remove({ force: true }).catch(() => {});
  } catch (err) {
    lastError = (err as Error).message;
  } finally {
    updatingSince = 0;
  }
}

/** Removes finished helpers: after a successful update the old app is gone before it can remove its helper. */
export async function cleanupSelfUpdateHelpers(docker: Docker = getDriver(LOCAL_ENV_ID).docker()): Promise<void> {
  const leftovers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [SELF_UPDATE_LABEL], status: ['exited', 'created', 'dead'] })
  });
  await Promise.allSettled(leftovers.map((c) => docker.getContainer(c.Id).remove({ force: true })));
}
