import type { FastifyRequest } from 'fastify';
import type Docker from 'dockerode';
import { listStacksForUser, type Stack } from '../db/repos/stacks';
import { envContentFor, parseManifestSafe } from '../compose/manager';
import type { PublicUser } from '../db/repos/users';
import { requireActiveUser } from './guard';

export const PROJECT_LABEL = 'com.docker.compose.project';

/**
 * Which Docker objects a user may read. Global roles see the whole host; a stack member sees only what
 * belongs to the compose projects of the stacks they have a grant on (any level). Used by the web API
 * and by MCP tokens alike, so an agent never sees more than its creator does in the UI.
 */
export type HostScope =
  | { all: true }
  | {
      all: false;
      projects: Set<string>;
      /** Images named in those stacks' compose files, so they stay visible while a stack is down. */
      imageRefs: Set<string>;
    };

/**
 * What a user may see on one Docker host: everything for global roles, otherwise the compose projects of
 * their granted stacks in that environment (a grant on "web" on one server says nothing about "web" elsewhere).
 */
export async function scopeForUser(user: PublicUser, environmentId: number): Promise<HostScope> {
  if (user.role !== 'stack_member') return { all: true };
  const stacks = await listStacksForUser(user.id, false, environmentId);
  return {
    all: false,
    projects: new Set(stacks.map((s) => s.name)),
    imageRefs: new Set(stacks.flatMap(imagesInManifest))
  };
}

/**
 * An image reference in the form Docker lists it in RepoTags: "nginx" -> "nginx:latest",
 * "docker.io/library/nginx:1.25" -> "nginx:1.25". Null for digest references, which RepoTags never contain.
 */
export function normalizeImageRef(ref: string): string | null {
  let r = ref.trim();
  if (!r || r.includes('@')) return null;
  r = r.replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '').replace(/^library\//, '');
  if (!r.slice(r.lastIndexOf('/') + 1).includes(':')) r += ':latest';
  return r;
}

/** Fills in ${VAR} and ${VAR:-default} from the stack's .env, as compose does. */
function envFiller(stack: Stack): (value: string) => string {
  const env = new Map<string, string>();
  for (const line of (envContentFor(stack) ?? '').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) env.set(m[1], m[2].replace(/^(['"])(.*)\1$/, '$2'));
  }
  return (v: string) =>
    v.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g,
      (_m, key: string, def?: string) => env.get(key) || def || ''
    );
}

/**
 * Volumes the stack's compose file declares as `external` or with an explicit `name:`: compose does not label
 * them with the project, so they can only be found through the compose file.
 */
export function volumesInManifest(stack: Stack): string[] {
  const volumes = parseManifestSafe(stack.compose_yaml ?? '')?.volumes;
  if (!volumes || typeof volumes !== 'object') return [];
  const fill = envFiller(stack);
  const names: string[] = [];
  for (const [key, def] of Object.entries(volumes as Record<string, unknown>)) {
    if (!def || typeof def !== 'object') continue;
    const { name, external } = def as { name?: unknown; external?: unknown };
    // Old syntax: `external: { name: x }`.
    const externalName = external && typeof external === 'object' ? (external as { name?: unknown }).name : undefined;
    const explicit = typeof name === 'string' ? name : typeof externalName === 'string' ? externalName : null;
    if (explicit) names.push(fill(explicit));
    else if (external) names.push(key);
  }
  return names.filter(Boolean);
}

/** The images a stack's compose file names, with ${VAR} and ${VAR:-default} filled in from its .env. */
export function imagesInManifest(stack: Stack): string[] {
  const services = parseManifestSafe(stack.compose_yaml ?? '')?.services;
  if (!services || typeof services !== 'object') return [];
  const fill = envFiller(stack);
  return Object.values(services as Record<string, { image?: unknown }>)
    .map((svc) => (typeof svc?.image === 'string' ? normalizeImageRef(fill(svc.image)) : null))
    .filter((r): r is string => !!r);
}

export async function hostScope(req: FastifyRequest): Promise<HostScope> {
  return scopeForUser(requireActiveUser(req), req.envId);
}

/** Whether an object with these labels belongs to a project in scope. */
export function inScope(scope: HostScope, labels: Record<string, string> | null | undefined): boolean {
  if (scope.all) return true;
  const project = labels?.[PROJECT_LABEL];
  return !!project && scope.projects.has(project);
}

/** All containers the scope may see. */
export async function visibleContainers(docker: Docker, scope: HostScope): Promise<Docker.ContainerInfo[]> {
  const containers = await docker.listContainers({ all: true });
  return scope.all ? containers : containers.filter((c) => inScope(scope, c.Labels));
}

export interface VisibleRefs {
  containers: Set<string>;
  images: Set<string>;
  volumes: Set<string>;
  networks: Set<string>;
}

/**
 * What a stack member may see besides their containers: the images those containers run or their compose
 * files name, and the volumes and networks the containers use or their compose project created (check
 * `inScope` on labels for the latter). `null` for global roles (everything).
 */
export async function visibleRefs(docker: Docker, scope: HostScope): Promise<VisibleRefs | null> {
  if (scope.all) return null;
  const [containers, images] = await Promise.all([
    visibleContainers(docker, scope),
    scope.imageRefs.size ? docker.listImages() : Promise.resolve([])
  ]);
  const named = images.filter((im) =>
    (im.RepoTags ?? []).some((tag) => scope.imageRefs.has(normalizeImageRef(tag) ?? ''))
  );
  return {
    containers: new Set(containers.map((c) => c.Id)),
    images: new Set([...containers.map((c) => c.ImageID), ...named.map((im) => im.Id)]),
    volumes: new Set(
      containers.flatMap((c) => c.Mounts.filter((m) => m.Type === 'volume' && m.Name).map((m) => m.Name!))
    ),
    networks: new Set(
      containers.flatMap((c) => Object.values(c.NetworkSettings?.Networks ?? {}).map((n) => n.NetworkID))
    )
  };
}
