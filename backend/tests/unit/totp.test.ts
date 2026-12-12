import { afterEach, describe, expect, it, vi } from 'vitest';
import { base32Decode, base32Encode, newTotpSecret, totpCode, totpStep, totpUri } from '../../src/lib/totp';
import { TtlStore } from '../../src/lib/ttlStore';

describe('totp', () => {
  // RFC 6238, appendix B (SHA-1), cut to six digits.
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('matches the test vectors of the RFC', () => {
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect([59, 1111111109, 1234567890, 20000000000].map((s) => totpCode(secret, s * 1000))).toEqual([
      '287082',
      '081804',
      '005924',
      '353130'
    ]);
  });

  it('round-trips secrets through base32', () => {
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Encode(base32Decode(s))).toBe(s);
  });

  it('accepts codes one step early or late, and says which step they belong to', () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30_000);
    const at = (d: number) => totpStep(secret, totpCode(secret, now + d * 30_000), now);
    expect([-2, -1, 0, 1, 2].map(at)).toEqual([null, step - 1, step, step + 1, null]);
    for (const bad of ['', '12345', '1234567', 'abcdef', `${totpCode(secret, now)}0`])
      expect(totpStep(secret, bad, now)).toBeNull();
  });

  it('names the account in the QR code', () => {
    expect(totpUri('ABC', 'a b@example.com', 'Docker Web UI')).toBe(
      'otpauth://totp/Docker%20Web%20UI:a%20b%40example.com?secret=ABC&issuer=Docker%20Web%20UI'
    );
  });
});

describe('TtlStore', () => {
  afterEach(() => void vi.useRealTimers());

  it('forgets values after their time, once taken, and the oldest when full', () => {
    vi.useFakeTimers();
    const store = new TtlStore<number>(1000, 2);
    store.set('a', 1);
    expect(store.take('a')).toBe(1);
    expect(store.take('a')).toBeUndefined();
    store.set('b', 2);
    store.set('c', 3);
    store.set('d', 4);
    expect([store.get('b'), store.get('c'), store.get('d')]).toEqual([undefined, 3, 4]);
    vi.advanceTimersByTime(1001);
    expect(store.get('d')).toBeUndefined();
  });
});
