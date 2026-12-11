import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';
import type { EnvironmentKind } from '../../environments/types';

export const ENV_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface Environment {
  id: number;
  slug: string;
  name: string;
  kind: EnvironmentKind;
  /** Driver settings, not secret (SSH: host, port, username, host key, stacks folder). */
  config: Record<string, unknown>;
  /** Encrypted driver secrets (SSH: the private key). */
  secrets_enc: string | null;
  enabled: boolean;
  /** Read the server's container stats in the background (SSH servers; the local one always is). */
  background_stats: boolean;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
}

export async function listEnvironments(): Promise<Environment[]> {
  return query<Environment>('SELECT * FROM environments ORDER BY id');
}

export async function findEnvironmentById(id: number): Promise<Environment | null> {
  return queryOne<Environment>('SELECT * FROM environments WHERE id = $1', [id]);
}

export async function findEnvironmentBySlug(slug: string): Promise<Environment | null> {
  return queryOne<Environment>('SELECT * FROM environments WHERE slug = $1', [slug]);
}

export async function getEnvironmentBySlug(slug: string): Promise<Environment> {
  const env = await findEnvironmentBySlug(slug);
  if (!env) throw notFound(`No environment '${slug}'`);
  return env;
}

export async function createEnvironment(input: {
  slug: string;
  name: string;
  kind: EnvironmentKind;
  config: Record<string, unknown>;
  secretsEnc: string | null;
  createdBy: number | null;
}): Promise<Environment> {
  const rows = await query<Environment>(
    `INSERT INTO environments (slug, name, kind, config, secrets_enc, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [input.slug, input.name, input.kind, JSON.stringify(input.config), input.secretsEnc, input.createdBy]
  );
  return rows[0];
}

export async function updateEnvironment(
  id: number,
  patch: {
    name?: string;
    config?: Record<string, unknown>;
    secretsEnc?: string | null;
    enabled?: boolean;
    backgroundStats?: boolean;
  }
): Promise<Environment> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (patch.name !== undefined) add('name', patch.name);
  if (patch.config !== undefined) add('config', JSON.stringify(patch.config));
  if (patch.secretsEnc !== undefined) add('secrets_enc', patch.secretsEnc);
  if (patch.enabled !== undefined) add('enabled', patch.enabled);
  if (patch.backgroundStats !== undefined) add('background_stats', patch.backgroundStats);
  sets.push('updated_at = now()');
  params.push(id);
  const rows = await query<Environment>(
    `UPDATE environments SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  if (!rows[0]) throw notFound('Environment not found');
  return rows[0];
}

export async function deleteEnvironment(id: number): Promise<void> {
  await query('DELETE FROM environments WHERE id = $1', [id]);
}

export async function countStacksIn(envId: number): Promise<number> {
  const row = await queryOne<{ n: string }>('SELECT count(*) AS n FROM stacks WHERE environment_id = $1', [envId]);
  return Number(row?.n ?? 0);
}
