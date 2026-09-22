import { query } from './db/pool';
import { redactDeep } from './lib/redact';

export interface AuditInput {
  actorType: 'user' | 'token' | 'system';
  actorId?: number | null;
  actorLabel?: string | null;
  action: string;
  resource?: string;
  resourceId?: string;
  ip?: string | null;
  detail?: any;
}

export async function audit(entry: AuditInput): Promise<void> {
  try {
    await query(
      `INSERT INTO audit_log (actor_type, actor_id, actor_label, action, resource, resource_id, ip, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        entry.actorType,
        entry.actorId ?? null,
        entry.actorLabel ?? null,
        entry.action,
        entry.resource ?? null,
        entry.resourceId ?? null,
        entry.ip ?? null,
        entry.detail === undefined ? null : JSON.stringify(redactDeep(entry.detail))
      ]
    );
  } catch (err) {
    console.error('audit write failed', err);
  }
}

export async function listAudit(limit = 200): Promise<any[]> {
  return query(`SELECT * FROM audit_log ORDER BY created_at DESC LIMIT $1`, [limit]);
}

export async function pruneAudit(keepDays: number): Promise<number> {
  const r = await query(`DELETE FROM audit_log WHERE created_at < now() - ($1 || ' days')::interval`, [keepDays]);
  return r.length;
}