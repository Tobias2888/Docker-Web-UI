/**
 * Port display: compact `8080→80` labels that open the published port in a new tab, on the server the
 * container runs on: an SSH server's own address (or the one set for links), for this server PUBLIC_HOST
 * from its .env, falling back to the host the UI itself was opened with.
 */
import { useEffect, useState } from 'react';
import { api, getCurrentEnv } from './api';
import type { ContainerPort, EnvironmentSummary, PortMapping } from './types';

interface LinkHost {
  /** Address for links; null: the address the UI was opened with. */
  host: string | null;
  /** The containers run on another machine than the UI (an SSH server). */
  remote: boolean;
}

/** Per environment slug; pages remount on a server switch, so one lookup per server and page load. */
const linkHosts = new Map<string, Promise<LinkHost>>();

function loadLinkHost(slug: string): Promise<LinkHost> {
  let p = linkHosts.get(slug);
  if (!p) {
    p = api
      .get<{ environments: EnvironmentSummary[] }>('/api/environments')
      .then((r) => {
        const env = r.environments.find((e) => e.slug === slug);
        return { host: env?.publicHost ?? null, remote: !!env && env.kind !== 'local' };
      })
      .catch(() => {
        linkHosts.delete(slug); // retry on next use
        return { host: null, remote: false };
      });
    linkHosts.set(slug, p);
  }
  return p;
}

function useLinkHost(): LinkHost {
  const [host, setHost] = useState<LinkHost>({ host: null, remote: false });
  useEffect(() => {
    let alive = true;
    void loadLinkHost(getCurrentEnv()).then((h) => alive && setHost(h));
    return () => {
      alive = false;
    };
  }, []);
  return host;
}

const LOOPBACK = /^(127\.|::1$|localhost$)/;

const WILDCARD_IPS = new Set(['', '0.0.0.0', '::']);

/** Same normalisation as the backend: one entry per mapping (Docker lists 0.0.0.0 and :: separately). */
export function toPortMappings(ports: ContainerPort[]): PortMapping[] {
  const out = new Map<string, PortMapping>();
  for (const p of ports) {
    const hostIp = p.IP && !WILDCARD_IPS.has(p.IP) ? p.IP : null;
    const m: PortMapping = { containerPort: p.PrivatePort, hostPort: p.PublicPort ?? null, hostIp, protocol: p.Type };
    out.set(`${m.hostIp}|${m.hostPort}|${m.containerPort}|${m.protocol}`, m);
  }
  return finish([...out.values()]);
}

/** From `docker inspect`'s NetworkSettings.Ports, e.g. `{"80/tcp": [{HostIp, HostPort}]}`. */
export function inspectPortMappings(
  ports: Record<string, Array<{ HostIp: string; HostPort: string }> | null> | undefined
): PortMapping[] {
  const out = new Map<string, PortMapping>();
  for (const [key, bindings] of Object.entries(ports ?? {})) {
    const [port, protocol = 'tcp'] = key.split('/');
    const containerPort = Number(port);
    if (!bindings?.length) {
      out.set(`${containerPort}/${protocol}`, { containerPort, hostPort: null, hostIp: null, protocol });
      continue;
    }
    for (const b of bindings) {
      const hostIp = b.HostIp && !WILDCARD_IPS.has(b.HostIp) ? b.HostIp : null;
      const m: PortMapping = { containerPort, hostPort: Number(b.HostPort) || null, hostIp, protocol };
      out.set(`${m.hostIp}|${m.hostPort}|${m.containerPort}|${m.protocol}`, m);
    }
  }
  return finish([...out.values()]);
}

function finish(list: PortMapping[]): PortMapping[] {
  const published = new Set(list.filter((m) => m.hostPort).map((m) => `${m.containerPort}/${m.protocol}`));
  return list
    .filter((m) => m.hostPort || !published.has(`${m.containerPort}/${m.protocol}`))
    .sort((a, b) => a.containerPort - b.containerPort || (a.hostPort ?? 0) - (b.hostPort ?? 0));
}

/** Text form, for sorting and filtering: `8080→80, 53/udp`. */
export function portsText(ports: PortMapping[]): string {
  return ports.map(portLabel).join(', ');
}

function portLabel(m: PortMapping): string {
  const base = m.hostPort ? `${m.hostPort}→${m.containerPort}` : String(m.containerPort);
  return m.protocol === 'tcp' ? base : `${base}/${m.protocol}`;
}

function portUrl(m: PortMapping, link: LinkHost): string | null {
  if (!m.hostPort || m.protocol !== 'tcp') return null;
  // Loopback on another machine is that machine's own: a browser here cannot reach it.
  if (link.remote && m.hostIp && LOOPBACK.test(m.hostIp)) return null;
  // Bound to one address (e.g. 127.0.0.1 or a LAN IP): only reachable there.
  let host = m.hostIp ?? link.host ?? window.location.hostname;
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const scheme = m.containerPort === 443 || m.hostPort === 443 ? 'https' : 'http';
  return `${scheme}://${host}:${m.hostPort}`;
}

export function PortLinks({ ports }: { ports: PortMapping[] }) {
  const link = useLinkHost();
  if (ports.length === 0) return <span className="text-slate-600">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {ports.map((m) => {
        const label = portLabel(m);
        const url = portUrl(m, link);
        const key = `${m.hostIp}|${m.hostPort}|${m.containerPort}|${m.protocol}`;
        return url ? (
          <a
            key={key}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            title={`Open ${url}`}
            className="rounded bg-cyan-500/10 px-1.5 py-0.5 font-mono text-xs text-cyan-300 hover:bg-cyan-500/20 hover:underline"
          >
            {label} ↗
          </a>
        ) : (
          <span
            key={key}
            title={
              !m.hostPort
                ? 'Not published on the host'
                : link.remote && m.hostIp && LOOPBACK.test(m.hostIp)
                  ? `Only reachable on that server itself (bound to ${m.hostIp})`
                  : `${m.protocol.toUpperCase()} port`
            }
            className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-xs text-slate-500"
          >
            {label}
          </span>
        );
      })}
    </span>
  );
}
