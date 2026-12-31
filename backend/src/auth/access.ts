/**
 * What a user may do with single containers and volumes. Both belong to a stack through the compose project label;
 * the user's level on that stack (on that server) decides. The web API, the live connections and MCP all ask here,
 * and the lists carry the answer, so the UI offers exactly what the server accepts.
 */
import type { FastifyRequest } from 'fastify';
import type Docker from 'dockerode';
import type { PublicUser } from '../db/repos/users';
import { grantLevelsForUser, type GrantLevel } from '../db/repos/stacks';
import { dockerFor, driverFor } from '../environments/registry';
import { activeVolumeUsers } from '../dockerclient/volumeArchive';
import { forbidden, notFound } from '../lib/errors';
import { hasLevel, isGlobalManager, requireActiveUser, roleLevel } from './guard';
import { hostScope, inScope, PROJECT_LABEL, visibleRefs } from './scope';

type Labels = Record<string, string> | null | undefined;

export interface ContainerAccess {
  /** Start, stop, restart, kill, pause, and its own bandwidth limit. */
  control: boolean;
  remove: boolean;
  terminal: boolean;
}

/**
 * @param level the user's level on the managed stack the container belongs to; null if it belongs to none.
 * @param own whether Docker Web UI itself runs in the container: whoever controls that one, or gets a shell in it,
 *   has the whole app with its secrets.
 */
export function containerAccess(user: PublicUser, level: GrantLevel | null, own: boolean): ContainerAccess {
  if (user.role === 'admin') return { control: true, remove: true, terminal: true };
  const global = isGlobalManager(user);
  return {
    control: global || (!own && hasLevel(level, 'manage')),
    remove: global || (!own && hasLevel(level, 'admin')),
    terminal: !own && hasLevel(level, 'admin')
  };
}

/** Whether the user may read and change a volume's files. `level`: on the managed stack that created the volume. */
export const volumeFilesAccess = (user: PublicUser, level: GrantLevel | null): boolean =>
  isGlobalManager(user) || hasLevel(level, 'admin');

/** The user's level on the managed stack an object with these labels belongs to, on one server. */
export async function stackLevels(user: PublicUser, environmentId: number) {
  const granted = await grantLevelsForUser(user.id, environmentId);
  return (labels: Labels): GrantLevel | null => {
    const project = labels?.[PROJECT_LABEL];
    if (!project || !granted.has(project)) return null;
    return roleLevel(user) ?? granted.get(project) ?? null;
  };
}

/** The container a request names, if the user may see it (else it looks missing) and do `need` with it. */
export async function containerFor(req: FastifyRequest, id: string, need: keyof ContainerAccess | null = null) {
  const user = requireActiveUser(req);
  const driver = driverFor(req);
  const scope = await hostScope(req);
  let info: Docker.ContainerInspectInfo;
  try {
    info = await driver.docker().getContainer(id).inspect();
  } catch {
    throw notFound('Container not found');
  }
  // Out of scope looks the same as missing, so names of other containers do not leak.
  if (!inScope(scope, info.Config?.Labels)) throw notFound('Container not found');
  const levelOf = await stackLevels(user, req.envId);
  const access = containerAccess(user, levelOf(info.Config?.Labels), driver.isOwnContainer(info.Id));
  if (need && !access[need]) throw forbidden('You do not have sufficient access to this container');
  return { user, driver, info, access, name: info.Name.replace(/^\//, '') };
}

/** The volume a request names, if the user may read and change its files. */
export async function volumeForFiles(req: FastifyRequest, name: string) {
  const user = requireActiveUser(req);
  const docker = dockerFor(req);
  // Before the lookup, so that nobody without any such right learns which volumes exist.
  if (user.role === 'global_auditor') throw forbidden();
  let info: Docker.VolumeInspectInfo;
  try {
    info = await docker.getVolume(name).inspect();
  } catch {
    throw notFound('Volume not found');
  }
  const levelOf = await stackLevels(user, req.envId);
  if (!volumeFilesAccess(user, levelOf(info.Labels))) {
    const scope = await hostScope(req);
    const refs = await visibleRefs(docker, scope);
    if (refs && !refs.volumes.has(info.Name) && !inScope(scope, info.Labels)) throw notFound('Volume not found');
    throw forbidden('You do not have sufficient access to this volume');
  }
  const project = user.role === 'stack_member' ? info.Labels?.[PROJECT_LABEL] : undefined;
  return {
    user,
    docker,
    /** Running containers that use it, by name as far as the user may know them. */
    activeUsers: () => activeVolumeUsers(docker, info.Name, project)
  };
}
