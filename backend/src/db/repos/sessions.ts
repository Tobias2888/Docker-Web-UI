import { closeSockets } from '../../streaming/sockets';
import { query, queryOne } from '../pool';

export interface Session {
  id: number;
  user_id: number;
  token_hash: string;
  ip: string | null;
  user_agent: string | null;
  created_at: Date;
  last_seen_at: Date;
  /** Start of the latest visit: the first use after a break of VISIT_GAP_MINUTES. */
  visited_at: Date;
  expires_at: Date;
  idle_expires_at: Date;
}

export async function createSession(input: {
  userId: number;
  tokenHash: string;
  ip: string | null;
  userAgent: string | null;
  ttlHours: number;
  idleHours: number;
}): Promise<Session> {
  const rows = await query<Session>(
    `INSERT INTO sessions (user_id, token_hash, ip, user_agent, expires_at, idle_expires_at)
     VALUES ($1,$2,$3,$4, now() + ($5 || ' hours')::interval, now() + ($6 || ' hours')::interval) RETURNING *`,
    [input.userId, input.tokenHash, input.ip, input.userAgent, input.ttlHours, input.idleHours]
  );
  return rows[0];
}

export async function findByTokenHash(tokenHash: string): Promise<Session | null> {
  return queryOne<Session>('SELECT * FROM sessions WHERE token_hash = $1', [tokenHash]);
}

/** Unused for this long, the next use counts as coming back. */
const VISIT_GAP_MINUTES = 30;

export async function touchSession(id: number, idleHours: number, ip: string | null): Promise<void> {
  // On the right of SET, last_seen_at is still the value from before.
  await query(
    `UPDATE sessions SET last_seen_at = now(), idle_expires_at = now() + ($2 || ' hours')::interval, ip = COALESCE($3, ip),
       visited_at = CASE WHEN last_seen_at < now() - ($4 || ' minutes')::interval THEN now() ELSE visited_at END
     WHERE id = $1`,
    [id, idleHours, ip, VISIT_GAP_MINUTES]
  );
}

export async function deleteSession(id: number): Promise<void> {
  await query('DELETE FROM sessions WHERE id = $1', [id]);
}

/** The user's sessions that have not expired, the last used one first. */
export async function listSessionsForUser(userId: number): Promise<Session[]> {
  return query<Session>(
    `SELECT * FROM sessions WHERE user_id = $1 AND expires_at > now() AND idle_expires_at > now()
     ORDER BY last_seen_at DESC`,
    [userId]
  );
}

/** Ends one session of this user; false if there is no such session. */
export async function deleteSessionOfUser(userId: number, id: number): Promise<boolean> {
  const rows = await query<{ id: number }>('DELETE FROM sessions WHERE user_id = $1 AND id = $2 RETURNING id', [
    userId,
    id
  ]);
  closeSockets(rows.map((r) => r.id));
  return rows.length > 0;
}

/** Signs a user out everywhere, optionally keeping one session (the one making the change). Returns how many. */
export async function deleteSessionsForUser(userId: number, exceptSessionId?: number): Promise<number> {
  const rows = await query<{ id: number }>(
    'DELETE FROM sessions WHERE user_id = $1 AND id IS DISTINCT FROM $2 RETURNING id',
    [userId, exceptSessionId ?? null]
  );
  closeSockets(rows.map((r) => r.id));
  return rows.length;
}

export async function deleteSessionByTokenHash(tokenHash: string): Promise<void> {
  await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

export async function pruneExpiredSessions(): Promise<void> {
  await query(`DELETE FROM sessions WHERE expires_at < now() OR idle_expires_at < now()`);
}

export async function recordLoginAttempt(
  key: string,
  lockedSeconds: number,
  windowMinutes: number,
  batch: number
): Promise<boolean> {
  const rows = await query<{ count: number; locked_until_at: Date | null }>(
    `INSERT INTO login_attempts (key, count, locked_until_at) VALUES ($1, 1, NULL)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE
         WHEN login_attempts.locked_until_at IS NOT NULL AND login_attempts.locked_until_at > now() THEN login_attempts.count
         WHEN login_attempts.window_start_at < now() - ($4 || ' minutes')::interval THEN 1
         ELSE login_attempts.count + 1
       END,
       window_start_at = CASE
         WHEN login_attempts.locked_until_at IS NOT NULL AND login_attempts.locked_until_at > now() THEN login_attempts.window_start_at
         WHEN login_attempts.window_start_at < now() - ($4 || ' minutes')::interval THEN now()
         ELSE login_attempts.window_start_at
       END,
       locked_until_at = CASE
         WHEN login_attempts.count + 1 >= $2 THEN now() + ($3 || ' seconds')::interval
         ELSE login_attempts.locked_until_at
       END
     RETURNING count, locked_until_at`,
    [key, batch, lockedSeconds, windowMinutes]
  );
  const row = rows[0];
  if (!row) return false;
  if (row.locked_until_at && row.locked_until_at.getTime() > Date.now()) return true;
  return row.count >= batch;
}

export async function isLocked(key: string): Promise<boolean> {
  const r = await queryOne<{ locked_until_at: Date | null }>(
    `SELECT locked_until_at FROM login_attempts WHERE key = $1 AND locked_until_at > now()`,
    [key]
  );
  return !!r;
}

export async function clearLoginAttempts(key: string): Promise<void> {
  await query('DELETE FROM login_attempts WHERE key = $1', [key]);
}
