import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guard';
import { invalidInput, notFound, unprocessable } from '../lib/errors';
import { encryptSecret, randomToken } from '../lib/crypto';
import { config } from '../config';
import * as inboundRepo from '../db/repos/webhooks';
import type { InboundConfig, InboundKind } from '../db/repos/webhooks';
import type { OutboundWebhook } from '../db/repos/outbound';
import { idParam, parseLimit } from '../lib/params';
import * as outboundRepo from '../db/repos/outbound';
import { findStack } from '../db/repos/stacks';
import { getEnvironmentBySlug } from '../db/repos/environments';
import { auditUser } from '../audit';
import { notify, testWebhook } from '../notifications/dispatch';

/** Encrypts the Docker Hub shared token before the config is stored; everything else is kept as-is. */
function sanitizeInboundConfig(kind: InboundKind, input: InboundConfig): InboundConfig {
  if (kind === 'dockerhub' && typeof input.token === 'string' && input.token.length) {
    return { ...input, token: encryptSecret(input.token, config.appSecret) };
  }
  return { ...input };
}

const inboundCreateSchema = z.object({
  kind: z.enum(['github', 'dockerhub', 'generic']),
  name: z.string().min(1).max(100),
  stackName: z.string().min(1).max(64),
  /** Environment slug of the stack; the local host if omitted. */
  environment: z.string().min(1).max(64).optional(),
  secret: z.string().min(16).max(256).optional(),
  config: z.record(z.unknown()).optional()
});

const inboundUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  secret: z.string().min(16).max(256).optional(),
  config: z.record(z.unknown()).optional()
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
        environment: h.environment ?? 'local',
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
    if (!parsed.success) throw invalidInput('Invalid inbound webhook', parsed.error);
    const env = await getEnvironmentBySlug(parsed.data.environment ?? 'local');
    const stack = await findStack(env.id, parsed.data.stackName);
    if (!stack) throw notFound('Stack not found');
    // Every hook needs something to authenticate requests with: GitHub and generic hooks a secret, Docker Hub
    // hooks a token (sent as ?token=). If none is given one is generated and returned once, below.
    const kind = parsed.data.kind;
    const generated: { secret?: string; token?: string } = {};
    let secret = parsed.data.secret;
    const rawConfig: InboundConfig = { ...(parsed.data.config ?? {}) };
    if (kind === 'dockerhub') {
      if (typeof rawConfig.token !== 'string' || rawConfig.token.length < 16) {
        if (rawConfig.token) throw unprocessable('The Docker Hub token must be at least 16 characters');
        rawConfig.token = generated.token = randomToken(24);
      }
    } else if (!secret) {
      secret = generated.secret = randomToken(24);
    }
    const secretHash = secret ? encryptSecret(secret, config.appSecret) : null;
    const cfg = sanitizeInboundConfig(kind, rawConfig);
    const hook = await inboundRepo.createInbound({
      kind: parsed.data.kind,
      name: parsed.data.name,
      stackId: stack.id,
      secretHash,
      config: cfg,
      createdBy: admin.id
    });
    await auditUser(req, admin, {
      action: 'webhook.inbound.create',
      resource: parsed.data.kind,
      resourceId: String(hook.id)
    });
    // Generated secrets are shown once; afterwards only that one exists is visible.
    return { ok: true, id: hook.id, ...generated };
  });

  app.put('/api/webhooks/inbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const parsed = inboundUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid inbound webhook update', parsed.error);
    const existing = await inboundRepo.getInbound(id);
    const { name, enabled, config: cfg, secret } = parsed.data;
    await inboundRepo.updateInbound(id, {
      name,
      enabled,
      ...(cfg !== undefined ? { config: sanitizeInboundConfig(existing.kind, cfg) } : {}),
      ...(secret ? { secretHash: encryptSecret(secret, config.appSecret) } : {})
    });
    await auditUser(req, admin, { action: 'webhook.inbound.update', resourceId: String(id) });
    return { ok: true };
  });

  app.delete('/api/webhooks/inbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    await inboundRepo.deleteInbound(id);
    await auditUser(req, admin, { action: 'webhook.inbound.delete', resourceId: String(id) });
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
    if (!parsed.success) throw invalidInput('Invalid outbound webhook', parsed.error);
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
    await auditUser(req, admin, { action: 'webhook.outbound.create', resourceId: String(hook.id) });
    return { ok: true, id: hook.id };
  });

  app.put('/api/webhooks/outbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const parsed = outboundUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid outbound webhook update', parsed.error);
    const patch: Partial<OutboundWebhook> = {
      name: parsed.data.name,
      url: parsed.data.url,
      events: parsed.data.events,
      template: parsed.data.template,
      headers: parsed.data.headers,
      retry_count: parsed.data.retry,
      timeout_ms: parsed.data.timeoutMs,
      enabled: parsed.data.enabled
    };
    if (parsed.data.signingSecret)
      patch.signing_secret_hash = encryptSecret(parsed.data.signingSecret, config.appSecret);
    await outboundRepo.updateOutbound(id, patch);
    await auditUser(req, admin, { action: 'webhook.outbound.update', resourceId: String(id) });
    return { ok: true };
  });

  app.delete('/api/webhooks/outbound/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    await outboundRepo.deleteOutbound(id);
    await auditUser(req, admin, { action: 'webhook.outbound.delete', resourceId: String(id) });
    return { ok: true };
  });

  app.post('/api/webhooks/outbound/:id/test', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    const res = await testWebhook(id);
    await auditUser(req, admin, { action: 'webhook.outbound.test', resourceId: String(id), detail: res });
    return res;
  });

  app.get('/api/webhooks/deliveries', async (req) => {
    requireAdmin(req);
    return { deliveries: await outboundRepo.listDeliveries(parseLimit(req.query, 100, 500)) };
  });

  app.post('/api/webhooks/notify-test', async (req) => {
    requireAdmin(req);
    await notify('test', {});
    return { ok: true };
  });
}
