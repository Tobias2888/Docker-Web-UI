import type { FastifyRequest } from 'fastify';
import { query } from './db/pool';
import type { PublicUser } from './db/repos/users';
import { redactDeep } from './lib/redact';

export interface AuditInput {
  actorType: 'user' | 'token' | 'system';
  actorId?: number | null;
  actorLabel?: string | null;
  action: string;
  resource?: string;
  resourceId?: string;
  ip?: string | null;
  detail?: unknown;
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

export type UserAuditEntry = Pick<AuditInput, 'action' | 'resource' | 'resourceId' | 'detail'>;

/** Records an action performed by a logged-in user, taking actor and IP from the request. */
export function auditUser(req: FastifyRequest, user: PublicUser, entry: UserAuditEntry): Promise<void> {
  return audit({ actorType: 'user', actorId: user.id, actorLabel: user.email, ip: req.ip, ...entry });
}

export interface AuditEntry {
  id: string;
  actor_type: AuditInput['actorType'];
  actor_id: string | null;
  actor_label: string | null;
  action: string;
  resource: string | null;
  resource_id: string | null;
  ip: string | null;
  detail: unknown;
  created_at: Date;
}

export interface AuditFilter {
  limit?: number;
  /** Cursor: only entries with a smaller id (the previous page's `nextBefore`). */
  before?: number;
  actor?: string;
  /** Action prefix, e.g. `container.` or `stack.up`. */
  action?: string;
  resource?: string;
  resourceId?: string;
  /** Free text over who, what, target, IP and details. */
  q?: string;
  since?: Date;
  /** Only failed, rejected or refused actions. */
  failures?: boolean;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Newest first, filtered, paginated by id. */
export async function listAudit(f: AuditFilter = {}): Promise<{ entries: AuditEntry[]; nextBefore: number | null }> {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (f.before) add('id < ?', f.before);
  if (f.actor) add('actor_label = ?', f.actor);
  if (f.action) add('action LIKE ?', `${escapeLike(f.action)}%`);
  if (f.resource) add('resource = ?', f.resource);
  if (f.resourceId) add('resource_id = ?', f.resourceId);
  if (f.since) add('created_at >= ?', f.since);
  if (f.failures) where.push(`(action LIKE '%.failed' OR action LIKE '%.rejected')`);
  if (f.q) {
    params.push(`%${escapeLike(f.q)}%`);
    const p = `$${params.length}`;
    where.push(
      `(actor_label ILIKE ${p} OR action ILIKE ${p} OR resource_id ILIKE ${p} OR ip ILIKE ${p} OR detail::text ILIKE ${p})`
    );
  }
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 1000);
  params.push(limit + 1);
  const rows = await query<AuditEntry>(
    `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.length}`,
    params
  );
  const entries = rows.slice(0, limit);
  return { entries, nextBefore: rows.length > limit ? Number(entries[entries.length - 1].id) : null };
}

/** Distinct people/tokens/system actors seen recently, for the filter menu. */
export async function auditActors(): Promise<Array<{ actor_label: string; actor_type: string }>> {
  return query(
    `SELECT DISTINCT ON (actor_label) actor_label, actor_type FROM audit_log
     WHERE actor_label IS NOT NULL AND created_at > now() - interval '180 days'
     ORDER BY actor_label, created_at DESC LIMIT 500`
  );
}

export async function pruneAudit(keepDays: number): Promise<number> {
  const r = await query(`DELETE FROM audit_log WHERE created_at < now() - ($1 || ' days')::interval`, [keepDays]);
  return r.length;
}
