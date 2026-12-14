import type { FastifyInstance } from 'fastify';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { config } from '../config';
import * as registriesRepo from '../db/repos/registries';
import { listStacks } from '../db/repos/stacks';
import { requireAdmin } from '../auth/guard';
import { errorMessage, invalidInput, unprocessable } from '../lib/errors';
import { auditUser } from '../audit';
import * as manager from '../compose/manager';
import { parseImageRef } from '../safecompose/policy';
import { hostOfImage } from '../dockerclient/client';
import { idParam } from '../lib/params';

/** Without username and token the registry needs no login: its images are just allowed. */
const createSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    serverUrl: z.string().trim().min(1).max(300),
    username: z.string().trim().max(200).default(''),
    token: z.string().max(2000).default('')
  })
  .refine((r) => !r.username === !r.token, {
    message: 'Enter both a username and a token, or neither if the registry needs no login',
    path: ['token']
  });

const updateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  username: z.string().min(1).max(200).optional(),
  token: z.string().min(1).max(2000).optional(),
  enabled: z.boolean().optional()
});

export default async function registryRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/registries', async (req) => {
    requireAdmin(req);
    const regs = await registriesRepo.listRegistries();
    return {
      registries: regs.map((r) => ({
        id: r.id,
        name: r.name,
        server_url: r.server_url,
        username: r.username,
        enabled: r.enabled,
        has_token: !!r.token_enc,
        created_at: r.created_at,
        last_verified_at: r.last_verified_at
      }))
    };
  });

  app.post('/api/registries', async (req) => {
    const admin = requireAdmin(req);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid registry input', parsed.error);
    const { name, username, token } = parsed.data;
    const r = await registriesRepo.createRegistry({
      name,
      serverUrl: token ? parsed.data.serverUrl : registryHost(parsed.data.serverUrl),
      username: username || null,
      tokenEnc: token ? encryptSecret(token, config.appSecret) : null,
      createdBy: admin.id
    });
    await manager.syncDockerConfig();
    await auditUser(req, admin, { action: 'registry.create', resource: 'registry', resourceId: r.server_url });
    return { ok: true, id: r.id };
  });

  app.put('/api/registries/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid registry update', parsed.error);
    const { token, ...fields } = parsed.data;
    await registriesRepo.updateRegistry(id, {
      ...fields,
      ...(token ? { tokenEnc: encryptSecret(token, config.appSecret) } : {})
    });
    await manager.syncDockerConfig();
    await auditUser(req, admin, { action: 'registry.update', resource: 'registry', resourceId: String(id) });
    return { ok: true };
  });

  app.delete('/api/registries/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    await registriesRepo.deleteRegistry(id);
    await manager.syncDockerConfig();
    await auditUser(req, admin, { action: 'registry.delete', resource: 'registry', resourceId: String(id) });
    return { ok: true };
  });

  app.post('/api/registries/:id/test', async (req) => {
    const admin = requireAdmin(req);
    const r = await registriesRepo.getRegistry(idParam.parse(req.params).id);
    if (!r.token_enc) {
      const error = await unreachable(manager.normalizeServer(r.server_url));
      if (error) throw unprocessable(`No registry answers at ${r.server_url}: ${error}`);
      await registriesRepo.markVerified(r.id);
      await auditUser(req, admin, { action: 'registry.test.ok', resource: 'registry', resourceId: r.server_url });
      return { ok: true };
    }
    let token = '';
    try {
      token = r.token_enc ? decryptSecret(r.token_enc, config.appSecret) : '';
    } catch {
      // undecryptable token (e.g. APP_SECRET changed): treat as missing
    }
    if (!r.username || !token) throw unprocessable('Registry has no credentials to test');
    const result = await dockerLogin(r.server_url, r.username, token);
    if (!result.ok) {
      await auditUser(req, admin, {
        action: 'registry.test.failed',
        resource: 'registry',
        resourceId: r.server_url,
        detail: { error: result.error }
      });
      throw unprocessable(`Registry login failed: ${result.error}`);
    }
    await registriesRepo.markVerified(r.id);
    await manager.syncDockerConfig();
    await auditUser(req, admin, { action: 'registry.test.ok', resource: 'registry', resourceId: r.server_url });
    return { ok: true };
  });

  app.get('/api/registries/:id/usage', async (req) => {
    requireAdmin(req);
    const r = await registriesRepo.getRegistry(idParam.parse(req.params).id);
    const host = manager.normalizeServer(r.server_url);
    const stacks = await listStacks();
    const usage: Array<{ stack: string; images: string[] }> = [];
    for (const s of stacks) {
      if (!s.compose_yaml) continue;
      try {
        const doc = manager.parseManifestSafe(s.compose_yaml);
        const services = (doc?.services ?? {}) as Record<string, { image?: unknown } | null>;
        const images = Object.values(services)
          .map((svc) => svc?.image)
          .filter((i): i is string => typeof i === 'string');
        const matches = images.filter((img) => {
          const { registry } = parseImageRef(img);
          return hostOfImage(img) === host || registry === host;
        });
        if (matches.length) usage.push({ stack: s.name, images: [...new Set(matches)] });
      } catch {
        // skip stacks whose manifest cannot be parsed
      }
    }
    return { usage };
  });
}

/** The bare host, which is what images are matched against, also if a URL or a whole image was pasted. */
function registryHost(input: string): string {
  const host = manager.normalizeServer(input).split('/')[0];
  // Docker takes a first part without a dot or port for a user name on Docker Hub.
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(host) || !/[.:]|^localhost$/.test(host))
    throw unprocessable(`'${host}' is not a registry address like registry.example.com`);
  return host;
}

/** Why no registry answers on a host; null if one does. It may ask for a token: those are handed out to anyone. */
async function unreachable(host: string): Promise<string | null> {
  try {
    const res = await fetch(`https://${host}/v2/`, { signal: AbortSignal.timeout(10_000) });
    return res.ok || res.status === 401 ? null : `HTTP ${res.status}`;
  } catch (err) {
    const { cause } = err as { cause?: unknown };
    return errorMessage(cause ?? err);
  }
}

function dockerLogin(serverUrl: string, username: string, token: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn('docker', ['login', serverUrl, '-u', username, '--password-stdin'], {
      env: { ...process.env, DOCKER_CONFIG: manager.dockerConfigDir },
      stdio: ['pipe', 'ignore', 'pipe']
    });
    let err = '';
    child.stderr?.on('data', (b: Buffer) => (err += b.toString()));
    child.stdin.write(token);
    child.stdin.end();
    child.on('close', (code) => {
      const ok = code === 0;
      resolve(ok ? { ok } : { ok, error: err.trim().slice(0, 400) });
    });
    child.on('error', (e) => resolve({ ok: false, error: String(e.message) }));
  });
}
