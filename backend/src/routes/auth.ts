import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { badRequest, conflict, invalidInput, notFound, tooMany, unauthorized, unprocessable } from '../lib/errors';
import { hashPassword, verifyPassword, hashToken, randomToken } from '../lib/crypto';
import { TtlStore } from '../lib/ttlStore';
import * as usersRepo from '../db/repos/users';
import * as sessionsRepo from '../db/repos/sessions';
import {
  assertCookieCanBeStored,
  createSessionForUser,
  clearSessionCookie,
  sessionTokenFromRequest
} from '../auth/session';
import { requireUser } from '../auth/guard';
import { levelForUser, listStacks } from '../db/repos/stacks';
import { assertNotDisabled, checkSecondFactor, completeLogin, loginFailed } from '../auth/signIn';
import { auditUser } from '../audit';
import { config } from '../config';

const setupSchema = z.object({
  email: z
    .string()
    .email()
    .max(254)
    .transform((v) => v.toLowerCase().trim()),
  name: z.string().min(1).max(100),
  password: z.string().min(12).max(200)
});

const loginSchema = z.object({
  email: z
    .string()
    .email()
    .max(254)
    .transform((v) => v.toLowerCase().trim()),
  password: z.string().min(1).max(200)
});

const codeSchema = z.object({ ticket: z.string().min(1).max(100), code: z.string().min(1).max(30) });

/** Sign-ins whose password was right and that wait for the code. */
const loginTickets = new TtlStore<{ userId: number; passwordHash: string }>(5 * 60_000);

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(12).max(200)
});

const profileSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    email: z
      .string()
      .email()
      .max(254)
      .transform((v) => v.toLowerCase().trim())
      .optional(),
    newPassword: z.string().min(12).max(200).optional(),
    /** Needed to change the email or the password, so a session left open cannot take over the account. */
    currentPassword: z.string().max(200).optional()
  })
  .strict();

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/auth/setup-required', async () => {
    const count = await usersRepo.countUsers();
    return { required: count === 0 };
  });

  app.post('/api/auth/setup', async (req, reply) => {
    assertCookieCanBeStored(req);
    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid setup input', parsed.error);
    const count = await usersRepo.countUsers();
    if (count > 0) throw conflict('Setup already completed');
    const hash = hashPassword(parsed.data.password);
    const user = await usersRepo.createUser({
      email: parsed.data.email,
      name: parsed.data.name,
      passwordHash: hash,
      role: 'admin'
    });
    await createSessionForUser(user.id, req, reply);
    await auditUser(req, usersRepo.toPublic(user), { action: 'auth.setup' });
    return { ok: true, user: usersRepo.toPublic(user) };
  });

  app.post('/api/auth/login', async (req, reply) => {
    // Before the password check: a sign-in that cannot stick should not count as an attempt either.
    assertCookieCanBeStored(req);
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Invalid credentials');
    const { email, password } = parsed.data;
    const locked = await sessionsRepo.isLocked(`u:${email}`);
    if (locked || (await sessionsRepo.isLocked(`ip:${req.ip}`))) {
      await loginFailed(req, email, locked ? 'account temporarily locked' : 'address temporarily locked');
      throw tooMany('Too many attempts, try later');
    }

    const user = await usersRepo.findByEmail(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      await loginFailed(req, email, !user ? 'unknown user' : 'wrong password', user?.id ?? null);
      await sessionsRepo.recordLoginAttempt(`u:${email}`, 45, 10, 5);
      await sessionsRepo.recordLoginAttempt(`ip:${req.ip}`, 60, 15, 20);
      throw unauthorized('Invalid credentials');
    }
    await assertNotDisabled(req, user);
    if (user.totp_secret_enc) {
      const ticket = randomToken(32);
      loginTickets.set(ticket, { userId: user.id, passwordHash: user.password_hash });
      return { twoFactor: true, ticket };
    }
    return completeLogin(req, reply, user, 'password');
  });

  /** The second step for users with an authenticator app, with the ticket the first one gave out. */
  app.post('/api/auth/login/code', async (req, reply) => {
    assertCookieCanBeStored(req);
    const parsed = codeSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Enter the 2FA code from your authenticator app');
    const ticket = loginTickets.get(parsed.data.ticket);
    const user = ticket && (await usersRepo.findById(ticket.userId));
    // Also when the password was changed in between: the ticket stands for the old one.
    if (!user || user.password_hash !== ticket.passwordHash)
      throw unauthorized('This sign-in took too long, start again', 'TICKET_EXPIRED');
    await assertNotDisabled(req, user);
    const used = await checkSecondFactor(req, user, parsed.data.code);
    loginTickets.delete(parsed.data.ticket);
    return completeLogin(req, reply, user, `password and ${used}`);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = sessionTokenFromRequest(req);
    if (req.authUser) await auditUser(req, req.authUser, { action: 'auth.logout' });
    if (token) await sessionsRepo.deleteSessionByTokenHash(hashToken(token));
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    const u = requireUser(req);
    let stacks: { name: string; level: string | null }[] = [];
    if (u.role === 'admin' || u.role === 'global_operator' || u.role === 'global_auditor') {
      const all = await listStacks();
      stacks = all.map((s) => ({ name: s.name, level: u.role === 'global_auditor' ? 'view' : 'manage' }));
    } else {
      const all = await listStacks();
      for (const s of all) {
        const lvl = await levelForUser(s.id, u.id);
        if (lvl) stacks.push({ name: s.name, level: lvl });
      }
    }
    return { user: u, stacks, ui: { publicHost: config.publicHost } };
  });

  /** Where the user is signed in. */
  app.get('/api/auth/sessions', async (req) => {
    const u = requireUser(req);
    const sessions = await sessionsRepo.listSessionsForUser(u.id);
    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        current: s.id === req.authSessionId,
        ip: s.ip,
        userAgent: s.user_agent,
        createdAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        visitedAt: s.visited_at
      }))
    };
  });

  app.delete('/api/auth/sessions/:id', async (req) => {
    const u = requireUser(req);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    if (id === req.authSessionId) throw badRequest('This is the session you are using: sign out instead');
    if (!(await sessionsRepo.deleteSessionOfUser(u.id, id))) throw notFound('This session has already ended');
    await auditUser(req, u, { action: 'auth.session.revoke', detail: { sessions: 1 } });
    return { ok: true };
  });

  /** Signs out everywhere but here. */
  app.post('/api/auth/sessions/revoke-others', async (req) => {
    const u = requireUser(req);
    const ended = await sessionsRepo.deleteSessionsForUser(u.id, req.authSessionId);
    if (ended) await auditUser(req, u, { action: 'auth.session.revoke', detail: { sessions: ended } });
    return { ended };
  });

  /** Users edit their own name, email and password. Changing email or password needs the current password. */
  app.put('/api/auth/profile', async (req) => {
    const u = requireUser(req);
    const parsed = profileSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid profile', parsed.error);
    const { name, email, newPassword, currentPassword } = parsed.data;
    const full = await usersRepo.findById(u.id);
    if (!full) throw unprocessable('User not found');

    const emailChanged = email !== undefined && email !== full.email;
    if (emailChanged || newPassword) {
      if (!currentPassword || !verifyPassword(currentPassword, full.password_hash)) {
        await auditUser(req, u, { action: 'user.profile.update.failed', detail: { reason: 'wrong password' } });
        throw unauthorized('Current password is incorrect');
      }
    }
    if (emailChanged && (await usersRepo.findByEmail(email)))
      throw conflict('Another user already has this email address');

    const updated = await usersRepo.updateUser(u.id, {
      ...(name !== undefined && name !== full.name ? { name } : {}),
      ...(emailChanged ? { email } : {}),
      ...(newPassword ? { passwordHash: hashPassword(newPassword) } : {})
    });
    if (newPassword) {
      // Sign out every other session; this one stays signed in.
      const token = sessionTokenFromRequest(req);
      const current = token ? await sessionsRepo.findByTokenHash(hashToken(token)) : null;
      await sessionsRepo.deleteSessionsForUser(u.id, current?.id);
    }
    const fields = [
      ...(name !== undefined && name !== full.name ? ['name'] : []),
      ...(emailChanged ? ['email'] : []),
      ...(newPassword ? ['password'] : [])
    ];
    if (fields.length)
      await auditUser(req, usersRepo.toPublic(updated), {
        action: 'user.profile.update',
        resource: 'user',
        resourceId: updated.email,
        detail: { fields, ...(emailChanged ? { previousEmail: full.email } : {}) }
      });
    return { user: usersRepo.toPublic(updated) };
  });

  app.post('/api/auth/change-password', async (req) => {
    const u = requireUser(req);
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid input', parsed.error);
    const full = await usersRepo.findById(u.id);
    if (!full) throw unprocessable('User not found');
    if (!verifyPassword(parsed.data.currentPassword, full.password_hash))
      throw unauthorized('Current password is incorrect');
    await usersRepo.updateUser(u.id, { passwordHash: hashPassword(parsed.data.newPassword) });
    await auditUser(req, u, { action: 'auth.change_password' });
    return { ok: true };
  });
}
