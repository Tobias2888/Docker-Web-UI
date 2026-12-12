-- Two-factor sign-in with an authenticator app. `totp_secret_enc` is encrypted with APP_SECRET; NULL means off.
-- `totp_last_step` is the time step of the last code accepted, so no code works twice. `recovery_codes` holds the
-- SHA-256 hashes of the codes not used yet.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_enc text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step bigint;
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_codes text[] NOT NULL DEFAULT '{}';

-- Passkeys (WebAuthn). One works only on the host name it was made on, `rp_id`.
CREATE TABLE IF NOT EXISTS passkeys (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  credential_id text NOT NULL UNIQUE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  rp_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);
