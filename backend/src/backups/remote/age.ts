/**
 * Encryption of off-site copies with a password, in the age format (https://age-encryption.org/v1): authenticated,
 * streamable, and readable without Docker Web UI (`age -d file.age > file`).
 */
import crypto from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

const VERSION = 'age-encryption.org/v1';
const CHUNK = 64 * 1024;
const TAG = 16;
const NONCE = 16;
/** 2^16 scrypt rounds (64 MB of memory): a guess takes noticeable time, a backup does not. */
const LOG_N = 16;
/** A file asking for more is refused instead of eating all memory. */
const MAX_LOG_N = 20;
const MAX_HEADER = 4096;

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');

function wrapKey(password: string, salt: Buffer, logN: number): Promise<Buffer> {
  const N = 2 ** logN;
  return new Promise((resolve, reject) =>
    crypto.scrypt(
      password,
      Buffer.concat([Buffer.from(`${VERSION}/scrypt`), salt]),
      32,
      { N, r: 8, p: 1, maxmem: 128 * N * 8 + 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key))
    )
  );
}

const hkdf = (key: Buffer, salt: Buffer, info: string) => Buffer.from(crypto.hkdfSync('sha256', key, salt, info, 32));
const headerMac = (fileKey: Buffer, header: string) =>
  crypto
    .createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header'))
    .update(header)
    .digest();

function seal(key: Buffer, nonce: Buffer, data: Buffer): Buffer {
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}

function open(key: Buffer, nonce: Buffer, sealed: Buffer): Buffer {
  const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  d.setAuthTag(sealed.subarray(-TAG));
  return Buffer.concat([d.update(sealed.subarray(0, -TAG)), d.final()]);
}

/** 11 bytes of counter, then whether this is the last chunk: none can be dropped, repeated or reordered. */
function chunkNonce(index: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  n.writeUIntBE(index, 5, 6);
  n[11] = last ? 1 : 0;
  return n;
}

/** Collects the input into chunks; `last` is only known once the input ends. */
abstract class Chunked extends Transform {
  private parts: Buffer[] = [];
  private length = 0;
  protected abstract readonly size: number;
  protected abstract chunk(data: Buffer, last: boolean): Buffer;

  protected add(data: Buffer): void {
    this.parts.push(data);
    this.length += data.length;
    // One byte more than a chunk: so there is at least one more to come.
    if (this.length <= this.size) return;
    let all = Buffer.concat(this.parts, this.length);
    while (all.length > this.size) {
      this.push(this.chunk(all.subarray(0, this.size), false));
      all = all.subarray(this.size);
    }
    this.parts = [all];
    this.length = all.length;
  }

  protected finish(): void {
    this.push(this.chunk(Buffer.concat(this.parts, this.length), true));
  }
}

class Encrypt extends Chunked {
  protected readonly size = CHUNK;
  private index = 0;

  constructor(
    head: Buffer,
    private readonly key: Buffer
  ) {
    super();
    this.push(head);
  }

  protected chunk(data: Buffer, last: boolean): Buffer {
    return seal(this.key, chunkNonce(this.index++, last), data);
  }

  override _transform(data: Buffer, _enc: BufferEncoding, done: TransformCallback) {
    this.add(data);
    done();
  }

  override _flush(done: TransformCallback) {
    this.finish();
    done();
  }
}

/** A stream that encrypts what is written to it, and how long its output is for `size` bytes of input. */
export async function encryptor(password: string, size: number): Promise<{ stream: Transform; size: number }> {
  const fileKey = crypto.randomBytes(16);
  const salt = crypto.randomBytes(16);
  const body = seal(await wrapKey(password, salt, LOG_N), Buffer.alloc(12), fileKey);
  const header = `${VERSION}\n-> scrypt ${b64(salt)} ${LOG_N}\n${b64(body)}\n---`;
  const nonce = crypto.randomBytes(NONCE);
  const head = Buffer.concat([Buffer.from(`${header} ${b64(headerMac(fileKey, header))}\n`), nonce]);
  return {
    stream: new Encrypt(head, hkdf(fileKey, nonce, 'payload')),
    size: head.length + size + TAG * Math.max(1, Math.ceil(size / CHUNK))
  };
}

class Decrypt extends Chunked {
  protected readonly size = CHUNK + TAG;
  private index = 0;
  private key: Buffer | null = null;
  private head: Buffer = Buffer.alloc(0);

  constructor(private readonly password: string) {
    super();
  }

  protected chunk(data: Buffer, last: boolean): Buffer {
    try {
      return open(this.key!, chunkNonce(this.index++, last), data);
    } catch {
      throw new Error('the encrypted file is damaged or incomplete');
    }
  }

  private async start(): Promise<void> {
    const mac = this.head.indexOf('\n--- ');
    const end = mac < 0 ? -1 : this.head.indexOf('\n', mac + 1);
    if (end < 0 || this.head.length < end + 1 + NONCE) {
      if (this.head.length > MAX_HEADER) throw new Error('not a file encrypted with a password');
      return;
    }
    const text = this.head.subarray(0, end).toString('latin1');
    const m = /^age-encryption\.org\/v1\n-> scrypt (\S+) (\d+)\n(\S+)\n--- (\S+)$/.exec(text);
    if (!m || Number(m[2]) > MAX_LOG_N) throw new Error('not a file encrypted with a password');
    let fileKey: Buffer;
    try {
      const key = await wrapKey(this.password, Buffer.from(m[1], 'base64'), Number(m[2]));
      fileKey = open(key, Buffer.alloc(12), Buffer.from(m[3], 'base64'));
    } catch {
      throw new Error('it was encrypted with another password');
    }
    const expected = headerMac(fileKey, text.slice(0, mac + 4));
    const given = Buffer.from(m[4], 'base64');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected))
      throw new Error('the encrypted file is damaged');
    this.key = hkdf(fileKey, this.head.subarray(end + 1, end + 1 + NONCE), 'payload');
    const rest = this.head.subarray(end + 1 + NONCE);
    this.head = Buffer.alloc(0);
    this.add(rest);
  }

  override _transform(data: Buffer, _enc: BufferEncoding, done: TransformCallback) {
    if (this.key) {
      try {
        this.add(data);
        done();
      } catch (err) {
        done(err as Error);
      }
      return;
    }
    this.head = Buffer.concat([this.head, data]);
    this.start().then(
      () => done(),
      (err: Error) => done(err)
    );
  }

  override _flush(done: TransformCallback) {
    try {
      if (!this.key) throw new Error('the encrypted file is incomplete');
      this.finish();
      done();
    } catch (err) {
      done(err as Error);
    }
  }
}

export const decryptor = (password: string): Transform => new Decrypt(password);
