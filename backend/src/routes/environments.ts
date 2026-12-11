import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { utils as sshUtils } from 'ssh2';
import { requireAdmin, requireUser } from '../auth/guard';
import { auditUser } from '../audit';
import { config } from '../config';
import { encryptSecret } from '../lib/crypto';
import { badRequest, conflict, invalidInput, notFound } from '../lib/errors';
import { idParam } from '../lib/params';
import {
  countStacksIn,
  createEnvironment,
  deleteEnvironment,
  ENV_SLUG_RE,
  findEnvironmentById,
  findEnvironmentBySlug,
  listEnvironments,
  updateEnvironment,
  type Environment
} from '../db/repos/environments';
import { dropDriver, getDriver, readSecrets, refreshDriver } from '../environments/registry';
import { backgroundSettingsChanged, forgetHost } from '../dockerclient/statsHistory';
import { installKeyWithPassword, probeSsh, type SshConfig } from '../environments/ssh';
import { LOCAL_ENV_ID, type DriverStatus } from '../environments/types';

const absPath = z
  .string()
  .min(2)
  .max(500)
  .regex(/^\/[^\0\n]*$/, 'must be an absolute path');
const host = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9.:_[\]-]+$/, 'must be a host name or IP address');

const createSchema = z.object({
  slug: z.string().regex(ENV_SLUG_RE, 'lowercase letters, digits, dash, underscore; max 64'),
  name: z.string().trim().min(1).max(100),
  host,
  port: z.number().int().min(1).max(65535).default(22),
  username: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, 'invalid user name'),
  stacksDir: absPath,
  dockerSocket: absPath.default('/var/run/docker.sock'),
  /** Address for links to published ports, if browsers reach the server under another name than `host`. */
  publicHost: host.optional(),
  /** An existing private key (OpenSSH/PEM, without passphrase); a new ed25519 key is generated if omitted. */
  privateKey: z.string().min(1).max(20000).optional()
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  host: host.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
  stacksDir: absPath.optional(),
  dockerSocket: absPath.optional(),
  /** Address for port links; empty string: use `host` again. */
  publicHost: z.union([host, z.literal('')]).optional(),
  /** The host key fingerprint to trust (from /test), `null` to forget it. */
  hostKey: z
    .string()
    .regex(/^[A-Za-z0-9+/]{43}$/, 'a SHA256 fingerprint')
    .nullable()
    .optional(),
  privateKey: z.string().min(1).max(20000).optional(),
  enabled: z.boolean().optional(),
  /** Read the server's container stats in the background, so its usage charts open with history. */
  backgroundStats: z.boolean().optional()
});

/** Connection state without letting one broken host fail the whole list. */
function statusOf(env: Environment): DriverStatus {
  if (!env.enabled) return { state: 'error', error: 'disabled' };
  try {
    return getDriver(env.id).status();
  } catch (err) {
    return { state: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The address browsers use for links to a server's published ports: for SSH servers their own address (or the
 * one set for links), for this server PUBLIC_HOST; null means "the address the UI was opened with".
 */
function linkHostOf(env: Environment): string | null {
  if (env.kind === 'local') return config.publicHost;
  const cfg = env.config as unknown as SshConfig;
  return cfg.publicHost || cfg.host || null;
}

/** A private key's public half in authorized_keys form; refuses keys it cannot use. */
function publicKeyOf(privateKey: string): string {
  const parsed = sshUtils.parseKey(privateKey);
  if (parsed instanceof Error) throw badRequest(`Cannot read the private key: ${parsed.message}`);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key.isPrivateKey()) throw badRequest('This is a public key; paste the private key');
  return `${key.type} ${key.getPublicSSH().toString('base64')} docker-web-ui`;
}

/** What admins see of an environment: never the private key. */
async function adminView(env: Environment) {
  return {
    id: env.id,
    slug: env.slug,
    name: env.name,
    kind: env.kind,
    enabled: env.enabled,
    // The local server is always read in the background (unless STATS_INTERVAL_SECONDS is 0, see the list).
    backgroundStats: env.kind === 'local' || env.background_stats,
    config: env.config,
    status: statusOf(env),
    stacks: await countStacksIn(env.id),
    created_at: env.created_at
  };
}

async function getSsh(id: number): Promise<Environment> {
  const env = await findEnvironmentById(id);
  if (!env) throw notFound('Environment not found');
  if (env.kind !== 'ssh') throw badRequest('Only SSH environments have connection settings');
  return env;
}

export default async function environmentRoutes(app: FastifyInstance): Promise<void> {
  /** The Docker hosts, for the environment switcher. Connection details stay admin-only. */
  app.get('/api/environments', async (req) => {
    requireUser(req);
    const envs = await listEnvironments();
    return {
      environments: envs
        .filter((e) => e.enabled)
        .map((e) => ({
          id: e.id,
          slug: e.slug,
          name: e.name,
          kind: e.kind,
          status: statusOf(e),
          publicHost: linkHostOf(e)
        }))
    };
  });

  app.get('/api/admin/environments', async (req) => {
    requireAdmin(req);
    return {
      environments: await Promise.all((await listEnvironments()).map(adminView)),
      /** 0: nothing is read in the background, whatever a server's setting says. */
      statsIntervalSeconds: config.statsIntervalSeconds
    };
  });

  app.post('/api/admin/environments', async (req) => {
    const admin = requireAdmin(req);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid server', parsed.error);
    const { slug, name, privateKey: pasted, ...conn } = parsed.data;
    if (await findEnvironmentBySlug(slug)) throw conflict(`There is already a server '${slug}'`);
    const privateKey = pasted ?? sshUtils.generateKeyPairSync('ed25519', { comment: 'docker-web-ui' }).private;
    const sshConfig: SshConfig = { ...conn, publicKey: publicKeyOf(privateKey) };
    const env = await createEnvironment({
      slug,
      name,
      kind: 'ssh',
      config: sshConfig as unknown as Record<string, unknown>,
      secretsEnc: encryptSecret(JSON.stringify({ privateKey }), config.appSecret),
      createdBy: admin.id
    });
    await refreshDriver(env);
    await auditUser(req, admin, {
      action: 'environment.create',
      resource: 'environment',
      resourceId: slug,
      detail: { host: conn.host, port: conn.port, username: conn.username, keyGenerated: !pasted }
    });
    return { environment: await adminView(env) };
  });

  /** Connects once: the host key fingerprint to confirm, and whether the Docker socket answers. */
  app.post('/api/admin/environments/:id/test', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const env = await getSsh(id);
    const result = await probeSsh(env.config as unknown as SshConfig, readSecrets(env).privateKey ?? '');
    await auditUser(req, admin, {
      action: 'environment.test',
      resource: 'environment',
      resourceId: env.slug,
      detail: { ok: !result.error, trusted: result.trusted, ...(result.error ? { error: result.error } : {}) }
    });
    return result;
  });

  /**
   * Installs the server's public key with the SSH user's password, once. The password is used for that login
   * only: not stored, not logged, not audited.
   */
  app.post('/api/admin/environments/:id/install-key', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const parsed = z.object({ password: z.string().min(1).max(1024) }).safeParse(req.body);
    if (!parsed.success) throw badRequest('Enter the SSH password');
    const env = await getSsh(id);
    const cfg = env.config as unknown as SshConfig;
    try {
      await installKeyWithPassword(cfg, parsed.data.password);
    } catch (err) {
      await auditUser(req, admin, {
        action: 'environment.install_key.failed',
        resource: 'environment',
        resourceId: env.slug,
        detail: { error: err instanceof Error ? err.message : String(err) }
      });
      throw err;
    }
    // Connect right away with the key instead of waiting for the next retry.
    await refreshDriver(env);
    await auditUser(req, admin, {
      action: 'environment.install_key',
      resource: 'environment',
      resourceId: env.slug,
      detail: { user: cfg.username, host: cfg.host }
    });
    return { ok: true };
  });

  app.put('/api/admin/environments/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid server update', parsed.error);
    const { name, enabled, privateKey, hostKey, backgroundStats, ...conn } = parsed.data;
    const env = await findEnvironmentById(id);
    if (!env) throw notFound('Environment not found');
    if (
      env.kind === 'local' &&
      (Object.keys(conn).length ||
        privateKey ||
        hostKey !== undefined ||
        enabled === false ||
        backgroundStats !== undefined)
    )
      throw badRequest('Only the name of this server can be changed');

    let cfg = env.config as unknown as SshConfig;
    let secretsEnc: string | undefined;
    if (env.kind === 'ssh') {
      const moved = (conn.host && conn.host !== cfg.host) || (conn.port && conn.port !== cfg.port);
      cfg = { ...cfg, ...conn };
      if (cfg.publicHost === '') delete cfg.publicHost;
      // Another host has another key: the old trust does not carry over.
      if (moved) delete cfg.hostKey;
      if (hostKey !== undefined) {
        if (hostKey === null) delete cfg.hostKey;
        else cfg.hostKey = hostKey;
      }
      if (privateKey) {
        cfg.publicKey = publicKeyOf(privateKey);
        secretsEnc = encryptSecret(JSON.stringify({ privateKey }), config.appSecret);
      }
    }
    const updated = await updateEnvironment(id, {
      name,
      enabled,
      backgroundStats,
      ...(env.kind === 'ssh' ? { config: cfg as unknown as Record<string, unknown> } : {}),
      ...(secretsEnc ? { secretsEnc } : {})
    });
    // Only the connection settings need a new connection; the background setting applies without one.
    const reconnect = Object.keys(conn).length || privateKey || hostKey !== undefined || enabled !== undefined;
    if (env.kind === 'ssh' && (reconnect || name !== undefined)) await refreshDriver(updated);
    if (backgroundStats !== undefined || enabled !== undefined) backgroundSettingsChanged();
    await auditUser(req, admin, {
      action: 'environment.update',
      resource: 'environment',
      resourceId: env.slug,
      detail: {
        fields: Object.keys(parsed.data).filter((k) => k !== 'privateKey'),
        ...(privateKey ? { keyReplaced: true } : {}),
        ...(hostKey ? { hostKeyTrusted: hostKey } : {})
      }
    });
    return { environment: await adminView(updated) };
  });

  app.delete('/api/admin/environments/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    if (id === LOCAL_ENV_ID) throw badRequest('This server cannot be removed');
    const env = await findEnvironmentById(id);
    if (!env) throw notFound('Environment not found');
    const stacks = await countStacksIn(id);
    if (stacks) throw badRequest(`'${env.name}' still has ${stacks} stack(s); delete or move them first`);
    await dropDriver(id);
    await deleteEnvironment(id);
    forgetHost(id);
    backgroundSettingsChanged();
    await auditUser(req, admin, { action: 'environment.delete', resource: 'environment', resourceId: env.slug });
    return { ok: true };
  });
}
