import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomToken, hashToken } from '../lib/crypto';
import * as sessionsRepo from '../db/repos/sessions';
import { config } from '../config';
import { findById, toPublic, type PublicUser } from '../db/repos/users';
import { badRequest } from '../lib/errors';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: PublicUser;
    authSessionId?: number;
  }
}

/**
 * With COOKIE_SECURE the session cookie is HTTPS-only, and a browser on a plain-HTTP page silently drops
 * it: the sign-in seems to work, and the next request lands back on the login page. The browser's Origin
 * header tells the page's scheme (also behind a proxy), so refuse up front with an explanation instead.
 * Browsers accept HTTPS-only cookies on http://localhost, so that stays allowed.
 */
export function assertCookieCanBeStored(req: FastifyRequest): void {
  if (!config.cookieSecure) return;
  const origin = req.headers.origin;
  if (!origin) return;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const localhost = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
  if (url.protocol === 'http:' && !localhost) {
    throw badRequest(
      'This page was opened over HTTP, but sign-in cookies are only sent over HTTPS (COOKIE_SECURE=true), ' +
        'so you would be signed out again at once. Open it over HTTPS, or set COOKIE_SECURE=false in the ' +
        "server's .env and restart it.",
      'COOKIE_NEEDS_HTTPS'
    );
  }
}

export async function createSessionForUser(userId: number, req: FastifyRequest, reply: FastifyReply): Promise<string> {
  const token = randomToken(32);
  await sessionsRepo.createSession({
    userId,
    tokenHash: hashToken(token),
    ip: req.ip,
    userAgent: req.headers['user-agent'] ?? null,
    ttlHours: config.sessionTtlHours,
    idleHours: config.sessionIdleHours
  });
  reply.setCookie(config.sessionCookieName, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/',
    maxAge: config.sessionTtlHours * 3600
  });
  return token;
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(config.sessionCookieName, { path: '/' });
}

export function sessionTokenFromRequest(req: FastifyRequest): string | null {
  const cookie = req.cookies?.[config.sessionCookieName];
  if (!cookie || typeof cookie !== 'string' || cookie.length < 32 || cookie.length > 256) return null;
  return cookie;
}

export async function resolveRequestUser(req: FastifyRequest): Promise<{ user: PublicUser; sessionId: number } | null> {
  const token = sessionTokenFromRequest(req);
  if (!token) return null;
  const session = await sessionsRepo.findByTokenHash(hashToken(token));
  if (!session) return null;
  const now = Date.now();
  if (session.expires_at.getTime() <= now || session.idle_expires_at.getTime() <= now) {
    await sessionsRepo.deleteSession(session.id);
    return null;
  }
  const user = await findById(session.user_id);
  if (!user || !user.is_active) return null;
  const pushSession = session.last_seen_at.getTime() < now - 60 * 1000;
  if (pushSession) {
    await sessionsRepo.touchSession(session.id, config.sessionIdleHours, req.ip).catch(() => {});
  }
  return { user: toPublic(user), sessionId: session.id };
}
