/** What the ways to sign in (password, password and code, passkey) have in common. */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { audit, auditUser } from '../audit';
import { config } from '../config';
import * as sessionsRepo from '../db/repos/sessions';
import { useRecoveryCode, useTotpStep } from '../db/repos/twoFactor';
import * as usersRepo from '../db/repos/users';
import { decryptSecret, hashToken, randomToken, verifyPassword } from '../lib/crypto';
import { forbidden, tooMany, unauthorized } from '../lib/errors';
import { totpStep } from '../lib/totp';
import { createSessionForUser } from './session';

/** Audits a failed attempt with the email that was tried (never the password). */
export function loginFailed(
  req: FastifyRequest,
  email: string | null,
  reason: string,
  userId: number | null = null
): Promise<void> {
  return audit({
    actorType: 'user',
    actorId: userId,
    actorLabel: email,
    ip: req.ip,
    action: 'auth.login.failed',
    resource: 'user',
    resourceId: email ?? undefined,
    detail: { reason }
  });
}

/** Call only once the user has proven who they are, so strangers cannot find out which accounts exist. */
export async function assertNotDisabled(req: FastifyRequest, user: usersRepo.User): Promise<void> {
  if (user.is_active) return;
  await loginFailed(req, user.email, 'account disabled', user.id);
  throw forbidden('Your account was disabled by an admin', 'ACCOUNT_DISABLED');
}

/** The user has passed every check: signs them in. */
export async function completeLogin(
  req: FastifyRequest,
  reply: FastifyReply,
  user: usersRepo.User,
  method: 'password' | 'password and code' | 'password and recovery code' | 'passkey'
): Promise<{ user: usersRepo.PublicUser }> {
  await sessionsRepo.clearLoginAttempts(`u:${user.email}`);
  await sessionsRepo.clearLoginAttempts(`ip:${req.ip}`);
  await usersRepo.touchLogin(user.id);
  await createSessionForUser(user.id, req, reply);
  await auditUser(req, usersRepo.toPublic(user), { action: 'auth.login', detail: { method } });
  return { user: usersRepo.toPublic(user) };
}

/** Counted apart from wrong passwords: someone who has the password must not be able to reset this by using it. */
const codeKey = (userId: number) => `2fa:${userId}`;

/** Checks the second step of a sign-in: a code from the authenticator app, or one of the recovery codes. */
export async function checkSecondFactor(
  req: FastifyRequest,
  user: usersRepo.User,
  input: string
): Promise<'code' | 'recovery code'> {
  if (await sessionsRepo.isLocked(codeKey(user.id))) {
    await loginFailed(req, user.email, '2FA code temporarily locked', user.id);
    throw tooMany('Too many wrong 2FA codes, try again in 15 minutes');
  }
  const code = normalizeCode(input);
  let used: 'code' | 'recovery code' | null = null;
  if (/^\d{6}$/.test(code)) {
    const step = stepOfCode(user, code);
    if (step !== null && (await useTotpStep(user.id, step))) used = 'code';
  } else if (await useRecoveryCode(user.id, hashToken(code))) used = 'recovery code';
  if (!used) {
    await loginFailed(req, user.email, 'wrong 2FA code', user.id);
    // A code is only six digits, so this locks for much longer than a wrong password does.
    await sessionsRepo.recordLoginAttempt(codeKey(user.id), 15 * 60, 60, 5);
    throw unauthorized('That 2FA code or recovery code is wrong or was already used');
  }
  await sessionsRepo.clearLoginAttempts(codeKey(user.id));
  return used;
}

function stepOfCode(user: usersRepo.User, code: string): number | null {
  if (!user.totp_secret_enc) return null;
  try {
    return totpStep(decryptSecret(user.totp_secret_enc, config.appSecret), code);
  } catch (err) {
    // After a change of APP_SECRET; recovery codes still work.
    console.error(`[auth] the two-factor secret of user ${user.id} cannot be read:`, (err as Error).message);
    return null;
  }
}

const normalizeCode = (input: string) => input.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Ten single-use codes like `3f9a1d-c07be2`, for when the authenticator app is gone, with the hashes to store. */
export function newRecoveryCodes(): { codes: string[]; hashes: string[] } {
  // Twelve characters, so none can be taken for a six-digit code from the app.
  const codes = Array.from({ length: 10 }, () => randomToken(6)).map((c) => `${c.slice(0, 6)}-${c.slice(6)}`);
  return { codes, hashes: codes.map((c) => hashToken(normalizeCode(c))) };
}

/** Asks for the password again before a change to how someone signs in, as their session may have been left open. */
export async function confirmPassword(req: FastifyRequest, userId: number, password: string): Promise<usersRepo.User> {
  const user = await usersRepo.findById(userId);
  if (!user) throw unauthorized();
  const key = `confirm:${userId}`;
  if (await sessionsRepo.isLocked(key)) throw tooMany('Too many attempts, try later');
  if (!verifyPassword(password, user.password_hash)) {
    await sessionsRepo.recordLoginAttempt(key, 60, 10, 5);
    await auditUser(req, usersRepo.toPublic(user), {
      action: 'user.profile.update.failed',
      detail: { reason: 'wrong password' }
    });
    throw unauthorized('Current password is incorrect');
  }
  await sessionsRepo.clearLoginAttempts(key);
  return user;
}
