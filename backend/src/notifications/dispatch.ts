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
  'deploy.skipped': 'Scheduled deploy of {{stack}} skipped: {{reason}}',
  'backup.failed': 'Backup of {{stack}} FAILED',
  'backup.copy_failed': 'Backup {{backup}} could not be copied to {{target}}\n{{error}}',
  test: 'Test message from Docker Web UI'
};

/** Events Docker Web UI emits; outbound webhooks subscribe to some of them or to `*`. */
export const EVENTS = Object.keys(DEFAULTS);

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
  const template = hook.template?.message ?? DEFAULTS[event] ?? `${event}: ${JSON.stringify(data)}`;
  const text = renderTemplate(template, data, hook.target_type === 'slack' ? escapeSlack : String);
  const snapshot = {
    method: 'POST',
    url: redactHeaders({ url: hook.url }),
    headers: redactHeaders(hook.headers ?? {}),
    event
  };
  const deliver = await createDelivery({ webhookId: hook.id, event, requestSnapshot: snapshot });
  if (!safeUrl(hook.url, config.webhookBlockPrivate)) {
    const reason = config.webhookBlockPrivate
      ? 'Target URL rejected: only public http(s) URLs without credentials are allowed (WEBHOOK_BLOCK_PRIVATE=true)'
      : 'Target URL rejected: only http(s) URLs without credentials are allowed, and not link-local addresses';
    await finalizeDelivery(deliver.id, 'failed', null, reason, 0);
    return { status: 'failed', responseStatus: null };
  }

  let lastErr = '';
  let lastStatus: number | null = null;
  // retry_count is the number of retries after the first attempt.
  const maxAttempts = 1 + Math.max(0, hook.retry_count ?? 0);
  let attempt = 0;
  while (++attempt <= maxAttempts) {
    let wait = 1000 * Math.pow(2, attempt - 1);
    try {
      const res = await sendOnce(hook, event, text, data);
      lastStatus = res.status;
      if (res.status < 300) {
        await finalizeDelivery(deliver.id, 'success', res.status, null, attempt);
        return { status: 'success', responseStatus: res.status };
      }
      lastErr = res.status < 400 ? `HTTP ${res.status} (redirects are not followed)` : `HTTP ${res.status}`;
      // A client error will not change on retry, except "too many requests" and timeouts.
      if (res.status < 500 && res.status !== 408 && res.status !== 429) break;
      if (res.retryAfterMs !== null) wait = res.retryAfterMs;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      lastStatus = null;
    }
    if (attempt < maxAttempts) await sleep(Math.min(wait, 60_000));
  }
  await finalizeDelivery(deliver.id, 'failed', lastStatus, lastErr.slice(0, 2000), Math.min(attempt, maxAttempts));
  return { status: 'failed', responseStatus: lastStatus };
}

export async function testWebhook(id: number): Promise<DispatchResult> {
  const hook = await getOutbound(id);
  return dispatch(hook, 'test', {});
}

interface SendResult {
  status: number;
  /** From a Retry-After header in seconds, capped later; null if absent. */
  retryAfterMs: number | null;
}

/** The request body for the hook's target type. */
function bodyFor(hook: OutboundWebhook, event: string, text: string, data: EventData): { body: string; type: string } {
  const extra = hook.headers ?? {};
  switch (hook.target_type) {
    case 'discord':
      // No pings: container or stack names must not be able to trigger @everyone or role mentions.
      return { body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }), type: 'application/json' };
    case 'slack':
      return { body: JSON.stringify({ text }), type: 'application/json' };
    case 'telegram': {
      const chat = extra['x-telegram-chat-id'] || data.chatId;
      return {
        body: JSON.stringify({ text, ...(chat ? { chat_id: String(chat) } : {}) }),
        type: 'application/json'
      };
    }
    case 'ntfy':
      return { body: text, type: 'text/plain' };
    default:
      return {
        body: JSON.stringify({
          event,
          timestamp: new Date().toISOString(),
          data: redactWebhookData(data),
          message: text
        }),
        type: 'application/json'
      };
  }
}

/**
 * Signature of a generic webhook: HMAC-SHA256 over `<timestamp>.<body>`, exactly the bytes sent, so the
 * receiver can verify it and reject old (replayed) deliveries by the timestamp.
 */
export function signBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${hmacSign(secret, `${timestamp}.${body}`)}`;
}

async function sendOnce(hook: OutboundWebhook, event: string, text: string, data: EventData): Promise<SendResult> {
  const { body, type } = bodyFor(hook, event, text, data);
  const headers: Record<string, string> = { 'Content-Type': type };
  for (const [k, v] of Object.entries(hook.headers ?? {})) {
    if (k.toLowerCase() !== 'x-telegram-chat-id') headers[k] = String(v);
  }
  if (hook.target_type === 'generic' && hook.signing_secret_hash) {
    const secret = decryptSecretSafe(hook.signing_secret_hash);
    if (!secret) throw new Error('Signing secret cannot be decrypted (was APP_SECRET changed?)');
    const timestamp = String(Math.floor(Date.now() / 1000));
    headers['X-Webhook-Timestamp'] = timestamp;
    headers['X-Webhook-Signature'] = signBody(secret, timestamp, body);
  }
  const res = await fetch(hook.url, {
    method: 'POST',
    headers,
    body,
    // Following redirects would let a target bounce the request somewhere else.
    redirect: 'manual',
    signal: AbortSignal.timeout(hook.timeout_ms || 10000)
  });
  // Free the connection: the response body is never needed.
  await res.body?.cancel().catch(() => {});
  const retryAfter = Number(res.headers.get('retry-after'));
  return { status: res.status, retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null };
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

/** Slack treats <, > and & as markup (<!everyone>, links), so values inserted into a message are escaped. */
const escapeSlack = (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function renderTemplate(template: string, data: EventData, escape: (v: unknown) => string = String): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
    const parts = key.split('.');
    let v: unknown = data;
    for (const p of parts) v = typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[p] : undefined;
    return v === undefined || v === null ? '' : escape(v);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function safeUrl(raw: string, blockPrivate = config.webhookBlockPrivate): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password) return '';
  // Link-local covers cloud metadata endpoints (169.254.169.254); nothing legitimate is served there.
  if (isLinkLocal(u.hostname)) return '';
  if (blockPrivate && isPrivateHost(u.hostname)) return '';
  return u.toString();
}

function isLinkLocal(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return /^169\.254\./.test(h) || h.startsWith('fe80:');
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
