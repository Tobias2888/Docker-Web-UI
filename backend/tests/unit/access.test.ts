import { describe, expect, it, vi } from 'vitest';
import { containerAccess, volumeFilesAccess } from '../../src/auth/access';
import { hasLevel, roleLevel } from '../../src/auth/guard';
import { closeSocketsOfUser, trackSocket } from '../../src/streaming/sockets';
import type { GrantLevel } from '../../src/db/repos/stacks';
import type { PublicUser, Role } from '../../src/db/repos/users';

const user = (role: Role) => ({ id: 1, role }) as PublicUser;
/** The rights as letters: control, remove, terminal. */
const rights = (role: Role, level: GrantLevel | null, own = false) => {
  const a = containerAccess(user(role), level, own);
  return `${a.control ? 'c' : ''}${a.remove ? 'r' : ''}${a.terminal ? 't' : ''}`;
};

describe('levels', () => {
  it('include the ones below them', () => {
    const levels: GrantLevel[] = ['view', 'deploy', 'manage', 'admin'];
    levels.forEach((have, i) => levels.forEach((need, j) => expect(hasLevel(have, need)).toBe(i >= j)));
    expect(hasLevel(null, 'view')).toBe(false);
  });

  it('come with the global roles', () => {
    expect(roleLevel(user('admin'))).toBe('admin');
    expect(roleLevel(user('global_maintainer'))).toBe('admin');
    expect(roleLevel(user('global_operator'))).toBe('manage');
    expect(roleLevel(user('global_auditor'))).toBe('view');
    expect(roleLevel(user('stack_member'))).toBeNull();
  });
});

describe('containerAccess', () => {
  it("follows a stack member's level on the container's stack", () => {
    expect(rights('stack_member', null)).toBe('');
    expect(rights('stack_member', 'view')).toBe('');
    expect(rights('stack_member', 'deploy')).toBe('');
    expect(rights('stack_member', 'manage')).toBe('c');
    expect(rights('stack_member', 'admin')).toBe('crt');
  });

  it('gives terminals outside managed stacks to global admins only', () => {
    expect(rights('global_auditor', 'view')).toBe('');
    expect(rights('global_operator', 'manage')).toBe('cr');
    expect(rights('global_operator', null)).toBe('cr');
    expect(rights('global_maintainer', 'admin')).toBe('crt');
    expect(rights('global_maintainer', null)).toBe('cr');
    expect(rights('admin', null)).toBe('crt');
  });

  it('keeps the container Docker Web UI runs in from stack admins, and its terminal from maintainers', () => {
    expect(rights('stack_member', 'manage', true)).toBe('');
    expect(rights('stack_member', 'admin', true)).toBe('');
    expect(rights('global_maintainer', 'admin', true)).toBe('cr');
    expect(rights('admin', null, true)).toBe('crt');
  });
});

describe('volumeFilesAccess', () => {
  it('needs admin on the stack, or a role that manages all volumes', () => {
    expect(volumeFilesAccess(user('stack_member'), 'manage')).toBe(false);
    expect(volumeFilesAccess(user('stack_member'), 'admin')).toBe(true);
    expect(volumeFilesAccess(user('stack_member'), null)).toBe(false);
    expect(volumeFilesAccess(user('global_auditor'), 'view')).toBe(false);
    expect(volumeFilesAccess(user('global_operator'), null)).toBe(true);
    expect(volumeFilesAccess(user('global_maintainer'), null)).toBe(true);
  });
});

describe('closeSocketsOfUser', () => {
  it('ends the live connections of that user only', () => {
    const socket = () => ({ on: vi.fn(), close: vi.fn() }) as any;
    const [a, b] = [socket(), socket()];
    trackSocket(101, a, 7);
    trackSocket(102, b, 8);
    closeSocketsOfUser(7);
    expect(a.close).toHaveBeenCalledWith(4002, 'access changed');
    expect(b.close).not.toHaveBeenCalled();
  });
});
