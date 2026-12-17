/**
 * Docker Web UI's own backup, its off-site copies, and starting over from them. Needs no Docker if
 * TEST_DATABASE_URLS names two empty Postgres databases, separated by a space.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient } from '../helpers/client';
import {
  bootServer,
  freePort,
  provisionPostgres,
  runCleanup,
  waitForCondition,
  type ServerHandle
} from '../helpers/env';
import { PASSWORD as STORE_PASSWORD, USER, webdavServer, type FakeServer } from '../helpers/storage';

const PASSWORD = 'S3cure-Passw0rd!';
const YAML = 'services:\n  web:\n    image: nginx:1.25-alpine\n    mem_limit: 64m\n    cpus: 0.1\n';
const NO_DOCKER = '/nonexistent/docker.sock';

describe('backup of Docker Web UI itself', () => {
  let databases: string[];
  let store: FakeServer;
  let server: ServerHandle;
  let admin: ApiClient;

  const ok = async (method: string, url: string, body?: unknown, client = admin) => {
    const r = await client.req(method, url, body as any);
    expect(r.status, `${method} ${url}: ${JSON.stringify(r.json)}`).toBe(200);
    return r.json;
  };
  const boot = async (databaseUrl: string, from?: ServerHandle) => {
    const handle = await bootServer({
      databaseUrl,
      port: await freePort(),
      dockerSocket: NO_DOCKER,
      dataDir: from?.dataDir,
      appSecret: from?.appSecret
    });
    server = handle;
    admin = new ApiClient(handle.url);
    return handle;
  };
  const gone = (pid: number) =>
    waitForCondition(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 15000);
  const target = (over: object = {}) => ({
    name: 'nas',
    kind: 'webdav',
    config: { url: `http://127.0.0.1:${store.port}/dav/my%20files`, username: USER, folder: 'dwui' },
    secrets: { password: STORE_PASSWORD, encryption: 'off-site secret' },
    ...over
  });
  const login = (email: string) => ok('POST', '/api/auth/login', { email, password: PASSWORD });

  beforeAll(async () => {
    const given = process.env.TEST_DATABASE_URLS?.split(' ');
    databases = given ?? [(await provisionPostgres()).url, (await provisionPostgres()).url];
    store = await webdavServer();
    await boot(databases[0]);
    await ok('POST', '/api/auth/setup', { email: 'first@example.com', name: 'First', password: PASSWORD });
    await ok('POST', '/api/stacks', { name: 'web' });
    await ok('PUT', '/api/stacks/web/env', { env: 'SECRET=größe "1"\\n\nB=2\n' });
    await ok('PUT', '/api/stacks/web/manifest', { yaml: YAML });
  }, 120000);

  afterAll(async () => {
    await runCleanup();
    store?.close();
  });

  let name = '';

  it('adds a storage location only if it works, and never shows its secrets', async () => {
    const wrong = await admin.req('POST', '/api/backup-targets', target({ secrets: { password: 'wrong' } }));
    expect(wrong.status).toBe(422);
    expect(wrong.json.error.message).toMatch(/user name and password/);
    const t = await ok('POST', '/api/backup-targets', target());
    expect(t.saved).toEqual(['password', 'encryption']);
    expect(JSON.stringify(await ok('GET', '/api/backup-targets'))).not.toContain('secret"');
    expect(store.files.size).toBe(0);
    // A saved password must not be sent to another host.
    const moved = target({ config: { url: 'http://127.0.0.1:1/', username: USER }, secrets: {} });
    expect((await admin.req('PUT', `/api/backup-targets/${t.id}`, moved)).json.error.message).toMatch(/again/);
    await ok('PUT', `/api/backup-targets/${t.id}`, target({ secrets: {} }));
  });

  it('backs itself up and copies that off-site, encrypted', async () => {
    ({ name } = await ok('POST', '/api/app-backups'));
    await waitForCondition(async () => {
      const { backups } = await ok('GET', '/api/app-backups');
      return backups[0]?.copies[0]?.status === 'done';
    }, 15000);
    const [file] = [...store.files];
    expect(file[0]).toBe(`/dav/my files/dwui/app/${name}/docker-web-ui.json.gz.age`);
    expect(file[1].subarray(0, 21).toString()).toBe('age-encryption.org/v1');
  });

  it('goes back to a backup, undoing everything since', async () => {
    await ok('POST', '/api/stacks', { name: 'later' });
    await ok('PUT', '/api/stacks/web/manifest', { yaml: YAML.replace('64m', '128m') });
    await ok('POST', `/api/app-backups/${name}/restore`, {});
    await gone(server.pid);
    await boot(databases[0], server);
    await login('first@example.com');
    expect((await ok('GET', '/api/stacks')).stacks.map((s: any) => s.name)).toEqual(['web']);
    const web = await ok('GET', '/api/stacks/web');
    expect(web.manifest).toBe(YAML);
    expect(web.env).toBe('SECRET=größe "1"\\n\nB=2\n');
    // New rows get new ids, and the state from before the restore was kept.
    await ok('POST', '/api/stacks', { name: 'new' });
    const { backups } = await ok('GET', '/api/app-backups');
    expect(backups.map((b: any) => b.kind)).toEqual(['restore', 'manual']);
  }, 60000);

  it('refuses damaged, foreign and incomplete backups', async () => {
    const upload = async (data: Buffer) => {
      const r = await fetch(`${server.url}/api/app-backups/upload`, {
        method: 'POST',
        headers: { cookie: admin.cookieHeader(), 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(data)
      });
      return { status: r.status, json: (await r.json()) as any };
    };
    const file = fs.readFileSync(path.join(server.dataDir, 'backups', 'app', name, 'docker-web-ui.json.gz'));
    const lines = zlib.gunzipSync(file).toString().trimEnd().split('\n');
    const pack = (l: string[]) => zlib.gzipSync(`${l.join('\n')}\n`);
    expect((await upload(Buffer.from('hello'))).status).toBe(422);
    expect((await upload(zlib.gzipSync('{"a":1}\n'))).json.error.message).toMatch(/not a backup/);
    expect((await upload(file.subarray(0, file.length / 2))).status).toBe(422);
    expect((await upload(pack(lines.slice(0, -1)))).json.error.message).toMatch(/not complete/);
    expect((await ok('GET', '/api/app-backups')).backups).toHaveLength(2);

    const header = JSON.parse(lines[0]);
    const newer = { ...header, version: '99.0.0', migrations: [...header.migrations, '999_future.sql'] };
    const added = await upload(pack([JSON.stringify(newer), ...lines.slice(1)]));
    expect(added.status).toBe(200);
    const r = await admin.req('POST', `/api/app-backups/${added.json.name}/restore`, {});
    expect(r.json.error.message).toMatch(/99\.0\.0/);
    await ok('DELETE', `/api/app-backups/${added.json.name}`);
  }, 30000);

  it('restores a backup from before the last migration', async () => {
    const file = fs.readFileSync(path.join(server.dataDir, 'backups', 'app', name, 'docker-web-ui.json.gz'));
    const lines = zlib.gunzipSync(file).toString().trimEnd().split('\n');
    const header = JSON.parse(lines[0]);
    header.migrations = header.migrations.filter((m: string) => m < '011');
    const out = [JSON.stringify(header)];
    const added = ['backup_include', 'backup_offsite'];
    let skip = false;
    let rows = 0;
    for (const line of lines.slice(1)) {
      if (line.startsWith('#')) {
        const meta = JSON.parse(line.slice(1));
        if (meta.end) out.push(`#${JSON.stringify({ end: true, rows })}`);
        skip = ['backup_targets', 'backup_copies', 'app_settings'].includes(meta.table);
        if (!meta.end && !skip)
          out.push(`#${JSON.stringify({ ...meta, columns: meta.columns.filter((c: string) => !added.includes(c)) })}`);
      } else if (!skip) {
        rows++;
        out.push(line);
      }
    }
    const r = await fetch(`${server.url}/api/app-backups/upload`, {
      method: 'POST',
      headers: { cookie: admin.cookieHeader(), 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(zlib.gzipSync(`${out.join('\n')}\n`))
    });
    const { name: old } = (await r.json()) as any;
    await ok('POST', `/api/app-backups/${old}/restore`, {});
    await gone(server.pid);
    await boot(databases[0], server);
    await login('first@example.com');
    expect((await ok('GET', '/api/stacks/web')).manifest).toBe(YAML);
    expect((await ok('GET', '/api/backup-targets')).targets).toEqual([]);
  }, 60000);

  it('starts over on a new server from the off-site copy', async () => {
    const { appSecret } = server;
    process.kill(server.pid, 'SIGKILL');
    // Another secret first: the admin is told, and nothing has happened.
    const fresh = await boot(databases[1]);
    await ok('POST', '/api/auth/setup', { email: 'new@example.com', name: 'New', password: PASSWORD });
    const t = await ok('POST', '/api/backup-targets', target());
    const { backups } = await ok('GET', `/api/backup-targets/${t.id}/app-backups`);
    expect(backups.map((b: any) => b.name)).toContain(name);
    await ok('POST', `/api/backup-targets/${t.id}/app-backups/${name}/fetch`);
    const refused = await admin.req('POST', `/api/app-backups/${name}/restore`, {});
    expect(refused.json.error.code).toBe('OTHER_SECRET');

    process.kill(fresh.pid, 'SIGTERM');
    await gone(fresh.pid);
    await boot(databases[1], { ...fresh, appSecret });
    await login('new@example.com');
    await ok('POST', `/api/app-backups/${name}/restore`, {});
    await gone(server.pid);
    await boot(databases[1], server);
    expect((await admin.req('POST', '/api/auth/login', { email: 'new@example.com', password: PASSWORD })).status).toBe(
      401
    );
    await login('first@example.com');
    expect((await ok('GET', '/api/stacks/web')).env).toContain('größe');
    expect((await ok('GET', '/api/backup-targets')).targets[0].saved).toEqual(['password', 'encryption']);
  }, 90000);

  it('lists devices and signs them out, and only an own one', async () => {
    const phone = new ApiClient(server.url);
    await ok('POST', '/api/auth/login', { email: 'first@example.com', password: PASSWORD }, phone);
    // The phone signed in three days ago and was put away for an hour: opening the site again is a new visit.
    const db = new pg.Client({ connectionString: databases[1] });
    await db.connect();
    await db.query(
      `UPDATE sessions SET created_at = now() - interval '3 days', visited_at = now() - interval '3 days',
         last_seen_at = now() - interval '1 hour' WHERE id = (SELECT max(id) FROM sessions)`
    );
    await db.end();
    await ok('GET', '/api/auth/me', undefined, phone);
    const { sessions } = await ok('GET', '/api/auth/sessions');
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s: any) => !s.current);
    expect(Date.now() - Date.parse(other.createdAt)).toBeGreaterThan(2 * 86400_000);
    expect(Date.now() - Date.parse(other.visitedAt)).toBeLessThan(60_000);
    const own = sessions.find((s: any) => s.current);
    expect((await admin.req('DELETE', `/api/auth/sessions/${own.id}`)).status).toBe(400);
    await ok('DELETE', `/api/auth/sessions/${other.id}`);
    expect((await phone.req('GET', '/api/auth/me')).status).toBe(401);
    expect((await admin.req('DELETE', `/api/auth/sessions/${other.id}`)).status).toBe(404);
    await ok('POST', '/api/auth/login', { email: 'first@example.com', password: PASSWORD }, phone);
    expect(await ok('POST', '/api/auth/sessions/revoke-others')).toEqual({ ended: 1 });
    expect((await phone.req('GET', '/api/auth/me')).status).toBe(401);
    await ok('GET', '/api/auth/me');
  });

  it('deletes off-site copies along with a backup', async () => {
    const before = store.files.size;
    expect(before).toBeGreaterThan(0);
    const { backups } = await ok('GET', '/api/app-backups');
    const { name: extra } = await ok('POST', '/api/app-backups');
    await waitForCondition(async () => {
      const list = (await ok('GET', '/api/app-backups')).backups;
      return list.find((b: any) => b.name === extra).copies[0]?.status === 'done';
    }, 15000);
    await ok('DELETE', `/api/app-backups/${extra}`);
    await waitForCondition(() => store.files.size === before, 15000);
    expect((await ok('GET', '/api/app-backups')).backups).toHaveLength(backups.length);
  }, 40000);

  it.skipIf(spawnSync(process.env.RCLONE_PATH || 'rclone', ['version']).status !== 0)(
    'copies to a cloud drive through rclone, and keeps its settings secret',
    async () => {
      const rclone = (body: object) => ({
        name: 'cloud',
        kind: 'rclone',
        config: { provider: 'other', folder: 'cloud' },
        ...body
      });
      const pass = execFileSync(process.env.RCLONE_PATH || 'rclone', ['obscure', STORE_PASSWORD])
        .toString()
        .trim();
      const settings = ['type = webdav', `url = ${target().config.url}`, `user = ${USER}`, `pass = ${pass}`].join('\n');
      expect((await admin.req('POST', '/api/backup-targets', rclone({}))).json.error.message).toMatch(/paste/);
      const t = await ok('POST', '/api/backup-targets', rclone({ secrets: { rcloneConfig: settings } }));
      expect(t.saved).toEqual(['rclone']);
      expect(JSON.stringify(await ok('GET', '/api/backup-targets'))).not.toContain(pass);
      // Saved as it was, without pasting the settings again.
      await ok('PUT', `/api/backup-targets/${t.id}`, rclone({ secrets: { encryption: 'cloud secret' } }));

      const { name: added } = await ok('POST', '/api/app-backups');
      await waitForCondition(async () => {
        const b = (await ok('GET', '/api/app-backups')).backups.find((x: any) => x.name === added);
        return b.copies.length === 2 && b.copies.every((c: any) => c.status === 'done');
      }, 30000);
      const copy = store.files.get(`/dav/my files/cloud/app/${added}/docker-web-ui.json.gz.age`);
      expect(copy?.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    },
    60000
  );

  it('shows where every backup is, and copies, syncs and deletes them place by place', async () => {
    const second = await webdavServer();
    try {
      const nas2 = await ok('POST', '/api/backup-targets', {
        name: 'nas2',
        kind: 'webdav',
        config: { url: `http://127.0.0.1:${second.port}/dav/my%20files`, username: USER, folder: 'other' },
        secrets: { password: STORE_PASSWORD, encryption: 'another secret' }
      });
      const view = () => ok('GET', '/api/backup-manager');
      const act = (what: string, folder: string, place: string | number) =>
        admin.req('POST', `/api/backup-manager/${what}`, { folder, place });
      const at = async (folder: string, place: string | number) =>
        (await view()).backups.find((b: any) => b.folder === folder)?.places[place]?.state;
      const settled = (folder: string, place: string | number, state: string) =>
        waitForCondition(async () => (await at(folder, place)) === state, 20000, 200);

      const { places, backups } = await view();
      expect(places.map((p: any) => p.name).slice(0, 2)).toEqual(['This server', 'cloud']);
      const own = backups.filter((b: any) => b.group === 'Docker Web UI' && b.places[nas2.id].state === 'missing');
      expect(own.length).toBeGreaterThan(1);
      const [a, b] = own.map((x: any) => x.folder);

      // Here → nas2, encrypted with nas2's own password.
      expect((await act('copy', a, nas2.id)).status).toBe(200);
      await settled(a, nas2.id, 'present');
      expect(second.files.has(`/dav/my files/other/${a}/docker-web-ui.json.gz.age`)).toBe(true);

      // Only at the first location: from there to nas2, through here, and nothing stays here.
      await act('copy', b, 1);
      await settled(b, 1, 'present');
      expect((await act('delete', b, 'local')).status).toBe(200);
      expect(await at(b, 'local')).toBe('missing');
      expect((await ok('GET', '/api/app-backups')).backups.some((x: any) => `app/${x.name}` === b)).toBe(false);
      await act('copy', b, nas2.id);
      await settled(b, nas2.id, 'present');
      expect(await at(b, 'local')).toBe('missing');
      // And back here.
      await act('copy', b, 'local');
      await settled(b, 'local', 'present');
      expect((await ok('GET', '/api/app-backups')).backups.some((x: any) => `app/${x.name}` === b)).toBe(true);

      // The last complete copy is not deleted by mistake.
      await act('delete', b, 1);
      await settled(b, 1, 'missing');
      await act('delete', b, nas2.id);
      await settled(b, nas2.id, 'missing');
      const last = await act('delete', b, 'local');
      expect(last.status).toBe(409);
      expect(last.json.error.message).toMatch(/only complete copy/);

      // A check finds what is gone, and what is there that this installation does not know.
      second.files.delete(`/dav/my files/other/${a}/docker-web-ui.json.gz.age`);
      second.folders.add('/dav/my files/other/9/gone/2020-01-01_00-00-00-000-manual');
      second.files.set('/dav/my files/other/9/gone/2020-01-01_00-00-00-000-manual/x.tar.gz', Buffer.from('x'));
      for (const f of ['/dav/my files/other/9', '/dav/my files/other/9/gone']) second.folders.add(f);
      const checked = await ok('POST', '/api/backup-manager/check');
      expect(checked.places.find((p: any) => p.id === nas2.id)).toMatchObject({ error: null });
      expect(checked.backups.find((x: any) => x.folder === a).places[nas2.id].state).toBe('missing');
      const unknown = checked.backups.find((x: any) => x.folder === '9/gone/2020-01-01_00-00-00-000-manual');
      expect(unknown).toMatchObject({ group: 'Not known here', known: false });
      expect((await act('copy', unknown.folder, 1)).status).toBe(400);
      await ok('POST', '/api/backup-manager/delete-everywhere', { folder: unknown.folder });
      await waitForCondition(() => ![...second.files.keys()].some((f) => f.includes('/9/gone/')), 20000, 200);

      // A sync gives nas2 everything it lacks.
      const synced = await ok('POST', '/api/backup-manager/sync', { to: nas2.id });
      expect(synced.started).toBeGreaterThan(1);
      await waitForCondition(
        async () => (await view()).backups.every((x: any) => !x.known || x.places[nas2.id].state === 'present'),
        30000,
        300
      );
    } finally {
      second.close();
    }
  }, 120000);
});
