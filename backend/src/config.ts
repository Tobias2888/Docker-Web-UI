import path from 'node:path';

export type Config = {
  port: number;
  nodeEnv: string;
  dataDir: string;
  stacksDir: string;
  /** Where volume backups are kept; mount another disk or a network share there. */
  backupDir: string;
  appSecret: string;
  databaseUrl: string;
  sessionTtlHours: number;
  sessionIdleHours: number;
  cookieSecure: boolean;
  trustProxy: number;
  /** Host (IP or name) used for links to published container ports; null = the host the UI was opened with. */
  publicHost: string | null;
  /** Audit log entries older than this are deleted daily; 0 keeps them forever. */
  auditRetentionDays: number;
  /** Hours between automatic checks for newer container images; 0 = only when asked and after deploys. */
  updateCheckHours: number;
  /**
   * Seconds between background readings of container stats, which keep the last two minutes ready for the usage
   * charts; 0 = only read them while a page asks.
   */
  statsIntervalSeconds: number;
  /** Days the usage charts go back, stored in the database; 0 = only the last two minutes, in memory. */
  usageRetentionDays: number;
  /** API requests one client IP may make per minute. */
  rateLimitPerMinute: number;
  dockerSocket: string;
  /** The rclone program, for cloud drives. */
  rclonePath: string;
  sessionCookieName: string;
  allowedPortRange: [number, number];
  publicRegistries: string[];
  /** Refuse outgoing webhooks to private / LAN addresses (off by default: ntfy or Gotify often run on the LAN). */
  webhookBlockPrivate: boolean;
  isProd: boolean;
};

function int(v: string | undefined, def: number): number {
  if (!v) return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.DATA_DIR || '/data';
  const appSecret = env.APP_SECRET || 'dev-insecure-secret-change-me';
  if (appSecret === 'dev-insecure-secret-change-me' && env.NODE_ENV === 'production') {
    throw new Error('APP_SECRET must be set in production');
  }
  return {
    port: int(env.PORT, 3000),
    nodeEnv: env.NODE_ENV || 'development',
    dataDir,
    // A host folder mounted at the same path in the container, so relative mounts like ./data in a
    // stack resolve to a real host path (the Docker engine resolves bind sources on the host).
    stacksDir: env.STACKS_DIR ? path.resolve(env.STACKS_DIR) : path.join(dataDir, 'stacks'),
    backupDir: env.BACKUP_DIR ? path.resolve(env.BACKUP_DIR) : path.join(dataDir, 'backups'),
    appSecret,
    databaseUrl: env.DATABASE_URL || 'postgres://dwuwu:dwuwu@localhost:5432/dwudb',
    sessionTtlHours: int(env.SESSION_TTL_HOURS, 168),
    sessionIdleHours: int(env.SESSION_IDLE_HOURS, 72),
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    trustProxy: int(env.TRUST_PROXY, 0),
    publicHost: env.PUBLIC_HOST?.trim() || null,
    auditRetentionDays: int(env.AUDIT_RETENTION_DAYS, 365),
    rateLimitPerMinute: int(env.RATE_LIMIT_PER_MINUTE, 300),
    updateCheckHours: Math.max(0, int(env.UPDATE_CHECK_HOURS, 6)),
    statsIntervalSeconds: Math.max(0, int(env.STATS_INTERVAL_SECONDS, 2)),
    usageRetentionDays: Math.max(0, int(env.USAGE_RETENTION_DAYS, 30)),
    dockerSocket:
      env.DOCKER_SOCKET ||
      (env.DOCKER_HOST?.startsWith('unix://') ? env.DOCKER_HOST.slice('unix://'.length) : '/var/run/docker.sock'),
    rclonePath: env.RCLONE_PATH || 'rclone',
    sessionCookieName: 'dwu_session',
    allowedPortRange: [1024, 65535],
    publicRegistries: [
      'docker.io',
      'index.docker.io',
      'registry-1.docker.io',
      'ghcr.io',
      'quay.io',
      'gcr.io',
      'registry.gitlab.com',
      'public.ecr.aws'
    ],
    webhookBlockPrivate: env.WEBHOOK_BLOCK_PRIVATE === 'true',
    isProd: env.NODE_ENV === 'production'
  };
}

export const config = loadConfig();
