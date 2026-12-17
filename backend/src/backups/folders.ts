/**
 * The host folders (and single files) a stack mounts, as part of its backups. Those in the stack's own folder, such
 * as ./data, are backed up unless they are left out; others, which may be anything from a config file to a film
 * collection, only if an admin chose them.
 */
import path from 'node:path';
import crypto from 'node:crypto';
import type Docker from 'dockerode';
import { PROJECT_LABEL } from '../auth/scope';
import { envContentFor, resolvedConfig } from '../compose/manager';
import type { Backup } from '../db/repos/backups';
import type { Stack } from '../db/repos/stacks';
import { driverForStack } from '../environments/registry';

export interface FolderChoice {
  /** Absolute path on the stack's host. */
  path: string;
  /** In the stack's own folder: backed up unless it is left out. */
  own: boolean;
  included: boolean;
  /** Why it can never be part of a backup. */
  reason: string | null;
}

/** Never, with everything inside. */
const SYSTEM = [
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
  '/var/lib/docker',
  '/boot',
  '/usr',
  '/lib',
  '/bin',
  '/sbin'
];
/** Not as a whole; what is inside can be chosen. */
const TOO_MUCH = ['/', '/etc', '/home', '/root', '/var', '/var/lib', '/opt', '/srv', '/mnt', '/media', '/tmp'];
const HOST_FILES = ['localtime', 'timezone', 'passwd', 'group', 'shadow', 'hosts', 'hostname', 'resolv.conf'];
const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`);

function notBackedUp(p: string): string | null {
  if (TOO_MUCH.includes(p)) return 'is too much of the system';
  if (p.endsWith('/docker.sock')) return 'is the Docker socket';
  if (SYSTEM.some((dir) => within(p, dir)) || HOST_FILES.some((f) => p === `/etc/${f}`)) return 'belongs to the system';
  return null;
}

/** Docker Desktop shows host paths, and its socket, as it mounts them into its virtual machine. */
export const hostPath = (source: string) =>
  source === '/run/host-services/docker.proxy.sock'
    ? '/var/run/docker.sock'
    : path.posix.normalize(source.replace(/^\/host_mnt(?=\/)/, '')).replace(/(.)\/$/, '$1');

/** What to do with each of the paths a stack mounts. */
export function chooseFolders(
  sources: string[],
  stack: Pick<Stack, 'backup_include' | 'backup_exclude'>,
  stackDir: string
): FolderChoice[] {
  return [...new Set(sources.map(hostPath))].sort().map((p) => {
    const reason = notBackedUp(p);
    const own = within(p, hostPath(stackDir));
    const included = !reason && (own ? !stack.backup_exclude.includes(p) : stack.backup_include.includes(p));
    return { path: p, own, included, reason };
  });
}

/** Without those inside another one, which are part of that. */
export const outermost = (paths: string[]) => paths.filter((p) => !paths.some((q) => q !== p && within(p, q)));

/** The host paths a stack mounts: from its containers, or from its compose file while it has none. */
async function mountedPaths(docker: Docker, stack: Stack, lastBackup: Backup | undefined): Promise<string[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${stack.name}`] })
  });
  if (containers.length)
    return containers.flatMap((c) => (c.Mounts ?? []).filter((m) => m.Type === 'bind').map((m) => m.Source));
  if (!stack.compose_yaml.trim()) return [];
  try {
    const config = JSON.parse(await resolvedConfig(stack, envContentFor(stack) !== null)) as {
      services?: Record<string, { volumes?: { type?: string; source?: string }[] }>;
    };
    const dir = driverForStack(stack).stackDir(stack.name);
    return Object.values(config.services ?? {})
      .flatMap((s) => s.volumes ?? [])
      .filter((v) => v.type === 'bind' && v.source && !v.source.startsWith('~'))
      .map((v) => path.posix.resolve(dir, v.source!));
  } catch {
    return (lastBackup?.volumes ?? []).filter((v) => v.kind && v.kind !== 'volume').map((v) => v.name);
  }
}

export async function folderChoices(docker: Docker, stack: Stack, lastBackup?: Backup): Promise<FolderChoice[]> {
  const sources = await mountedPaths(docker, stack, lastBackup);
  return chooseFolders(sources, stack, driverForStack(stack).stackDir(stack.name));
}

/** A file name for the archive of a path: readable, and different for every path. */
export function archiveNameFor(p: string): string {
  const readable = p
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+/, '')
    .slice(-60);
  return `folder-${readable}-${crypto.createHash('sha256').update(p).digest('hex').slice(0, 8)}.tar.gz`;
}

/** Whether a container mounts this path or something inside it. */
export const usesFolder = (c: Pick<Docker.ContainerInfo, 'Mounts'>, folder: string): boolean =>
  !!c.Mounts?.some((m) => m.Type === 'bind' && within(hostPath(m.Source), folder));
