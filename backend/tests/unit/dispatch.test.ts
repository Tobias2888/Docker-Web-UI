import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { safeUrl, isPrivateHost, signBody } from '../../src/notifications/dispatch';
import { redactUrl } from '../../src/lib/redact';

describe('webhook dispatch SSRF guard', () => {
  it('isPrivateHost flags private and link-local targets', () => {
    for (const h of [
      'localhost',
      'myhost.local',
      '0.0.0.0',
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '169.254.169.254',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12::1'
    ]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '192.169.0.1', '223.255.255.254']) {
      expect(isPrivateHost(h), h).toBe(false);
    }
  });

  it('safeUrl rejects private targets when blocking them', () => {
    expect(safeUrl('http://localhost:5000/x', true)).toBe('');
    expect(safeUrl('http://169.254.169.254/latest/meta-data', true)).toBe('');
    expect(safeUrl('http://10.0.0.1/', true)).toBe('');
    expect(safeUrl('http://[::1]:9000/', true)).toBe('');
    expect(safeUrl('ftp://example.com/x', true)).toBe('');
    expect(safeUrl('http://user:pass@example.com/', true)).toBe('');
    expect(safeUrl('not a url', true)).toBe('');
  });

  it('safeUrl allows LAN targets by default, but never link-local (cloud metadata)', () => {
    expect(safeUrl('http://127.0.0.1:9100/hook', false)).toBe('http://127.0.0.1:9100/hook');
    expect(safeUrl('http://192.168.1.20:8080/topic', false)).toBe('http://192.168.1.20:8080/topic');
    expect(safeUrl('http://169.254.169.254/latest/meta-data', false)).toBe('');
    expect(safeUrl('http://[fe80::1]/', false)).toBe('');
    expect(safeUrl('http://user:pass@192.168.1.2/', false)).toBe('');
    expect(safeUrl('https://hooks.example.com/abc', true)).toBe('https://hooks.example.com/abc');
    expect(safeUrl('http://8.8.8.8/cb', true)).toBe('http://8.8.8.8/cb');
  });
});

describe('webhook signing and log redaction', () => {
  it('signs the exact body with the timestamp', () => {
    const body = '{"event":"test"}';
    const want = crypto.createHmac('sha256', 's3cret').update(`1700000000.${body}`).digest('hex');
    expect(signBody('s3cret', '1700000000', body)).toBe(`sha256=${want}`);
    expect(signBody('s3cret', '1700000001', body)).not.toBe(`sha256=${want}`);
  });

  it('masks credential query parameters in logged URLs', () => {
    expect(redactUrl('/api/v1/webhooks/deploy/x?token=abc123')).toBe('/api/v1/webhooks/deploy/x?token=[REDACTED]');
    expect(redactUrl('/h?a=1&token=abc&b=2')).toBe('/h?a=1&token=[REDACTED]&b=2');
    expect(redactUrl('/h?Secret=x#frag')).toBe('/h?Secret=[REDACTED]#frag');
    expect(redactUrl('/api/stacks?tokenish=1')).toBe('/api/stacks?tokenish=1');
  });
});
