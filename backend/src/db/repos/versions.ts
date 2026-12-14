import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';

export interface VersionImage {
  service: string;
  /** As the compose file names it, e.g. `ghcr.io/me/app:latest`. */
  ref: string;
  /** What that was at the time. */
  imageId: string;
  /** `repo@sha256:…`, to download it again; null for images that came from no registry. */
  digest: string | null;
}

export interface StackVersion {
  id: number;
  stack_id: number;
  fingerprint: string;
  compose_yaml: string;
  env_encrypted: string | null;
  overrides_encrypted: string | null;
  images: VersionImage[];
  created_at: Date;
  active_at: Date;
}

/** Saves a version, or marks the one that is the same as running (again). */
export async function saveVersion(v: Omit<StackVersion, 'id' | 'created_at' | 'active_at'>): Promise<StackVersion> {
  const rows = await query<StackVersion>(
    `INSERT INTO stack_versions (stack_id, fingerprint, compose_yaml, env_encrypted, overrides_encrypted, images)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (stack_id, fingerprint) DO UPDATE SET active_at = clock_timestamp(), images = EXCLUDED.images
     RETURNING *`,
    [v.stack_id, v.fingerprint, v.compose_yaml, v.env_encrypted, v.overrides_encrypted, JSON.stringify(v.images)]
  );
  return rows[0];
}

/** Newest first: the first one is what runs now, the second what ran before. */
export async function listVersions(stackId: number): Promise<StackVersion[]> {
  return query<StackVersion>('SELECT * FROM stack_versions WHERE stack_id = $1 ORDER BY active_at DESC, id DESC', [
    stackId
  ]);
}

export async function getVersion(stackId: number, id: number): Promise<StackVersion> {
  const v = await queryOne<StackVersion>('SELECT * FROM stack_versions WHERE stack_id = $1 AND id = $2', [stackId, id]);
  if (!v) throw notFound('Version not found');
  return v;
}

export async function deleteVersion(id: number): Promise<void> {
  await query('DELETE FROM stack_versions WHERE id = $1', [id]);
}
