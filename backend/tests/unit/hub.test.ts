import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicUser } from '../../src/db/repos/users';

vi.mock('../../src/db/repos/stacks', () => ({
  listStacksForUser: vi.fn(async () => [
    { id: 1, name: 'alpha' },
    { id: 2, name: 'beta' }
  ]),
  levelForUser: vi.fn(async (_stackId: number, _userId: number) => (_stackId === 1 ? 'manage' : null))
}));

const { Hub } = await import('../../src/streaming/hub');

function fakeSocket(send = vi.fn()) {
  return { readyState: 1, send, close: vi.fn() } as any;
}

function user(role: PublicUser['role']): PublicUser {
  return {
    id: 7,
    email: 'u@example.com',
    name: 'U',
    role,
    is_active: true,
    two_factor: false,
    created_at: new Date(),
    last_login_at: null
  } as any;
}

describe('streaming hub', () => {
  let hub: InstanceType<typeof Hub>;
  beforeEach(() => {
    hub = new Hub();
  });

  it('tracks clients and counts', () => {
    expect(hub.count()).toBe(0);
    const id = hub.add(fakeSocket(), user('admin'), 1);
    expect(hub.count()).toBe(1);
    hub.remove(id);
    expect(hub.count()).toBe(0);
  });

  it('broadcasts to global clients regardless of project', () => {
    const send = vi.fn();
    hub.add(fakeSocket(send), user('admin'), 1);
    hub.broadcast({ type: 'x', data: { project: 'anything' } });
    expect(send).toHaveBeenCalled();
  });

  it('filters stack_member broadcasts by granted stacks', async () => {
    vi.useRealTimers();
    const send = vi.fn();
    hub.add(fakeSocket(send), user('stack_member'), 1);
    await new Promise((r) => setTimeout(r, 20));
    hub.broadcast({ type: 'x', data: { project: 'alpha' } });
    hub.broadcast({ type: 'x', data: { project: 'beta' } });
    hub.broadcast({ type: 'x', data: {} });
    expect(send).toHaveBeenCalledTimes(1);
    const msg = JSON.parse(send.mock.calls[0][0]);
    expect(msg.data.project).toBe('alpha');
  });

  it('delivers environment events only to clients watching that environment', () => {
    const local = vi.fn();
    const remote = vi.fn();
    hub.add(fakeSocket(local), user('admin'), 1);
    hub.add(fakeSocket(remote), user('admin'), 2);
    hub.broadcast({ type: 'containers.upsert', data: { id: 'abc', env: 2 } });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(local).not.toHaveBeenCalled();
    hub.broadcast({ type: 'ready' }); // no env: everyone
    expect(local).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it('sendTo targets a specific user only', () => {
    const aSend = vi.fn();
    const bSend = vi.fn();
    const a = user('admin');
    const b = user('admin');
    a.id = 1;
    b.id = 2;
    hub.add(fakeSocket(aSend), a, 1);
    hub.add(fakeSocket(bSend), b, 1);
    hub.sendTo({ user: a }, { hello: true });
    expect(aSend).toHaveBeenCalledTimes(1);
    expect(bSend).not.toHaveBeenCalled();
  });
});
