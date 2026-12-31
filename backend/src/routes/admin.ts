import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword } from '../lib/crypto';
import { requireAdmin } from '../auth/guard';
import { badRequest, conflict, invalidInput, notFound } from '../lib/errors';
import * as usersRepo from '../db/repos/users';
import * as tokensRepo from '../db/repos/tokens';
import { deletePasskeysForUser, disableTotp } from '../db/repos/twoFactor';
import * as sessionsRepo from '../db/repos/sessions';
import { findStack } from '../db/repos/stacks';
import { getEnvironmentBySlug } from '../db/repos/environments';
import { closeSocketsOfUser } from '../streaming/sockets';
import { auditActors, auditUser, listAudit } from '../audit';
import { idParam, parseLimit } from '../lib/params';

const auditQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  actor: z.string().max(320).optional(),
  action: z.string().max(100).optional(),
  resource: z.string().max(50).optional(),
  resourceId: z.string().max(300).optional(),
  q: z.string().max(200).optional(),
  since: z.coerce.date().optional(),
  failures: z.string().optional()
});
const roleSchema = z.enum(['admin', 'global_maintainer', 'global_operator', 'global_auditor', 'stack_member']);
const emailSchema = z
  .string()
  .email()
  .max(254)
  .transform((v) => v.toLowerCase().trim());

const createUserSchema = z.object({
  email: emailSchema,
  name: z.string().min(1).max(100),
  password: z.string().min(12).max(200),
  role: roleSchema
});

const updateUserSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  email: emailSchema.optional(),
  role: roleSchema.optional(),
  password: z.string().min(12).max(200).optional(),
  isActive: z.boolean().optional()
});

const createTokenSchema = z.object({
  name: z.string().min(1).max(100),
  stackName: z.string().min(1).max(64),
  /** Environment slug of the stack; the local host if omitted. */
  environment: z.string().min(1).max(64).optional(),
  scopes: z.array(z.enum(tokensRepo.SCOPES)).min(1),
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
    if (!parsed.success) throw invalidInput('Invalid user input', parsed.error);
    if (await usersRepo.findByEmail(parsed.data.email)) throw badRequest('User with this email already exists');
    const user = await usersRepo.createUser({
      email: parsed.data.email,
      name: parsed.data.name,
      passwordHash: hashPassword(parsed.data.password),
      role: parsed.data.role
    });
    await auditUser(req, admin, { action: 'user.create', resource: 'user', resourceId: user.email });
    return { user: usersRepo.toPublic(user) };
  });

  app.put('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    if (id === admin.id) throw badRequest('Edit your own account under your profile');
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid user update', parsed.error);
    const current = await usersRepo.findById(id);
    if (!current) throw notFound('User not found');
    const { password, ...fields } = parsed.data;
    if (fields.email && fields.email !== current.email && (await usersRepo.findByEmail(fields.email)))
      throw conflict('Another user already has this email address');
    const patch = { ...fields, ...(password ? { passwordHash: hashPassword(password) } : {}) };
    const updated = await usersRepo.updateUser(id, patch);
    // A new password, or a disabled account, ends the user's sessions: whoever had them is signed out.
    if (password || fields.isActive === false) await sessionsRepo.deleteSessionsForUser(id);
    // What an open terminal or live view may show was checked with the old role.
    if (updated.role !== current.role) closeSocketsOfUser(id);
    const changed = Object.keys(fields).filter((k) => fields[k as keyof typeof fields] !== undefined);
    if (password) changed.push('password');
    await auditUser(req, admin, {
      action: 'user.update',
      resource: 'user',
      resourceId: updated.email,
      detail: { fields: changed }
    });
    return { user: usersRepo.toPublic(updated) };
  });

  /** For users who lost their authenticator app or a device: only their password is left to sign in with. */
  app.post('/api/admin/users/:id/reset-sign-in', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    if (id === admin.id) throw badRequest('Manage your own 2FA and passkeys under your profile');
    const user = await usersRepo.findById(id);
    if (!user) throw notFound('User not found');
    await disableTotp(id);
    await deletePasskeysForUser(id);
    await sessionsRepo.deleteSessionsForUser(id);
    await auditUser(req, admin, { action: 'user.sign_in.reset', resource: 'user', resourceId: user.email });
    return { ok: true };
  });

  app.delete('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    if (id === admin.id) throw badRequest('You cannot delete your own account');
    const current = await usersRepo.findById(id);
    if (!current) throw notFound('User not found');
    await sessionsRepo.deleteSessionsForUser(id);
    await usersRepo.deleteUser(id);
    await auditUser(req, admin, { action: 'user.delete', resource: 'user', resourceId: current.email });
    return { ok: true };
  });

  // ---- API tokens ----
  app.get('/api/admin/tokens', async (req) => {
    requireAdmin(req);
    // The hash identifies the token for authentication; it never needs to leave the server.
    return { tokens: (await tokensRepo.listTokens()).map(({ token_hash: _hash, ...t }) => t) };
  });

  app.post('/api/admin/tokens', async (req) => {
    const admin = requireAdmin(req);
    const parsed = createTokenSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid token input', parsed.error);
    const env = await getEnvironmentBySlug(parsed.data.environment ?? 'local');
    const stack = await findStack(env.id, parsed.data.stackName);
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
    await auditUser(req, admin, {
      action: 'token.create',
      resource: 'token',
      resourceId: parsed.data.name,
      detail: { stack: parsed.data.stackName, scopes: parsed.data.scopes }
    });
    return { token: plain, name: parsed.data.name, scopes: parsed.data.scopes, stack: stack.name, expiresAt };
  });

  app.post('/api/admin/tokens/:id/revoke', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    await tokensRepo.revokeToken(id);
    await auditUser(req, admin, { action: 'token.revoke', resource: 'token', resourceId: String(id) });
    return { ok: true };
  });

  app.delete('/api/admin/tokens/:id', async (req) => {
    const admin = requireAdmin(req);
    const { id } = idParam.parse(req.params);
    await tokensRepo.deleteToken(id);
    await auditUser(req, admin, { action: 'token.delete', resource: 'token', resourceId: String(id) });
    return { ok: true };
  });

  app.get('/api/admin/audit', async (req) => {
    requireAdmin(req);
    const f = auditQuery.parse(req.query);
    return listAudit({
      limit: parseLimit(req.query, 100, 1000),
      before: f.before,
      actor: f.actor || undefined,
      action: f.action || undefined,
      resource: f.resource || undefined,
      resourceId: f.resourceId || undefined,
      q: f.q?.trim() || undefined,
      since: f.since,
      failures: f.failures === '1' || f.failures === 'true'
    });
  });

  app.get('/api/admin/audit/actors', async (req) => {
    requireAdmin(req);
    return { actors: await auditActors() };
  });
}
