import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guard';
import { unprocessable, notFound } from '../lib/errors';
import { encryptSecret } from '../lib/crypto';
import { config } from '../config';
import * as inboundRepo from '../db/repos/webhooks';
import * as outboundRepo from '../db/repos/outbound';
import { findStackByName } from '../db/repos/stacks';
import { audit } from '../audit';
import { notify, testWebhook } from '../notifications/dispatch';

function sanitizeInboundConfig(kind: string, input: Record<string, any>): Record<string, any> {
  const cfg: Record<string, any> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'token' && kind === 'dockerhub' && typeof v === 'string' && v.length) {
      cfg[k] = encryptSecret(v, config.appSecret);
    } else if (k === 'env' && v && typeof v === 'object') {
      cfg[k] = v;
    } else {
      cfg[k] = v;
    }
  }
  return cfg;
}

const inboundCreateSchema = z.object({
  kind: z.enum(['github', 'dockerhub', 'generic']),
  name: z.string().min(1).max(100),
  stackName: z.string().min(1).max(64),
  secret: z.string().min(16).max(256).optional(),
  config: z.record(z.any()).optional()
});

const inboundUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  secret: z.string().min(16).max(256).optional(),
  config: z.record(z.any()).optional()
});

const outboundCreateSchema = z.object({
  name: z.string().min(1).max(100),
  targetType: z.enum(['discord', 'slack', 'telegram', 'ntfy', 'generic']),
  url: z.string().url().min(1).max(2000),
  signingSecret: z.string().min(16).max(256).optional(),
  events: z.array(z.string()).min(1),
  template: z.object({ message: z.string().max(2000) }).optional(),
  headers: z.record(z.string()).optional(),
  retry: z.number().int().min(0).max(10).optional(),
  timeoutMs: z.number().int().min(1000).max(120000).optional()
});

const outboundUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  url: z.string().url().min(1).max(2000).optional(),
  signingSecret: z.string().min(16).max(256).optional(),
  events: z.array(z.string()).min(1).optional(),
  template: z.object({ message: z.string().max(2000) }).optional(),
  headers: z.record(z.string()).optional(),
  retry: z.number().int().min(0).max(10).optional(),
  timeoutMs: z.number().int().min(1000).max(120000).optional(),
  enabled: z.boolean().optional()
});

export default async function webhookRoutes(app: FastifyInstance): Promise<void> {
  // ---- inbound ----
  app.get('/api/webhooks/inbound', async (req) => {
    requireAdmin(req);
    const hooks = await inboundRepo.listInbound();
    return {
      hooks: hooks.map((h) => ({
        id: h.id,
        kind: h.kind,
        name: h.name,
        stack_name: h.stack_name ?? '',
        enabled: h.enabled,
        config: h.config,
        has_secret: !!h.secret_hash,
        last_triggered_at: h.last_triggered_at,
        created_at: h.created_at
      }))
    };
  });

  app.post('/api/webhooks/inbound', async (req) => {
    const admin = requireAdmin(req);
    const parsed = inboundCreateSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid inbound webhook');
    const stack = await findStackByName(parsed.data.stackName);
    if (!stack) throw notFound('Stack not found');
    let secretHash: string | null = null;
    if (parsed.data.secret) secretHash = encryptSecret(parsed.data.secret, config.appSecret);
    const cfg = sanitizeInboundConfig(parsed.data.kind, parsed.data.config ?? {});
    const hook = await inboundRepo.createInbound({
      kind: parsed.data.kind,
      name: parsed.data.name,
      stackId: stack.id,
      secretHash,
      config: cfg,
      createdBy: admin.id
    });
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.inbound.create', resource: parsed.data.kind, resourceId: String(hook.id), ip: req.ip });
    return { ok: true, id: hook.id };
  });

  app.put('/api/webhooks/inbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    const parsed = inboundUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid inbound webhook update');
    const existing = await inboundRepo.getInbound(id);
    const patch: any = { name: parsed.data.name, enabled: parsed.data.enabled };
    if (parsed.data.config !== undefined) patch.config = sanitizeInboundConfig(existing.kind, parsed.data.config);
    if (parsed.data.secret) patch.secretHash = encryptSecret(parsed.data.secret, config.appSecret);
    await inboundRepo.updateInbound(id, patch);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.inbound.update', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.delete('/api/webhooks/inbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    await inboundRepo.deleteInbound(id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.inbound.delete', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  // ---- outbound ----
  app.get('/api/webhooks/outbound', async (req) => {
    requireAdmin(req);
    return { hooks: await outboundRepo.listOutbound() };
  });

  app.post('/api/webhooks/outbound', async (req) => {
    const admin = requireAdmin(req);
    const parsed = outboundCreateSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid outbound webhook');
    const hook = await outboundRepo.createOutbound({
      name: parsed.data.name,
      targetType: parsed.data.targetType,
      url: parsed.data.url,
      signingSecretHash: parsed.data.signingSecret ? encryptSecret(parsed.data.signingSecret, config.appSecret) : null,
      events: parsed.data.events,
      template: parsed.data.template,
      headers: parsed.data.headers ?? {},
      retry: parsed.data.retry ?? 3,
      timeoutMs: parsed.data.timeoutMs ?? 10000,
      createdBy: admin.id
    });
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.outbound.create', resourceId: String(hook.id), ip: req.ip });
    return { ok: true, id: hook.id };
  });

  app.put('/api/webhooks/outbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    const parsed = outboundUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid outbound webhook update');
    const patch: any = {
      name: parsed.data.name,
      url: parsed.data.url,
      events: parsed.data.events,
      template: parsed.data.template,
      headers: parsed.data.headers,
      retry_count: parsed.data.retry,
      timeout_ms: parsed.data.timeoutMs,
      enabled: parsed.data.enabled
    };
    if (parsed.data.signingSecret) patch.signing_secret_hash = encryptSecret(parsed.data.signingSecret, config.appSecret);
    await outboundRepo.updateOutbound(id, patch);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.outbound.update', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.delete('/api/webhooks/outbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    await outboundRepo.deleteOutbound(id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.outbound.delete', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.post('/api/webhooks/outbound/:id/test', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    const res = await testWebhook(id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'webhook.outbound.test', resourceId: String(id), ip: req.ip, detail: res });
    return res;
  });

  app.get('/api/webhooks/deliveries', async (req) => {
    requireAdmin(req);
    const limit = Math.min(Math.max(Number((req.query as any).limit) || 100, 10), 500);
    return { deliveries: await outboundRepo.listDeliveries(limit) };
  });

  app.post('/api/webhooks/notify-test', async (req) => {
    requireAdmin(req);
    await notify('test', {});
    return { ok: true };
  });
}