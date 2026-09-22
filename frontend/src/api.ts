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
    throw new ApiError(res.status, err?.error?.message ?? err?.message ?? `Request failed (${res.status})`, err?.error?.code);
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

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'global_operator' | 'global_auditor' | 'stack_member';
  is_active: boolean;
  created_at: string;
  last_login_at: string | null;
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
  return id && id.length > len ? id.slice(0, len) : id ?? '';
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

export function containerStatusTone(state: string | undefined, health: string | null | undefined): 'green' | 'amber' | 'rose' | 'slate' | 'cyan' {
  const display = containerDisplayStatus(state, health);
  if (display === 'healthy' || display === 'running') return 'green';
  if (display === 'unhealthy') return 'rose';
  if (display === 'starting' || display === 'restarting' || display === 'paused' || display === 'created') return 'amber';
  if (display === 'exited' || display === 'dead') return 'rose';
  return 'cyan';
}