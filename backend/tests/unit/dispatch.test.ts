import { describe, it, expect } from 'vitest';
import { safeUrl, isPrivateHost } from '../../src/notifications/dispatch';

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

  it('safeUrl rejects private/IP-literal targets in production', () => {
    expect(safeUrl('http://localhost:5000/x', true)).toBe('');
    expect(safeUrl('http://169.254.169.254/latest/meta-data', true)).toBe('');
    expect(safeUrl('http://10.0.0.1/', true)).toBe('');
    expect(safeUrl('http://[::1]:9000/', true)).toBe('');
    expect(safeUrl('ftp://example.com/x', true)).toBe('');
    expect(safeUrl('http://user:pass@example.com/', true)).toBe('');
    expect(safeUrl('not a url', true)).toBe('');
  });

  it('safeUrl allows local targets outside production and public targets always', () => {
    expect(safeUrl('http://127.0.0.1:9100/hook', false)).toBe('http://127.0.0.1:9100/hook');
    expect(safeUrl('https://hooks.example.com/abc', true)).toBe('https://hooks.example.com/abc');
    expect(safeUrl('http://8.8.8.8/cb', true)).toBe('http://8.8.8.8/cb');
  });
});
