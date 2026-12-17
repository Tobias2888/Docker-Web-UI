/** Storage locations that backups are copied to (admins only). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditUser } from '../audit';
import { requireAdmin } from '../auth/guard';
import { fetchAppBackup, listRemoteAppBackups } from '../backups/app';
import { kick, openTarget } from '../backups/offsite';
import { HostKeyError, testTarget, type TargetConfig, type TargetSecrets } from '../backups/remote';
import {
  finishSignIn,
  isOauth,
  parseSection,
  protonSection,
  PROVIDERS,
  startSignIn,
  takeSignIn,
  type Section
} from '../backups/remote/rclone';
import { config } from '../config';
import * as repo from '../db/repos/backupTargets';
import { encryptSecret } from '../lib/crypto';
import { AppError, conflict, errorMessage, invalidInput, unprocessable } from '../lib/errors';

const idParam = z.object({ id: z.coerce.number().int().positive() });
const text = (max: number) => z.string().trim().max(max).optional();
const secret = z.string().max(20_000).nullable().optional();

const schema = z
  .object({
    name: z.string().trim().min(1).max(100),
    kind: z.enum(['sftp', 'webdav', 's3', 'ftp', 'rclone']),
    enabled: z.boolean().default(true),
    config: z.object({
      host: text(255),
      port: z.number().int().min(1).max(65535).optional(),
      username: text(255),
      url: text(2000),
      region: text(100),
      bucket: text(255),
      folder: text(1000),
      hostKey: text(200),
      tls: z.boolean().optional(),
      insecureTls: z.boolean().optional(),
      provider: z.enum(PROVIDERS).optional(),
      clientId: text(500)
    }),
    /** Left out: as saved; null or empty: none. */
    secrets: z
      .object({
        password: secret,
        privateKey: secret,
        passphrase: secret,
        encryption: secret,
        clientSecret: secret,
        /** rclone, other: the settings of a remote as in rclone.conf. */
        rcloneConfig: secret,
        /** Proton Drive: a two-factor code, used once. */
        code: z.string().trim().max(20).optional()
      })
      .default({}),
    /** A finished sign-in through the provider's page (rclone). */
    signIn: z.string().max(100).optional()
  })
  .superRefine((t, ctx) => {
    const c = t.config;
    const need = (key: keyof TargetConfig, label: string) => {
      if (!c[key]) ctx.addIssue({ code: 'custom', path: [label], message: 'is missing' });
    };
    if (t.kind === 'sftp' || t.kind === 'ftp') {
      need('host', 'host');
      need('username', 'user name');
    }
    if (t.kind === 'webdav') need('url', 'address');
    if (t.kind === 's3') {
      need('bucket', 'bucket');
      need('username', 'access key');
    }
    if (t.kind === 'rclone') {
      need('provider', 'type');
      if (c.provider === 'protondrive') need('username', 'email');
    }
    if (c.url && !/^https?:\/\/[^/@]+(\/|$)/.test(c.url))
      ctx.addIssue({ code: 'custom', path: ['address'], message: 'must start with https:// or http://' });
    if (c.folder?.split('/').includes('..'))
      ctx.addIssue({ code: 'custom', path: ['folder'], message: 'must not contain ".."' });
  });

/** The fields that mean something for a kind: switching it leaves nothing of the old one behind. */
const FIELDS: Record<repo.BackupTarget['kind'], (keyof TargetConfig)[]> = {
  sftp: ['host', 'port', 'username', 'folder', 'hostKey'],
  ftp: ['host', 'port', 'username', 'folder', 'tls', 'insecureTls'],
  webdav: ['url', 'username', 'folder', 'insecureTls'],
  s3: ['url', 'region', 'bucket', 'username', 'folder', 'insecureTls'],
  rclone: ['provider', 'username', 'clientId', 'folder']
};
const SECRET_FIELDS = ['password', 'privateKey', 'passphrase', 'encryption', 'rclone', 'clientSecret'] as const;

function publicTarget(t: repo.BackupTarget, counts?: { done: number; waiting: number; failed: number }) {
  let saved: TargetSecrets = {};
  let error = t.last_error;
  try {
    saved = openTarget(t).secrets;
  } catch (err) {
    error = errorMessage(err);
  }
  return {
    id: t.id,
    name: t.name,
    kind: t.kind,
    enabled: t.enabled,
    config: t.config,
    /** Which secrets are saved; never what they are. */
    saved: SECRET_FIELDS.filter((f) => saved[f]),
    lastOkAt: t.last_ok_at,
    lastError: error,
    copies: { done: counts?.done ?? 0, waiting: counts?.waiting ?? 0, failed: counts?.failed ?? 0 }
  };
}

/** The remote rclone gets: from a new sign-in or pasted settings, or as saved. */
async function rcloneSection(
  t: z.infer<typeof schema>,
  cfg: TargetConfig,
  saved: TargetSecrets,
  existing: repo.BackupTarget | null
): Promise<Section> {
  const provider = cfg.provider!;
  const same = existing?.kind === 'rclone' && existing.config.provider === provider;
  const kept = same && saved.rclone ? (JSON.parse(saved.rclone) as Section) : null;
  try {
    if (provider === 'other') {
      if (t.secrets.rcloneConfig) return parseSection(t.secrets.rcloneConfig);
      if (kept) return kept;
      throw new Error('paste the settings of the rclone remote');
    }
    if (provider === 'protondrive')
      return await protonSection(kept, {
        username: cfg.username!,
        password: t.secrets.password ?? undefined,
        code: t.secrets.code
      });
    if (t.signIn) return { ...takeSignIn(t.signIn, provider), ...(provider === 'drive' ? { scope: 'drive' } : {}) };
    // A sign-in holds only for the app registration it was made with.
    if (kept && (existing?.config.clientId ?? '') === (cfg.clientId ?? '')) return kept;
    throw new Error('sign in first');
  } catch (err) {
    throw unprocessable(errorMessage(err));
  }
}

/** What was sent, completed with the secrets that are saved already. */
async function readTarget(body: unknown, existing: repo.BackupTarget | null): Promise<repo.TargetInput> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidInput('Invalid storage location', parsed.error);
  const t = parsed.data;
  const cfg = Object.fromEntries(
    FIELDS[t.kind].filter((f) => t.config[f] !== undefined && t.config[f] !== '').map((f) => [f, t.config[f]])
  ) as TargetConfig;
  let saved: TargetSecrets = {};
  if (existing) {
    try {
      saved = openTarget(existing).secrets;
    } catch {
      // not readable any more: has to be entered again
    }
    // A saved password goes only where it was meant for, not to whatever host is entered later.
    const place = (c: TargetConfig) => [c.host, c.port, c.url, c.region].join('|');
    if (existing.kind !== t.kind || place(existing.config) !== place(cfg)) {
      const missing = (['password', 'privateKey'] as const).filter((f) => saved[f] && t.secrets[f] === undefined);
      if (missing.length) throw unprocessable('Enter the password or key again: the address has changed');
    }
  }
  const secrets: TargetSecrets = {};
  const uses: Record<repo.BackupTarget['kind'], Exclude<(typeof SECRET_FIELDS)[number], 'rclone'>[]> = {
    sftp: ['password', 'privateKey', 'passphrase'],
    ftp: ['password'],
    webdav: ['password'],
    s3: ['password'],
    rclone: isOauth(cfg.provider) ? ['clientSecret'] : []
  };
  for (const f of [...uses[t.kind], 'encryption'] as const) {
    const value = t.secrets[f] === undefined ? saved[f] : t.secrets[f];
    if (value) secrets[f] = value;
  }
  if (t.kind === 'rclone') secrets.rclone = JSON.stringify(await rcloneSection(t, cfg, saved, existing));
  return {
    name: t.name,
    kind: t.kind,
    enabled: t.enabled,
    config: cfg,
    secrets_enc: Object.keys(secrets).length ? encryptSecret(JSON.stringify(secrets), config.appSecret) : null
  };
}

/** Tests it; what changes in its secrets meanwhile (e.g. a Proton session) is kept in `t`. */
async function assertWorks(t: repo.TargetInput): Promise<void> {
  try {
    const target = openTarget(t);
    // A saved location saves it right away, too.
    const save = target.onChange;
    target.onChange = async (changed) => {
      t.secrets_enc = encryptSecret(JSON.stringify(changed), config.appSecret);
      await save?.(changed);
    };
    await testTarget(target);
  } catch (err) {
    if (err instanceof HostKeyError) throw new HostKeyNeeded(err);
    throw unprocessable(`The test failed: ${errorMessage(err)}`);
  }
}

/** The UI shows the fingerprint and sends it back once the admin has confirmed it. */
class HostKeyNeeded extends AppError {
  constructor(private readonly key: HostKeyError) {
    super(409, key.changed ? 'HOST_KEY_CHANGED' : 'HOST_KEY_UNKNOWN', key.message);
  }
  override toBody() {
    return { error: { code: this.code, message: this.message, fingerprint: this.key.fingerprint } };
  }
}

async function assertNameFree(name: string, id?: number): Promise<void> {
  if ((await repo.listTargets()).some((t) => t.name === name && t.id !== id))
    throw conflict('There is already a storage location with this name');
}

export default async function backupTargetRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/backup-targets', async (req) => {
    requireAdmin(req);
    const [targets, counts] = await Promise.all([repo.listTargets(), repo.copyCounts()]);
    return {
      targets: targets.map((t) =>
        publicTarget(
          t,
          counts.find((c) => c.target_id === t.id)
        )
      )
    };
  });

  // Saved only if a file could be written, read and deleted there (or it is switched off anyway).
  app.post('/api/backup-targets', async (req) => {
    const admin = requireAdmin(req);
    const input = await readTarget(req.body, null);
    await assertNameFree(input.name);
    if (input.enabled) await assertWorks(input);
    const t = await repo.createTarget(input, admin.id);
    await auditUser(req, admin, {
      action: 'backup_target.create',
      resource: 'backup_target',
      resourceId: t.name,
      detail: { kind: t.kind, config: t.config }
    });
    return publicTarget(t);
  });

  app.put('/api/backup-targets/:id', async (req) => {
    const admin = requireAdmin(req);
    const existing = await repo.getTarget(idParam.parse(req.params).id);
    const input = await readTarget(req.body, existing);
    await assertNameFree(input.name, existing.id);
    if (input.enabled) await assertWorks(input);
    await repo.updateTarget(existing.id, input);
    if (input.enabled) {
      await repo.setTargetResult(existing.id, null);
      await repo.retryCopies(existing.id);
      kick();
    }
    await auditUser(req, admin, {
      action: 'backup_target.update',
      resource: 'backup_target',
      resourceId: input.name,
      detail: { kind: input.kind, enabled: input.enabled, config: input.config }
    });
    return publicTarget(await repo.getTarget(existing.id));
  });

  // Signing in to a cloud drive: the provider's page, and the address the browser ends on once access is allowed.
  app.post('/api/backup-targets/sign-in', async (req) => {
    requireAdmin(req);
    const { provider, clientId, clientSecret } = z
      .object({
        provider: z.enum(PROVIDERS),
        clientId: text(500),
        clientSecret: z.string().max(500).optional()
      })
      .parse(req.body);
    const own: Section = {};
    if (clientId) own.client_id = clientId;
    if (clientSecret) own.client_secret = clientSecret;
    try {
      return await startSignIn(provider, own);
    } catch (err) {
      throw unprocessable(errorMessage(err));
    }
  });

  app.post('/api/backup-targets/sign-in/:id', async (req) => {
    requireAdmin(req);
    const { id } = z.object({ id: z.string().max(100) }).parse(req.params);
    const { address } = z.object({ address: z.string().max(10_000) }).parse(req.body);
    try {
      await finishSignIn(id, address);
    } catch (err) {
      throw unprocessable(errorMessage(err));
    }
    return { ok: true };
  });

  /** Tests it as saved, and tries the copies again that failed. */
  app.post('/api/backup-targets/:id/test', async (req) => {
    requireAdmin(req);
    const t = await repo.getTarget(idParam.parse(req.params).id);
    try {
      await assertWorks(t);
    } catch (err) {
      await repo.setTargetResult(t.id, errorMessage(err));
      throw err;
    }
    await repo.setTargetResult(t.id, null);
    const retried = t.enabled ? await repo.retryCopies(t.id) : 0;
    kick();
    return { ok: true, retried };
  });

  app.delete('/api/backup-targets/:id', async (req) => {
    const admin = requireAdmin(req);
    const t = await repo.getTarget(idParam.parse(req.params).id);
    await repo.deleteTarget(t.id);
    await auditUser(req, admin, { action: 'backup_target.delete', resource: 'backup_target', resourceId: t.name });
    return { ok: true };
  });

  /** Backups of Docker Web UI itself that are there, for a new installation to start from. */
  app.get('/api/backup-targets/:id/app-backups', async (req) => {
    requireAdmin(req);
    try {
      return { backups: await listRemoteAppBackups(idParam.parse(req.params).id) };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw unprocessable(errorMessage(err));
    }
  });

  app.post('/api/backup-targets/:id/app-backups/:name/fetch', async (req) => {
    const admin = requireAdmin(req);
    const { id, name } = idParam.extend({ name: z.string().max(100) }).parse(req.params);
    try {
      await fetchAppBackup(id, name);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw unprocessable(`It could not be downloaded: ${errorMessage(err)}`);
    }
    await auditUser(req, admin, { action: 'system.backup.fetch', resource: 'system', resourceId: name });
    return { ok: true };
  });
}
