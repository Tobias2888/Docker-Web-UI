-- Host folders a stack mounts: those in its own folder are backed up unless listed in backup_exclude, others only
-- if listed here.
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_include text[] NOT NULL DEFAULT '{}';
-- Whether its backups are also copied to the storage locations below.
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_offsite boolean NOT NULL DEFAULT true;

-- Storage locations that every backup is copied to. `secrets_enc` is encrypted with APP_SECRET.
CREATE TABLE IF NOT EXISTS backup_targets (
  id bigserial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('sftp', 'webdav', 's3', 'ftp')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_enc text,
  enabled boolean NOT NULL DEFAULT true,
  last_ok_at timestamptz,
  last_error text,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per backup and location: what is to be copied, was copied, or is to be deleted there.
CREATE TABLE IF NOT EXISTS backup_copies (
  id bigserial PRIMARY KEY,
  -- The backup's folder below BACKUP_DIR, which is also its path at the location.
  folder text NOT NULL,
  target_id bigint NOT NULL REFERENCES backup_targets(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'deleting')),
  -- Names of the files at the location.
  files text[] NOT NULL DEFAULT '{}',
  attempts integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (folder, target_id)
);
CREATE INDEX IF NOT EXISTS idx_backup_copies_next ON backup_copies(status, next_at);

-- Settings of the app as a whole, e.g. of the backups of its own database.
CREATE TABLE IF NOT EXISTS app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
