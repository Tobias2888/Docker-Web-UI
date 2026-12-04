import type { ContainerStats, ContainerSummary, HostInfo, StatsMap } from './types';

export type { PublicUser } from './types';

export interface ApiErrorBody {
  error?: { code?: string; message?: string };
  message?: string;
  statusCode?: number;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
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
      err?.error?.code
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

export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  return `${proto}${location.host}${path}`;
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
