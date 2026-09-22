import type { FastifyInstance } from 'fastify';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { encryptSecret } from '../lib/crypto';
import { config } from '../config';
import * as registriesRepo from '../db/repos/registries';
import { listStacks } from '../db/repos/stacks';
import { requireAdmin } from '../auth/guard';
import { notFound, unprocessable } from '../lib/errors';
import { audit } from '../audit';
import * as manager from '../compose/manager';
import { parseImageRef } from '../safecompose/policy';
import { hostOfImage } from '../dockerclient/client';

const createSchema = z.object({
  name: z.string().min(1).max(100),
  serverUrl: z.string().min(1).max(300),
  username: z.string().min(1).max(200),
  token: z.string().min(1).max(2000)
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
    if (!parsed.success) throw unprocessable('Invalid registry input');
    const tokenEnc = encryptSecret(parsed.data.token, config.appSecret);
    const r = await registriesRepo.createRegistry({
      name: parsed.data.name,
      serverUrl: parsed.data.serverUrl,
      username: parsed.data.username,
      tokenEnc,
      createdBy: admin.id
    });
    await manager.syncDockerConfig();
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'registry.create', resource: 'registry', resourceId: r.server_url, ip: req.ip });
    return { ok: true, id: r.id };
  });

  app.put('/api/registries/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid registry update');
    const patch: any = { name: parsed.data.name, username: parsed.data.username, enabled: parsed.data.enabled };
    if (parsed.data.token) patch.tokenEnc = encryptSecret(parsed.data.token, config.appSecret);
    await registriesRepo.updateRegistry(id, patch);
    await manager.syncDockerConfig();
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'registry.update', resource: 'registry', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.delete('/api/registries/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    await registriesRepo.deleteRegistry(id);
    await manager.syncDockerConfig();
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'registry.delete', resource: 'registry', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.post('/api/registries/:id/test', async (req) => {
    const admin = requireAdmin(req);
    const r = await registriesRepo.getRegistry(Number((req.params as any).id));
    let token = '';
    try {
      token = r.token_enc ? decryptToken(r.token_enc) : '';
    } catch {}
    if (!r.username || !token) throw unprocessable('Registry has no credentials to test');
    const result = await dockerLogin(r.server_url, r.username, token);
    if (!result.ok) {
      await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'registry.test.failed', resource: 'registry', resourceId: r.server_url, ip: req.ip, detail: { error: result.error } });
      throw unprocessable(`Registry login failed: ${result.error}`);
    }
    await registriesRepo.markVerified(r.id);
    await manager.syncDockerConfig();
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'registry.test.ok', resource: 'registry', resourceId: r.server_url, ip: req.ip });
    return { ok: true };
  });

  app.get('/api/registries/:id/usage', async (req) => {
    requireAdmin(req);
    const r = await registriesRepo.getRegistry(Number((req.params as any).id));
    const host = manager.normalizeServer(r.server_url);
    const stacks = await listStacks();
    const usage: any[] = [];
    for (const s of stacks) {
      if (!s.compose_yaml) continue;
      try {
        const doc = manager.parseManifestSafe(s.compose_yaml);
        const services = doc?.services ?? {};
        const images = Object.values(services)
          .map((svc: any) => svc?.image)
          .filter((i): i is string => typeof i === 'string');
        const matches = images.filter((img) => {
          const { registry } = parseImageRef(img);
          return hostOfImage(img) === host || registry === host;
        });
        if (matches.length) usage.push({ stack: s.name, images: [...new Set(matches)] });
      } catch {}
    }
    return { usage };
  });
}

function decryptToken(enc: string): string {
  const { decryptSecret } = require('../lib/crypto') as typeof import('../lib/crypto');
  return decryptSecret(enc, config.appSecret);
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