import type { ContainerStats, ContainerSummary, HostInfo, StatsMap } from './types';

export type { PublicUser } from './types';

export interface ApiErrorBody {
  error?: { code?: string; message?: string; fingerprint?: string };
  message?: string;
  statusCode?: number;
}

export class ApiError extends Error {
  status: number;
  code: string;
  /** Of a server whose host key has to be confirmed. */
  fingerprint?: string;
  constructor(status: number, message: string, code = 'ERROR', fingerprint?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.fingerprint = fingerprint;
  }
}

// ---- environment (which Docker host the UI shows) ----

const ENV_KEY = 'dwui.env';
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** `?env=<slug>` in the address opens that environment (shareable links), else the last one used. */
let currentEnv = (() => {
  const fromUrl = new URLSearchParams(location.search).get('env');
  const stored = fromUrl && SLUG_RE.test(fromUrl) ? fromUrl : localStorage.getItem(ENV_KEY);
  return stored && SLUG_RE.test(stored) ? stored : 'local';
})();

export const getCurrentEnv = (): string => currentEnv;

export function setCurrentEnv(slug: string): void {
  currentEnv = SLUG_RE.test(slug) ? slug : 'local';
  localStorage.setItem(ENV_KEY, currentEnv);
}

/**
 * The URL for the current environment: `/api/x` becomes `/api/envs/<env>/x`. The local host needs no
 * prefix, and routes that do not depend on a host (auth, admin, …) simply ignore it on the server.
 */
export function envUrl(url: string): string {
  if (currentEnv === 'local' || !url.startsWith('/api/') || url.startsWith('/api/envs/')) return url;
  return `/api/envs/${currentEnv}${url.slice(4)}`;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(envUrl(url), {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  let data: unknown = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const err = data as ApiErrorBody;
    throw new ApiError(
      res.status,
      err?.error?.message ?? err?.message ?? `Request failed (${res.status})`,
      err?.error?.code,
      err?.error?.fingerprint
    );
  }
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body),
  put: <T>(url: string, body?: unknown) => request<T>('PUT', url, body),
  patch: <T>(url: string, body?: unknown) => request<T>('PATCH', url, body),
  del: <T>(url: string) => request<T>('DELETE', url)
};

/**
 * Sends a file as the raw request body (POST, or PUT), reporting upload progress (0–1). XHR rather than fetch:
 * fetch cannot report how much of the body has been sent.
 */
export function uploadFile<T>(
  url: string,
  file: Blob,
  onProgress?: (fraction: number) => void,
  method: 'POST' | 'PUT' = 'POST'
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, envUrl(url));
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new ApiError(0, 'Upload failed: connection lost'));
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = xhr.responseText;
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data as T);
      const err = data as ApiErrorBody;
      reject(
        new ApiError(
          xhr.status,
          err?.error?.message ?? err?.message ?? `Request failed (${xhr.status})`,
          err?.error?.code
        )
      );
    };
    xhr.send(file);
  });
}

export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  return `${proto}${location.host}${envUrl(path)}`;
}

/** Message of an unknown thrown value, for toasts. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const d = new Date(iso).getTime();
  if (Number.isNaN(d)) return '—';
  const s = Math.floor((Date.now() - d) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function short(id: string | undefined, len = 12): string {
  return id && id.length > len ? id.slice(0, len) : (id ?? '');
}

export function fmtSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n > 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Container name without Docker's leading slash, falling back to the short id. */
export function containerName(c: Pick<ContainerSummary, 'Id' | 'Names'>): string {
  return c.Names[0]?.replace(/^\//, '') ?? short(c.Id);
}

/** Display statuses (from `containerDisplayStatus`) of a container that can be stopped. */
export function isRunningStatus(display: string): boolean {
  return display === 'running' || display === 'healthy' || display === 'unhealthy' || display === 'starting';
}

export interface HostUsage {
  cpuCores: number;
  /** Sum of container CPU %, where 100% = one core */
  cpuTotalPct: number;
  /** Share of total host CPU capacity, 0-100 */
  cpuHostPct: number;
  memUsed: number;
  memTotal: number;
  memPct: number;
}

/**
 * A container's CPU use as a share of all the host's cores (0–100). The server counts like `docker stats`, where
 * 100 is one full core.
 */
export function cpuShare(st: Pick<ContainerStats, 'cpuPct' | 'cpuCores'>): number {
  return Math.min(100, st.cpuPct / (st.cpuCores || 1));
}

/** Two decimals for small shares: on a host with many cores most containers use well under 1%. */
export const fmtCpu = (share: number) => `${share.toFixed(share < 1 ? 2 : 1)}%`;

/** Aggregates per-container stats of running containers into host-level numbers. */
export function hostUsage(
  containers: ContainerSummary[],
  stats: StatsMap,
  info: Pick<HostInfo, 'nCPU' | 'memTotal'> | undefined
): HostUsage {
  const running = containers
    .filter((c) => c.State === 'running')
    .map((c) => stats[c.Id])
    .filter((s): s is ContainerStats => !!s);
  const cpuCores = info?.nCPU ?? 0;
  const cpuTotalPct = running.reduce((sum, s) => sum + s.cpuPct, 0);
  const memTotal = info?.memTotal ?? 0;
  const memUsed = running.reduce((sum, s) => sum + s.memUsage, 0);
  return {
    cpuCores,
    cpuTotalPct,
    cpuHostPct: cpuCores > 0 ? Math.min(cpuTotalPct / cpuCores, 100) : 0,
    memUsed,
    memTotal,
    memPct: memTotal > 0 ? (memUsed / memTotal) * 100 : 0
  };
}

export function containerDisplayStatus(state: string | undefined, health: string | null | undefined): string {
  if (!state) return 'unknown';
  if (state === 'running') {
    if (health === 'healthy') return 'healthy';
    if (health === 'unhealthy') return 'unhealthy';
    if (health === 'starting') return 'starting';
    return 'running';
  }
  if (state === 'restarting') return 'restarting';
  if (state === 'paused') return 'paused';
  return state;
}

export function containerStatusTone(
  state: string | undefined,
  health: string | null | undefined
): 'green' | 'amber' | 'rose' | 'slate' | 'cyan' {
  const display = containerDisplayStatus(state, health);
  if (display === 'healthy' || display === 'running') return 'green';
  if (display === 'unhealthy') return 'rose';
  if (display === 'starting' || display === 'restarting' || display === 'paused' || display === 'created')
    return 'amber';
  if (display === 'exited' || display === 'dead') return 'rose';
  return 'cyan';
}
