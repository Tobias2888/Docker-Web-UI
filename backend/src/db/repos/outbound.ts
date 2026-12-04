import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';

export type OutboundTargetType = 'discord' | 'slack' | 'telegram' | 'ntfy' | 'generic';

export interface OutboundTemplate {
  message: string;
}

export interface OutboundWebhook {
  id: number;
  name: string;
  target_type: OutboundTargetType;
  url: string;
  signing_secret_hash: string | null;
  events: string[];
  template: OutboundTemplate | null;
  headers: Record<string, string>;
  enabled: boolean;
  retry_count: number;
  timeout_ms: number;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
}

export async function createOutbound(input: {
  name: string;
  targetType: OutboundTargetType;
  url: string;
  signingSecretHash: string | null;
  events: string[];
  template: OutboundTemplate | undefined | null;
  headers: Record<string, string>;
  retry: number;
  timeoutMs: number;
  createdBy: number | null;
}): Promise<OutboundWebhook> {
  const rows = await query<OutboundWebhook>(
    `INSERT INTO outbound_webhooks (name, target_type, url, signing_secret_hash, events, template, headers, retry_count, timeout_ms, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [
      input.name,
      input.targetType,
      input.url,
      input.signingSecretHash,
      input.events,
      input.template ? JSON.stringify(input.template) : null,
      JSON.stringify(input.headers ?? {}),
      input.retry,
      input.timeoutMs,
      input.createdBy
    ]
  );
  return rows[0];
}

export async function listOutbound(): Promise<OutboundWebhook[]> {
  return query<OutboundWebhook>('SELECT * FROM outbound_webhooks ORDER BY created_at DESC');
}

export async function getOutbound(id: number): Promise<OutboundWebhook> {
  const r = await queryOne<OutboundWebhook>('SELECT * FROM outbound_webhooks WHERE id = $1', [id]);
  if (!r) throw notFound('Outbound webhook not found');
  return r;
}

export async function updateOutbound(id: number, patch: Partial<OutboundWebhook>): Promise<OutboundWebhook> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const map: Record<string, unknown> = {
    name: patch.name,
    target_type: patch.target_type,
    url: patch.url,
    signing_secret_hash: patch.signing_secret_hash,
    events: patch.events,
    template: patch.template === undefined ? undefined : patch.template ? JSON.stringify(patch.template) : null,
    headers: patch.headers === undefined ? undefined : JSON.stringify(patch.headers),
    enabled: patch.enabled,
    retry_count: patch.retry_count,
    timeout_ms: patch.timeout_ms
  };
  for (const [col, val] of Object.entries(map)) {
    if (val !== undefined) {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    }
  }
  if (sets.length === 0) return getOutbound(id);
  params.push(id);
  sets.push('updated_at = now()');
  const rows = await query<OutboundWebhook>(
    `UPDATE outbound_webhooks SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  return rows[0];
}

export async function deleteOutbound(id: number): Promise<void> {
  await query('DELETE FROM outbound_webhooks WHERE id = $1', [id]);
}

export interface Delivery {
  id: number;
  webhook_id: number | null;
  event: string | null;
  status: string | null;
  attempts: number;
  request_snapshot: unknown;
  response_status: number | null;
  error: string | null;
  created_at: Date;
  completed_at: Date | null;
}

export async function createDelivery(input: {
  webhookId: number;
  event: string;
  requestSnapshot: unknown;
}): Promise<Delivery> {
  const rows = await query<Delivery>(
    `INSERT INTO webhook_deliveries (webhook_id, event, request_snapshot) VALUES ($1,$2,$3) RETURNING *`,
    [input.webhookId, input.event, JSON.stringify(input.requestSnapshot)]
  );
  return rows[0];
}

export async function finalizeDelivery(
  id: number,
  status: string,
  responseStatus: number | null,
  error: string | null,
  attempts: number
): Promise<void> {
  await query(
    `UPDATE webhook_deliveries SET status = $2, response_status = $3, error = $4, attempts = $5, completed_at = now() WHERE id = $1`,
    [id, status, responseStatus, error, attempts]
  );
}

export async function listDeliveries(limit = 100): Promise<Delivery[]> {
  return query<Delivery>('SELECT * FROM webhook_deliveries ORDER BY created_at DESC LIMIT $1', [limit]);
}
