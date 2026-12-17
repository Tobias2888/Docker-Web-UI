import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ stack: null as any, level: 'manage' as string | null, written: [] as unknown[] }));

vi.mock('../../src/db/repos/stacks', async (original) => ({
  ...(await original<typeof import('../../src/db/repos/stacks')>()),
  findStacksNamed: async (name: string) => (db.stack.name === name ? [db.stack] : []),
  levelForUser: async () => db.level,
  updateStack: async (_id: number, patch: object) => (db.stack = { ...db.stack, ...patch })
}));
vi.mock('../../src/environments/registry', () => ({
  getDriver: vi.fn(),
  driverForStack: () => ({ writeStackFiles: async (...args: unknown[]) => void db.written.push(args) })
}));

import { config } from '../../src/config';
import { encryptSecret } from '../../src/lib/crypto';
import { TOOLS } from '../../src/mcp/tools';

const ctx = (role = 'admin') => ({ user: { id: 1, role }, envExplicit: false }) as any;
const run = (name: string, args: object, role?: string) =>
  (TOOLS.find((t) => t.name === name)!.run as any)({ stack: 'app', ...args }, ctx(role));

describe('MCP access to .env values', () => {
  beforeEach(() => {
    db.level = 'manage';
    db.written = [];
    db.stack = {
      id: 1,
      environment_id: 1,
      name: 'app',
      compose_yaml: 'services: {}',
      env_encrypted: encryptSecret('A=old-value\n', config.appSecret),
      mcp_env_access: true
    };
  });

  it('is refused, even to admins, unless the stack allows it', async () => {
    db.stack.mcp_env_access = false;
    const saved = db.stack.env_encrypted;
    await expect(run('get_env', {})).rejects.toThrow(/may not access the \.env values/);
    await expect(run('update_env', { env: 'A=1' })).rejects.toThrow(/may not access the \.env values/);
    expect(db.stack.env_encrypted).toBe(saved);
    expect(db.written).toEqual([]);
  });

  it('reads and replaces the .env, keeping the values out of the audit entry', async () => {
    expect((await run('get_env', {})).data.env).toBe('A=old-value\n');
    const r = await run('update_env', { env: 'A=new-value\nB=2\n' });
    expect(r.data.env_variable_names).toEqual(['A', 'B']);
    expect(JSON.stringify(r)).not.toContain('new-value');
    expect(r.audit.action).toBe('stack.env.update');
    expect(db.written).toEqual([['app', 'services: {}', 'A=new-value\nB=2\n']]);
    expect(db.stack.env_encrypted).not.toContain('new-value');
    expect((await run('get_env', {})).data.env).toBe('A=new-value\nB=2\n');
  });

  it('needs manage access to the stack', async () => {
    for (const level of ['view', 'deploy']) {
      db.level = level;
      await expect(run('get_env', {}, 'stack_member')).rejects.toThrow(/sufficient access/);
      await expect(run('update_env', { env: '' }, 'stack_member')).rejects.toThrow(/sufficient access/);
    }
    db.level = null;
    await expect(run('get_env', {}, 'stack_member')).rejects.toThrow("No managed stack 'app'");
    await expect(run('get_env', {}, 'global_auditor')).rejects.toThrow(/sufficient access/);
    db.level = 'manage';
    expect((await run('get_env', {}, 'stack_member')).data.env).toBe('A=old-value\n');
  });

  it('only offers update_env to operate tokens', () => {
    expect(TOOLS.find((t) => t.name === 'get_env')!.access).toBe('read');
    expect(TOOLS.find((t) => t.name === 'update_env')!.access).toBe('operate');
  });
});
