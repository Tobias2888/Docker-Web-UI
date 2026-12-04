import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const MAX_MEM = 128 * 1024 * 1024;

export type PasswordHash = { algorithm: 'scrypt'; n: number; r: number; p: number; salt: string; hash: string };

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAX_MEM });
  const enc = (b: Buffer) => b.toString('base64');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${enc(salt)}$${enc(hash)}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  const actual = crypto.scryptSync(password, salt, expected.length, { N: n, r: r, p: p, maxmem: MAX_MEM });
  return timingSafeEqual(actual, expected);
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function timingSafeEqual(a: Buffer | string, b: Buffer | string): boolean {
  const ba = typeof a === 'string' ? Buffer.from(a) : a;
  const bb = typeof b === 'string' ? Buffer.from(b) : b;
  if (ba.length !== bb.length) {
    return timingSafeSameLength(ba, bb);
  }
  return crypto.timingSafeEqual(ba, bb);
}

function timingSafeSameLength(a: Buffer, b: Buffer): boolean {
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    diff |= (a[Math.min(i, a.length - 1)] ?? 0) ^ (b[Math.min(i, b.length - 1)] ?? 0);
  }
  return diff === 0;
}

const encKeys = new Map<string, Buffer>();

function getEncKey(secret: string): Buffer {
  let key = encKeys.get(secret);
  if (!key) {
    key = crypto.createHash('sha256').update(secret).digest();
    encKeys.set(secret, key);
  }
  return key;
}

export function encryptSecret(plain: string, secret: string): string {
  const key = getEncKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('.');
}

export function decryptSecret(payload: string, secret: string): string {
  const key = getEncKey(secret);
  const [ivB64, tagB64, ctB64] = payload.split('.');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ct = Buffer.from(ctB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

export function hmacSign(secret: string, payload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function hmacVerify(secret: string, payload: string | Buffer, signature: string): boolean {
  const expected = hmacSign(secret, payload);
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
}
