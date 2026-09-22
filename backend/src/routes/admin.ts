import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword } from '../lib/crypto';
import { requireAdmin } from '../auth/guard';
import { badRequest, notFound, unprocessable } from '../lib/errors';
import * as usersRepo from '../db/repos/users';
import * as tokensRepo from '../db/repos/tokens';
import { findStackByName } from '../db/repos/stacks';
import { listAudit } from '../audit';
import { audit } from '../audit';

const createUserSchema = z.object({
  email: z.string().email().max(254).transform((v) => v.toLowerCase().trim()),
  name: z.string().min(1).max(100),
  password: z.string().min(12).max(200),
  role: z.enum(['admin', 'global_operator', 'global_auditor', 'stack_member'])
});

const updateUserSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  email: z.string().email().max(254).transform((v) => v.toLowerCase().trim()).optional(),
  role: z.enum(['admin', 'global_operator', 'global_auditor', 'stack_member']).optional(),
  password: z.string().min(12).max(200).optional(),
  isActive: z.boolean().optional()
});

const createTokenSchema = z.object({
  name: z.string().min(1).max(100),
  stackName: z.string().min(1).max(64),
  scopes: z.array(z.enum(tokensRepo.SCOPES as any)).min(1),
  expiresAt: z.string().datetime().nullish()
});

export default async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/admin/users', async (req) => {
    requireAdmin(req);
    const users = await usersRepo.listUsers();
    return { users };
  });

  app.post('/api/admin/users', async (req) => {
    const admin = requireAdmin(req);
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid user input');
    if (await usersRepo.findByEmail(parsed.data.email)) throw badRequest('User with this email already exists');
    const user = await usersRepo.createUser({
      email: parsed.data.email,
      name: parsed.data.name,
      passwordHash: hashPassword(parsed.data.password),
      role: parsed.data.role
    });
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'user.create', resource: 'user', resourceId: user.email, ip: req.ip });
    return { user: usersRepo.toPublic(user) };
  });

  app.put('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    if (id === Number(admin.id)) throw badRequest('Cannot edit your own account here; use profile');
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid user update');
    const current = await usersRepo.findById(id);
    if (!current) throw notFound('User not found');
    const patch: any = {
      name: parsed.data.name,
      email: parsed.data.email,
      role: parsed.data.role,
      isActive: parsed.data.isActive
    };
    if (parsed.data.password) patch.passwordHash = hashPassword(parsed.data.password);
    const updated = await usersRepo.updateUser(id, patch);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'user.update', resource: 'user', resourceId: updated.email, ip: req.ip, detail: { fields: Object.keys(patch) } });
    return { user: usersRepo.toPublic(updated) };
  });

  app.delete('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    if (id === Number(admin.id)) throw badRequest('You cannot delete your own account');
    const current = await usersRepo.findById(id);
    if (!current) throw notFound('User not found');
    await usersRepo.deleteUser(id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'user.delete', resource: 'user', resourceId: current.email, ip: req.ip });
    return { ok: true };
  });

  // ---- API tokens ----
  app.get('/api/admin/tokens', async (req) => {
    requireAdmin(req);
    return { tokens: await tokensRepo.listTokens() };
  });

  app.post('/api/admin/tokens', async (req) => {
    const admin = requireAdmin(req);
    const parsed = createTokenSchema.safeParse(req.body);
    if (!parsed.success) throw unprocessable('Invalid token input');
    const stack = await findStackByName(parsed.data.stackName);
    if (!stack) throw notFound('Stack not found');
    const { plain, hash } = tokensRepo.newTokenPair();
    const expiresAt = parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null;
    await tokensRepo.createToken({
      name: parsed.data.name,
      tokenHash: hash,
      createdBy: admin.id,
      stackId: stack.id,
      scopes: parsed.data.scopes,
      expiresAt
    });
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'token.create', resource: 'token', resourceId: parsed.data.name, ip: req.ip, detail: { stack: parsed.data.stackName, scopes: parsed.data.scopes } });
    return { token: plain, name: parsed.data.name, scopes: parsed.data.scopes, stack: stack.name, expiresAt };
  });

  app.post('/api/admin/tokens/:id/revoke', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    await tokensRepo.revokeToken(id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'token.revoke', resource: 'token', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.delete('/api/admin/tokens/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as any).id);
    await tokensRepo.deleteToken(id);
    await audit({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, action: 'token.delete', resource: 'token', resourceId: String(id), ip: req.ip });
    return { ok: true };
  });

  app.get('/api/admin/audit', async (req) => {
    requireAdmin(req);
    const limit = Math.min(Math.max(Number((req.query as any).limit) || 200, 10), 1000);
    return { entries: await listAudit(limit) };
  });
}