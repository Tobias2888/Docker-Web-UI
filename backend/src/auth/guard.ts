import type { FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '../lib/errors';
import { levelForUser, type GrantLevel, type Stack } from '../db/repos/stacks';
import type { PublicUser } from '../db/repos/users';

export function requireUser(req: FastifyRequest): PublicUser {
  if (!req.authUser) throw unauthorized();
  return req.authUser;
}

export function requireActiveUser(req: FastifyRequest): PublicUser {
  const u = requireUser(req);
  if (!u.is_active) throw forbidden('Account disabled');
  return u;
}

export function requireAdmin(req: FastifyRequest): PublicUser {
  const u = requireActiveUser(req);
  if (u.role !== 'admin') throw forbidden();
  return u;
}

export function requireGlobalManage(req: FastifyRequest): PublicUser {
  const u = requireActiveUser(req);
  if (u.role !== 'admin' && u.role !== 'global_operator') throw forbidden();
  return u;
}

export function requireGlobalRead(req: FastifyRequest): PublicUser {
  const u = requireActiveUser(req);
  if (!['admin', 'global_operator', 'global_auditor'].includes(u.role)) throw forbidden();
  return u;
}

export async function stackLevelForUser(user: PublicUser, stack: Stack): Promise<GrantLevel | null> {
  if (user.role === 'admin' || user.role === 'global_operator') return 'manage';
  if (user.role === 'global_auditor') return 'view';
  return levelForUser(stack.id, user.id);
}

export async function requireStackLevel(user: PublicUser, stack: Stack, need: GrantLevel): Promise<GrantLevel> {
  const level = await stackLevelForUser(user, stack);
  const rank: Record<GrantLevel, number> = { view: 1, deploy: 2, manage: 3 };
  if (!level || rank[level] < rank[need]) throw forbidden('You do not have sufficient access to this stack');
  return level;
}

export async function requireStackView(user: PublicUser, stack: Stack): Promise<GrantLevel> {
  return requireStackLevel(user, stack, 'view');
}
export async function requireStackDeploy(user: PublicUser, stack: Stack): Promise<GrantLevel> {
  return requireStackLevel(user, stack, 'deploy');
}
export async function requireStackManage(user: PublicUser, stack: Stack): Promise<GrantLevel> {
  return requireStackLevel(user, stack, 'manage');
}

export function canManageAllUsers(user: PublicUser): boolean {
  return user.role === 'admin';
}
