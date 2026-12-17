import type { TargetConfig, TargetKind } from '../../backups/remote/types';
import { notFound } from '../../lib/errors';
import { query, queryOne } from '../pool';

export interface BackupTarget {
  id: number;
  name: string;
  kind: TargetKind;
  config: TargetConfig;
  secrets_enc: string | null;
  enabled: boolean;
  last_ok_at: Date | null;
  last_error: string | null;
}

export type CopyStatus = 'pending' | 'running' | 'done' | 'failed' | 'deleting';

export interface BackupCopy {
  id: number;
  folder: string;
  target_id: number;
  status: CopyStatus;
  files: string[];
  attempts: number;
  next_at: Date;
  error: string | null;
}

export const listTargets = () => query<BackupTarget>('SELECT * FROM backup_targets ORDER BY name');

export async function getTarget(id: number): Promise<BackupTarget> {
  const t = await queryOne<BackupTarget>('SELECT * FROM backup_targets WHERE id = $1', [id]);
  if (!t) throw notFound('Storage location not found');
  return t;
}

export type TargetInput = Pick<BackupTarget, 'name' | 'kind' | 'config' | 'secrets_enc' | 'enabled'>;

export async function createTarget(t: TargetInput, createdBy: number): Promise<BackupTarget> {
  const rows = await query<BackupTarget>(
    `INSERT INTO backup_targets (name, kind, config, secrets_enc, enabled, created_by, last_ok_at)
     VALUES ($1,$2,$3,$4,$5,$6, now()) RETURNING *`,
    [t.name, t.kind, JSON.stringify(t.config), t.secrets_enc, t.enabled, createdBy]
  );
  return rows[0];
}

export async function updateTarget(id: number, t: TargetInput): Promise<void> {
  await query(
    `UPDATE backup_targets SET name = $2, kind = $3, config = $4, secrets_enc = $5, enabled = $6, updated_at = now()
     WHERE id = $1`,
    [id, t.name, t.kind, JSON.stringify(t.config), t.secrets_enc, t.enabled]
  );
}

export async function deleteTarget(id: number): Promise<void> {
  await query('DELETE FROM backup_targets WHERE id = $1', [id]);
}

export async function setTargetSecrets(id: number, secretsEnc: string): Promise<void> {
  await query('UPDATE backup_targets SET secrets_enc = $2 WHERE id = $1', [id, secretsEnc]);
}

/** What the last contact with it was like; null: fine. */
export async function setTargetResult(id: number, error: string | null): Promise<void> {
  await query(
    `UPDATE backup_targets SET last_error = $2, last_ok_at = CASE WHEN $2::text IS NULL THEN now() ELSE last_ok_at END
     WHERE id = $1`,
    [id, error]
  );
}

// ---- copies ----

/** Queues a backup's folder for every location that is switched on; returns their names. */
export async function queueCopies(folder: string): Promise<string[]> {
  const rows = await query<{ name: string }>(
    `WITH added AS (
       INSERT INTO backup_copies (folder, target_id) SELECT $1, id FROM backup_targets WHERE enabled
       ON CONFLICT (folder, target_id) DO NOTHING RETURNING target_id)
     SELECT t.name FROM added JOIN backup_targets t ON t.id = added.target_id ORDER BY t.name`,
    [folder]
  );
  return rows.map((r) => r.name);
}

/** The next copy or deletion that is due; a copy is marked running. Those of a location that is off wait. */
export async function nextCopy(): Promise<BackupCopy | null> {
  return queryOne<BackupCopy>(
    `UPDATE backup_copies SET status = CASE WHEN status = 'pending' THEN 'running' ELSE status END,
       attempts = attempts + 1
     WHERE id = (
       SELECT c.id FROM backup_copies c JOIN backup_targets t ON t.id = c.target_id
       WHERE t.enabled AND c.status IN ('pending', 'deleting') AND c.next_at <= now()
       ORDER BY c.next_at, c.id LIMIT 1)
     RETURNING *`
  );
}

/** Noted before the upload starts, so that a deletion in the meantime knows what to delete. */
export async function setCopyFiles(id: number, files: string[]): Promise<void> {
  await query('UPDATE backup_copies SET files = $2 WHERE id = $1', [id, files]);
}

/** Only while it is still running: it may have been marked for deletion in the meantime. */
export async function finishCopy(
  id: number,
  result: { status: 'done' | 'failed' | 'pending'; error?: string; retryInMinutes?: number }
): Promise<void> {
  await query(
    `UPDATE backup_copies SET status = $2, error = $3, next_at = now() + ($4 || ' minutes')::interval,
       finished_at = CASE WHEN $2 = 'pending' THEN NULL ELSE now() END
     WHERE id = $1 AND status = 'running'`,
    [id, result.status, result.error ?? null, result.retryInMinutes ?? 0]
  );
}

export async function postponeDeletion(id: number, error: string, minutes: number): Promise<void> {
  await query(`UPDATE backup_copies SET error = $2, next_at = now() + ($3 || ' minutes')::interval WHERE id = $1`, [
    id,
    error,
    minutes
  ]);
}

export async function deleteCopyRow(id: number): Promise<void> {
  await query('DELETE FROM backup_copies WHERE id = $1', [id]);
}

/** Copies of this folder, or (with a trailing slash) of everything below it, are to be deleted at their locations. */
export async function dropCopies(folder: string): Promise<void> {
  const params = [folder, folder.endsWith('/')];
  const where = 'CASE WHEN $2::boolean THEN starts_with(folder, $1) ELSE folder = $1 END';
  await query(`DELETE FROM backup_copies WHERE ${where} AND status = 'pending' AND attempts = 0`, params);
  await query(
    `UPDATE backup_copies SET status = 'deleting', attempts = 0, next_at = now(), error = NULL WHERE ${where}`,
    params
  );
}

export interface CopyInfo {
  folder: string;
  target_id: number;
  target: string;
  status: CopyStatus;
  error: string | null;
}

/** The copies of everything below a folder (with its trailing slash), except those being deleted. */
export const copiesBelow = (prefix: string) =>
  query<CopyInfo>(
    `SELECT c.folder, c.target_id, t.name AS target, c.status, c.error
     FROM backup_copies c JOIN backup_targets t ON t.id = c.target_id
     WHERE starts_with(c.folder, $1) AND c.status <> 'deleting' ORDER BY t.name`,
    [prefix]
  );

/** Locations that have a complete copy of a backup. */
export const targetsWith = (folder: string) =>
  query<BackupTarget>(
    `SELECT t.* FROM backup_copies c JOIN backup_targets t ON t.id = c.target_id
     WHERE c.folder = $1 AND c.status = 'done' ORDER BY t.enabled DESC, t.id`,
    [folder]
  );

export const allCopies = () => query<BackupCopy>('SELECT * FROM backup_copies ORDER BY folder, target_id');

/** To be copied there (again), now. Not while it is being deleted there. */
export async function queueCopyAt(folder: string, targetId: number): Promise<boolean> {
  const rows = await query(
    `INSERT INTO backup_copies (folder, target_id) VALUES ($1, $2)
     ON CONFLICT (folder, target_id) DO UPDATE SET status = 'pending', attempts = 0, next_at = now(), error = NULL
       WHERE backup_copies.status IN ('pending', 'failed')
     RETURNING id`,
    [folder, targetId]
  );
  return rows.length > 0;
}

/** Found there complete by a check: counts as copied. */
export async function markCopied(folder: string, targetId: number, files: string[]): Promise<void> {
  await query(
    `INSERT INTO backup_copies (folder, target_id, status, files, finished_at) VALUES ($1, $2, 'done', $3, now())
     ON CONFLICT (folder, target_id) DO UPDATE SET status = 'done', files = $3, error = NULL, finished_at = now()
       WHERE backup_copies.status IN ('pending', 'failed', 'done')`,
    [folder, targetId, files]
  );
}

/** Not there, as a check found: forgotten, unless it is being worked on. */
export async function forgetCopy(folder: string, targetId: number): Promise<void> {
  await query(`DELETE FROM backup_copies WHERE folder = $1 AND target_id = $2 AND status = 'done'`, [folder, targetId]);
}

/** To be deleted at one location only. `files`: what is there, if no copy was known. */
export async function dropCopyAt(folder: string, targetId: number, files: string[] = []): Promise<void> {
  await query(
    `INSERT INTO backup_copies (folder, target_id, status, files) VALUES ($1, $2, 'deleting', $3)
     ON CONFLICT (folder, target_id) DO UPDATE SET status = 'deleting', attempts = 0, next_at = now(), error = NULL`,
    [folder, targetId, files]
  );
}

/** Tries what failed again: now, and as often as a new copy. */
export async function retryCopies(targetId: number): Promise<number> {
  const rows = await query(
    `UPDATE backup_copies SET status = CASE WHEN status = 'failed' THEN 'pending' ELSE status END,
       attempts = CASE WHEN status = 'failed' THEN 0 ELSE attempts END, next_at = now()
     WHERE target_id = $1 AND status IN ('failed', 'pending', 'deleting') RETURNING id`,
    [targetId]
  );
  return rows.length;
}

/** Copies the app was stopped in the middle of start over. */
export async function requeueInterruptedCopies(): Promise<void> {
  await query(`UPDATE backup_copies SET status = 'pending', next_at = now() WHERE status = 'running'`);
}

/** Per location: how many copies are there, waiting, and failed. */
export const copyCounts = () =>
  query<{ target_id: number; done: number; waiting: number; failed: number }>(
    `SELECT target_id, count(*) FILTER (WHERE status = 'done') AS done,
       count(*) FILTER (WHERE status IN ('pending', 'running')) AS waiting,
       count(*) FILTER (WHERE status = 'failed') AS failed
     FROM backup_copies GROUP BY target_id`
  );
