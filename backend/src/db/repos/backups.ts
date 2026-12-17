import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';

/** `update`: taken before a pull & redeploy or a rollback; `restore`: before another backup was restored. */
export type BackupKind = 'manual' | 'scheduled' | 'update' | 'restore';

export interface BackupVolume {
  /** `folder` and `file` are paths on the host; backups from before they were possible have volumes only. */
  kind?: 'volume' | 'folder' | 'file';
  /** The volume's name, or the path. */
  name: string;
  /** Archive in the backup's folder. */
  file: string;
  /** Size of the archive. */
  bytes: number;
  /** How to create the volume again if it is gone. */
  driver: string;
  options: Record<string, string>;
  labels: Record<string, string>;
}

export interface Backup {
  id: number;
  stack_id: number;
  kind: BackupKind;
  status: 'running' | 'success' | 'failed';
  error: string | null;
  folder: string;
  volumes: BackupVolume[];
  version_id: number | null;
  paused: string[];
  started_at: Date;
  finished_at: Date | null;
}

export async function createBackup(input: {
  stackId: number;
  kind: BackupKind;
  folder: string;
  versionId: number | null;
}): Promise<Backup> {
  const rows = await query<Backup>(
    'INSERT INTO stack_backups (stack_id, kind, folder, version_id) VALUES ($1,$2,$3,$4) RETURNING *',
    [input.stackId, input.kind, input.folder, input.versionId]
  );
  return rows[0];
}

export async function finishBackup(
  id: number,
  result: { status: 'success'; volumes: BackupVolume[] } | { status: 'failed'; error: string }
): Promise<void> {
  await query(
    `UPDATE stack_backups SET status = $2, error = $3, volumes = $4, paused = '{}', finished_at = now() WHERE id = $1`,
    [
      id,
      result.status,
      result.status === 'failed' ? result.error : null,
      JSON.stringify(result.status === 'success' ? result.volumes : [])
    ]
  );
}

export async function setPaused(id: number, containerIds: string[]): Promise<void> {
  await query('UPDATE stack_backups SET paused = $2 WHERE id = $1', [id, containerIds]);
}

export async function listBackups(stackId: number): Promise<Backup[]> {
  return query<Backup>('SELECT * FROM stack_backups WHERE stack_id = $1 ORDER BY started_at DESC, id DESC', [stackId]);
}

/** A backup of this stack: ids of other stacks' backups are unknown here. */
export async function getBackup(stackId: number, id: number): Promise<Backup> {
  const b = await queryOne<Backup>('SELECT * FROM stack_backups WHERE stack_id = $1 AND id = $2', [stackId, id]);
  if (!b) throw notFound('Backup not found');
  return b;
}

export interface BackupWithStack extends Backup {
  stack: string;
  environment: string;
  backup_offsite: boolean;
}

/** Every finished backup of every stack, with where it belongs. */
export const listAllBackups = () =>
  query<BackupWithStack>(
    `SELECT b.*, s.name AS stack, e.name AS environment, s.backup_offsite
     FROM stack_backups b JOIN stacks s ON s.id = b.stack_id JOIN environments e ON e.id = s.environment_id
     WHERE b.status = 'success' ORDER BY b.started_at DESC, b.id DESC`
  );

export async function findBackupByFolder(folder: string): Promise<Backup | null> {
  return queryOne<Backup>(`SELECT * FROM stack_backups WHERE folder = $1 AND status = 'success'`, [folder]);
}

export async function listUnfinishedBackups(): Promise<Backup[]> {
  return query<Backup>(`SELECT * FROM stack_backups WHERE status = 'running'`);
}

export async function deleteBackupRow(id: number): Promise<void> {
  await query('DELETE FROM stack_backups WHERE id = $1', [id]);
}
