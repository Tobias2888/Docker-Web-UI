/**
 * Just enough tar to move one file in and out of a container through Docker's archive API, streaming the
 * file's bytes rather than holding them in memory.
 */
import { PassThrough, Transform, type Readable, type TransformCallback } from 'node:stream';

const BLOCK = 512;

export interface TarEntryMeta {
  name: string;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
}

function header(name: string, typeflag: string, meta: Omit<TarEntryMeta, 'name'>): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  const put = (s: string, offset: number, len: number, enc: BufferEncoding = 'ascii') => h.write(s, offset, len, enc);
  const octal = (n: number, len: number) =>
    Math.max(0, Math.floor(n))
      .toString(8)
      .padStart(len - 1, '0') + '\0';
  put(name, 0, 100, 'utf8');
  put(octal(meta.mode & 0o7777, 8), 100, 8);
  put(octal(meta.uid, 8), 108, 8);
  put(octal(meta.gid, 8), 116, 8);
  put(octal(meta.size, 12), 124, 12);
  put(octal(meta.mtime, 12), 136, 12);
  put('        ', 148, 8); // the checksum is computed with this field as spaces
  put(typeflag, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK, 0);

/** A PAX record `"<len> path=<name>\n"`, whose length counts its own digits. */
function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const base = Buffer.byteLength(body);
  let len = base + String(base).length;
  while (base + String(len).length !== len) len = base + String(len).length;
  return Buffer.from(`${len}${body}`, 'utf8');
}

/**
 * A tar archive holding one file whose content is `body`, exactly `meta.size` bytes long. Names over 99 bytes
 * get a PAX header. The returned stream fails if the body is shorter or longer than announced.
 */
export function singleFileTar(meta: TarEntryMeta, body: Readable): Readable {
  const out = new PassThrough();
  const fields = { size: meta.size, mode: meta.mode, uid: meta.uid, gid: meta.gid, mtime: meta.mtime };
  if (Buffer.byteLength(meta.name) > 99) {
    const pax = paxRecord('path', meta.name);
    out.write(header('PaxHeader', 'x', { ...fields, size: pax.length, mode: 0o644 }));
    out.write(Buffer.concat([pax, padding(pax.length)]));
  }
  out.write(header(Buffer.byteLength(meta.name) > 99 ? 'longname' : meta.name, '0', fields));
  let sent = 0;
  body.on('data', (chunk: Buffer) => {
    sent += chunk.length;
    if (sent > meta.size) {
      body.destroy();
      out.destroy(new Error('The file is larger than announced'));
      return;
    }
    if (!out.write(chunk)) {
      body.pause();
      out.once('drain', () => body.resume());
    }
  });
  body.once('end', () => {
    if (sent !== meta.size) return void out.destroy(new Error('The upload ended early'));
    out.end(Buffer.concat([padding(meta.size), Buffer.alloc(BLOCK * 2, 0)]));
  });
  body.once('error', (err) => out.destroy(err));
  return out;
}

/**
 * Passes on the content of the first regular file in a tar stream and ends after it (destroying the source).
 * Fails if the archive holds anything else first (a folder, for instance).
 */
export function firstFileContent(): Transform {
  let buf: Buffer = Buffer.alloc(0);
  /** Bytes still to pass on (file) or to skip (PAX / GNU long-name data and its padding). */
  let remaining = 0;
  let mode = 'header' as 'header' | 'skip' | 'file' | 'done';
  let source: Readable | null = null;

  // A function, as TypeScript does not see `finish` change `mode` inside the loop.
  const done = () => mode === 'done';
  const finish = (self: Transform) => {
    mode = 'done';
    self.push(null);
    source?.unpipe(self);
    source?.destroy();
  };

  const t = new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      if (mode === 'done') return cb();
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        while (!done()) {
          if (mode === 'header') {
            if (buf.length < BLOCK) break;
            const h = buf.subarray(0, BLOCK);
            buf = buf.subarray(BLOCK);
            if (h.every((b) => b === 0)) throw new Error('The archive holds no file');
            const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
            const type = String.fromCharCode(h[156] || 0x30);
            if (type === '0' || type === '7') {
              mode = 'file';
              remaining = size;
              if (remaining === 0) finish(this);
            } else if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
              mode = 'skip';
              remaining = size + padding(size).length;
            } else {
              throw new Error('Not a regular file');
            }
          } else {
            if (buf.length === 0) break;
            const n = Math.min(remaining, buf.length);
            if (mode === 'file') this.push(buf.subarray(0, n));
            buf = buf.subarray(n);
            remaining -= n;
            if (remaining > 0) break;
            if (mode === 'file') finish(this);
            else mode = 'header';
          }
        }
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    flush(cb) {
      cb(mode === 'done' ? null : new Error('The archive ended early'));
    }
  });
  t.on('pipe', (src: Readable) => (source = src));
  return t;
}
