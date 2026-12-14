-- Backups of a stack's volumes: on a schedule, by hand, and before every update.
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_cron text;
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_timezone text;
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_before_update boolean NOT NULL DEFAULT true;
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_pause boolean NOT NULL DEFAULT true;
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_keep integer NOT NULL DEFAULT 7;
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_keep_updates integer NOT NULL DEFAULT 3;
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS backup_exclude text[] NOT NULL DEFAULT '{}';

-- What a stack ran after each deploy: enough to put exactly that back.
CREATE TABLE IF NOT EXISTS stack_versions (
  id bigserial PRIMARY KEY,
  stack_id bigint NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  -- Keyed hash of everything below, so that deploying the same again is not a new version.
  fingerprint text NOT NULL,
  compose_yaml text NOT NULL,
  env_encrypted text,
  -- Variables a webhook or the API passed for that deploy only.
  overrides_encrypted text,
  images jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The last time this version was deployed; the newest one is what runs now.
  active_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (stack_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS stack_backups (
  id bigserial PRIMARY KEY,
  stack_id bigint NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('manual', 'scheduled', 'update', 'restore')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'failed')),
  error text,
  -- Folder below BACKUP_DIR.
  folder text NOT NULL,
  volumes jsonb NOT NULL DEFAULT '[]',
  -- The version that ran when it was taken.
  version_id bigint REFERENCES stack_versions(id) ON DELETE SET NULL,
  -- Containers paused for it: resumed at the next start if the app was cut off in between.
  paused text[] NOT NULL DEFAULT '{}',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_stack_backups_stack ON stack_backups(stack_id, started_at DESC);
