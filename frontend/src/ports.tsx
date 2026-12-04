/**
 * Port display: compact `8080→80` labels that open the published port in a new tab.
 * Links use PUBLIC_HOST from the server's .env (e.g. the machine's LAN IP), falling back
 * to the host the UI itself was opened with.
 */
import { useEffect, useState } from 'react';
import { api } from './api';
import type { ContainerPort, PortMapping } from './types';

let publicHostPromise: Promise<string | null> | null = null;

function loadPublicHost(): Promise<string | null> {
  publicHostPromise ??= api
    .get<{ ui?: { publicHost: string | null } }>('/api/auth/me')
    .then((r) => r.ui?.publicHost ?? null)
    .catch(() => {
      publicHostPromise = null; // retry on next use
      return null;
    });
  return publicHostPromise;
}

function usePublicHost(): string | null {
  const [host, setHost] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void loadPublicHost().then((h) => alive && setHost(h));
    return () => {
      alive = false;
    };
  }, []);
  return host;
}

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

function portUrl(m: PortMapping, publicHost: string | null): string | null {
  if (!m.hostPort || m.protocol !== 'tcp') return null;
  // Bound to one address (e.g. 127.0.0.1): only reachable there.
  let host = m.hostIp ?? publicHost ?? window.location.hostname;
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const scheme = m.containerPort === 443 || m.hostPort === 443 ? 'https' : 'http';
  return `${scheme}://${host}:${m.hostPort}`;
}

export function PortLinks({ ports }: { ports: PortMapping[] }) {
  const publicHost = usePublicHost();
  if (ports.length === 0) return <span className="text-slate-600">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {ports.map((m) => {
        const label = portLabel(m);
        const url = portUrl(m, publicHost);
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
            title={m.hostPort ? `${m.protocol.toUpperCase()} port` : 'Not published on the host'}
            className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-xs text-slate-500"
          >
            {label}
          </span>
        );
      })}
    </span>
  );
}
