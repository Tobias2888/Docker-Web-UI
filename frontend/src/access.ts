import type { GrantLevel, Role } from './types';

const RANK: Record<GrantLevel, number> = { view: 1, deploy: 2, manage: 3, admin: 4 };

/** Whether a level on a stack is `need` or more: each level includes the ones below it (backend: auth/guard.ts). */
export const hasLevel = (level: GrantLevel | null | undefined, need: GrantLevel): boolean =>
  !!level && RANK[level] >= RANK[need];

/** The roles a user can be given in the UI, from the least to the most rights. */
export const ROLES: Role[] = ['stack_member', 'global_auditor', 'global_operator', 'global_maintainer'];
