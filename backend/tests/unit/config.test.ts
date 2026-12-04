import { describe, it, expect } from 'vitest';
import { loadConfig } from '../../src/config';

describe('loadConfig', () => {
  it('applies defaults in development', () => {
    const c = loadConfig({ NODE_ENV: 'development' });
    expect(c.port).toBe(3000);
    expect(c.dataDir).toBe('/data');
    expect(c.stacksDir).toBe('/data/stacks');
    expect(c.databaseUrl).toContain('localhost');
    expect(c.sessionTtlHours).toBe(168);
    expect(c.sessionIdleHours).toBe(72);
    expect(c.cookieSecure).toBe(false);
    expect(c.trustProxy).toBe(0);
    expect(c.sessionCookieName).toBe('dwu_session');
    expect(c.allowedPortRange).toEqual([1024, 65535]);
    expect(c.publicRegistries).toContain('ghcr.io');
    expect(c.isProd).toBe(false);
  });

  it('parses numeric and boolean overrides', () => {
    const c = loadConfig({
      PORT: '8899',
      SESSION_TTL_HOURS: '24',
      SESSION_IDLE_HOURS: '6',
      TRUST_PROXY: '2',
      COOKIE_SECURE: 'true',
      DATA_DIR: '/tmp/x',
      NODE_ENV: 'production',
      APP_SECRET: '0123456789abcdef0123456789abcdef',
      DATABASE_URL: 'postgres://u:p@h/db'
    });
    expect(c.port).toBe(8899);
    expect(c.sessionTtlHours).toBe(24);
    expect(c.sessionIdleHours).toBe(6);
    expect(c.trustProxy).toBe(2);
    expect(c.cookieSecure).toBe(true);
    expect(c.databaseUrl).toBe('postgres://u:p@h/db');
    expect(c.dataDir).toBe('/tmp/x');
    expect(c.isProd).toBe(true);
  });

  it('uses STACKS_DIR as the stacks folder when set', () => {
    expect(loadConfig({ STACKS_DIR: '/home/me/stacks/' }).stacksDir).toBe('/home/me/stacks');
    expect(loadConfig({ DATA_DIR: '/srv/dwui' }).stacksDir).toBe('/srv/dwui/stacks');
    expect(loadConfig({ PUBLIC_HOST: ' 192.168.1.5 ' }).publicHost).toBe('192.168.1.5');
  });

  it('derives docker socket from DOCKER_SOCKET and DOCKER_HOST', () => {
    expect(loadConfig({ DOCKER_SOCKET: '/tmp/sock' }).dockerSocket).toBe('/tmp/sock');
    expect(loadConfig({ DOCKER_HOST: 'unix:///var/run/other.sock' }).dockerSocket).toBe('/var/run/other.sock');
    expect(loadConfig({ DOCKER_HOST: 'tcp://host:2375' }).dockerSocket).toBe('/var/run/docker.sock');
    expect(loadConfig({}).dockerSocket).toBe('/var/run/docker.sock');
  });

  it('cookieSecure defaults to true in production', () => {
    const c = loadConfig({ NODE_ENV: 'production', APP_SECRET: '0123456789abcdef0123456789abcdef' });
    expect(c.cookieSecure).toBe(true);
  });

  it('refuses to run production without an APP_SECRET', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/APP_SECRET/);
  });
});
