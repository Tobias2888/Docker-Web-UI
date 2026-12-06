-- Docker hosts Docker Web UI manages. Driver-specific settings live in `config` (non-secret) and
-- `secrets_enc` (encrypted), so a new kind of connection needs no schema change.
CREATE TABLE IF NOT EXISTS environments (
  id bigserial PRIMARY KEY,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('local', 'ssh')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_enc text,
  enabled boolean NOT NULL DEFAULT true,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The host Docker Web UI runs on; id 1 everywhere.
INSERT INTO environments (id, slug, name, kind) VALUES (1, 'local', 'This server', 'local') ON CONFLICT (id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('environments', 'id'), GREATEST((SELECT max(id) FROM environments), 1));

-- Stacks belong to an environment; names are unique per environment, so two servers can both have "web".
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS environment_id bigint NOT NULL DEFAULT 1 REFERENCES environments(id);
ALTER TABLE stacks DROP CONSTRAINT IF EXISTS stacks_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS stacks_environment_name_key ON stacks(environment_id, name);
CREATE INDEX IF NOT EXISTS idx_stacks_environment ON stacks(environment_id);
