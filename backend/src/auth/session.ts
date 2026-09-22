import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomToken, hashToken } from '../lib/crypto';
import * as sessionsRepo from '../db/repos/sessions';
import { config } from '../config';
import type { PublicUser } from '../db/repos/users';
import { findById } from '../db/repos/users';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: PublicUser;
    authSessionId?: number;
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
  return { user: userToPublic(user), sessionId: session.id };
}

export function userToPublic(user: any): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    is_active: user.is_active,
    created_at: user.created_at,
    last_login_at: user.last_login_at
  };
}