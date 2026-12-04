import {
  listOutbound,
  getOutbound,
  createDelivery,
  finalizeDelivery,
  type OutboundWebhook
} from '../db/repos/outbound';
import { hmacSign, decryptSecret } from '../lib/crypto';
import { config } from '../config';
import { redactHeaders } from '../lib/redact';

const DEFAULT_EVENT = '*';

const DEFAULTS: Record<string, string> = {
  'deploy.started': 'Deploy started for {{stack}}',
  'deploy.succeeded': 'Deploy finished OK for {{stack}}',
  'deploy.failed': 'Deploy FAILED for {{stack}}\n{{error}}',
  'container.unhealthy': 'Container {{container}} in stack {{stack}} is unhealthy',
  'container.crashed': 'Container {{container}} in stack {{stack}} crashed/restarted',
  'container.stopped': 'Container {{container}} in stack {{stack}} stopped unexpectedly',
  'image.updated': 'New image detected for {{stack}}/{{container}}: {{image}}',
  'registry.verified': 'Registry {{registry}} verified successfully',
  'audit.security': 'Security-relevant event: {{action}}',
  test: 'Test message from Docker Web UI'
};

export type EventData = Record<string, unknown>;

export interface DispatchResult {
  status: 'success' | 'failed';
  responseStatus: number | null;
}

export async function notify(event: string, data: EventData = {}): Promise<void> {
  const hooks = await listOutbound();
  for (const h of hooks) {
    if (!h.enabled) continue;
    const events = h.events ?? [];
    if (!events.includes(DEFAULT_EVENT) && !events.includes(event)) continue;
    dispatchAsync(h, event, data);
  }
}

function dispatchAsync(hook: OutboundWebhook, event: string, data: EventData): void {
  void (async () => {
    try {
      await dispatch(hook, event, data);
    } catch (err) {
      console.error(`[webhook] ${hook.name} dispatch failed`, err instanceof Error ? err.message : err);
    }
  })();
}

export async function dispatch(hook: OutboundWebhook, event: string, data: EventData): Promise<DispatchResult> {
  const url = safeUrl(hook.url, config.nodeEnv === 'production');
  if (!url) throw new Error('webhook target URL rejected by SSRF guard');

  const text = renderTemplate(hook.template?.message ?? DEFAULTS[event] ?? `${event}: ${JSON.stringify(data)}`, data);
  const snapshot = {
    method: 'POST',
    url: redactHeaders({ url: hook.url }),
    headers: redactHeaders(hook.headers ?? {}),
    event
  };
  const deliver = await createDelivery({ webhookId: hook.id, event, requestSnapshot: snapshot });

  let lastErr = '';
  const maxAttempts = Math.max(1, hook.retry_count || 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await sendOnce(hook, event, text, data);
      if (res >= 400) throw new Error(`HTTP ${res}`);
      await finalizeDelivery(deliver.id, 'success', res, null, attempt);
      return { status: 'success', responseStatus: res };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) await sleep(1000 * Math.pow(2, attempt - 1));
    }
  }
  await finalizeDelivery(deliver.id, 'failed', null, lastErr.slice(0, 2000), maxAttempts);
  return { status: 'failed', responseStatus: null };
}

export async function testWebhook(id: number): Promise<DispatchResult> {
  const hook = await getOutbound(id);
  return dispatch(hook, 'test', {});
}

function sendOnce(hook: OutboundWebhook, event: string, text: string, data: EventData): Promise<number> {
  const t = hook.timeout_ms || 10000;
  const timeout = AbortSignal.timeout ? AbortSignal.timeout(t) : undefined;
  const headers: Record<string, string> = {};
  if (hook.target_type === 'generic') {
    if (hook.signing_secret_hash) {
      const secret = decryptSecretSafe(hook.signing_secret_hash);
      headers['X-Webhook-Signature'] = secret
        ? hmacSign(secret, JSON.stringify({ event, text, data: redactWebhookData(data) }))
        : '';
    }
  }
  const extra = hook.headers ?? {};
  for (const [k, v] of Object.entries(extra)) headers[k] = String(v);

  if (hook.target_type === 'discord') {
    return postJson(hook.url, { content: text }, headers, timeout);
  }
  if (hook.target_type === 'slack') {
    return postJson(hook.url, { text }, headers, timeout);
  }
  if (hook.target_type === 'telegram') {
    const body: Record<string, string> = { text };
    const chat = extra?.['x-telegram-chat-id'] || data.chatId;
    if (chat) body.chat_id = String(chat);
    return postJson(hook.url, body, headers, timeout);
  }
  if (hook.target_type === 'ntfy') {
    return postRaw(hook.url, text, { ...headers, 'Content-Type': 'text/plain' }, timeout);
  }
  return postJson(
    hook.url,
    { event, timestamp: new Date().toISOString(), data: redactWebhookData(data), message: text },
    headers,
    timeout
  );
}

function redactWebhookData(data: EventData): EventData {
  const out: EventData = {};
  for (const [k, v] of Object.entries(data)) out[k] = /secret|password|token|key|auth/i.test(k) ? '[REDACTED]' : v;
  return out;
}

function decryptSecretSafe(enc: string): string | null {
  try {
    return decryptSecret(enc, config.appSecret);
  } catch {
    return null;
  }
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeout?: AbortSignal
): Promise<number> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: timeout
  });
  return res.status;
}

async function postRaw(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeout?: AbortSignal
): Promise<number> {
  const res = await fetch(url, { method: 'POST', headers, body, signal: timeout });
  return res.status;
}

function renderTemplate(template: string, data: EventData): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
    const parts = key.split('.');
    let v: unknown = data;
    for (const p of parts) v = typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[p] : undefined;
    return v === undefined || v === null ? '' : String(v);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function safeUrl(raw: string, isProduction = config.nodeEnv === 'production'): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password) return '';
  if (isProduction) {
    if (isPrivateHost(u.hostname)) return '';
  }
  return u.toString();
}

export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h === '0.0.0.0') return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const ipv4 = h.split('.').map((n) => Number(n));
    const [a, b] = ipv4;
    if (a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a >= 224) return true;
  }
  if (h.includes(':')) {
    return h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h === '::1' || h.startsWith('::');
  }
  return false;
}
