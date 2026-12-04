import WebSocket from 'ws';

export interface HttpResponse {
  status: number;
  json: any;
  text: string;
}

export class ApiClient {
  base: string;
  cookies = new Map<string, string>();

  constructor(base: string) {
    this.base = base;
  }

  setCookie(value: string) {
    for (const sc of value.split('\n')) {
      const [pair] = sc.split(';');
      const idx = pair.indexOf('=');
      if (idx < 1) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (v === '' && k) {
        this.cookies.delete(k);
      } else {
        this.cookies.set(k, v);
      }
    }
  }

  cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async req(
    method: string,
    path: string,
    body?: any,
    extraHeaders: Record<string, string> = {}
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = { ...extraHeaders };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const res = await fetch(this.base + path, {
      method,
      headers,
      body: payload,
      redirect: 'manual'
    });
    const cookies = res.headers.getSetCookie?.() ?? [];
    for (const c of cookies) this.setCookie(c);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON: callers use `text`
    }
    return { status: res.status, json, text };
  }

  get(path: string, headers?: Record<string, string>) {
    return this.req('GET', path, undefined, headers);
  }
  post(path: string, body?: any, headers?: Record<string, string>) {
    return this.req('POST', path, body, headers);
  }
  put(path: string, body?: any, headers?: Record<string, string>) {
    return this.req('PUT', path, body, headers);
  }
  del(path: string, headers?: Record<string, string>) {
    return this.req('DELETE', path, undefined, headers);
  }

  async rails(method: string, path: string, body?: any): Promise<HttpResponse> {
    return this.req(method, path, body, { origin: new URL(this.base).origin });
  }

  async login(email: string, password: string): Promise<HttpResponse> {
    return this.post('/api/auth/login', { email, password });
  }

  /**
   * Consume an SSE endpoint, returning all `data:` JSON payloads received
   * until the stream closes (or `maxEvents` is reached).
   */
  async sse(path: string, maxEvents = 50, timeoutMs = 15000): Promise<any[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const events: any[] = [];
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    try {
      const res = await fetch(this.base + path, { headers, signal: controller.signal });
      if (!res.body) throw new Error('no body');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (events.length < maxEvents) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          try {
            events.push(JSON.parse(line.slice(5).trim()));
          } catch {
            events.push(line);
          }
        }
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return events;
  }
}

export interface WsClient {
  socket: WebSocket;
  ready: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
  messages: any[];
  waitFor(predicate: (m: any) => boolean, timeoutMs?: number): Promise<any>;
  close(): void;
}

export function openWs(base: string, path: string, cookie?: string): WsClient {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  const socket = new WebSocket(base + path, { headers, handshakeTimeout: 8000 });
  const messages: any[] = [];
  let closedResolve!: (v: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((res) => (closedResolve = res));
  const ready = new Promise<void>((res, rej) => {
    socket.once('open', () => res());
    socket.once('error', (e) => rej(e));
  });
  socket.on('message', (d) => {
    try {
      messages.push(JSON.parse(d.toString()));
    } catch {
      messages.push({ raw: d.toString() });
    }
  });
  socket.on('close', (code, reason) => closedResolve({ code, reason: reason.toString() }));
  return {
    socket,
    ready,
    closed,
    messages,
    waitFor(predicate, timeoutMs = 10000) {
      return new Promise((resolve, reject) => {
        const found = messages.find(predicate);
        if (found) return resolve(found);
        const onMsg = () => {
          const m = messages.find(predicate);
          if (m) {
            cleanup();
            resolve(m);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('timed out waiting for ws message'));
        }, timeoutMs);
        const onClose = () => {
          cleanup();
          reject(new Error('ws closed while waiting'));
        };
        const cleanup = () => {
          socket.off('message', onMsg);
          socket.off('close', onClose);
          clearTimeout(timer);
        };
        socket.on('message', onMsg);
        socket.on('close', onClose);
      });
    },
    close() {
      try {
        socket.close();
      } catch {
        // already closed
      }
    }
  };
}
