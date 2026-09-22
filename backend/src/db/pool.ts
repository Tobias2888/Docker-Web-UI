import { Pool } from 'pg';
import { config } from '../config';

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

export interface Row {
  [key: string]: any;
}

export async function query<T extends Row = Row>(sql: string, params: any[] = []): Promise<T[]> {
  const res = await pool.query(sql, params);
  return res.rows as T[];
}

export async function queryOne<T extends Row = Row>(sql: string, params: any[] = []): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

export function inClause(ids: number[]): string {
  return ids.map((_, i) => `$${i + 1}`).join(',');
}