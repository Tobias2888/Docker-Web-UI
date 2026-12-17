/** Cloud drives through rclone. Needs the rclone program: RCLONE_PATH, or `rclone` on the PATH; skipped without. */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { download, remoteName, testTarget, upload, withStore, type Target } from '../../src/backups/remote';
import {
  describeFailure,
  finishSignIn,
  obscure,
  parseSection,
  protonSection,
  startSignIn,
  takeSignIn,
  cancelSignIn
} from '../../src/backups/remote/rclone';
import { PASSWORD, USER, webdavServer, type FakeServer } from '../helpers/storage';

const installed = spawnSync(config.rclonePath, ['version']).status === 0;

async function collect(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

describe('rclone settings', () => {
  it('reads a section of rclone.conf, and says what is wrong with one', () => {
    expect(parseSection('[pcloud]\ntype = pcloud\n# comment\ntoken = {"a": "b = c"}\n')).toEqual({
      type: 'pcloud',
      token: '{"a": "b = c"}'
    });
    expect(() => parseSection('token = x')).toThrow(/type = /);
    expect(() => parseSection('[a]\ntype = x\n[b]\ntype = y')).toThrow(/one remote/);
    expect(() => parseSection('type = x\nnonsense')).toThrow(/not a setting/);
  });

  it('tells what went wrong in a few words', () => {
    expect(
      describeFailure('2026/12/17 10:00:00 ERROR : x: oauth2: "invalid_grant" "Token has been expired"\n')
    ).toMatch(/sign in again/);
    expect(describeFailure('2026/12/17 10:00:00 CRITICAL: Failed to create file system: disk full\n')).toBe(
      'Failed to create file system: disk full'
    );
  });
});

describe.skipIf(!installed)('cloud drives through rclone', () => {
  let dav: FakeServer;
  let target: Target;
  beforeAll(async () => {
    dav = await webdavServer();
    const settings = [
      'type = webdav',
      `url = http://127.0.0.1:${dav.port}/dav/my%20files`,
      'vendor = other',
      `user = ${USER}`,
      `pass = ${await obscure(PASSWORD)}`
    ].join('\n');
    target = {
      kind: 'rclone',
      config: { provider: 'other', folder: 'docker backups/x' },
      secrets: { rclone: JSON.stringify(parseSection(settings)) }
    };
  });
  afterAll(() => dav.close());

  it('stores, lists, reads and deletes, also encrypted', async () => {
    for (const encryption of [undefined, 'secret']) {
      const t = { ...target, secrets: { ...target.secrets, encryption } };
      await testTarget(t);
      const big = crypto.randomBytes(5 * 1024 * 1024 + 3);
      const name = remoteName(t, 'big data.tar.gz');
      const folder = "1/web/2026-01-01_(it's)";
      await withStore(t, async (store) => {
        expect(await store.list(folder)).toEqual([]);
        expect(await store.size(`${folder}/${name}`)).toBeNull();
        await upload(
          t,
          store,
          `${folder}/${name}`,
          Readable.from([big.subarray(0, 1000), big.subarray(1000)]),
          big.length
        );
        expect(await store.list(folder)).toEqual([name]);
        expect(await store.list('1/web')).toEqual([folder.split('/')[2]]);
        expect((await collect(await download(t, store, `${folder}/${name}`))).equals(big)).toBe(true);
        await expect(collect(await store.get(`${folder}/missing`))).rejects.toThrow(/not found|404/i);
        await store.remove(folder, [name]);
        await store.remove(folder, [name]);
      });
      expect(dav.files.size).toBe(0);
      if (encryption) expect(name).toMatch(/\.age$/);
    }
  }, 60_000);

  it('says when the login is wrong', async () => {
    const section = { ...JSON.parse(target.secrets.rclone!), pass: await obscure('wrong') };
    await expect(testTarget({ ...target, secrets: { rclone: JSON.stringify(section) } })).rejects.toThrow(/401|auth/i);
  });

  it('hands back what rclone saved, without a two-factor code that was used', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwui-rclone-test-'));
    try {
      let saved: string | undefined;
      const t: Target = {
        kind: 'rclone',
        config: { provider: 'other', folder: dir },
        secrets: { rclone: JSON.stringify({ type: 'local', '2fa': '123456', client_uid: 'session' }) },
        onChange: (s) => void (saved = s.rclone)
      };
      await testTarget(t);
      expect(JSON.parse(saved!)).toEqual({ type: 'local', client_uid: 'session' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('signs in to Proton Drive again only with a new password or code', async () => {
    await expect(protonSection(null, { username: 'me@proton.me' })).rejects.toThrow(/password/);
    const first = await protonSection(null, { username: 'me@proton.me', password: 'pw', code: '123456' });
    expect(first).toMatchObject({ type: 'protondrive', username: 'me@proton.me', '2fa': '123456' });
    expect(first.password).not.toBe('pw');
    const session = { ...first, client_uid: 'u', client_access_token: 'a' };
    delete session['2fa'];
    expect(await protonSection(session, { username: 'me@proton.me' })).toEqual(session);
    const again = await protonSection(session, { username: 'me@proton.me', code: '654321' });
    expect(again).toEqual({ ...first, '2fa': '654321' });
    await expect(protonSection(session, { username: 'other@proton.me' })).rejects.toThrow(/password/);
  });

  it('signs in through the browser, with the address it ends on pasted back', async () => {
    // A provider that allows everything: its page sends the browser straight back, with a code.
    const provider = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/auth') {
        const back = new URL(url.searchParams.get('redirect_uri')!);
        back.searchParams.set('state', url.searchParams.get('state')!);
        back.searchParams.set('code', 'the-code');
        return res.writeHead(302, { location: back.href }).end();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'AT', refresh_token: 'RT', token_type: 'Bearer', expires_in: 3600 }));
    });
    await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    try {
      const options = { auth_url: `${base}/auth`, token_url: `${base}/token`, client_id: 'id', client_secret: 's' };
      const { id, url } = await startSignIn('drive', options);
      expect(url).toContain(`${base}/auth?`);
      expect(new URL(url).searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive');
      const back = (await fetch(url, { redirect: 'manual' })).headers.get('location')!;
      await expect(finishSignIn(id, 'http://127.0.0.1:53682/?state=x')).rejects.toThrow(/no code/);
      await expect(finishSignIn(id, 'http://127.0.0.1:53682/?state=old&code=c')).rejects.toThrow(/another sign-in/);
      await expect(finishSignIn('other', back)).rejects.toThrow(/start it again/);
      await finishSignIn(id, back);
      expect(JSON.parse(takeSignIn(id, 'drive').token)).toMatchObject({ access_token: 'AT', refresh_token: 'RT' });
      expect(() => takeSignIn(id, 'drive')).toThrow(/again/);

      const second = await startSignIn('dropbox', options);
      await expect(finishSignIn(second.id, `http://127.0.0.1:53682/?error=access_denied`)).rejects.toThrow(
        /did not allow it: access_denied/
      );
    } finally {
      cancelSignIn();
      provider.close();
    }
  }, 30_000);
});
