-- Bandwidth limits for internet traffic, applied with tc inside each container's network namespace.
-- `container` rows are keyed by container name (so a limit survives a compose recreate), `stack` rows by the
-- compose project name and act as the default for every container of the stack. NULL means unlimited.
CREATE TABLE IF NOT EXISTS bandwidth_limits (
  id bigserial PRIMARY KEY,
  environment_id bigint NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('container', 'stack')),
  name text NOT NULL,
  down_kbit integer CHECK (down_kbit IS NULL OR down_kbit > 0),
  up_kbit integer CHECK (up_kbit IS NULL OR up_kbit > 0),
  updated_by bigint REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (environment_id, scope, name)
);
