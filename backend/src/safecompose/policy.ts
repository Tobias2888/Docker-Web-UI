import { parse as parseYaml } from 'yaml';
import { interpolateDeep } from './interpolate';

export interface PolicyContext {
  trusted: boolean;
  allowBuild: boolean;
  enabledRegistries: string[]; // hostnames of enabled registry servers
  portRange: [number, number];
  publicRegistries: string[];
  /** The stack's .env, for ${VAR} in the compose file. */
  env?: Record<string, string>;
  /** The file is what `docker compose config` printed: variables are filled in and `$` is still escaped. */
  resolved?: boolean;
}

/** What the policy asks for, in the order it is listed to users. */
export const POLICY_RULES = [
  'privileges',
  'namespaces',
  'mounts',
  'files',
  'secrets',
  'images',
  'build',
  'ports',
  'memory',
  'cpu'
] as const;
export type PolicyRule = (typeof POLICY_RULES)[number];

/** Checked for trusted stacks as well. */
const ALWAYS: PolicyRule[] = ['secrets'];

export interface PolicyIssue {
  /** The rule that is broken; `yaml` if the file could not be checked at all. */
  rule: PolicyRule | 'yaml';
  service: string | null;
  message: string;
  /** The registry that would have to be allowed, if that is all that is wrong. */
  registry?: string;
}

const DOCKER_SOCK = /docker\.sock|\/\.docker(?:\/|$)/;

/** Namespaces that can be joined: `host`, or `container:<any container on the host>`. */
const NAMESPACES: Array<{ key: string; label: string }> = [
  { key: 'network_mode', label: 'network' },
  { key: 'pid', label: 'PID' },
  { key: 'ipc', label: 'IPC' },
  { key: 'uts', label: 'UTS' },
  { key: 'userns_mode', label: 'user namespace' },
  { key: 'cgroup', label: 'cgroup' }
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Safely walks a nested path through parsed YAML, returning undefined if any step is not a mapping. */
function dig(v: unknown, ...keys: string[]): unknown {
  let cur = v;
  for (const k of keys) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

export function parseImageRef(image: string): { registry: string | null; repository: string; tag: string | null } {
  let ref = image.trim();
  const scheme = ref.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme) {
    // e.g. docker-pullable:// -> reject
    return { registry: '__prohibited__', repository: ref, tag: null };
  }
  let registry: string | null = null;
  const first = ref.split('/');
  if (first.length > 1) {
    const maybeHost = first[0];
    if (maybeHost.includes('.') || maybeHost.includes(':') || maybeHost === 'localhost') {
      registry = maybeHost;
    }
  }
  const repoRest = registry ? first.slice(1).join('/') : ref;
  let tag: string | null = null;
  const at = repoRest.lastIndexOf('@');
  if (at >= 0) {
    return {
      registry,
      repository: repoRest.slice(0, at),
      tag: repoRest
        .slice(at + 1)
        .split(':')
        .pop()!
    };
  }
  const colon = repoRest.lastIndexOf(':');
  if (colon > 0 && !repoRest.slice(colon + 1).includes('/')) {
    tag = repoRest.slice(colon + 1);
    ref = repoRest.slice(0, colon);
    return { registry, repository: ref, tag };
  }
  return { registry, repository: repoRest, tag };
}

function hostOf(url: string): string {
  let s = url.trim().toLowerCase();
  if (s.includes('://')) {
    try {
      s = new URL(s).host;
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    }
  }
  return s.replace(/\/+$/, '');
}

/** The host an image comes from; null if the reference names none that could be allowed. */
function registryHostOf(image: string): string | null {
  const { registry } = parseImageRef(image);
  if (registry?.startsWith('__')) return null;
  return registry ? hostOf(registry) : 'docker.io';
}

function isAllowedRegistry(image: string, ctx: PolicyContext): boolean {
  const host = registryHostOf(image);
  if (!host) return false;
  if (ctx.publicRegistries.includes(host)) return true;
  const custom = ctx.enabledRegistries.map((r) => hostOf(r));
  if (ctx.enabledRegistries.some((r) => r.trim() === '')) return false;
  return custom.some((c) => c === host || (host.startsWith(c) && host[c.length] === '/'));
}

export interface HostPort {
  from: number;
  to: number;
}

const portRangeOf = (text: string): HostPort | null => {
  const m = text.match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
  return m ? { from: Number(m[1]), to: Number(m[2] ?? m[1]) } : null;
};

/** The host ports one entry publishes: none if Docker picks one, null if the entry cannot be read. */
function extractHostPorts(spec: unknown): HostPort[] | null {
  let published: string;
  if (typeof spec === 'number') return [];
  if (typeof spec === 'string') {
    // [[ip:]host:]container[/protocol], where the ip may be an IPv6 address in brackets.
    const parts = spec
      .trim()
      .replace(/\/[a-z]+$/i, '')
      .replace(/^\[[^\]]*\]/, 'ip')
      .split(':');
    if (parts.length === 1) return [];
    published = parts[parts.length - 2].trim();
  } else if (isPlainObject(spec)) {
    published = spec.published === undefined || spec.published === null ? '' : String(spec.published).trim();
  } else return null;
  if (published === '') return [];
  const range = portRangeOf(published);
  return range ? [range] : null;
}

function portsInRange(ports: HostPort[], range: [number, number]): boolean {
  const [min, max] = range;
  return ports.every((p) => (p.from === 0 && p.to === 0) || (p.from >= min && p.to <= max && p.from <= p.to));
}

/** A path, or a remote reference, that leads out of the stack's folder. */
function isOutside(p: string): boolean {
  return /^[/~\\]/.test(p) || p.includes(':') || p.split(/[/\\]/).includes('..') || DOCKER_SOCK.test(p);
}

/** Compose takes a volume's source for a host path unless it is a plain name. */
const isHostPath = (source: string) => /^[.~]/.test(source) || /[/\\]/.test(source) || DOCKER_SOCK.test(source);

function validateVolumes(service: Record<string, unknown>, serviceName: string, out: PolicyIssue[]): void {
  const fail = (message: string) => out.push({ rule: 'mounts', service: serviceName, message });
  if (isOn(service.use_api_socket)) fail('use_api_socket gives access to the Docker socket, which is not allowed');
  const from = asList(service.volumes_from);
  if (from.some((v) => String(v).startsWith('container:')))
    fail('volumes_from another container outside the stack is not allowed');
  asList(service.volumes).forEach((v, idx) => {
    if (typeof v === 'string') {
      const parts = v.split(':');
      // Without a colon it is an anonymous volume, and this its path in the container.
      const src = parts.length > 1 ? parts[0] : '';
      if (isHostPath(src)) fail(`volume #${idx} is a host bind mount ('${src}'), which is not allowed`);
    } else if (isPlainObject(v)) {
      if (v.type === 'bind') return fail(`volume #${idx} is a bind mount, which is not allowed`);
      if (v.type !== undefined && v.type !== 'volume' && v.type !== 'tmpfs')
        return fail(`volume #${idx} has the type '${String(v.type)}', which is not allowed`);
      if (typeof v.source === 'string' && isHostPath(v.source)) fail(`volume source '${v.source}' is not allowed`);
    }
  });
}

/** Named volumes are fine, unless their driver options make them a folder of the host. */
function validateNamedVolumes(doc: Record<string, unknown>, out: PolicyIssue[]): void {
  if (!isPlainObject(doc.volumes)) return;
  for (const [name, def] of Object.entries(doc.volumes)) {
    if (!isPlainObject(def)) continue;
    const fail = (message: string) =>
      out.push({ rule: 'mounts', service: null, message: `volumes.${name}: ${message}` });
    if (def.driver && def.driver !== 'local') {
      fail(`volume driver '${String(def.driver)}' is not allowed`);
      continue;
    }
    if (!isPlainObject(def.driver_opts) || Object.keys(def.driver_opts).length === 0) continue;
    const type = String(def.driver_opts.type ?? '').toLowerCase();
    const options = String(def.driver_opts.o ?? '').toLowerCase();
    if (!['nfs', 'nfs4', 'cifs', 'smb3', 'tmpfs'].includes(type) || /bind|move/.test(options))
      fail('driver_opts that mount a host folder or device are not allowed (only nfs, cifs and tmpfs)');
  }
}

/** Set, and not to "no": compose also reads "true", "yes", "on" and 1 as true. */
function isOn(v: unknown): boolean {
  return !!v && !['false', 'no', 'n', 'off', 'f', '0', ''].includes(String(v).trim().toLowerCase());
}

/** A limit that limits something: for Docker, 0 means no limit. */
const isLimit = (v: unknown) => v !== undefined && v !== null && Number.parseFloat(String(v)) > 0;

function asList(v: unknown): unknown[] {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v;
  return isPlainObject(v) ? Object.keys(v) : [v];
}

function validateResources(
  service: Record<string, unknown>,
  serviceName: string,
  ctx: PolicyContext,
  out: PolicyIssue[]
): void {
  if (ctx.trusted) return;
  const hasMemLimit = isLimit(service.mem_limit) || isLimit(dig(service, 'deploy', 'resources', 'limits', 'memory'));
  const hasCpuLimit = isLimit(service.cpus) || isLimit(dig(service, 'deploy', 'resources', 'limits', 'cpus'));
  if (!hasMemLimit) {
    out.push({
      rule: 'memory',
      service: serviceName,
      message:
        'service must define a memory limit (mem_limit or deploy.resources.limits.memory); set stack trusted to bypass'
    });
  }
  if (!hasCpuLimit) {
    out.push({
      rule: 'cpu',
      service: serviceName,
      message: 'service must define a CPU limit (cpus or deploy.resources.limits.cpus); set stack trusted to bypass'
    });
  }
}

export function validateManifest(yamlText: string, ctx: PolicyContext): { issues: PolicyIssue[] } {
  const issues: PolicyIssue[] = [];
  if (yamlText.length > 512 * 1024) {
    issues.push({ rule: 'yaml', service: null, message: 'compose file exceeds the 512 KiB limit' });
    return { issues };
  }
  let doc: unknown;
  try {
    // With `<<` merges, as compose reads them: they could bring in anything.
    doc = parseYaml(yamlText, { maxAliasCount: 50, merge: true });
    if (!ctx.resolved) doc = interpolateDeep(doc, ctx.env ?? {});
  } catch (err) {
    issues.push({
      rule: 'yaml',
      service: null,
      message: `YAML parse error: ${err instanceof Error ? err.message : String(err)}`
    });
    return { issues };
  }
  if (!isPlainObject(doc)) {
    issues.push({ rule: 'yaml', service: null, message: 'compose file must be a mapping' });
    return { issues };
  }
  const services = doc.services;
  if (!isPlainObject(services) || Object.keys(services).length === 0) {
    issues.push({ rule: 'yaml', service: null, message: 'compose file must define at least one service' });
    return { issues };
  }

  for (const [name, svcRaw] of Object.entries(services)) {
    const svc = asService(svcRaw);
    const point = `'${name}'`;

    if (ctx.trusted) continue;

    const fail = (rule: PolicyRule, message: string) =>
      issues.push({ rule, service: name, message: `${point}: ${message}` });

    if (isOn(svc.privileged)) fail('privileges', 'privileged mode is not allowed');
    if (asList(svc.cap_add).length) fail('privileges', 'cap_add is not allowed in the safe policy');
    if (asList(svc.security_opt).length) fail('privileges', 'security_opt is not allowed in the safe policy');
    if (asList(svc.devices).length || asList(svc.device_cgroup_rules).length)
      fail('privileges', 'host devices are not allowed');
    if (
      asList(svc.device_requests).length ||
      asList(svc.gpus).length ||
      asList(dig(svc, 'deploy', 'resources', 'reservations', 'devices')).length
    )
      fail('privileges', 'device requests are not allowed');
    if (asList(svc.group_add).some((g) => Number(g) === 0 || String(g) === 'root'))
      fail('privileges', 'adding group 0 (root) is not allowed');
    if (svc.runtime && svc.runtime !== 'runc')
      fail('privileges', `custom runtime '${String(svc.runtime)}' is not allowed`);
    if (svc.cgroup_parent) fail('privileges', 'cgroup_parent is not allowed');
    for (const hook of ['post_start', 'pre_stop'])
      if (asList(svc[hook]).some((h) => isOn(dig(h, 'privileged'))))
        fail('privileges', `privileged commands in ${hook} are not allowed`);
    // Compose runs the provider's program itself, next to Docker Web UI.
    if (svc.provider !== undefined) fail('privileges', 'provider services are not allowed');

    for (const { key, label } of NAMESPACES) {
      const mode = typeof svc[key] === 'string' ? (svc[key] as string).trim().toLowerCase() : '';
      if (mode === 'host') fail('namespaces', `host ${label} mode is not allowed`);
      else if (mode.startsWith('container')) fail('namespaces', `container ${label} mode is not allowed`);
    }

    validateVolumes(svc, name, issues);

    if (svc.build !== undefined && svc.build !== null) {
      const build = isPlainObject(svc.build) ? svc.build : { context: svc.build };
      if (!ctx.allowBuild) {
        fail('build', 'build is disabled for this stack (admin must enable allow_build)');
      } else {
        // A context may also be a Git repository.
        const local = (p: unknown): p is string => typeof p === 'string' && !/^(https?|git|ssh):\/\//.test(p);
        const contexts = isPlainObject(build.additional_contexts)
          ? Object.values(build.additional_contexts)
          : asList(build.additional_contexts).map((c) => String(c).replace(/^[^=]*=/, ''));
        if (local(build.context) && isOutside(build.context))
          fail('files', 'build context must be a relative path inside the project');
        if (contexts.some((c) => local(c) && !/^(docker-image|service|target):/.test(c) && isOutside(c)))
          fail('files', 'additional build contexts must be relative paths inside the project');
        if (typeof build.dockerfile === 'string' && isOutside(build.dockerfile))
          fail('files', 'dockerfile must be a relative path inside the project');
        if (isOn(build.privileged) || asList(build.entitlements).length)
          fail('privileges', 'privileged builds are not allowed');
        if (build.network === 'host') fail('namespaces', 'host network mode is not allowed for builds');
      }
    }

    const image = svc.image;
    if (image !== undefined) {
      if (typeof image !== 'string') {
        issues.push({ rule: 'images', service: name, message: `${point}: image must be a string` });
      } else if (image.trim().startsWith('/') || image.includes('://')) {
        issues.push({ rule: 'images', service: name, message: `${point}: invalid image reference` });
      } else if (!isAllowedRegistry(image, ctx)) {
        const registry = registryHostOf(image) ?? undefined;
        issues.push({
          rule: 'images',
          service: name,
          message:
            `${point}: image '${image}' is not from an allowed registry` +
            (registry ? ` (an admin can allow ${registry} under Registries)` : ''),
          registry
        });
      }
    } else if (svc.build === undefined) {
      issues.push({ rule: 'images', service: name, message: `${point}: service must define an image` });
    }

    const ports = asList(svc.ports).map(extractHostPorts);
    if (ports.some((p) => p === null || !portsInRange(p, ctx.portRange)))
      fail(
        'ports',
        `published host ports must be within ${ctx.portRange[0]}-${ctx.portRange[1]} (set stack trusted to bypass)`
      );

    for (const key of ['env_file', 'label_file']) {
      const files = isPlainObject(svc[key]) ? [svc[key]] : asList(svc[key]);
      for (const f of files) {
        const path = typeof f === 'string' ? f : dig(f, 'path');
        if (typeof path === 'string' && isOutside(path))
          fail('files', `${key} must be a relative path inside the project`);
      }
    }

    validateResources(svc, name, ctx, issues);

    const extendsFile = dig(svc, 'extends', 'file');
    if (typeof extendsFile === 'string' && isOutside(extendsFile)) {
      issues.push({
        rule: 'files',
        service: name,
        message: `${point}: extends file must be relative and inside the project`
      });
    }
  }

  if (!ctx.trusted) {
    validateNamedVolumes(doc, issues);
    if (isPlainObject(doc.networks)) {
      for (const [name, net] of Object.entries(doc.networks)) {
        if (dig(net, 'driver') === 'host' || dig(net, 'name') === 'host' || dig(net, 'external', 'name') === 'host')
          issues.push({
            rule: 'namespaces',
            service: null,
            message: `networks.${name}: the host network is not allowed`
          });
      }
    }
    const included = (Array.isArray(doc.include) ? doc.include : asList(doc.include)).flatMap((i) =>
      isPlainObject(i) ? [...asList(i.path), ...asList(i.env_file), ...asList(i.project_directory)] : [i]
    );
    if (included.some((f) => isOutside(String(f))))
      issues.push({ rule: 'files', service: null, message: 'include must be a relative path inside the project' });
  }

  // top-level secrets/configs file sources
  for (const kind of ['secrets', 'configs'] as const) {
    const top = doc[kind];
    if (isPlainObject(top)) {
      for (const [sname, sval] of Object.entries(top)) {
        if (isPlainObject(sval) && typeof sval.file === 'string' && isOutside(sval.file)) {
          issues.push({
            rule: 'secrets',
            service: null,
            message: `${kind}.${sname}: file source must be a relative path inside the project`
          });
        }
      }
    }
  }

  return { issues };
}

function asService(v: unknown): Record<string, unknown> {
  return isPlainObject(v) ? v : {};
}

export interface Requirement {
  rule: PolicyRule;
  met: boolean;
  /** Also applies while the stack is trusted. */
  always: boolean;
  /** What breaks it, and in which services. */
  problems: Array<{ message: string; services: string[]; registry?: string }>;
}

/**
 * Every requirement of the policy and whether the compose file meets it, whether or not the stack is trusted.
 * `error` says why the file cannot be checked; there are no requirements then.
 */
export function policyRequirements(
  yamlText: string,
  ctx: PolicyContext
): { error: string | null; requirements: Requirement[] } {
  const { issues } = validateManifest(yamlText, { ...ctx, trusted: false });
  const broken = issues.find((i) => i.rule === 'yaml');
  if (broken) return { error: broken.message, requirements: [] };
  const requirements = POLICY_RULES.map((rule): Requirement => {
    const problems: Requirement['problems'] = [];
    for (const issue of issues.filter((i) => i.rule === rule)) {
      // The services are named apart, and the way around it is right next to the list.
      const message = issue.message
        .replace(`'${issue.service}': `, '')
        .replace(/ ?[(;] ?set stack trusted to bypass\)?$/, '')
        .replace(/ \(an admin can allow \S+ under Registries\)$/, '');
      const same = problems.find((p) => p.message === message);
      if (!same)
        problems.push({
          message,
          services: issue.service ? [issue.service] : [],
          ...(issue.registry ? { registry: issue.registry } : {})
        });
      else if (issue.service && !same.services.includes(issue.service)) same.services.push(issue.service);
    }
    return { rule, met: problems.length === 0, always: ALWAYS.includes(rule), problems };
  });
  return { error: null, requirements };
}

export function manifestIssuesToMessage(issues: PolicyIssue[]): string {
  return issues.map((i) => `- ${i.message}`).join('\n');
}

export function parseManifest(yamlText: string): unknown {
  return parseYaml(yamlText, { maxAliasCount: 50 });
}
