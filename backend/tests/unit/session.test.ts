import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { config } from '../../src/config';
import { assertCookieCanBeStored } from '../../src/auth/session';

const req = (origin?: string) => ({ headers: origin ? { origin } : {} }) as unknown as FastifyRequest;
const original = config.cookieSecure;

describe('assertCookieCanBeStored', () => {
  afterEach(() => {
    config.cookieSecure = original;
  });

  it('refuses a sign-in from a plain-HTTP page when cookies are HTTPS-only', () => {
    config.cookieSecure = true;
    expect(() => assertCookieCanBeStored(req('http://192.168.86.154:7050'))).toThrow(/COOKIE_SECURE=false/);
  });

  it('allows HTTPS pages, localhost, and requests without an Origin', () => {
    config.cookieSecure = true;
    for (const ok of [
      'https://192.168.86.154',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000'
    ]) {
      expect(() => assertCookieCanBeStored(req(ok))).not.toThrow();
    }
    expect(() => assertCookieCanBeStored(req())).not.toThrow();
  });

  it('allows everything when cookies are not HTTPS-only', () => {
    config.cookieSecure = false;
    expect(() => assertCookieCanBeStored(req('http://192.168.86.154:7050'))).not.toThrow();
  });
});
