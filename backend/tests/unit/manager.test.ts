import { describe, it, expect } from 'vitest';
import { normalizeServer, buildUpCommand, buildDownCommand, envContentFor } from '../../src/compose/manager';
import { config } from '../../src/config';
import { encryptSecret } from '../../src/lib/crypto';

function fakeStack(over: Record<string, any> = {}) {
  return {
    id: 1,
    name: 'demo',
    owner_id: null,
    compose_yaml: 'services: {}',
    env_encrypted: null,
    trusted: false,
    allow_build: false,
    auto_redeploy_cron: null,
    last_deploy_status: null,
    last_deploy_error: null,
    last_deployed_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...over
  } as any;
}

describe('compose manager', () => {
  it('normalizeServer strips schemes, ports and paths to a host', () => {
    expect(normalizeServer('https://ghcr.io')).toBe('ghcr.io');
    expect(normalizeServer('http://index.docker.io/v1/')).toBe('index.docker.io');
    expect(normalizeServer('registry.example.com:5000')).toBe('registry.example.com:5000');
    expect(normalizeServer('LOCALHOST:5000')).toBe('localhost:5000');
    expect(normalizeServer('quay.io/')).toBe('quay.io');
  });

  it('builds the safe compose up command', () => {
    const c = buildUpCommand(fakeStack());
    expect(c.args).toEqual([
      'compose',
      '-p',
      'demo',
      '--project-directory',
      expect.stringMatching(/stacks\/demo$/),
      '-f',
      expect.stringContaining('demo/docker-compose.yml'),
      'up',
      '-d',
      '--pull',
      'always',
      '--remove-orphans'
    ]);
    expect(buildUpCommand(fakeStack({ allow_build: true })).args).toContain('--build');
    const missing = buildUpCommand(fakeStack(), { pull: 'missing' }).args;
    expect(missing[missing.indexOf('--pull') + 1]).toBe('missing');
    expect(buildUpCommand(fakeStack()).args).not.toContain('--build');
  });

  it('passes the stack .env to compose when it has one', () => {
    for (const c of [
      buildUpCommand(fakeStack(), { withEnvFile: true }),
      buildDownCommand(fakeStack(), { withEnvFile: true })
    ]) {
      const i = c.args.indexOf('--env-file');
      expect(i).toBeGreaterThan(0);
      expect(c.args[i + 1]).toMatch(/stacks\/demo\/\.env$/);
    }
    expect(buildUpCommand(fakeStack()).args).not.toContain('--env-file');
  });

  it('builds the down command', () => {
    const c = buildDownCommand(fakeStack());
    expect(c.args.slice(0, 4)).toEqual(['compose', '-p', 'demo', '--project-directory']);
    expect(c.args).toContain('down');
  });

  it('envContentFor decrypts the stored env (or null when absent)', () => {
    expect(envContentFor(fakeStack())).toBeNull();
    const enc = encryptSecret('FOO=1\nBAR=2', config.appSecret);
    expect(envContentFor(fakeStack({ env_encrypted: enc }))).toBe('FOO=1\nBAR=2');
  });
});
