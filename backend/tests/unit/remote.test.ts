import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as age from 'age-encryption';
import { decryptor, encryptor } from '../../src/backups/remote/age';
import { sign } from '../../src/backups/remote/s3';
import {
  download,
  HostKeyError,
  remoteName,
  testTarget,
  upload,
  withStore,
  type Target
} from '../../src/backups/remote';
import { ftpServer, PASSWORD, s3Server, sftpServer, USER, webdavServer, type FakeServer } from '../helpers/storage';

async function collect(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
/** In pieces of odd sizes, as from a network. */
function pieces(data: Buffer): Readable {
  const out: Buffer[] = [];
  for (let i = 0, n = 1; i < data.length; i += n, n = (n * 7 + 13) % 50_000) out.push(data.subarray(i, i + n));
  return Readable.from(out);
}
const CHUNK = 65536;

describe('encryption of off-site copies', () => {
  it.each([0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK])(
    'is readable by age and back, with the size known up front (%i bytes)',
    async (size) => {
      const plain = crypto.randomBytes(size);
      const enc = await encryptor('correct horse', size);
      const sealed = await collect(pieces(plain).pipe(enc.stream));
      expect(sealed.length).toBe(enc.size);
      const d = new age.Decrypter();
      d.addPassphrase('correct horse');
      expect(Buffer.from(await d.decrypt(sealed)).equals(plain)).toBe(true);
      expect((await collect(pieces(sealed).pipe(decryptor('correct horse')))).equals(plain)).toBe(true);
    }
  );

  it('reads what age made', async () => {
    const e = new age.Encrypter();
    e.setPassphrase('pw');
    e.setScryptWorkFactor(12);
    const sealed = Buffer.from(await e.encrypt('hello'));
    expect((await collect(pieces(sealed).pipe(decryptor('pw')))).toString()).toBe('hello');
  });

  it('notices a wrong password, a changed byte and a missing end', async () => {
    const plain = crypto.randomBytes(2 * CHUNK + 5);
    const enc = await encryptor('pw', plain.length);
    const sealed = await collect(pieces(plain).pipe(enc.stream));
    const read = (data: Buffer, pw = 'pw') => collect(Readable.from([data]).pipe(decryptor(pw)));
    await expect(read(sealed, 'other')).rejects.toThrow(/another password/);
    const changed = Buffer.from(sealed);
    changed[sealed.length - 100] ^= 1;
    await expect(read(changed)).rejects.toThrow(/damaged/);
    // Cut exactly between two chunks.
    await expect(read(sealed.subarray(0, sealed.length - 5 - 16))).rejects.toThrow(/damaged/);
    await expect(read(sealed.subarray(0, 50))).rejects.toThrow(/incomplete/);
  });
});

it('signs S3 requests as in the AWS documentation', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html, "GET Object"
  const { headers } = sign({
    method: 'GET',
    url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
    query: {},
    headers: { Range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    region: 'us-east-1',
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    now: new Date('2013-05-24T00:00:00Z')
  });
  expect(headers.authorization).toContain('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

describe('storage locations', () => {
  const servers: Record<string, FakeServer> = {};
  const targets: Record<string, Target> = {};
  beforeAll(async () => {
    Object.assign(servers, {
      webdav: await webdavServer(),
      s3: await s3Server(),
      sftp: await sftpServer(),
      ftp: await ftpServer()
    });
    const login = { username: USER, host: '127.0.0.1', folder: 'docker backups/x' };
    const secrets = { password: PASSWORD };
    const sftp = { ...login, port: servers.sftp.port };
    const seen = await testTarget({ kind: 'sftp', config: sftp, secrets }).catch((e: unknown) => e);
    expect(seen).toBeInstanceOf(HostKeyError);
    targets.sftp = { kind: 'sftp', config: { ...sftp, hostKey: (seen as HostKeyError).fingerprint }, secrets };
    targets.webdav = {
      kind: 'webdav',
      config: { ...login, url: `http://127.0.0.1:${servers.webdav.port}/dav/my%20files/` },
      secrets
    };
    targets.s3 = {
      kind: 's3',
      config: { ...login, url: `http://127.0.0.1:${servers.s3.port}`, bucket: 'backups', region: 'eu-test-1' },
      secrets
    };
    targets.ftp = { kind: 'ftp', config: { ...login, port: servers.ftp.port }, secrets };
  });
  afterAll(() => Object.values(servers).forEach((s) => s.close()));

  it.each(['sftp', 'webdav', 's3', 'ftp'])(
    '%s: stores, lists, reads and deletes',
    async (kind) => {
      for (const encryption of [undefined, 'secret']) {
        const target = { ...targets[kind], secrets: { ...targets[kind].secrets, encryption } };
        const { files } = servers[kind];
        await testTarget(target);
        expect(files.size).toBe(0);
        const folder = "1/web/2026-01-01_(it's)";
        // Over 16 MB: in parts for S3.
        const big = crypto.randomBytes(17 * 1024 * 1024 + 7);
        const names = [remoteName(target, 'big data.tar.gz'), remoteName(target, 'small')];
        await withStore(target, async (store) => {
          await upload(target, store, `${folder}/${names[0]}`, pieces(big), big.length);
          for (const text of ['first', 'second'])
            await upload(target, store, `${folder}/${names[1]}`, Readable.from([Buffer.from(text)]), text.length);
          expect((await store.list(folder)).sort()).toEqual(names);
          expect(await store.list('1/web')).toEqual([folder.split('/')[2]]);
          expect(await store.list('1/nothing')).toEqual([]);
          expect(await store.size('1/nothing')).toBeNull();
        });
        expect(files.size).toBe(2);
        if (encryption) expect([...files.values()].some((f) => f.includes('second'))).toBe(false);
        await withStore(target, async (store) => {
          expect((await collect(await download(target, store, `${folder}/${names[0]}`))).equals(big)).toBe(true);
          expect((await collect(await download(target, store, `${folder}/${names[1]}`))).toString()).toBe('second');
          await store.remove(folder, names);
          await store.remove(folder, names);
        });
        expect(files.size).toBe(0);
      }
    },
    60_000
  );

  it.each(['sftp', 'webdav', 's3', 'ftp'])('%s: says when the login is wrong', async (kind) => {
    const target = { ...targets[kind], secrets: { password: 'wrong' } };
    await expect(testTarget(target)).rejects.toThrow(/accept|password|incorrect|authentication|rejected|login/i);
  });

  it('finds the WebDAV folder of a Nextcloud from its address, and says what it needs to sign in', async () => {
    const cloud = await webdavServer('/cloud/remote.php/dav/files/u id', '/cloud');
    try {
      const target: Target = {
        kind: 'webdav',
        config: { url: `http://127.0.0.1:${cloud.port}/cloud/`, username: USER, folder: 'backups' },
        secrets: { password: PASSWORD }
      };
      await testTarget(target);
      await withStore(target, (store) => upload(target, store, 'a', Readable.from([Buffer.from('x')]), 1));
      expect([...cloud.files.keys()]).toEqual(['/cloud/remote.php/dav/files/u id/backups/a']);
      await expect(testTarget({ ...target, secrets: { password: 'wrong' } })).rejects.toThrow(/app password/);
    } finally {
      cloud.close();
    }
  });

  it('refuses a server whose host key changed', async () => {
    const config = { ...targets.sftp.config, hostKey: 'somethingelse' };
    const err = await testTarget({ ...targets.sftp, config }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostKeyError);
    expect((err as HostKeyError).changed).toBe(true);
  });

  it('fails and cleans up when the data breaks off', async () => {
    const broken = () =>
      Readable.from(
        (async function* () {
          yield Buffer.alloc(17 * 1024 * 1024);
          throw new Error('disk error');
        })()
      );
    for (const kind of ['sftp', 'webdav', 's3'])
      await withStore(targets[kind], async (store) => {
        await expect(upload(targets[kind], store, 'a/b', broken(), 18 * 1024 * 1024)).rejects.toThrow();
        expect(await store.size('a/b')).toBeNull();
      });
    expect((servers.s3 as Awaited<ReturnType<typeof s3Server>>).uploads.size).toBe(0);
  }, 30_000);
});
