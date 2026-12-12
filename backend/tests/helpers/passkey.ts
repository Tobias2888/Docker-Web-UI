import crypto from 'node:crypto';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();

/** Just enough CBOR for a passkey: small integers, byte and text strings, and maps. */
function cbor(v: number | string | Buffer | Map<number | string, unknown>): Buffer {
  const head = (major: number, n: number) =>
    n < 24
      ? Buffer.from([(major << 5) | n])
      : n < 256
        ? Buffer.from([(major << 5) | 24, n])
        : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return v < 0 ? head(1, -1 - v) : head(0, v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x as number)])]);
}

/** A passkey in software, answering like a browser on the given origin does. */
export class SoftPasskey {
  private id = crypto.randomBytes(16);
  private keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  private counter = 0;

  constructor(private origin: string) {}

  /** The same passkey used on another site. */
  on(origin: string): SoftPasskey {
    const other = new SoftPasskey(origin);
    other.id = this.id;
    other.keys = this.keys;
    other.counter = this.counter + 10;
    return other;
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  /** Flags: user present and verified, plus `extra`. */
  private authData(extra = 0): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.counter);
    return Buffer.concat([sha256(new URL(this.origin).hostname), Buffer.from([0x05 | extra]), counter]);
  }

  private answer(response: Record<string, unknown>) {
    const id = b64(this.id);
    return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response };
  }

  register(options: { challenge: string }) {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const cose = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, 'base64url')],
      [-3, Buffer.from(jwk.y!, 'base64url')]
    ]);
    const authData = Buffer.concat([
      this.authData(0x40),
      Buffer.alloc(16),
      Buffer.from([0, this.id.length]),
      this.id,
      cbor(cose)
    ]);
    const attestation = new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData]
    ]);
    return this.answer({
      clientDataJSON: b64(this.clientData('webauthn.create', options.challenge)),
      attestationObject: b64(cbor(attestation)),
      transports: ['internal']
    });
  }

  sign(options: { challenge: string }) {
    const clientData = this.clientData('webauthn.get', options.challenge);
    const authData = this.authData();
    const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.keys.privateKey);
    return this.answer({
      clientDataJSON: b64(clientData),
      authenticatorData: b64(authData),
      signature: b64(signature)
    });
  }
}
