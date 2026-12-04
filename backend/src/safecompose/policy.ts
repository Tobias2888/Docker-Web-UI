import { parse as parseYaml } from 'yaml';

export interface PolicyContext {
  trusted: boolean;
  allowBuild: boolean;
  enabledRegistries: string[]; // hostnames of enabled registry servers
  portRange: [number, number];
  publicRegistries: string[];
}

export interface PolicyIssue {
  service: string | null;
  message: string;
}

const DANGEROUS_KEYS: Record<string, string> = {
  privileged: 'privileged mode is not allowed',
  device_requests: 'device requests are not allowed',
  userns_mode: 'user namespace host mode is not allowed',
  group_add: 'adding group 0 is not allowed'
};

const DANGEROUS_HOST_MODES: Array<{ key: string; val: string; msg: string }> = [
  { key: 'network_mode', val: 'host', msg: 'host network mode is not allowed' },
  { key: 'network_mode', val: 'container', msg: 'container network mode is not allowed' },
  { key: 'pid', val: 'host', msg: 'host PID mode is not allowed' },
  { key: 'ipc', val: 'host', msg: 'host IPC mode is not allowed' },
  { key: 'uts', val: 'host', msg: 'host UTS mode is not allowed' }
];

const ABS_PATH_RE = /^(?:\/|~)/;
const DOT_PATH_RE = /^(?:\.{1,2}\/)/;
const DOCKER_SOCK = /var\/run\/docker\.sock|\/\.docker\//;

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

function isAllowedRegistry(image: string, ctx: PolicyContext): boolean {
  const { registry } = parseImageRef(image);
  if (registry === '__prohibited__') return false;
  if (registry && registry.startsWith('__')) return false;
  const host = registry ? hostOf(registry) : 'docker.io';
  if (ctx.publicRegistries.includes(host)) return true;
  const custom = ctx.enabledRegistries.map((r) => hostOf(r));
  if (ctx.enabledRegistries.some((r) => r.trim() === '')) return false;
  return custom.some((c) => c === host || (host.startsWith(c) && host[c.length] === '/'));
}

export interface HostPort {
  from: number;
  to: number;
}

function extractHostPorts(portSpec: unknown): HostPort[] {
  const out: HostPort[] = [];
  if (typeof portSpec === 'number') return out;
  if (typeof portSpec === 'string') {
    const m = portSpec.match(/^(\d{1,5})(?:-(\d{1,5}))?:(\d+)\//);
    const bare = portSpec.match(/^(\d{1,5})(?:-(\d{1,5}))$/);
    const ipForm = portSpec.match(/^[^:]*:(\d{1,5})(?:-(\d{1,5})):(\d+)$/);
    const plain = portSpec.match(/^(\d{1,5})(?:-(\d{1,5}))?:(\d+)$/);
    const range = m || ipForm || plain || bare;
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2] ?? range[1]);
      out.push({ from, to });
    }
    return out;
  }
  if (isPlainObject(portSpec) && 'published' in portSpec) {
    const published = portSpec.published;
    if (typeof published === 'number') out.push({ from: published, to: published });
    else if (typeof published === 'string') {
      const m = published.match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
      if (m) out.push({ from: Number(m[1]), to: Number(m[2] ?? m[1]) });
    }
    return out;
  }
  return out;
}

function portsInRange(ports: HostPort[], range: [number, number]): boolean {
  const [min, max] = range;
  return ports.every((p) => (p.from === 0 && p.to === 0) || (p.from >= min && p.to <= max && p.from <= p.to));
}

function isDangerousPath(p: string): boolean {
  return ABS_PATH_RE.test(p) || DOT_PATH_RE.test(p) || p.split('/').includes('..') || DOCKER_SOCK.test(p);
}

function validateVolumes(service: Record<string, unknown>, serviceName: string, out: PolicyIssue[]): void {
  const vols = service.volumes;
  if (!Array.isArray(vols)) return;
  vols.forEach((v, idx) => {
    if (typeof v === 'string') {
      const src = v.split(':')[0];
      if (src && (ABS_PATH_RE.test(src) || DOT_PATH_RE.test(src) || DOCKER_SOCK.test(src))) {
        out.push({
          service: serviceName,
          message: `volume #${idx} is a host bind mount ('${src}'), which is not allowed`
        });
      }
      return;
    }
    if (isPlainObject(v)) {
      if (v.type === 'bind') {
        out.push({ service: serviceName, message: `volume #${idx} is a bind mount, which is not allowed` });
        return;
      }
      const source = v.source;
      if (typeof source === 'string' && isDangerousPath(source)) {
        out.push({ service: serviceName, message: `volume source '${source}' is not allowed` });
      }
    }
  });
}

function validateResources(
  service: Record<string, unknown>,
  serviceName: string,
  ctx: PolicyContext,
  out: PolicyIssue[]
): void {
  if (ctx.trusted) return;
  const hasMemLimit = 'mem_limit' in service || !!dig(service, 'deploy', 'resources', 'limits', 'memory');
  const hasCpuLimit = 'cpus' in service || !!dig(service, 'deploy', 'resources', 'limits', 'cpus');
  if (!hasMemLimit) {
    out.push({
      service: serviceName,
      message:
        'service must define a memory limit (mem_limit or deploy.resources.limits.memory); set stack trusted to bypass'
    });
  }
  if (!hasCpuLimit) {
    out.push({
      service: serviceName,
      message: 'service must define a CPU limit (cpus or deploy.resources.limits.cpus); set stack trusted to bypass'
    });
  }
}

export function validateManifest(yamlText: string, ctx: PolicyContext): { issues: PolicyIssue[] } {
  const issues: PolicyIssue[] = [];
  if (yamlText.length > 512 * 1024) {
    issues.push({ service: null, message: 'compose file exceeds the 512 KiB limit' });
    return { issues };
  }
  let doc: unknown;
  try {
    doc = parseYaml(yamlText, { maxAliasCount: 50 });
  } catch (err) {
    issues.push({ service: null, message: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` });
    return { issues };
  }
  if (!isPlainObject(doc)) {
    issues.push({ service: null, message: 'compose file must be a mapping' });
    return { issues };
  }
  const services = doc.services;
  if (!isPlainObject(services) || Object.keys(services).length === 0) {
    issues.push({ service: null, message: 'compose file must define at least one service' });
    return { issues };
  }

  for (const [name, svcRaw] of Object.entries(services)) {
    const svc = asService(svcRaw);
    const point = `'${name}'`;

    if (ctx.trusted) continue;

    if (svc.privileged === true) issues.push({ service: name, message: `${point}: ${DANGEROUS_KEYS.privileged}` });
    if (Array.isArray(svc.cap_add) && svc.cap_add.length)
      issues.push({ service: name, message: `${point}: cap_add is not allowed in the safe policy` });
    if (Array.isArray(svc.security_opt) && svc.security_opt.length)
      issues.push({ service: name, message: `${point}: security_opt is not allowed in the safe policy` });
    if (Array.isArray(svc.devices) && svc.devices.length)
      issues.push({ service: name, message: `${point}: host devices are not allowed` });
    if (Array.isArray(svc.device_requests) && svc.device_requests.length)
      issues.push({ service: name, message: `${point}: device requests are not allowed` });
    if (Array.isArray(svc.group_add) && svc.group_add.some((g) => Number(g) === 0 || String(g) === 'root')) {
      issues.push({ service: name, message: `${point}: adding group 0 (root) is not allowed` });
    }
    if (svc.userns_mode === 'host')
      issues.push({ service: name, message: `${point}: host user namespace is not allowed` });
    if (svc.runtime && svc.runtime !== 'runc' && svc.runtime !== '')
      issues.push({ service: name, message: `${point}: custom runtime '${svc.runtime}' is not allowed` });

    for (const rule of DANGEROUS_HOST_MODES) {
      const val = svc[rule.key];
      if (typeof val === 'string' && (val === rule.val || (rule.val === 'container' && val.startsWith('container:')))) {
        issues.push({ service: name, message: `${point}: ${rule.msg}` });
      }
    }

    validateVolumes(svc, name, issues);

    if (svc.build !== undefined) {
      if (!ctx.allowBuild) {
        issues.push({
          service: name,
          message: `${point}: build is disabled for this stack (admin must enable allow_build)`
        });
      } else if (
        isPlainObject(svc.build) &&
        typeof svc.build.context === 'string' &&
        isDangerousPath(svc.build.context)
      ) {
        issues.push({ service: name, message: `${point}: build context must be a relative path inside the project` });
      }
    }

    const image = svc.image;
    if (image !== undefined) {
      if (typeof image !== 'string') {
        issues.push({ service: name, message: `${point}: image must be a string` });
      } else if (image.trim().startsWith('/') || image.includes('://')) {
        issues.push({ service: name, message: `${point}: invalid image reference` });
      } else if (!isAllowedRegistry(image, ctx)) {
        issues.push({ service: name, message: `${point}: image '${image}' is not from an allowed registry` });
      }
    } else if (svc.build === undefined) {
      issues.push({ service: name, message: `${point}: service must define an image` });
    }

    if (svc.ports !== undefined) {
      const specs = Array.isArray(svc.ports) ? svc.ports : [svc.ports];
      const ports = specs.flatMap(extractHostPorts);
      if (!portsInRange(ports, ctx.portRange)) {
        issues.push({
          service: name,
          message: `${point}: published host ports must be within ${ctx.portRange[0]}-${ctx.portRange[1]} (set stack trusted to bypass)`
        });
      }
    }

    if (svc.env_file !== undefined) {
      const files = Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file];
      for (const f of files) {
        const path = typeof f === 'string' ? f : typeof dig(f, 'path') === 'string' ? (dig(f, 'path') as string) : '';
        if (path && isDangerousPath(path))
          issues.push({ service: name, message: `${point}: env_file must be a relative path inside the project` });
      }
    }

    validateResources(svc, name, ctx, issues);

    const extendsFile = dig(svc, 'extends', 'file');
    if (typeof extendsFile === 'string' && isDangerousPath(extendsFile)) {
      issues.push({ service: name, message: `${point}: extends file must be relative and inside the project` });
    }
  }

  // top-level secrets/configs file sources
  for (const kind of ['secrets', 'configs'] as const) {
    const top = doc[kind];
    if (isPlainObject(top)) {
      for (const [sname, sval] of Object.entries(top)) {
        if (isPlainObject(sval) && typeof sval.file === 'string' && isDangerousPath(sval.file)) {
          issues.push({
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

export function manifestIssuesToMessage(issues: PolicyIssue[]): string {
  return issues.map((i) => `- ${i.message}`).join('\n');
}

export function parseManifest(yamlText: string): unknown {
  return parseYaml(yamlText, { maxAliasCount: 50 });
}
