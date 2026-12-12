import { query, queryOne } from '../pool';
import { hashToken, randomToken } from '../../lib/crypto';
import { notFound } from '../../lib/errors';

export interface ApiToken {
  id: number;
  name: string;
  token_hash: string;
  created_by: number;
  stack_id: number | null;
  scopes: string[];
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export interface TokenDisplay extends ApiToken {
  created_by_email?: string;
  stack_name?: string | null;
}

export const SCOPES = ['manifest', 'deploy', 'down', 'status', 'logs'] as const;
export type Scope = (typeof SCOPES)[number];

export async function createToken(input: {
  name: string;
  tokenHash: string;
  createdBy: number;
  stackId: number | null;
  scopes: string[];
  expiresAt: Date | null;
}): Promise<ApiToken> {
  const rows = await query<ApiToken>(
    `INSERT INTO api_tokens (name, token_hash, created_by, stack_id, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [input.name, input.tokenHash, input.createdBy, input.stackId, input.scopes, input.expiresAt]
  );
  return rows[0];
}

export async function listTokens(): Promise<TokenDisplay[]> {
  return query<TokenDisplay>(
    `SELECT t.*, u.email as created_by_email, s.name as stack_name
     FROM api_tokens t LEFT JOIN users u ON u.id = t.created_by LEFT JOIN stacks s ON s.id = t.stack_id
     ORDER BY t.created_at DESC`
  );
}

export async function findByTokenHash(tokenHash: string): Promise<ApiToken | null> {
  return queryOne<ApiToken>('SELECT * FROM api_tokens WHERE token_hash = $1', [tokenHash]);
}

export async function markTokenUsed(id: number): Promise<void> {
  await query('UPDATE api_tokens SET last_used_at = now() WHERE id = $1', [id]);
}

export async function revokeToken(id: number): Promise<void> {
  const rows = await query<ApiToken>(
    'UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING *',
    [id]
  );
  if (!rows[0]) throw notFound('Token not found or already revoked');
}

/** Undoes a revocation: the same secret works again (unless it has expired). */
export async function restoreToken(id: number): Promise<void> {
  const rows = await query<ApiToken>(
    'UPDATE api_tokens SET revoked_at = NULL WHERE id = $1 AND revoked_at IS NOT NULL RETURNING *',
    [id]
  );
  if (!rows[0]) throw notFound('Token not found or not revoked');
}

export async function deleteToken(id: number): Promise<void> {
  const rows = await query('DELETE FROM api_tokens WHERE id = $1 RETURNING id', [id]);
  if (!rows[0]) throw notFound('Token not found');
}

export function newTokenPair(plain = ''): { plain: string; hash: string } {
  const p = plain || randomPlain();
  return { plain: p, hash: hashToken(p) };
}

function randomPlain(): string {
  return randomToken(32);
}
