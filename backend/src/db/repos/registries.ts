import { query, queryOne } from '../pool';
import { conflict, errorMessage, notFound } from '../../lib/errors';

export interface Registry {
  id: number;
  name: string;
  server_url: string;
  username: string | null;
  token_enc: string | null;
  enabled: boolean;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
  last_verified_at: Date | null;
}

export async function createRegistry(input: {
  name: string;
  serverUrl: string;
  username: string | null;
  /** Null for a registry that needs no login. */
  tokenEnc: string | null;
  createdBy: number | null;
}): Promise<Registry> {
  try {
    const rows = await query<Registry>(
      `INSERT INTO registries (name, server_url, username, token_enc, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [input.name, input.serverUrl.trim(), input.username?.trim() ?? null, input.tokenEnc, input.createdBy]
    );
    return rows[0];
  } catch (err) {
    if (errorMessage(err).includes('unique')) throw conflict('A registry with this server URL already exists');
    throw err;
  }
}

export async function listRegistries(): Promise<Registry[]> {
  return query<Registry>('SELECT * FROM registries ORDER BY name');
}

export async function getRegistry(id: number): Promise<Registry> {
  const r = await queryOne<Registry>('SELECT * FROM registries WHERE id = $1', [id]);
  if (!r) throw notFound('Registry not found');
  return r;
}

export async function updateRegistry(
  id: number,
  patch: { name?: string; username?: string | null; tokenEnc?: string; enabled?: boolean }
): Promise<Registry> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    params.push(patch.name);
    sets.push(`name = $${params.length}`);
  }
  if (patch.username !== undefined) {
    params.push(patch.username);
    sets.push(`username = $${params.length}`);
  }
  if (patch.tokenEnc !== undefined) {
    params.push(patch.tokenEnc);
    sets.push(`token_enc = $${params.length}`);
  }
  if (patch.enabled !== undefined) {
    params.push(patch.enabled);
    sets.push(`enabled = $${params.length}`);
  }
  if (sets.length === 0) return getRegistry(id);
  params.push(id);
  sets.push('updated_at = now()');
  const rows = await query<Registry>(
    `UPDATE registries SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  return rows[0];
}

export async function markVerified(id: number): Promise<void> {
  await query('UPDATE registries SET last_verified_at = now() WHERE id = $1', [id]);
}

export async function deleteRegistry(id: number): Promise<void> {
  await query('DELETE FROM registries WHERE id = $1', [id]);
}
