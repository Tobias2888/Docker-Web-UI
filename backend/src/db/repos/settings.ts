import { query, queryOne } from '../pool';

/** A setting of the app as a whole; null if it was never set. */
export async function getSetting<T>(key: string): Promise<T | null> {
  return (await queryOne<{ value: T }>('SELECT value FROM app_settings WHERE key = $1', [key]))?.value ?? null;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
}
