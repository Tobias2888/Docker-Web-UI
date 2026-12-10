import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { firstFileContent, singleFileTar } from '../../src/dockerclient/tarStream';
import { cleanPath } from '../../src/dockerclient/volumeExplorer';

const collect = async (s: Readable): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

const meta = (name: string, size: number) => ({ name, size, mode: 0o600, uid: 1000, gid: 1000, mtime: 1700000000 });

/** Splits a buffer into small chunks, so parsing must cope with headers split across them. */
const chunked = (buf: Buffer, size = 37) =>
  Readable.from(Array.from({ length: Math.ceil(buf.length / size) }, (_, i) => buf.subarray(i * size, (i + 1) * size)));

describe('tarStream', () => {
  it('round-trips a file through a one-file archive', async () => {
    const content = Buffer.from('hello\0world\n'.repeat(100));
    const tar = await collect(singleFileTar(meta('a.txt', content.length), Readable.from([content])));
    expect(tar.length % 512).toBe(0);
    expect(await collect(chunked(tar).pipe(firstFileContent()))).toEqual(content);
  });

  it('handles long names (PAX) and empty files', async () => {
    const name = 'ü'.repeat(80) + '.conf';
    const tar = await collect(singleFileTar(meta(name, 0), Readable.from([])));
    expect((await collect(chunked(tar, 100).pipe(firstFileContent()))).length).toBe(0);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarstream-'));
    try {
      const body = Buffer.from('x=1\n');
      const archive = await collect(singleFileTar(meta(name, body.length), Readable.from([body])));
      fs.writeFileSync(path.join(dir, 'a.tar'), archive);
      execFileSync('tar', ['-xf', 'a.tar'], { cwd: dir });
      expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('x=1\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when the body does not match the announced size', async () => {
    await expect(collect(singleFileTar(meta('a', 10), Readable.from([Buffer.from('abc')])))).rejects.toThrow();
    await expect(collect(singleFileTar(meta('a', 2), Readable.from([Buffer.from('abc')])))).rejects.toThrow();
  });

  it('refuses archives whose first entry is a folder', async () => {
    const h = Buffer.alloc(512, 0);
    h.write('dir/', 0);
    h.write('0000000', 124);
    h.write('5', 156);
    await expect(collect(Readable.from([h, Buffer.alloc(1024)]).pipe(firstFileContent()))).rejects.toThrow(
      'Not a regular file'
    );
  });
});

describe('cleanPath', () => {
  it('keeps paths inside the volume', () => {
    expect(cleanPath('')).toBe('');
    expect(cleanPath('/')).toBe('');
    expect(cleanPath('a/b/')).toBe('a/b');
    expect(cleanPath('../../etc/passwd')).toBe('etc/passwd');
    expect(cleanPath('a/../../b')).toBe('b');
    expect(() => cleanPath('a\0b')).toThrow();
  });
});
