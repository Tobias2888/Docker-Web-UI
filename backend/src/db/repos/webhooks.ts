import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';
import type { GrantLevel } from './stacks';

export type InboundKind = 'github' | 'dockerhub' | 'generic';

/** Per-hook settings stored as JSONB. Which keys apply depends on the hook kind. */
export interface InboundConfig {
  /** dockerhub: encrypted shared token */
  token?: string;
  /** dockerhub: `namespace/image` filter */
  repo?: string;
  /** github: only react to pushes on this branch */
  branch?: string;
  /** github: event allow-list (default: push, release) */
  events?: string[];
  /** extra env vars passed to the deploy */
  env?: Record<string, string>;
  injectTagFromRelease?: boolean;
  injectImageTag?: boolean;
  [key: string]: unknown;
}

export interface InboundWebhook {
  id: number;
  kind: InboundKind;
  name: string;
  stack_id: number;
  stack_name?: string;
  /** The stack's environment (id and slug). */
  environment_id?: number;
  environment?: string;
  enabled: boolean;
  secret_hash: string | null;
  config: InboundConfig | null;
  last_triggered_at: Date | null;
  created_by: number | null;
  created_at: Date;
}

export async function createInbound(input: {
  kind: InboundKind;
  name: string;
  stackId: number;
  secretHash: string | null;
  config: InboundConfig;
  createdBy: number | null;
}): Promise<InboundWebhook> {
  const rows = await query<InboundWebhook>(
    `INSERT INTO inbound_webhooks (kind, name, stack_id, secret_hash, config, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [input.kind, input.name, input.stackId, input.secretHash, JSON.stringify(input.config ?? {}), input.createdBy]
  );
  return rows[0];
}

export async function listInbound(): Promise<InboundWebhook[]> {
  return query<InboundWebhook>(
    `SELECT w.*, s.name AS stack_name, s.environment_id, e.slug AS environment
     FROM inbound_webhooks w JOIN stacks s ON s.id = w.stack_id JOIN environments e ON e.id = s.environment_id
     ORDER BY w.created_at DESC`
  );
}

export async function getInbound(id: number): Promise<InboundWebhook> {
  const r = await queryOne<InboundWebhook>('SELECT * FROM inbound_webhooks WHERE id = $1', [id]);
  if (!r) throw notFound('Inbound webhook not found');
  return r;
}

export async function updateInbound(
  id: number,
  patch: { name?: string; enabled?: boolean; secretHash?: string; config?: InboundConfig }
): Promise<InboundWebhook> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    params.push(patch.name);
    sets.push(`name = $${params.length}`);
  }
  if (patch.enabled !== undefined) {
    params.push(patch.enabled);
    sets.push(`enabled = $${params.length}`);
  }
  if (patch.secretHash !== undefined) {
    params.push(patch.secretHash);
    sets.push(`secret_hash = $${params.length}`);
  }
  if (patch.config !== undefined) {
    params.push(JSON.stringify(patch.config));
    sets.push(`config = $${params.length}`);
  }
  if (sets.length === 0) return getInbound(id);
  params.push(id);
  const rows = await query<InboundWebhook>(
    `UPDATE inbound_webhooks SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  return rows[0];
}

export async function markInboundTriggered(id: number): Promise<void> {
  await query('UPDATE inbound_webhooks SET last_triggered_at = now() WHERE id = $1', [id]);
}

export async function deleteInbound(id: number): Promise<void> {
  await query('DELETE FROM inbound_webhooks WHERE id = $1', [id]);
}

export async function getGrantLevelForUser(stackId: number, userId: number): Promise<GrantLevel | null> {
  const r = await queryOne<{ level: GrantLevel }>(
    'SELECT level FROM stack_permissions WHERE stack_id = $1 AND user_id = $2',
    [stackId, userId]
  );
  return r?.level ?? null;
}
