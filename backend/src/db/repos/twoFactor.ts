import { query, queryOne } from '../pool';

export async function enableTotp(userId: number, secretEnc: string, step: number, codeHashes: string[]): Promise<void> {
  await query('UPDATE users SET totp_secret_enc = $2, totp_last_step = $3, recovery_codes = $4 WHERE id = $1', [
    userId,
    secretEnc,
    step,
    codeHashes
  ]);
}

export async function disableTotp(userId: number): Promise<void> {
  await query(`UPDATE users SET totp_secret_enc = NULL, totp_last_step = NULL, recovery_codes = '{}' WHERE id = $1`, [
    userId
  ]);
}

export async function setRecoveryCodes(userId: number, codeHashes: string[]): Promise<void> {
  await query('UPDATE users SET recovery_codes = $2 WHERE id = $1', [userId, codeHashes]);
}

/** Marks the code of this time step as used; false if it, or a later one, was used before. */
export async function useTotpStep(userId: number, step: number): Promise<boolean> {
  return !!(await queryOne(
    `UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)
     RETURNING id`,
    [userId, step]
  ));
}

/** Uses up a recovery code; false if there is no such code (any more). */
export async function useRecoveryCode(userId: number, codeHash: string): Promise<boolean> {
  return !!(await queryOne(
    `UPDATE users SET recovery_codes = array_remove(recovery_codes, $2)
     WHERE id = $1 AND $2 = ANY (recovery_codes) RETURNING id`,
    [userId, codeHash]
  ));
}

export interface Passkey {
  id: number;
  user_id: number;
  name: string;
  credential_id: string;
  public_key: Buffer;
  counter: number;
  transports: string[];
  rp_id: string;
  created_at: Date;
  last_used_at: Date | null;
}

export async function listPasskeys(userId: number): Promise<Passkey[]> {
  return query<Passkey>('SELECT * FROM passkeys WHERE user_id = $1 ORDER BY created_at, id', [userId]);
}

export async function findPasskey(credentialId: string): Promise<Passkey | null> {
  return queryOne<Passkey>('SELECT * FROM passkeys WHERE credential_id = $1', [credentialId]);
}

export async function addPasskey(
  p: Pick<Passkey, 'user_id' | 'name' | 'credential_id' | 'counter' | 'transports' | 'rp_id'> & {
    public_key: Uint8Array;
  }
): Promise<Passkey | null> {
  return queryOne<Passkey>(
    `INSERT INTO passkeys (user_id, name, credential_id, public_key, counter, transports, rp_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (credential_id) DO NOTHING RETURNING *`,
    [p.user_id, p.name, p.credential_id, Buffer.from(p.public_key), p.counter, p.transports, p.rp_id]
  );
}

export async function markPasskeyUsed(id: number, counter: number): Promise<void> {
  await query('UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1', [id, counter]);
}

/** Renames a passkey of the user; null if they have none with this id. */
export async function renamePasskey(userId: number, id: number, name: string): Promise<Passkey | null> {
  return queryOne<Passkey>('UPDATE passkeys SET name = $3 WHERE id = $2 AND user_id = $1 RETURNING *', [
    userId,
    id,
    name
  ]);
}

export async function deletePasskey(userId: number, id: number): Promise<Passkey | null> {
  return queryOne<Passkey>('DELETE FROM passkeys WHERE id = $2 AND user_id = $1 RETURNING *', [userId, id]);
}

export async function deletePasskeysForUser(userId: number): Promise<void> {
  await query('DELETE FROM passkeys WHERE user_id = $1', [userId]);
}
