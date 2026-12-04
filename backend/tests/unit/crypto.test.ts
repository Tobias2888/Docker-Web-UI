import { describe, it, expect } from 'vitest';
import {
  hashPassword,
  verifyPassword,
  randomToken,
  hashToken,
  timingSafeEqual,
  encryptSecret,
  decryptSecret,
  hmacSign,
  hmacVerify
} from '../../src/lib/crypto';

describe('crypto', () => {
  it('hashes and verifies passwords', () => {
    const h = hashPassword('correct horse battery staple');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('correct horse battery staple', h)).toBe(true);
    expect(verifyPassword('wrong', h)).toBe(false);
    expect(verifyPassword('x', 'garbage')).toBe(false);
    expect(verifyPassword('x', 'scrypt$16384$8$1$AAAA$AAAA$extra')).toBe(false);
    expect(h).not.toContain('correct');
  });

  it('produces distinct salts per hash', () => {
    expect(hashPassword('p') !== hashPassword('p')).toBe(true);
  });

  it('tokens are random hex and hashed one-way', () => {
    const a = randomToken(32);
    const b = randomToken(32);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).not.toContain(a);
  });

  it('timingSafeEqual handles mismatched lengths', () => {
    expect(timingSafeEqual('abcd', 'abcd')).toBe(true);
    expect(timingSafeEqual('abcd', 'abce')).toBe(false);
    expect(timingSafeEqual('abcd', 'abc')).toBe(false);
    expect(timingSafeEqual(Buffer.from('xy'), 'xy')).toBe(true);
  });

  it('encrypt/decrypt roundtrip and rejects tampering', () => {
    const enc = encryptSecret('super-secret-value', 'k1');
    expect(enc.split('.').length).toBe(3);
    expect(enc).not.toContain('super-secret-value');
    expect(decryptSecret(enc, 'k1')).toBe('super-secret-value');
    expect(() => decryptSecret(enc, 'k2')).toThrow();
    const [iv, tag, ct] = enc.split('.');
    const tampered = [iv, tag, Buffer.from('rot').toString('base64') + ct.slice(4)].join('.');
    expect(() => decryptSecret(tampered, 'k1')).toThrow();
  });

  it('hmac signs and verifies authentically', () => {
    const sig = hmacSign('sec', 'payload');
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(hmacVerify('sec', 'payload', sig)).toBe(true);
    expect(hmacVerify('sec', 'payload', hmacSign('sec', 'other'))).toBe(false);
    expect(hmacVerify('other', 'payload', sig)).toBe(false);
  });
});
