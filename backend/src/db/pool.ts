import { Pool, types } from 'pg';
import { config } from '../config';

// Parse int8 (bigserial ids, count(*)) as numbers instead of strings, so the row
// interfaces' `id: number` is actually true at runtime. Ids stay far below 2^53.
types.setTypeParser(types.builtins.INT8, (v) => Number.parseInt(v, 10));

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error('pg pool error', err);
});

export async function pingDb(): Promise<void> {
  await pool.query('SELECT 1');
}

export async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const res = await pool.query(sql, params);
  return res.rows as T[];
}

export async function queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

export function inClause(ids: number[]): string {
  return ids.map((_, i) => `$${i + 1}`).join(',');
}
