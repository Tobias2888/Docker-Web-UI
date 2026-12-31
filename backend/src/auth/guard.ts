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

/** Roles that may change what is on every server: containers, images, volumes, networks and external stacks. */
export const isGlobalManager = (u: Pick<PublicUser, 'role'>): boolean =>
  u.role === 'admin' || u.role === 'global_maintainer' || u.role === 'global_operator';

export function requireGlobalManage(req: FastifyRequest): PublicUser {
  const u = requireActiveUser(req);
  if (!isGlobalManager(u)) throw forbidden();
  return u;
}

export function requireGlobalRead(req: FastifyRequest): PublicUser {
  const u = requireActiveUser(req);
  if (!isGlobalManager(u) && u.role !== 'global_auditor') throw forbidden();
  return u;
}

const RANK: Record<GrantLevel, number> = { view: 1, deploy: 2, manage: 3, admin: 4 };

/** Whether `level` is `need` or more: each level includes the ones below it. */
export const hasLevel = (level: GrantLevel | null | undefined, need: GrantLevel): boolean =>
  !!level && RANK[level] >= RANK[need];

/** The level a global role has on every stack; null for stack members, whose level comes from their grants. */
export function roleLevel(user: Pick<PublicUser, 'role'>): GrantLevel | null {
  switch (user.role) {
    case 'admin':
    case 'global_maintainer':
      return 'admin';
    case 'global_operator':
      return 'manage';
    case 'global_auditor':
      return 'view';
    default:
      return null;
  }
}

export async function stackLevelForUser(user: PublicUser, stack: Stack): Promise<GrantLevel | null> {
  return roleLevel(user) ?? levelForUser(stack.id, user.id);
}

export async function requireStackLevel(user: PublicUser, stack: Stack, need: GrantLevel): Promise<GrantLevel> {
  const level = await stackLevelForUser(user, stack);
  if (!level || !hasLevel(level, need)) throw forbidden('You do not have sufficient access to this stack');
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
