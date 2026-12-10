import type Docker from 'dockerode';
import { config } from '../config';
import { listRegistries } from '../db/repos/registries';
import { decryptSecret } from '../lib/crypto';

/** Container name for the audit log (IDs alone are unreadable there); falls back to the short ID. */
export async function containerNameFor(docker: Docker, id: string): Promise<string> {
  try {
    return (await docker.getContainer(id).inspect()).Name.replace(/^\//, '');
  } catch {
    return id.slice(0, 12);
  }
}

/** Health status (`healthy`, `unhealthy`, `starting`) of a running container, or null if it has no healthcheck. */
export async function containerHealth(
  docker: Docker,
  c: Pick<Docker.ContainerInfo, 'Id' | 'State'>
): Promise<string | null> {
  if (c.State !== 'running' && c.State !== 'restarting') return null;
  try {
    const info = await docker.getContainer(c.Id).inspect();
    return info.State?.Health?.Status ?? null;
  } catch {
    return null;
  }
}

/** A container port, and where it is published on the host (if it is). */
export interface PortMapping {
  containerPort: number;
  hostPort: number | null;
  /** Host address the port is bound to; null for all interfaces (0.0.0.0 / ::). */
  hostIp: string | null;
  protocol: string;
}

const WILDCARD_IPS = new Set(['', '0.0.0.0', '::']);

/**
 * Docker lists a port published on all interfaces twice (0.0.0.0 and ::), and an exposed
 * port once per binding; this returns each mapping once, sorted by container port.
 */
export function portMappings(ports: Docker.Port[] | undefined): PortMapping[] {
  const out = new Map<string, PortMapping>();
  for (const p of ports ?? []) {
    const hostIp = p.IP && !WILDCARD_IPS.has(p.IP) ? p.IP : null;
    const m: PortMapping = { containerPort: p.PrivatePort, hostPort: p.PublicPort ?? null, hostIp, protocol: p.Type };
    out.set(`${m.hostIp}|${m.hostPort}|${m.containerPort}|${m.protocol}`, m);
  }
  // An unpublished entry is redundant when the same container port is also published.
  const published = new Set([...out.values()].filter((m) => m.hostPort).map((m) => `${m.containerPort}/${m.protocol}`));
  return [...out.values()]
    .filter((m) => m.hostPort || !published.has(`${m.containerPort}/${m.protocol}`))
    .sort((a, b) => a.containerPort - b.containerPort || (a.hostPort ?? 0) - (b.hostPort ?? 0));
}

export async function registryAuthFor(
  imageRef: string
): Promise<{ username?: string; password?: string; serveraddress?: string } | null> {
  const registries = await listRegistries();
  const enabled = registries.filter((r) => r.enabled && r.token_enc);
  if (enabled.length === 0) return null;
  const host = hostOfImage(imageRef);
  for (const r of enabled) {
    if (hostOfServer(r.server_url) === host) {
      let password = '';
      try {
        password = r.token_enc ? decryptSecret(r.token_enc, config.appSecret) : '';
      } catch {
        password = '';
      }
      return { username: r.username ?? '', password, serveraddress: hostOfServer(r.server_url) };
    }
  }
  return null;
}

export function hostOfImage(imageRef: string): string {
  // Without a `/` there is no registry part: in `nginx:1.25` the colon starts the tag.
  if (!imageRef.includes('/')) return 'docker.io';
  const first = imageRef.split('/')[0];
  if (first.includes('.') || first.includes(':') || first === 'localhost') return first;
  return 'docker.io';
}

function hostOfServer(url: string): string {
  let s = url.trim().toLowerCase().replace(/\/$/, '');
  if (s.includes('://')) {
    try {
      return new URL(s).host;
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    }
  }
  return s;
}

export type RegistryAuth = Awaited<ReturnType<typeof registryAuthFor>>;

/** Pulls an image and resolves once the pull has finished, rejecting if Docker reported an error. */
export async function pullImage(docker: Docker, image: string, auth: RegistryAuth): Promise<void> {
  const stream = await docker.pull(image, auth ? { authconfig: auth } : {});
  await new Promise<void>((resolve, reject) => {
    let data = '';
    stream.on('data', (d: Buffer) => (data += d.toString()));
    stream.on('error', reject);
    stream.on('end', () => {
      try {
        const last = JSON.parse(data.split('\n').filter(Boolean).pop() ?? '{}') as { error?: string };
        if (last.error) return reject(new Error(last.error));
      } catch {
        // unparsable progress output: assume success
      }
      resolve();
    });
  });
}
