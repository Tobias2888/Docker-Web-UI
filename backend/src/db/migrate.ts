import fs from 'node:fs/promises';
import path from 'node:path';
import type { PoolClient } from 'pg';
import { pool } from './pool';

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

export const migrationFiles = async () => (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

export const readMigration = (file: string) => fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');

export const CREATE_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/** Applies a migration within the caller's transaction. */
export async function applyMigration(client: PoolClient, file: string): Promise<void> {
  await client.query(await readMigration(file));
  await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
}

export async function runMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(CREATE_MIGRATIONS_TABLE);
    for (const file of await migrationFiles()) {
      const applied = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
      if (applied.rowCount && applied.rowCount > 0) continue;
      await client.query('BEGIN');
      try {
        await applyMigration(client, file);
        await client.query('COMMIT');
        console.log(`[db] applied migration ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }
}
