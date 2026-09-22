CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id bigserial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'stack_member'
    CHECK (role IN ('admin', 'global_operator', 'global_auditor', 'stack_member')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE TABLE IF NOT EXISTS sessions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  idle_expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at, idle_expires_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  id bigserial PRIMARY KEY,
  key text NOT NULL UNIQUE,
  count int NOT NULL DEFAULT 1,
  window_start_at timestamptz NOT NULL DEFAULT now(),
  locked_until_at timestamptz
);

CREATE TABLE IF NOT EXISTS stacks (
  id bigserial PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  owner_id bigint REFERENCES users(id) ON DELETE SET NULL,
  compose_yaml text NOT NULL DEFAULT '',
  env_encrypted text,
  trusted boolean NOT NULL DEFAULT false,
  allow_build boolean NOT NULL DEFAULT false,
  auto_redeploy_cron text,
  last_deploy_status text,
  last_deploy_error text,
  last_deployed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stacks_owner ON stacks(owner_id);

CREATE TABLE IF NOT EXISTS stack_permissions (
  id bigserial PRIMARY KEY,
  stack_id bigint NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('view', 'deploy', 'manage')),
  granted_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (stack_id, user_id)
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_by bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stack_id bigint REFERENCES stacks(id) ON DELETE CASCADE,
  scopes text[] NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS registries (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  server_url text NOT NULL UNIQUE,
  username text,
  token_enc text,
  enabled boolean NOT NULL DEFAULT true,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_verified_at timestamptz
);

CREATE TABLE IF NOT EXISTS inbound_webhooks (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('github', 'dockerhub', 'generic')),
  name text NOT NULL,
  stack_id bigint NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  secret_hash text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_triggered_at timestamptz,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outbound_webhooks (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  target_type text NOT NULL CHECK (target_type IN ('discord', 'slack', 'telegram', 'ntfy', 'generic')),
  url text NOT NULL,
  signing_secret_hash text,
  events text[] NOT NULL DEFAULT '{}',
  template jsonb,
  headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  retry_count int NOT NULL DEFAULT 3,
  timeout_ms int NOT NULL DEFAULT 10000,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id bigserial PRIMARY KEY,
  webhook_id bigint REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
  event text,
  status text,
  attempts int NOT NULL DEFAULT 0,
  request_snapshot jsonb,
  response_status int,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON webhook_deliveries(webhook_id);

CREATE TABLE IF NOT EXISTS deploy_jobs (
  id bigserial PRIMARY KEY,
  stack_id bigint NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  action text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  triggered_by bigint REFERENCES users(id) ON DELETE SET NULL,
  triggered_by_label text,
  output text NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  actor_type text NOT NULL,
  actor_id bigint,
  actor_label text,
  action text NOT NULL,
  resource text,
  resource_id text,
  ip text,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);