/**
 * Updating Docker Web UI from Docker Web UI. A container cannot recreate itself (it would be stopped halfway),
 * so after the new image is pulled a short-lived helper container from that image runs
 * `docker compose up -d --no-deps <service>` for the project the app was started in, using the compose files
 * on the host. If the helper fails while this app still runs, its output is kept as `lastError`; helpers that
 * have exited are removed when the (new) app starts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Docker from 'dockerode';
import { config } from './config';
import { getDriver } from './environments/registry';
import { LOCAL_ENV_ID } from './environments/types';
import { pullImage, registryAuthFor } from './dockerclient/client';
import { updateReport, type UpdateStatus } from './updates/checker';
import { badRequest, conflict } from './lib/errors';
import { audit } from './audit';

export const SELF_UPDATE_LABEL = 'dwui.self-update';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const WORKDIR_LABEL = 'com.docker.compose.project.working_dir';
const CONFIG_LABEL = 'com.docker.compose.project.config_files';
/** How long a started update blocks another one (the app is normally replaced well before). */
const UPDATE_LOCK_MS = 5 * 60_000;
const HOST_COMMAND = 'docker compose pull && docker compose up -d';

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export const appVersion = readVersion();

export interface SelfInfo {
  version: string;
  containerId: string | null;
  image: string | null;
  project: string | null;
  service: string | null;
  workingDir: string | null;
  configFiles: string[];
  updateStatus: UpdateStatus;
  updateReason?: string;
  /** Whether the app can update itself; otherwise `reason` says why and what to run instead. */
  supported: boolean;
  reason?: string;
  hostCommand: string;
  updating: boolean;
  /** Output of the last update that failed while this app kept running. */
  lastError: string | null;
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

const isImageId = (ref: string) => ref.startsWith('sha256:') || /^[0-9a-f]{12,64}$/.test(ref);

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
  if (!own.image || own.image.includes('@') || isImageId(own.image))
    return 'The app image is pinned to a digest or an image id; change the tag on the host to update.';
  return null;
}

/** Waits for the app to answer the update request, then runs compose with a clean environment. */
export const HELPER_SCRIPT = 'sleep 3 && exec env -i PATH="$PATH" HOME=/root docker compose "$@"';

/** The helper container that recreates the app service with compose. Values go in as argv, never as shell code. */
export function helperOptions(own: OwnContainer): Docker.ContainerCreateOptions {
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
    l[SERVICE_LABEL]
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

let updatingSince = 0;
let lastError: string | null = null;
const isUpdating = () => Date.now() - updatingSince < UPDATE_LOCK_MS;

export async function selfInfo(): Promise<SelfInfo> {
  const driver = getDriver(LOCAL_ENV_ID);
  const own = await inspectOwn(driver.docker());
  const reason = unsupportedReason(own);
  let updateStatus: UpdateStatus = 'unknown';
  let updateReason: string | undefined;
  if (own) {
    const mine = (await updateReport(driver).catch(() => null))?.containers.find((c) => c.id === own.id);
    if (mine) {
      updateStatus = mine.status;
      updateReason = mine.reason;
    }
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
    supported: !reason,
    reason: reason ?? undefined,
    hostCommand: HOST_COMMAND,
    updating: isUpdating(),
    lastError
  };
}

/**
 * Pulls the app's image and, when it changed, starts the helper that recreates the app with it.
 * Resolves before the app goes down; the caller should expect the server to restart shortly after.
 */
export async function startSelfUpdate(
  docker: Docker = getDriver(LOCAL_ENV_ID).docker()
): Promise<{ started: boolean; upToDate: boolean; image: string }> {
  if (isUpdating()) throw conflict('An update of Docker Web UI is already running');
  const own = await inspectOwn(docker);
  const reason = unsupportedReason(own);
  if (reason || !own) throw badRequest(`${reason} Update it on the host instead: ${HOST_COMMAND}`);
  updatingSince = Date.now();
  try {
    await pullImage(docker, own.image, await registryAuthFor(own.image));
    const pulled = await docker.getImage(own.image).inspect();
    if (pulled.Id === own.imageId) {
      updatingSince = 0;
      return { started: false, upToDate: true, image: own.image };
    }
    lastError = null;
    const helper = await docker.createContainer(helperOptions(own));
    await helper.start();
    void watchHelper(helper);
    return { started: true, upToDate: false, image: own.image };
  } catch (err) {
    updatingSince = 0;
    throw err;
  }
}

/** Still running when the helper exits means the update did not replace this app: keep why, then clean up. */
async function watchHelper(helper: Docker.Container): Promise<void> {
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
