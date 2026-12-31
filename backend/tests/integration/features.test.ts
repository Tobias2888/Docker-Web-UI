import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { ApiClient, openWs } from '../helpers/client';
import { SoftPasskey } from '../helpers/passkey';
import { totpCode } from '../../src/lib/totp';
import {
  provisionPostgres,
  bootServer,
  freePort,
  dockerSocket,
  daemonOk,
  dockerPath,
  dockerPull,
  dockerRun,
  dockerRm,
  waitForCondition,
  runCleanup,
  type ServerHandle
} from '../helpers/env';

const ALPINE = 'alpine:3.19';
const NGINX = 'nginx:1.25-alpine';
const PASSWORD = 'S3cure-Passw0rd!';

type Client = ApiClient;
interface HttpResponseLike {
  headers: Headers;
}

let server: ServerHandle;
let admin: Client;
let operator: Client;
let auditor: Client;
let member: Client;
let member2: Client;

let netOk = false;
let adminId = 0;
let memberId = 0;
let databaseUrl = '';

const NGINX_YAML = `services:
  web:
    image: ${NGINX}
    mem_limit: 512m
    cpus: 0.5
    ports:
      - "18080:80"
`;

const UNSAFE_YAML = `services:
  web:
    image: ${NGINX}
    mem_limit: 512m
    cpus: 0.5
    privileged: true
`;

const NGINX_YAML_BETA = NGINX_YAML.replace('18080:80', '18081:80');

function header(res: HttpResponseLike, name: string) {
  return res.headers.get(name);
}

async function pollStack(client: Client, name: string, want: string, timeoutMs = 120000, api = '/api'): Promise<any> {
  let last: any = null;
  await waitForCondition(
    async () => {
      const r = await client.get(`${api}/stacks/${name}/status`);
      last = r.json;
      return r.json?.deploying === false && r.json?.stack?.last_deploy_status === want;
    },
    timeoutMs,
    1000
  );
  return last;
}

async function expectStatus(
  client: Client,
  method: string,
  path: string,
  status: number,
  body?: any,
  headers?: Record<string, string>
) {
  const res = await client.req(method, path, body, headers);
  expect(res.status, `${method} ${path}`).toBe(status);
  return res;
}

describe('docker-web-ui integration', () => {
  beforeAll(async () => {
    const daemonReady = daemonOk();
    if (!daemonReady) {
      throw new Error('integration tests require a working docker daemon');
    }
    netOk = dockerPull(ALPINE) && dockerPull(NGINX);
    if (!netOk) console.warn('[integration] image pulls failed — deploy/container tests will be skipped');

    const fixtureName = `dwui-ui-fixture-${process.pid}`;
    dockerRm(fixtureName);
    dockerRm(`dwui-ui-lifecycle-${process.pid}`);
    if (
      dockerRun({
        name: fixtureName,
        image: ALPINE,
        cmd: ['/bin/sh', '-c', 'while true; do echo "heartbeat $(date +%s)"; sleep 1; done']
      })
    ) {
      (globalThis as any).__fixtureName = fixtureName;
    }

    const db = await provisionPostgres();
    const port = await freePort();
    databaseUrl = db.url;
    server = await bootServer({ databaseUrl: db.url, port, dockerSocket: dockerSocket() });

    admin = new ApiClient(server.url);
    operator = new ApiClient(server.url);
    auditor = new ApiClient(server.url);
    member = new ApiClient(server.url);
    member2 = new ApiClient(server.url);
  });

  afterAll(async () => {
    const fixture = (globalThis as any).__fixtureName;
    if (fixture) dockerRm(fixture);
    dockerRm(`dwui-ui-lifecycle-${process.pid}`);
    await runCleanup();
  });

  describe('setup & authentication', () => {
    it('sends a CSP that works over plain HTTP', async () => {
      const csp = (await fetch(`${server.url}/api/auth/setup-required`)).headers.get('content-security-policy') ?? '';
      expect(csp).toContain("script-src 'self'");
      // Would make browsers load the UI's assets over https:// when it is served over http:// on a LAN address.
      expect(csp).not.toContain('upgrade-insecure-requests');
    });

    it('reports setup required on a fresh database', async () => {
      await expectStatus(admin, 'GET', '/api/auth/setup-required', 200);
      const r = await admin.get('/api/auth/setup-required');
      expect(r.json.required).toBe(true);
    });

    it('creates the first admin and a session', async () => {
      const r = await admin.post('/api/auth/setup', { email: 'admin@example.com', name: 'Admin', password: PASSWORD });
      expect(r.status).toBe(200);
      expect(r.json.user.role).toBe('admin');
      expect(admin.cookies.has('dwu_session')).toBe(true);
      adminId = r.json.user.id;
    });

    it('blocks a second setup', async () => {
      await expectStatus(admin, 'POST', '/api/auth/setup', 409, { email: 'x@x.com', name: 'x', password: PASSWORD });
    });

    it('logs in with correct credentials and exposes /me', async () => {
      const c = new ApiClient(server.url);
      await expectStatus(c, 'POST', '/api/auth/login', 200, { email: 'admin@example.com', password: PASSWORD });
      const r = await c.get('/api/auth/me');
      expect(r.json.user.email).toBe('admin@example.com');
      expect(r.json.stacks).toEqual([]);
    });

    it('changes password; old password no longer works', async () => {
      const c = new ApiClient(server.url);
      await c.post('/api/auth/login', { email: 'admin@example.com', password: PASSWORD });
      await expectStatus(c, 'POST', '/api/auth/change-password', 401, {
        currentPassword: 'wrong',
        newPassword: PASSWORD + 'X'
      });
      await expectStatus(c, 'POST', '/api/auth/change-password', 200, {
        currentPassword: PASSWORD,
        newPassword: PASSWORD + 'X'
      });
      await expectStatus(c, 'POST', '/api/auth/login', 401, { email: 'admin@example.com', password: PASSWORD });
      await expectStatus(c, 'POST', '/api/auth/login', 200, { email: 'admin@example.com', password: PASSWORD + 'X' });
    });

    it('log out invalidates the session', async () => {
      const c = new ApiClient(server.url);
      await c.login('admin@example.com', PASSWORD + 'X');
      await expectStatus(c, 'POST', '/api/auth/logout', 200);
      await expectStatus(c, 'GET', '/api/auth/me', 401);
    });

    it('enforces the CSRF origin check on mutating requests', async () => {
      await expectStatus(admin, 'POST', '/api/auth/logout', 403, {}, { origin: 'http://evil.example.com' });
      await expectStatus(
        admin,
        'PUT',
        '/api/stacks/nope/flags',
        403,
        { trusted: true },
        { origin: 'http://evil.example.com' }
      );
      await expectStatus(admin, 'GET', '/api/auth/me', 200, undefined, { origin: new URL(server.url).origin });
    });

    it('rejects malformed setup/login input', async () => {
      await expectStatus(admin, 'POST', '/api/auth/login', 400, { email: 'admin@example.com' });
      await expectStatus(admin, 'POST', '/api/auth/setup', 422, { email: 'bad', name: '', password: 'x' });
    });

    it('wrong password returns 401 and repeated failures lock the account', async () => {
      const bad = new ApiClient(server.url);
      let sawLock = false;
      for (let i = 0; i < 7; i++) {
        const r = await bad.post('/api/auth/login', { email: 'lock-out@example.com', password: 'nope' });
        if (i === 0) expect(r.status).toBe(401);
        if (r.status === 429) {
          sawLock = true;
          break;
        }
      }
      expect(sawLock).toBe(true);
    });
  });

  describe('admin users & tokens', () => {
    it('creates roles: operator, auditor, stack members', async () => {
      const op = await admin.post('/api/admin/users', {
        email: 'op@example.com',
        name: 'Op',
        password: PASSWORD,
        role: 'global_operator'
      });
      expect(op.status).toBe(200);
      await expectStatus(admin, 'POST', '/api/admin/users', 200, {
        email: 'auditor@example.com',
        name: 'Auditor',
        password: PASSWORD,
        role: 'global_auditor'
      });
      const mem = await admin.post('/api/admin/users', {
        email: 'member@example.com',
        name: 'Member',
        password: PASSWORD,
        role: 'stack_member'
      });
      memberId = mem.json.user.id;
      await admin.post('/api/admin/users', {
        email: 'member2@example.com',
        name: 'Member2',
        password: PASSWORD,
        role: 'stack_member'
      });
      await expectStatus(admin, 'POST', '/api/admin/users', 400, {
        email: 'op@example.com',
        name: 'Dup',
        password: PASSWORD,
        role: 'stack_member'
      });
    });

    it('lists users; admin cannot edit self; updates role, and disables/enables accounts', async () => {
      const r = await admin.get('/api/admin/users');
      expect(r.json.users.length).toBeGreaterThanOrEqual(5);
      await expectStatus(admin, 'PUT', `/api/admin/users/${adminId}`, 400, { name: 'x' });
      await expectStatus(admin, 'PUT', `/api/admin/users/${memberId}`, 200, {
        role: 'stack_member',
        name: 'Member Renamed'
      });
      const disabled = await admin.post('/api/admin/users', {
        email: 'dis@example.com',
        name: 'Dis',
        password: PASSWORD,
        role: 'stack_member'
      });
      const disId = disabled.json.user.id;
      await expectStatus(admin, 'PUT', `/api/admin/users/${disId}`, 200, { isActive: false });
      const c = new ApiClient(server.url);
      const login = (password: string, status: number) =>
        expectStatus(c, 'POST', '/api/auth/login', status, { email: 'dis@example.com', password });
      expect((await login(PASSWORD, 403)).json.error.message).toBe('Your account was disabled by an admin');
      expect(c.cookies.has('dwu_session')).toBe(false);
      // Without the password, nothing tells that the account exists.
      expect((await login('not-the-password', 401)).json.error.message).toBe('Invalid credentials');
      await expectStatus(admin, 'PUT', `/api/admin/users/${disId}`, 200, { isActive: true });
      await login(PASSWORD, 200);
    });

    it('lets an admin edit name, email and password of other users', async () => {
      const created = await admin.post('/api/admin/users', {
        email: 'edit-me@example.com',
        name: 'Edit Me',
        password: PASSWORD,
        role: 'stack_member'
      });
      const id = created.json.user.id;
      const session = new ApiClient(server.url);
      await session.login('edit-me@example.com', PASSWORD);
      await expectStatus(session, 'GET', '/api/auth/me', 200);

      await expectStatus(admin, 'PUT', `/api/admin/users/${id}`, 409, { email: 'op@example.com' });
      const newPassword = 'another-long-password-1';
      const r = await expectStatus(admin, 'PUT', `/api/admin/users/${id}`, 200, {
        name: 'Edited',
        email: 'Edited@Example.com',
        password: newPassword
      });
      expect(r.json.user).toMatchObject({ name: 'Edited', email: 'edited@example.com' });
      // A new password signs the user out everywhere; only the new one works.
      await expectStatus(session, 'GET', '/api/auth/me', 401);
      const fresh = new ApiClient(server.url);
      await expectStatus(fresh, 'POST', '/api/auth/login', 401, { email: 'edited@example.com', password: PASSWORD });
      await expectStatus(fresh, 'POST', '/api/auth/login', 200, { email: 'edited@example.com', password: newPassword });
      await expectStatus(admin, 'DELETE', `/api/admin/users/${id}`, 200);
    });

    it('lets every user edit their own profile, asking for the current password for email and password', async () => {
      await admin.post('/api/admin/users', {
        email: 'self@example.com',
        name: 'Self',
        password: PASSWORD,
        role: 'global_auditor'
      });
      const me = new ApiClient(server.url);
      const other = new ApiClient(server.url);
      await me.login('self@example.com', PASSWORD);
      await other.login('self@example.com', PASSWORD);

      const named = await expectStatus(me, 'PUT', '/api/auth/profile', 200, { name: 'Renamed Self' });
      expect(named.json.user.name).toBe('Renamed Self');
      await expectStatus(me, 'PUT', '/api/auth/profile', 401, { email: 'self2@example.com' });
      await expectStatus(me, 'PUT', '/api/auth/profile', 401, {
        email: 'self2@example.com',
        currentPassword: 'wrong-password'
      });
      await expectStatus(me, 'PUT', '/api/auth/profile', 409, { email: 'op@example.com', currentPassword: PASSWORD });
      await expectStatus(me, 'PUT', '/api/auth/profile', 422, { role: 'admin' });
      await expectStatus(me, 'PUT', '/api/auth/profile', 422, { newPassword: 'short', currentPassword: PASSWORD });
      await expectStatus(me, 'PUT', '/api/auth/profile', 200, {
        email: 'self2@example.com',
        currentPassword: PASSWORD
      });
      expect((await me.get('/api/auth/me')).json.user).toMatchObject({
        email: 'self2@example.com',
        role: 'global_auditor'
      });

      const newPassword = 'my-new-long-password';
      await expectStatus(me, 'PUT', '/api/auth/profile', 200, { newPassword, currentPassword: PASSWORD });
      // This session stays signed in, every other one is signed out.
      await expectStatus(me, 'GET', '/api/auth/me', 200);
      await expectStatus(other, 'GET', '/api/auth/me', 401);
      const fresh = new ApiClient(server.url);
      await expectStatus(fresh, 'POST', '/api/auth/login', 200, { email: 'self2@example.com', password: newPassword });

      const log = await admin.get('/api/admin/audit?action=user.profile.update&limit=10');
      expect(log.json.entries.map((e: any) => e.detail?.fields).flat()).toEqual(
        expect.arrayContaining(['name', 'email', 'password'])
      );
      // Admins edit themselves here too, not through the admin route.
      const adminMe = (await admin.get('/api/auth/me')).json.user;
      await expectStatus(admin, 'PUT', '/api/auth/profile', 200, { name: adminMe.name });
    });

    it('only admins can manage users/tokens', async () => {
      await operator.login('op@example.com', PASSWORD);
      await auditor.login('auditor@example.com', PASSWORD);
      await member.login('member@example.com', PASSWORD);
      await member2.login('member2@example.com', PASSWORD);
      await expectStatus(operator, 'GET', '/api/admin/users', 403);
      await expectStatus(operator, 'GET', '/api/admin/tokens', 403);
      await expectStatus(member, 'GET', '/api/admin/users', 403);
      await expectStatus(auditor, 'GET', '/api/admin/tokens', 403);
    });
  });

  describe('two-factor sign-in and passkeys', () => {
    const creds = { email: '2fa@example.com', password: PASSWORD };
    const inAMinute = () => Date.now() + 30_000; // the next code, which the server accepts early
    let user: Client;
    let userId = 0;
    let origin = '';

    beforeAll(async () => {
      const r = await admin.post('/api/admin/users', { ...creds, name: 'Two', role: 'stack_member' });
      userId = r.json.user.id;
      // Passkeys need a host name, so no 127.0.0.1 here.
      origin = server.url.replace('127.0.0.1', 'localhost');
      user = new ApiClient(origin);
      await expectStatus(user, 'POST', '/api/auth/login', 200, creds);
    });

    it('turns on two-factor sign-in, and then asks for a code once each', async () => {
      await expectStatus(user, 'POST', '/api/auth/totp/setup', 401, { password: 'wrong' });
      const { secret, uri } = (await expectStatus(user, 'POST', '/api/auth/totp/setup', 200, { password: PASSWORD }))
        .json;
      expect(uri).toContain(`secret=${secret}`);
      const wrong = totpCode(secret) === '000000' ? '000001' : '000000';
      await expectStatus(user, 'POST', '/api/auth/totp/enable', 400, { code: wrong });
      const code = totpCode(secret);
      const { recoveryCodes } = (await expectStatus(user, 'POST', '/api/auth/totp/enable', 200, { code })).json;
      expect(new Set(recoveryCodes).size).toBe(10);
      expect((await user.get('/api/auth/security')).json).toMatchObject({ twoFactor: true, recoveryCodesLeft: 10 });
      await expectStatus(user, 'POST', '/api/auth/totp/setup', 409, { password: PASSWORD });

      const c = new ApiClient(server.url);
      const first = (await expectStatus(c, 'POST', '/api/auth/login', 200, creds)).json;
      expect(first).toEqual({ twoFactor: true, ticket: expect.any(String) });
      expect(c.cookies.has('dwu_session')).toBe(false);
      await expectStatus(c, 'GET', '/api/auth/me', 401);
      // The code from the setup was used already.
      const step2 = (ticket: string, value: string, status: number) =>
        expectStatus(c, 'POST', '/api/auth/login/code', status, { ticket, code: value });
      await step2(first.ticket, code, 401);
      await step2('not-a-ticket', totpCode(secret, inAMinute()), 401);
      await step2(first.ticket, totpCode(secret, inAMinute()), 200);
      await expectStatus(c, 'GET', '/api/auth/me', 200);

      // A recovery code works instead, once, however it is typed.
      const second = (await c.post('/api/auth/login', creds)).json.ticket;
      await step2(first.ticket, recoveryCodes[0], 401);
      await step2(second, ` ${recoveryCodes[0].toUpperCase().replace('-', ' ')}`, 200);
      const third = (await c.post('/api/auth/login', creds)).json.ticket;
      await step2(third, recoveryCodes[0], 401);
      expect((await user.get('/api/auth/security')).json.recoveryCodesLeft).toBe(9);

      const renewed = (await expectStatus(user, 'POST', '/api/auth/totp/recovery-codes', 200, { password: PASSWORD }))
        .json.recoveryCodes;
      await step2(third, recoveryCodes[1], 401);
      await step2(third, renewed[1], 200);
    });

    it('locks after wrong codes, also if the password is entered again in between', async () => {
      const c = new ApiClient(server.url);
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const { ticket } = (await c.post('/api/auth/login', creds)).json;
        statuses.push((await c.post('/api/auth/login/code', { ticket, code: 'aaaaaa-aaaaaa' })).status);
      }
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    });

    it('turns two-factor sign-in off with the password', async () => {
      await expectStatus(user, 'POST', '/api/auth/totp/disable', 401, { password: 'wrong' });
      await expectStatus(user, 'POST', '/api/auth/totp/disable', 200, { password: PASSWORD });
      const c = new ApiClient(server.url);
      expect((await c.post('/api/auth/login', creds)).json.user.two_factor).toBe(false);
    });

    it('adds, uses, renames and deletes passkeys', async () => {
      const key = new SoftPasskey(origin);
      const options = (over = {}) =>
        user.post('/api/auth/passkeys/options', { password: PASSWORD, ...over }, { origin });
      expect((await options({ password: 'wrong' })).status).toBe(401);
      const byIp = new ApiClient(server.url);
      await byIp.post('/api/auth/login', creds);
      const noName = await byIp.post('/api/auth/passkeys/options', { password: PASSWORD }, { origin: server.url });
      expect(noName.status).toBe(400);

      const credential = key.register((await options()).json);
      const added = await user.post('/api/auth/passkeys', { name: ' Laptop ', credential }, { origin });
      expect(added.status).toBe(200);
      expect(added.json.passkey).toMatchObject({ name: 'Laptop', host: 'localhost', lastUsedAt: null });
      // Each challenge works once.
      const again = await user.post('/api/auth/passkeys', { name: 'Again', credential }, { origin });
      expect(again.status).toBe(400);

      const signIn = async (change: (a: any) => void = () => {}, signer = key) => {
        const c = new ApiClient(origin);
        const o = (await c.post('/api/auth/login/passkey/options', {}, { origin })).json;
        const assertion = signer.sign(o);
        change(assertion);
        return { c, assertion, r: await c.post('/api/auth/login/passkey', assertion, { origin }) };
      };
      const ok = await signIn();
      expect(ok.r.status).toBe(200);
      expect((await ok.c.get('/api/auth/me')).json.user.email).toBe(creds.email);
      expect((await ok.c.post('/api/auth/login/passkey', ok.assertion, { origin })).status).toBe(401);
      const forged = await signIn((a) => (a.response.signature = Buffer.from('nope').toString('base64url')));
      expect(forged.r.status).toBe(401);
      // Signed on another site, with the same key.
      expect((await signIn(undefined, key.on('http://evil.localhost'))).r.status).toBe(401);

      const { id } = added.json.passkey;
      expect((await user.get('/api/auth/security')).json.passkeys[0].lastUsedAt).toBeTruthy();
      const renamed = await expectStatus(user, 'PATCH', `/api/auth/passkeys/${id}`, 200, { name: 'Old laptop' });
      expect(renamed.json.passkey.name).toBe('Old laptop');
      // Nobody else can touch it.
      await expectStatus(admin, 'PATCH', `/api/auth/passkeys/${id}`, 404, { name: 'x' });
      await expectStatus(admin, 'DELETE', `/api/auth/passkeys/${id}`, 404);
      // A disabled account does not get in with it either.
      await expectStatus(admin, 'PUT', `/api/admin/users/${userId}`, 200, { isActive: false });
      expect((await signIn()).r.json.error.code).toBe('ACCOUNT_DISABLED');
      await expectStatus(admin, 'PUT', `/api/admin/users/${userId}`, 200, { isActive: true });
      await expectStatus(user, 'POST', '/api/auth/login', 200, creds);
      await expectStatus(user, 'DELETE', `/api/auth/passkeys/${id}`, 200);
      expect((await signIn()).r.status).toBe(401);
    });

    it('lets an admin reset it for a user who is locked out', async () => {
      const { secret } = (await user.post('/api/auth/totp/setup', { password: PASSWORD })).json;
      await expectStatus(user, 'POST', '/api/auth/totp/enable', 200, { code: totpCode(secret) });
      const key = new SoftPasskey(origin);
      const o = (await user.post('/api/auth/passkeys/options', { password: PASSWORD }, { origin })).json;
      await user.post('/api/auth/passkeys', { name: 'Phone', credential: key.register(o) }, { origin });
      const find = async () =>
        (await admin.get('/api/admin/users')).json.users.find((u: { id: number }) => u.id === userId);
      expect(await find()).toMatchObject({ two_factor: true, passkeys: 1 });
      await expectStatus(member, 'POST', `/api/admin/users/${userId}/reset-sign-in`, 403);
      await expectStatus(admin, 'POST', `/api/admin/users/${userId}/reset-sign-in`, 200);
      expect(await find()).toMatchObject({ two_factor: false, passkeys: 0 });
      await expectStatus(user, 'GET', '/api/auth/me', 401);
      expect((await user.post('/api/auth/login', creds)).json.user.id).toBe(userId);

      const log = JSON.stringify((await admin.get('/api/admin/audit?limit=200')).json);
      for (const action of ['auth.two_factor.enable', 'auth.passkey.create', 'user.sign_in.reset'])
        expect(log).toContain(action);
      expect(log).not.toContain(secret);
    });
  });

  describe('stacks (admin)', () => {
    it('creates and validates stack names', async () => {
      await expectStatus(admin, 'POST', '/api/stacks', 200, { name: 'alpha' });
      await expectStatus(admin, 'POST', '/api/stacks', 422, { name: 'Bad Name!' });
      await expectStatus(admin, 'POST', '/api/stacks', 400, { name: 'alpha' });
      const r = await admin.get('/api/stacks');
      expect(r.json.stacks.find((s: any) => s.name === 'alpha').has_manifest).toBe(false);
    });

    it('rejects an unsafe manifest via safe-compose', async () => {
      const r = await admin.put('/api/stacks/alpha/manifest', { yaml: UNSAFE_YAML });
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('SAFE_COMPOSE_VIOLATION');
      expect(r.json.error.message).toContain('privileged');
    });

    it('accepts a valid manifest and stores env encrypted', async () => {
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: NGINX_YAML });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/env', 200, { env: 'FOO=bar\nBAZ=1' });
      const r = await admin.get('/api/stacks/alpha');
      expect(r.json.manifest).toBe(NGINX_YAML);
      expect(r.json.env).toContain('FOO=bar');
      expect(r.json.has_manifest).toBe(true);
      expect(r.json.level).toBe('admin');
    });

    it('trusted stacks bypass safe-compose limits', async () => {
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { trusted: true });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: UNSAFE_YAML });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: NGINX_YAML });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { trusted: false });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 400, { yaml: UNSAFE_YAML });
    });

    it('requires allow_build flag for build manifests', async () => {
      const buildYaml = `services:\n  web:\n    build: .\n    mem_limit: 512m\n    cpus: 0.5\n`;
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 400, { yaml: buildYaml });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { allowBuild: true });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: buildYaml });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: NGINX_YAML });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { allowBuild: false });
    });

    it('lists what the safe-compose policy asks for, and what is met', async () => {
      const r = (await admin.get('/api/stacks/alpha/requirements')).json;
      expect(r.error).toBeNull();
      expect(r.requirements.find((q: any) => q.rule === 'memory')).toMatchObject({ met: true });
      expect(r.portRange).toEqual([1024, 65535]);
      await expectStatus(member2, 'GET', '/api/stacks/alpha/requirements', 403);
    });

    it('persists an auto-redeploy schedule and refuses invalid ones', async () => {
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { autoRedeployCron: '0 3 * * *' });
      const r = await admin.get('/api/stacks/alpha');
      expect(r.json.auto_redeploy_cron).toBe('0 3 * * *');
      const flags = { autoRedeployCron: '30 4 * * 0', autoRedeployTimezone: 'Asia/Tokyo' };
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, flags);
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 422, { autoRedeployCron: 'not-a-cron' });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 422, { autoRedeployTimezone: 'Nope/Zone' });
      // Other flags leave the schedule alone.
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { trusted: false });
      const kept = (await admin.get('/api/stacks/alpha')).json;
      expect(kept).toMatchObject({ auto_redeploy_cron: '30 4 * * 0', auto_redeploy_timezone: 'Asia/Tokyo' });
      // Sunday 04:30 in Tokyo is Saturday 19:30 UTC.
      expect(kept.next_redeploy_at).toMatch(/T19:30:00/);
      expect(new Date(kept.next_redeploy_at).getUTCDay()).toBe(6);

      const preview = (cron: string) =>
        admin.get(`/api/schedule/preview?timezone=UTC&cron=${encodeURIComponent(cron)}`);
      expect((await preview('0 4 * * *')).json.nextRuns).toHaveLength(2);
      expect((await preview('0 4 30 2 *')).status).toBe(422);

      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { autoRedeployCron: null });
      expect((await admin.get('/api/stacks/alpha')).json.next_redeploy_at).toBeNull();
    });

    it('grants stack access by level', async () => {
      await expectStatus(admin, 'POST', '/api/stacks/alpha/grants', 200, { userId: memberId, level: 'view' });
      await expectStatus(admin, 'POST', '/api/stacks/alpha/grants', 200, { userId: memberId, level: 'view' });
      const g = await admin.get('/api/stacks/alpha/grants');
      expect(g.json.grants.find((x: any) => x.user_id === memberId).level).toBe('view');
      await expectStatus(admin, 'DELETE', `/api/stacks/alpha/grants/${memberId}`, 200);
      await expectStatus(admin, 'POST', '/api/stacks/alpha/grants', 200, { userId: memberId, level: 'view' });
    });

    it('enforces RBAC for stack members', async () => {
      const mem = member;
      await expectStatus(mem, 'GET', '/api/stacks/alpha', 200);
      await expectStatus(mem, 'GET', '/api/stacks/other-nonexistent', 404);
      await expectStatus(mem, 'PUT', '/api/stacks/alpha/manifest', 403, { yaml: NGINX_YAML });
      await expectStatus(mem, 'PUT', '/api/stacks/alpha/env', 403, { env: 'A=1' });
      await expectStatus(mem, 'PUT', '/api/stacks/alpha/flags', 403, { trusted: true });
      await expectStatus(mem, 'DELETE', `/api/stacks/alpha/grants/${memberId}`, 403);
      const r = await mem.get('/api/stacks/alpha');
      expect(r.json.env).toBeNull();
      expect(r.json.manifest).toBeNull();
      expect(r.json.level).toBe('view');
      await expectStatus(mem, 'GET', '/api/stacks/alpha/bandwidth', 403);
      expect((await mem.get('/api/stacks/alpha/backups')).json.config).toBeNull();
    });

    it('upgrades grant to deploy then manage', { timeout: 180000 }, async () => {
      await expectStatus(admin, 'POST', '/api/stacks/alpha/grants', 200, { userId: memberId, level: 'deploy' });
      await expectStatus(member, 'PUT', '/api/stacks/alpha/manifest', 403, { yaml: NGINX_YAML });
      await expectStatus(member, 'POST', '/api/stacks/alpha/deploy', 200, { action: 'up' });
      await pollStack(admin, 'alpha', 'success');
      await expectStatus(admin, 'POST', '/api/stacks/alpha/grants', 200, { userId: memberId, level: 'manage' });
      await expectStatus(member, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: NGINX_YAML });
      await expectStatus(member, 'PUT', '/api/stacks/alpha/env', 200, { env: 'FOO=bar' });
    });

    it('non-members cannot see stacks', async () => {
      const c = member2;
      await expectStatus(c, 'GET', '/api/stacks/alpha', 403);
      const r = await c.get('/api/stacks');
      expect(r.json.stacks).toEqual([]);
      await expectStatus(c, 'POST', '/api/stacks/alpha/deploy', 403, { action: 'up' });
    });

    it('deploys the alpha stack for real and streams jobs/logs', { timeout: 240000 }, async () => {
      if (!netOk) return;
      const r = await expectStatus(admin, 'POST', '/api/stacks/alpha/deploy', 200, { action: 'up' });
      expect(r.json.running).toBe(true);
      await pollStack(admin, 'alpha', 'success');

      const sse = await admin.sse('/api/stacks/alpha/stream', 10, 8000);
      expect(sse.some((e) => e.type === 'done')).toBe(true);

      const status = await admin.get('/api/stacks/alpha/status');
      expect(status.json.containers.length).toBeGreaterThanOrEqual(1);
      expect(status.json.deploying).toBe(false);
      // The stack view shows each container's volumes (nginx declares none, but the list is always there).
      expect(Array.isArray(status.json.containers[0].mounts)).toBe(true);
      // The stack list says how many of the stack's containers run, like for external stacks.
      const listed = (await admin.get('/api/stacks')).json.stacks.find((x: any) => x.name === 'alpha');
      expect(listed.containers).toBe(status.json.containers.length);
      expect(listed.running).toBe(status.json.containers.filter((c: any) => c.state === 'running').length);

      const jobs = await admin.get('/api/stacks/alpha/jobs');
      const upJob = jobs.json.jobs.find((j: any) => j.action === 'up' && j.status === 'success');
      expect(upJob).toBeDefined();
      expect(upJob.output).toContain('Container');

      const logs = await admin.sse('/api/stacks/alpha/logs', 20, 8000);
      expect(logs.length).toBeGreaterThanOrEqual(1);

      await expectStatus(admin, 'POST', '/api/stacks/alpha/deploy', 200, { action: 'down' });
      await pollStack(admin, 'alpha', 'success');
      const after = await admin.get('/api/stacks/alpha/status');
      expect(after.json.containers).toEqual([]);
    });

    it('covers global operator and auditor access', async () => {
      await expectStatus(operator, 'GET', '/api/stacks/alpha', 200);
      await expectStatus(operator, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: NGINX_YAML });
      await expectStatus(auditor, 'GET', '/api/stacks/alpha', 200);
      await expectStatus(auditor, 'PUT', '/api/stacks/alpha/manifest', 403, { yaml: NGINX_YAML });
      const ar = await auditor.get('/api/stacks/alpha');
      expect(ar.json.env).toBeNull();
      expect(ar.json.manifest).toBeNull();
    });

    it('lets stack admins run their stack, but not lift its limits or delete it', async () => {
      const users = [
        { email: 'stack-admin@example.com', name: 'Stack admin', role: 'stack_member' },
        { email: 'maintainer@example.com', name: 'Maintainer', role: 'global_maintainer' }
      ];
      const ids: number[] = [];
      const clients: Client[] = [];
      for (const u of users) {
        ids.push(
          (await expectStatus(admin, 'POST', '/api/admin/users', 200, { ...u, password: PASSWORD })).json.user.id
        );
        const c = new ApiClient(server.url);
        await c.login(u.email, PASSWORD);
        clients.push(c);
      }
      const [stackAdmin] = clients;
      try {
        await expectStatus(stackAdmin, 'GET', '/api/stacks/alpha/grants', 403);
        await expectStatus(admin, 'POST', '/api/stacks/alpha/grants', 200, { userId: ids[0], level: 'admin' });
        const member2Id = (await member2.get('/api/auth/me')).json.user.id;
        for (const c of clients) {
          expect((await c.get('/api/stacks/alpha')).json.level).toBe('admin');
          await expectStatus(c, 'PUT', '/api/stacks/alpha/flags', 200, { trusted: false, autoRedeployCron: null });
          await expectStatus(c, 'PUT', '/api/stacks/alpha/flags', 403, { trusted: true });
          await expectStatus(c, 'PUT', '/api/stacks/alpha/flags', 403, { allowBuild: true });
          await expectStatus(c, 'POST', '/api/stacks/alpha/grants', 200, { userId: member2Id, level: 'view' });
          // Only stack members need access, and only global admins see all users.
          await expectStatus(c, 'POST', '/api/stacks/alpha/grants', 404, { userId: adminId, level: 'view' });
          const offered = (await c.get('/api/stacks/alpha/grants')).json.users.map((u: any) => u.id);
          expect(offered).toContain(member2Id);
          expect(offered).not.toContain(adminId);
          await expectStatus(c, 'DELETE', `/api/stacks/alpha/grants/${member2Id}`, 200);
          expect((await c.get('/api/stacks/alpha/backups')).json.config).not.toBeNull();
          await expectStatus(c, 'DELETE', '/api/stacks/alpha', 403);
          await expectStatus(c, 'POST', '/api/stacks', 403, { name: 'not-mine' });
          await expectStatus(c, 'GET', '/api/admin/users', 403);
        }
        await expectStatus(stackAdmin, 'DELETE', `/api/stacks/alpha/grants/${ids[0]}`, 400);
      } finally {
        for (const id of ids) await expectStatus(admin, 'DELETE', `/api/admin/users/${id}`, 200);
      }
    });
  });

  describe('containers / images / volumes / networks', () => {
    it('lists docker resources for read roles', async () => {
      await expectStatus(operator, 'GET', '/api/containers', 200);
      await expectStatus(operator, 'GET', '/api/status', 200);
      await expectStatus(operator, 'GET', '/api/images', 200);
      await expectStatus(operator, 'GET', '/api/volumes', 200);
      await expectStatus(operator, 'GET', '/api/networks', 200);
      // Stack members read the host too, but only what belongs to their stacks; host-wide disk usage stays global.
      await expectStatus(member, 'GET', '/api/system/usage', 403);
      await expectStatus(auditor, 'GET', '/api/system/usage', 200);
    });

    it('scopes docker resources to the stacks a member has a grant on', { timeout: 240000 }, async () => {
      if (!netOk) return;
      await expectStatus(admin, 'POST', '/api/stacks/alpha/deploy', 200, { action: 'up' });
      await pollStack(admin, 'alpha', 'success');
      try {
        const project = (c: any) => c.Labels?.['com.docker.compose.project'];
        const all = (await admin.get('/api/containers')).json;
        const alpha = all.filter((c: any) => project(c) === 'alpha');
        const outside = all.find((c: any) => project(c) !== 'alpha');
        expect(alpha.length).toBeGreaterThanOrEqual(1);
        expect(outside).toBeDefined();

        // member has a grant on alpha: sees exactly its containers, and their images, volumes and networks.
        const mine = (await expectStatus(member, 'GET', '/api/containers', 200)).json;
        expect(mine.map((c: any) => c.Id).sort()).toEqual(alpha.map((c: any) => c.Id).sort());
        await expectStatus(member, 'GET', `/api/containers/${alpha[0].Id}`, 200);
        await expectStatus(member, 'GET', `/api/containers/${outside.Id}`, 404);
        const status = (await expectStatus(member, 'GET', '/api/status', 200)).json;
        expect(status.counts.total).toBe(alpha.length);
        const images = (await expectStatus(member, 'GET', '/api/images', 200)).json;
        expect(images.map((i: any) => i.Id).sort()).toEqual([...new Set(alpha.map((c: any) => c.ImageID))].sort());
        const networks = (await expectStatus(member, 'GET', '/api/networks', 200)).json;
        expect(networks.some((n: any) => n.Name === 'alpha_default')).toBe(true);
        expect(networks.some((n: any) => n.Name === 'bridge')).toBe(false);
        await expectStatus(member, 'GET', '/api/volumes', 200);
        const stats = (await expectStatus(member, 'GET', '/api/containers/stats', 200)).json;
        expect(Object.keys(stats).every((id) => alpha.some((c: any) => c.Id === id))).toBe(true);

        // member2 has no grant: sees nothing.
        expect((await expectStatus(member2, 'GET', '/api/containers', 200)).json).toEqual([]);
        expect((await expectStatus(member2, 'GET', '/api/images', 200)).json).toEqual([]);
        expect((await expectStatus(member2, 'GET', '/api/networks', 200)).json).toEqual([]);
        await expectStatus(member2, 'GET', `/api/containers/${alpha[0].Id}`, 404);
      } finally {
        await expectStatus(admin, 'POST', '/api/stacks/alpha/deploy', 200, { action: 'down' });
        await pollStack(admin, 'alpha', 'success');
      }
      // While the stack is down, its images (named in the compose file) stay visible.
      const after = (await expectStatus(member, 'GET', '/api/images', 200)).json;
      expect(after.some((i: any) => (i.RepoTags ?? []).includes(NGINX))).toBe(true);
      expect((await expectStatus(member2, 'GET', '/api/images', 200)).json).toEqual([]);
    });

    it('creates, starts, pauses, restarts, stops and removes a container', { timeout: 90000 }, async () => {
      if (!netOk) return;
      const name = `dwui-ui-lifecycle-${process.pid}`;
      // Not through the API: a container made there could be privileged or mount any folder of the server.
      await expectStatus(admin, 'POST', '/api/containers', 404, { name, image: ALPINE });
      const containerId = execFileSync(
        dockerPath(),
        ['create', '--name', name, '-e', 'PASSWORD=not-for-the-api', ALPINE, 'sleep', '300'],
        { encoding: 'utf8' }
      ).trim();
      const shown = await expectStatus(operator, 'GET', `/api/containers/${containerId}`, 200);
      expect(shown.text).not.toContain('not-for-the-api');
      await expectStatus(operator, 'POST', `/api/containers/${containerId}/start`, 200);
      await expectStatus(operator, 'POST', `/api/containers/${containerId}/pause`, 200);
      await expectStatus(operator, 'POST', `/api/containers/${containerId}/unpause`, 200);
      await expectStatus(operator, 'POST', `/api/containers/${containerId}/restart`, 200);
      await expectStatus(operator, 'POST', `/api/containers/${containerId}/stop`, 200);
      await expectStatus(operator, 'DELETE', `/api/containers/${containerId}`, 200);
    });

    it('treats unknown containers as not found', async () => {
      await expectStatus(operator, 'GET', '/api/containers/does-not-exist', 404);
      await expectStatus(operator, 'DELETE', '/api/containers/does-not-exist', 404);
    });

    it('pulls an image over SSE', { timeout: 120000 }, async () => {
      if (!netOk) return;
      const events = await admin.sse('/api/images/pull?ref=busybox:1.36', 30, 60000);
      expect(events.length).toBeGreaterThanOrEqual(1);
      await admin.del('/api/images/' + encodeURIComponent('busybox:1.36')).catch(() => {});
    });

    it('tags images, prunes unused', async () => {
      const images = await operator.get('/api/images');
      expect(images.status).toBe(200);
      const first = images.json[0];
      expect(first).toBeDefined();
      await expectStatus(operator, 'POST', `/api/images/${first.Id}/tag`, 200, { repo: 'uitest/tagged', tag: 'v1' });
      const pruned = await operator.post('/api/images/prune');
      expect(pruned.status).toBe(200);
      await expectStatus(operator, 'DELETE', '/api/images/nothere', 404);
    });

    it('lists the build cache and clears only what is old enough', async () => {
      const list = await expectStatus(auditor, 'GET', '/api/system/build-cache', 200);
      expect(Array.isArray(list.json.entries)).toBe(true);
      await expectStatus(auditor, 'POST', '/api/system/build-cache/prune', 403, { unusedForDays: 3650 });
      await expectStatus(operator, 'POST', '/api/system/build-cache/prune', 422, { unusedForDays: 0 });
      // Ten years: nothing on the host running the tests is that old.
      const r = await expectStatus(operator, 'POST', '/api/system/build-cache/prune', 200, { unusedForDays: 3650 });
      expect(r.json).toEqual({ freed: 0, deleted: 0 });
    });

    it('manages volumes', async () => {
      await expectStatus(operator, 'POST', '/api/volumes', 200, { name: 'uitest-vol' });
      const list = await operator.get('/api/volumes');
      expect(list.json.some((v: any) => v.Name === 'uitest-vol')).toBe(true);
      await expectStatus(operator, 'DELETE', '/api/volumes/uitest-vol', 200);
      const after = await operator.get('/api/volumes');
      expect(after.json.some((v: any) => v.Name === 'uitest-vol')).toBe(false);
    });

    it('exports a volume as .tar.gz and restores it into a new or existing volume', { timeout: 120000 }, async () => {
      if (!netOk) return;
      const src = `uitest-backup-src-${process.pid}`;
      const dst = `uitest-backup-dst-${process.pid}`;
      const docker = (...args: string[]) => execFileSync(dockerPath(), args, { encoding: 'utf8', timeout: 60000 });
      const listing = (vol: string) =>
        docker('run', '--rm', '-v', `${vol}:/d`, ALPINE, 'sh', '-c', 'cd /d && find . | sort && cat "sub dir/a.txt"');
      const cleanup = () => {
        for (const v of [src, dst]) {
          try {
            docker('volume', 'rm', '-f', v);
          } catch {
            // already gone
          }
        }
      };
      cleanup();
      try {
        docker('volume', 'create', src);
        docker(
          'run',
          '--rm',
          '-v',
          `${src}:/d`,
          ALPINE,
          'sh',
          '-c',
          'mkdir "/d/sub dir" && echo hi > "/d/sub dir/a.txt"'
        );

        const upload = (client: Client, path: string, body: Uint8Array) =>
          fetch(server.url + path, {
            method: 'POST',
            headers: { cookie: client.cookieHeader(), 'content-type': 'application/octet-stream' },
            body
          });

        // Backups expose a volume's data: only roles that may change volumes get them.
        await expectStatus(auditor, 'GET', `/api/volumes/${src}/export`, 403);
        await expectStatus(operator, 'GET', '/api/volumes/does-not-exist/export', 404);
        await expectStatus(operator, 'GET', '/api/volumes/bad:name/export', 422);

        // Not while a container that uses the volume runs (its files could be halfway through a write).
        const user = `uitest-backup-user-${process.pid}`;
        dockerRm(user);
        docker('run', '-d', '--name', user, '-v', `${src}:/d`, ALPINE, 'sleep', '300');
        try {
          const busy = await operator.get(`/api/volumes/${src}/export`);
          expect(busy.status).toBe(409);
          expect(busy.json.error.message).toContain(user);
          docker('pause', user);
          await expectStatus(operator, 'GET', `/api/volumes/${src}/export`, 409);
          docker('unpause', user);
          docker('stop', '-t', '0', user);
        } finally {
          dockerRm(user);
        }

        const res = await fetch(`${server.url}/api/volumes/${src}/export`, {
          headers: { cookie: operator.cookieHeader() }
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/gzip');
        expect(res.headers.get('content-disposition')).toMatch(
          new RegExp(`attachment; filename="${src}-.*\\.tar\\.gz"`)
        );
        const archive = new Uint8Array(await res.arrayBuffer());
        expect([archive[0], archive[1]]).toEqual([0x1f, 0x8b]);

        // Into a new volume; again under the same name is a conflict.
        const created = await upload(operator, `/api/volumes/${dst}/import?create=true`, archive);
        expect(created.status).toBe(200);
        expect(listing(dst)).toBe(listing(src));
        expect((await upload(operator, `/api/volumes/${dst}/import?create=true`, archive)).status).toBe(409);

        // Not into a volume a running container uses: replacing its files could damage its live data.
        const dstUser = `uitest-restore-user-${process.pid}`;
        dockerRm(dstUser);
        docker('run', '-d', '--name', dstUser, '-v', `${dst}:/d`, ALPINE, 'sleep', '300');
        try {
          const busy = await upload(operator, `/api/volumes/${dst}/import`, archive);
          expect(busy.status).toBe(409);
          expect(((await busy.json()) as any).error.message).toContain(dstUser);
        } finally {
          dockerRm(dstUser);
        }

        // Into an existing volume: files from the archive come back, other files stay.
        docker(
          'run',
          '--rm',
          '-v',
          `${dst}:/d`,
          ALPINE,
          'sh',
          '-c',
          'echo changed > "/d/sub dir/a.txt" && touch /d/extra'
        );
        expect((await upload(operator, `/api/volumes/${dst}/import`, archive)).status).toBe(200);
        const restored = listing(dst);
        expect(restored).toContain('./extra');
        expect(restored.trim().endsWith('hi')).toBe(true);

        expect((await upload(auditor, `/api/volumes/${dst}/import`, archive)).status).toBe(403);
        expect((await upload(operator, '/api/volumes/missing-vol/import', archive)).status).toBe(404);

        // Not an archive: refused, and a volume created for it is removed again.
        const junk = `uitest-backup-junk-${process.pid}`;
        expect(
          (await upload(operator, `/api/volumes/${junk}/import?create=true`, new Uint8Array(4096).fill(7))).status
        ).toBe(400);
        await expectStatus(operator, 'GET', `/api/volumes/${junk}/files`, 404);

        const helpers = docker('ps', '-aq', '--filter', 'label=dwui.volume-helper');
        expect(helpers.trim()).toBe('');
        const log = await admin.get('/api/admin/audit?limit=50');
        const actions = log.json.entries.map((e: any) => e.action);
        expect(actions).toEqual(expect.arrayContaining(['volume.export', 'volume.import', 'volume.import.failed']));
      } finally {
        cleanup();
      }
    });

    it('browses and edits the files of a volume', { timeout: 120000 }, async () => {
      if (!netOk) return;
      const vol = `uitest-explorer-${process.pid}`;
      const docker = (...args: string[]) => execFileSync(dockerPath(), args, { encoding: 'utf8', timeout: 60000 });
      const base = `/api/volumes/${vol}/files`;
      const q = (p: string) => encodeURIComponent(p);
      const put = (client: Client, query: string, body: string) =>
        fetch(`${server.url}${base}/content?${query}`, {
          method: 'PUT',
          headers: { cookie: client.cookieHeader(), 'content-type': 'application/octet-stream' },
          body
        });
      try {
        docker('volume', 'create', vol);
        docker(
          'run',
          '--rm',
          '-v',
          `${vol}:/d`,
          ALPINE,
          'sh',
          '-c',
          'mkdir /d/conf && echo a=1 > /d/conf/app.ini && chown -R 1000:1000 /d/conf && chmod 600 /d/conf/app.ini'
        );

        // A volume's files can hold secrets: only roles that may change volumes see them.
        await expectStatus(auditor, 'GET', base, 403);
        await expectStatus(operator, 'GET', '/api/volumes/missing-vol/files', 404);

        const root = await operator.get(base);
        expect(root.status).toBe(200);
        expect(root.json.entries).toEqual([expect.objectContaining({ name: 'conf', type: 'dir', uid: 1000 })]);
        const conf = await operator.get(`${base}?path=conf`);
        expect(conf.json.entries).toEqual([expect.objectContaining({ name: 'app.ini', type: 'file', size: 4 })]);
        // `..` cannot leave the volume.
        expect((await operator.get(`${base}?path=${q('../../etc')}`)).status).toBe(404);

        const read = await fetch(`${server.url}${base}/content?path=${q('conf/app.ini')}`, {
          headers: { cookie: operator.cookieHeader() }
        });
        expect(read.status).toBe(200);
        expect(await read.text()).toBe('a=1\n');
        const mtime = read.headers.get('x-file-mtime');

        // Saving keeps owner and permissions; a stale save is refused.
        expect((await put(operator, `path=${q('conf/app.ini')}&expectMtime=${mtime}`, 'a=2\n')).status).toBe(200);
        expect(
          docker(
            'run',
            '--rm',
            '-v',
            `${vol}:/d`,
            ALPINE,
            'sh',
            '-c',
            'stat -c %u:%g:%a /d/conf/app.ini && cat /d/conf/app.ini'
          )
        ).toBe('1000:1000:600\na=2\n');
        expect((await put(operator, `path=${q('conf/app.ini')}&expectMtime=1`, 'x')).status).toBe(409);
        expect((await put(auditor, `path=${q('conf/app.ini')}`, 'x')).status).toBe(403);

        // New file (not over an existing one), folder, rename, delete.
        expect((await put(operator, `path=${q('conf/new file.txt')}&create=1`, 'hi')).status).toBe(200);
        expect((await put(operator, `path=${q('conf/new file.txt')}&create=1`, 'hi')).status).toBe(409);
        await expectStatus(operator, 'POST', `${base}/mkdir`, 200, { path: 'conf/sub' });
        await expectStatus(operator, 'POST', `${base}/mkdir`, 409, { path: 'conf/sub' });
        await expectStatus(operator, 'POST', `${base}/move`, 200, {
          from: 'conf/new file.txt',
          to: 'conf/sub/renamed.txt'
        });
        await expectStatus(operator, 'POST', `${base}/move`, 409, { from: 'conf/app.ini', to: 'conf/sub' });
        await expectStatus(operator, 'DELETE', `${base}?path=`, 400);
        await expectStatus(operator, 'DELETE', `${base}?path=conf%2Fsub`, 200);
        expect(docker('run', '--rm', '-v', `${vol}:/d`, ALPINE, 'sh', '-c', 'cd /d && find . | sort')).toBe(
          '.\n./conf\n./conf/app.ini\n'
        );

        // The explorer's helper does not block backups or deleting the volume.
        const exp = await fetch(`${server.url}/api/volumes/${vol}/export`, {
          headers: { cookie: operator.cookieHeader() }
        });
        expect(exp.status).toBe(200);
        await exp.arrayBuffer();
        await operator.get(base);
        await expectStatus(operator, 'DELETE', `/api/volumes/${vol}`, 200);
        expect(docker('ps', '-aq', '--filter', 'label=dwui.volume-explorer').trim()).toBe('');

        const log = await admin.get('/api/admin/audit?limit=50');
        const actions = log.json.entries.map((e: any) => e.action);
        expect(actions).toEqual(
          expect.arrayContaining(['volume.file.write', 'volume.file.mkdir', 'volume.file.move', 'volume.file.delete'])
        );
      } finally {
        try {
          docker('volume', 'rm', '-f', vol);
        } catch {
          // already gone
        }
      }
    });

    it('shows which containers run an older image than their registry has', { timeout: 180000 }, async () => {
      if (!netOk) return;
      const docker = (...args: string[]) => execFileSync(dockerPath(), args, { encoding: 'utf8', timeout: 120000 });
      const fresh = `uitest-upd-fresh-${process.pid}`;
      const stale = `uitest-upd-stale-${process.pid}`;
      const local = `uitest-upd-local-${process.pid}`;
      const cleanup = () => {
        for (const c of [fresh, stale, local]) dockerRm(c);
        for (const i of ['alpine:3.20', `uitest-local-img:${process.pid}`]) {
          try {
            docker('rmi', '-f', i);
          } catch {
            // not there
          }
        }
      };
      cleanup();
      try {
        docker('pull', '-q', 'alpine:3.18');
        docker('pull', '-q', 'alpine:3.20');
        docker('create', '--name', fresh, 'alpine:3.20', 'true');
        // Pulled but not recreated: the container was made when alpine:3.20 still was an older image.
        docker('tag', 'alpine:3.18', 'alpine:3.20');
        docker('create', '--name', stale, 'alpine:3.20', 'true');
        docker('pull', '-q', 'alpine:3.20');
        // Built locally: no registry to compare with.
        execFileSync(dockerPath(), ['build', '-q', '-t', `uitest-local-img:${process.pid}`, '-'], {
          input: 'FROM alpine:3.18\nLABEL uitest=1\n',
          timeout: 120000
        });
        docker('create', '--name', local, `uitest-local-img:${process.pid}`, 'true');

        const before = await operator.get('/api/updates');
        expect(before.status).toBe(200);
        const res = await operator.post('/api/updates/check');
        expect(res.status).toBe(200);
        expect(res.json.checkedAt).toBeTruthy();
        const byName = (n: string) => res.json.containers.find((c: any) => c.name === n);
        expect(byName(fresh)).toMatchObject({ status: 'up_to_date', image: 'alpine:3.20' });
        expect(byName(stale)).toMatchObject({ status: 'update_available', image: 'alpine:3.20' });
        expect(byName(local)).toMatchObject({ status: 'unknown' });
        expect(byName(local).reason).toContain('built locally');

        // Members only see containers of stacks they have a grant on.
        const mine = await member.get('/api/updates');
        expect(mine.status).toBe(200);
        expect(mine.json.containers.some((c: any) => c.name === stale)).toBe(false);
      } finally {
        cleanup();
      }
    });

    it(
      "limits a container's internet speed, not its LAN traffic, also after a restart",
      { timeout: 600000 },
      async () => {
        if (!netOk) return;
        const CURL = 'curlimages/curl:8.11.1';
        const docker = (...args: string[]) => execFileSync(dockerPath(), args, { encoding: 'utf8', timeout: 180000 });
        const net = `uitest-bw-net-${process.pid}`;
        const srv = `uitest-bw-srv-${process.pid}`;
        const cli = `uitest-bw-cli-${process.pid}`;
        const cleanup = () => {
          dockerRm(cli);
          dockerRm(srv);
          try {
            docker('network', 'rm', net);
          } catch {
            // already gone
          }
        };
        /** Mbit/s of one transfer run in the client container (curl prints bytes and seconds). */
        const mbit = (script: string) => {
          const [bytes, secs] = docker('exec', cli, 'sh', '-c', script).trim().split(' ').map(Number);
          return (bytes * 8) / secs / 1e6;
        };
        const down = () =>
          mbit(
            "curl -sf -o /dev/null -w '%{size_download} %{time_total}' 'https://speed.cloudflare.com/__down?bytes=6000000'"
          );
        const up = () =>
          mbit(
            "head -c 700000 /dev/urandom | curl -sf -o /dev/null -w '%{size_upload} %{time_total}' --data-binary @- https://speed.cloudflare.com/__up"
          );
        const lan = () => mbit(`curl -sf -o /dev/null -w '%{size_download} %{time_total}' http://${srv}/big.bin`);
        const setLimit = (rates: { downMbit: number | null; upMbit: number | null }) =>
          operator.req('PUT', `/api/containers/${cli}/bandwidth`, rates);

        cleanup();
        try {
          docker('pull', '-q', CURL);
          docker('pull', '-q', 'busybox:1.37');
          docker('network', 'create', net);
          docker(
            'run',
            '-d',
            '--name',
            srv,
            '--network',
            net,
            'busybox:1.37',
            'sh',
            '-c',
            'mkdir /www && head -c 40000000 /dev/zero > /www/big.bin && exec httpd -f -h /www'
          );
          docker('run', '-d', '--name', cli, '--network', net, '--entrypoint', 'sleep', CURL, '3600');

          let baseDown: number;
          let baseUp: number;
          try {
            baseDown = down();
            baseUp = up();
          } catch {
            console.warn('[bandwidth] speed test host unreachable: skipping');
            return;
          }
          const baseLan = lan();
          console.log(
            `[bandwidth] unlimited: down ${baseDown.toFixed(1)}, up ${baseUp.toFixed(1)}, lan ${baseLan.toFixed(0)} Mbit/s`
          );
          // The limits must be well below what the line does, or the test proves nothing.
          expect(baseDown).toBeGreaterThan(16);
          expect(baseUp).toBeGreaterThan(2);

          // Not for a member without access to the container.
          expect(
            (await member.req('PUT', `/api/containers/${cli}/bandwidth`, { downMbit: 8, upMbit: 1 })).status
          ).not.toBe(200);
          const set = await setLimit({ downMbit: 8, upMbit: 1 });
          expect(set.status).toBe(200);
          expect(set.json.status).toMatchObject({ state: 'applied' });
          expect(set.json.own).toEqual({ downMbit: 8, upMbit: 1 });
          // Download is shaped on the host end of the container's veth, so nothing falls back to policing.
          expect(set.json.status.message).toBe('bandwidth limit applied on: eth0');

          const limDown = down();
          const limUp = up();
          const limLan = lan();
          console.log(
            `[bandwidth] limited 8/1: down ${limDown.toFixed(1)}, up ${limUp.toFixed(1)}, lan ${limLan.toFixed(0)} Mbit/s`
          );
          expect(limDown).toBeLessThan(8 * 1.25);
          expect(limDown).toBeGreaterThan(8 * 0.3);
          expect(limUp).toBeLessThan(1 * 1.25);
          expect(limUp).toBeGreaterThan(1 * 0.3);
          // Traffic to private addresses (other containers, the LAN) is not limited.
          expect(limLan).toBeGreaterThan(50);

          // tc settings are lost when a container stops: the app sets them again when it starts.
          const before = set.json.status.at;
          docker('restart', '-t', '0', cli);
          await waitForCondition(async () => {
            const r = await operator.get(`/api/containers/${cli}/bandwidth`);
            return r.json.status?.state === 'applied' && r.json.status.at !== before;
          }, 60000);
          const againDown = down();
          console.log(`[bandwidth] after restart: down ${againDown.toFixed(1)} Mbit/s`);
          expect(againDown).toBeLessThan(8 * 1.25);

          // Removing the limit gives the full speed back.
          const cleared = await setLimit({ downMbit: null, upMbit: null });
          expect(cleared.status).toBe(200);
          expect(cleared.json.own).toBeNull();
          const freeDown = down();
          console.log(`[bandwidth] removed: down ${freeDown.toFixed(1)} Mbit/s`);
          expect(freeDown).toBeGreaterThan(14);
        } finally {
          cleanup();
        }
      }
    );

    it("lists a stack's volumes also after it is taken down, for backups", { timeout: 180000 }, async () => {
      if (!netOk) return;
      const ext = `uitest-ext-${process.pid}`;
      execFileSync(dockerPath(), ['volume', 'create', ext], { stdio: 'ignore' });
      try {
        const yaml =
          `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 128m\n    cpus: 0.25\n    volumes:\n` +
          `      - store:/data\n      - certs:/certs\nvolumes:\n  store:\n  certs:\n    external: true\n    name: ${ext}\n`;
        await expectStatus(admin, 'POST', '/api/stacks', 200, { name: 'voltest' });
        await expectStatus(admin, 'PUT', '/api/stacks/voltest/manifest', 200, { yaml });
        await expectStatus(admin, 'POST', '/api/stacks/voltest/deploy', 200, { action: 'up' });
        await pollStack(admin, 'voltest', 'success');

        const running = (await operator.get('/api/stacks/voltest/volumes')).json.volumes;
        expect(running.map((v: any) => v.name)).toEqual([ext, 'voltest_store'].sort());
        const store = running.find((v: any) => v.name === 'voltest_store');
        expect(store).toMatchObject({ key: 'store', external: false });
        expect(store.containers).toHaveLength(1);
        expect(store.activeUsers).toEqual([store.containers[0].name]);
        expect(running.find((v: any) => v.name === ext).external).toBe(true);
        await expectStatus(operator, 'GET', '/api/volumes/voltest_store/export', 409);

        await expectStatus(admin, 'POST', '/api/stacks/voltest/deploy', 200, { action: 'down' });
        await pollStack(admin, 'voltest', 'success');
        const down = (await operator.get('/api/stacks/voltest/volumes')).json.volumes;
        expect(down.map((v: any) => v.name)).toEqual([ext, 'voltest_store'].sort());
        for (const v of down) {
          expect(v.containers).toEqual([]);
          expect(v.activeUsers).toEqual([]);
        }
        const res = await fetch(`${server.url}/api/volumes/voltest_store/export`, {
          headers: { cookie: operator.cookieHeader() }
        });
        expect(res.status).toBe(200);
        await res.arrayBuffer();
        // Right after a backup the volume is free again (the export's helper container is gone).
        await expectStatus(admin, 'DELETE', '/api/stacks/voltest?data=true', 200);
      } finally {
        await admin.del('/api/stacks/voltest?data=true').catch(() => {});
        execFileSync(dockerPath(), ['volume', 'rm', '-f', ext], { stdio: 'ignore' });
      }
    });

    it('manages networks', async () => {
      const netName = 'uitest-net-' + Date.now();
      const created = await operator.post('/api/networks', { name: netName, driver: 'bridge' });
      expect(created.status).toBe(200);
      const id = created.json.id;
      const list = await operator.get('/api/networks');
      expect(list.json.some((n: any) => n.Name === netName)).toBe(true);
      await expectStatus(operator, 'DELETE', `/api/networks/${id}`, 200);
      const after = await operator.get('/api/networks');
      expect(after.json.some((n: any) => n.Name === netName)).toBe(false);
    });
  });

  describe('real-time streaming (websocket)', () => {
    it('rejects unauthenticated sockets', async () => {
      const ws = openWs(server.wsUrl, '/api/ws/events');
      await ws.ready.catch(() => {});
      const closed = await ws.closed;
      expect(closed.code).toBe(4001);
      ws.close();
    });

    it('emits ready and container events to admins', { timeout: 90000 }, async () => {
      const fixture = (globalThis as any).__fixtureName;
      if (!fixture) return;
      const ws = openWs(server.wsUrl, '/api/ws/events', admin.cookieHeader());
      await ws.ready;
      // The 'ready' message might arrive before the message handler is fully set up
      // Wait a bit and check messages
      await new Promise((r) => setTimeout(r, 100));
      const readyMsg = ws.messages.find((m) => m?.type === 'ready');
      expect(readyMsg).toBeDefined();

      const health = await admin.get('/api/containers');
      const fc = health.json.find((c: any) => (c.Names?.[0] ?? '').includes(fixture));
      expect(fc).toBeDefined();
      await admin.post(`/api/containers/${fc.Id}/restart`);
      const evt = await ws.waitFor((m) => m?.type === 'event' && /start|restart/.test(m?.data?.action ?? ''), 60000);
      expect(evt.data.kind).toBe('container');
      ws.close();
    });

    it('streams live logs for a running container', { timeout: 35000 }, async () => {
      const fixture = (globalThis as any).__fixtureName;
      if (!fixture) return;
      const health = await admin.get('/api/containers');
      const fc = health.json.find((c: any) => (c.Names?.[0] ?? '').includes(fixture));
      const ws = openWs(server.wsUrl, `/api/ws/logs?container=${fc.Id}`, admin.cookieHeader());
      await ws.ready;
      const msg = await ws.waitFor((m) => m?.t === 'o', 12000);
      expect(msg.d).toContain('heartbeat');
      ws.close();
    });

    it('streams normalized stats', { timeout: 35000 }, async () => {
      const fixture = (globalThis as any).__fixtureName;
      if (!fixture) return;
      const health = await admin.get('/api/containers');
      const fc = health.json.find((c: any) => (c.Names?.[0] ?? '').includes(fixture));
      const ws = openWs(server.wsUrl, `/api/ws/stats?container=${fc.Id}`, admin.cookieHeader());
      await ws.ready;
      const msg = await ws.waitFor((m) => m?.t === 'stats', 12000);
      expect(msg.d).toHaveProperty('cpuPct');
      expect(msg.d).toHaveProperty('memUsage');
      expect(msg.d).toHaveProperty('netIn');
      ws.close();
    });

    it('opens an admin-only terminal', { timeout: 35000 }, async () => {
      const fixture = (globalThis as any).__fixtureName;
      if (!fixture) return;
      const health = await admin.get('/api/containers');
      const fc = health.json.find((c: any) => (c.Names?.[0] ?? '').includes(fixture));
      const ws = openWs(server.wsUrl, `/api/ws/terminal?container=${fc.Id}`, admin.cookieHeader());
      await ws.ready;
      // A shell must actually answer (the image sets no $SHELL, which once ended the session at once).
      // $((6*7)) so the echoed input itself does not count as the answer.
      // Sent at once, before the shell runs: the server must keep it rather than drop it.
      ws.socket.send(JSON.stringify({ t: 'd', d: 'echo dwui-$((6*7))\r' }));
      const answered = await ws.waitFor(
        (m) => m?.t === 'c' || (m?.t === 'o' && String(m.d).includes('dwui-42')),
        12000
      );
      expect(answered.t).toBe('o');
      // Nothing is typed on the user's behalf: that shows up as extra prompts.
      const output = ws.messages.map((m) => (m?.t === 'o' ? String(m.d) : '')).join('');
      expect(output).not.toContain('clear');
      // Raw TTY output, without Docker's 8-byte stream headers.
      expect(ws.messages.some((m) => m?.t === 'o' && String(m.d).includes('\u0001\u0000'))).toBe(false);
      ws.close();
    });

    it('says so when a container has no shell', { timeout: 60000 }, async () => {
      if (!netOk) return;
      // Like an image built FROM scratch: a throwaway alpine container whose /bin/sh is removed.
      const name = `dwui-noshell-${process.pid}`;
      dockerRm(name);
      execFileSync(dockerPath(), ['run', '-d', '--name', name, ALPINE, 'sleep', '300'], { stdio: 'ignore' });
      try {
        execFileSync(dockerPath(), ['exec', name, 'rm', '/bin/sh'], { stdio: 'ignore' });
        const list = await admin.get('/api/containers');
        const c = list.json.find((x: any) => (x.Names?.[0] ?? '') === `/${name}`);
        const ws = openWs(server.wsUrl, `/api/ws/terminal?container=${c.Id}`, admin.cookieHeader());
        await ws.ready;
        const msg = await ws.waitFor((m) => m?.t === 'err', 12000);
        expect(msg.d).toContain('no shell');
        ws.close();
      } finally {
        dockerRm(name);
      }
    });

    it('denies terminals and foreign logs to non-admins', { timeout: 35000 }, async () => {
      const fixture = (globalThis as any).__fixtureName;
      if (!fixture) return;
      const health = await admin.get('/api/containers');
      const fc = health.json.find((c: any) => (c.Names?.[0] ?? '').includes(fixture));
      const ws = openWs(server.wsUrl, `/api/ws/terminal?container=${fc.Id}`, member.cookieHeader());
      await ws.ready;
      const err = await ws.waitFor((m) => m?.t === 'err', 8000);
      expect(err.d).toBeTruthy();
      const ws2 = openWs(server.wsUrl, `/api/ws/logs?container=${fc.Id}`, member.cookieHeader());
      await ws2.ready;
      const err2 = await ws2.waitFor((m) => m?.t === 'err', 8000);
      expect(err2.d).toBeTruthy();
      ws.close();
      ws2.close();
    });
  });

  describe('registries', () => {
    it('encrypts credentials and syncs the docker config', async () => {
      await expectStatus(admin, 'POST', '/api/registries', 200, {
        name: 'demo-reg',
        serverUrl: 'registry.example.com',
        username: 'robot',
        token: 'mock-token'
      });
      const fs = await import('node:fs/promises');
      const cfg = JSON.parse(await fs.readFile(`${server.dataDir}/docker-config/config.json`, 'utf8'));
      expect(cfg.auths['https://registry.example.com'].auth).toBe(Buffer.from('robot:mock-token').toString('base64'));
      const list = await admin.get('/api/registries');
      expect(list.json.registries[0].has_token).toBe(true);
      expect(list.json.registries[0].username).toBe('robot');
    });

    it('lets manifests use an enabled registry and reports usage', { timeout: 60000 }, async () => {
      const yaml = `services:\n  app:\n    image: registry.example.com/me/app:1.0\n    mem_limit: 512m\n    cpus: 0.5\n`;
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml });
      const usage = await admin.get('/api/registries/1/usage');
      expect(
        usage.json.usage.some((u: any) => u.stack === 'alpha' && u.images.includes('registry.example.com/me/app:1.0'))
      ).toBe(true);
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: NGINX_YAML });
    });

    it('respects registry enable/disable in policy', async () => {
      await expectStatus(admin, 'PUT', '/api/registries/1', 200, { enabled: false });
      const fs = await import('node:fs/promises');
      const cfg = JSON.parse(await fs.readFile(`${server.dataDir}/docker-config/config.json`, 'utf8'));
      expect(cfg.auths['https://registry.example.com']).toBeUndefined();
      const yaml = `services:\n  app:\n    image: registry.example.com/me/app:1.0\n    mem_limit: 512m\n    cpus: 0.5\n`;
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 400, { yaml });
      await expectStatus(admin, 'PUT', '/api/registries/1', 200, { enabled: true });
    });

    it('allows a registry without a login', async () => {
      const yaml = `services:\n  n8n:\n    image: docker.n8n.io/n8nio/n8n\n    mem_limit: 512m\n    cpus: 0.5\n`;
      await expectStatus(admin, 'POST', '/api/stacks', 200, { name: 'loginless' });
      const refused = await expectStatus(admin, 'PUT', '/api/stacks/loginless/manifest', 400, { yaml });
      expect(refused.json.error.message).toContain('docker.n8n.io under Registries');

      const add = (over: object) => ({ name: 'n8n', serverUrl: 'https://docker.n8n.io/', ...over });
      await expectStatus(admin, 'POST', '/api/registries', 422, add({ username: 'only-a-name' }));
      await expectStatus(admin, 'POST', '/api/registries', 422, add({ serverUrl: 'n8nio/n8n' }));
      const { id } = (await expectStatus(admin, 'POST', '/api/registries', 200, add({ username: '', token: '' }))).json;
      const reg = (await admin.get('/api/registries')).json.registries.find((r: any) => r.id === id);
      expect(reg).toMatchObject({ server_url: 'docker.n8n.io', username: null, has_token: false });

      await expectStatus(admin, 'PUT', '/api/stacks/loginless/manifest', 200, { yaml });
      const req = (await admin.get('/api/stacks/loginless/requirements')).json;
      expect(req.addedRegistries).toContain('docker.n8n.io');
      expect(req.registries.filter((r: string) => r.includes('docker.io'))).toEqual(['docker.io']);

      await expectStatus(admin, 'PUT', `/api/registries/${id}`, 200, { enabled: false });
      await expectStatus(admin, 'PUT', '/api/stacks/loginless/manifest', 400, { yaml });
      await expectStatus(admin, 'DELETE', `/api/registries/${id}`, 200);
      await expectStatus(admin, 'DELETE', '/api/stacks/loginless', 200);
    });

    it('updates and deletes registries', async () => {
      await expectStatus(admin, 'PUT', '/api/registries/1', 200, { username: 'robot2' });
      await expectStatus(admin, 'DELETE', '/api/registries/1', 200);
      const fs = await import('node:fs/promises');
      const cfg = JSON.parse(await fs.readFile(`${server.dataDir}/docker-config/config.json`, 'utf8'));
      expect(cfg.auths['https://registry.example.com']).toBeUndefined();
    });
  });

  describe('webhooks', () => {
    let githubHookId: number;
    let genericHookId: number;
    let dockerHubHookId: number;

    it('creates inbound webhooks (github, generic, dockerhub)', async () => {
      const gh = await admin.post('/api/webhooks/inbound', {
        kind: 'github',
        name: 'gh-alpha',
        stackName: 'alpha',
        secret: 'gh-secret-0123456789',
        config: { repo: 'acme/app', events: ['push', 'release'] }
      });
      expect(gh.status).toBe(200);
      githubHookId = gh.json.id;
      const gen = await admin.post('/api/webhooks/inbound', {
        kind: 'generic',
        name: 'gen-alpha',
        stackName: 'alpha',
        secret: 'gen-secret-0123456789'
      });
      genericHookId = gen.json.id;
      const dh = await admin.post('/api/webhooks/inbound', {
        kind: 'dockerhub',
        name: 'dh-alpha',
        stackName: 'alpha',
        secret: 'dh-secret-0123456789',
        config: { repo: 'acme/app', token: 'dh-token-0123456789' }
      });
      expect(dh.status).toBe(200);
      expect(dh.json.token).toBeUndefined(); // given, so not generated
      dockerHubHookId = dh.json.id;

      // Without a secret / token one is generated and returned once.
      const genAuto = await expectStatus(admin, 'POST', '/api/webhooks/inbound', 200, {
        kind: 'generic',
        name: 'gen-auto',
        stackName: 'alpha'
      });
      expect(genAuto.json.secret).toMatch(/^[0-9a-f]{48}$/);
      const dhAuto = await expectStatus(admin, 'POST', '/api/webhooks/inbound', 200, {
        kind: 'dockerhub',
        name: 'dh-auto',
        stackName: 'alpha',
        config: { repo: 'other/thing' }
      });
      expect(dhAuto.json.token).toMatch(/^[0-9a-f]{48}$/);
      await expectStatus(admin, 'POST', '/api/webhooks/inbound', 422, {
        kind: 'dockerhub',
        name: 'dh-short',
        stackName: 'alpha',
        config: { token: 'short' }
      });
      await expectStatus(admin, 'DELETE', `/api/webhooks/inbound/${genAuto.json.id}`, 200);
      await expectStatus(admin, 'DELETE', `/api/webhooks/inbound/${dhAuto.json.id}`, 200);

      const list = await admin.get('/api/webhooks/inbound');
      const ghFromList = list.json.hooks.find((h: any) => h.id === githubHookId);
      expect(ghFromList.has_secret).toBe(true);
      expect(ghFromList.config.repo).toBe('acme/app');
    });

    it('rejects unknown signatures on the github endpoint', async () => {
      const body = JSON.stringify({ ref: 'refs/heads/main', after: 'abc123' });
      await expectStatus(admin, 'POST', '/api/v1/webhooks/github', 401, body, {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=deadbeef'
      });
    });

    it('verifies github signatures when the body is raw JSON', async () => {
      const raw = '{"ref":"refs/heads/main","head_commit":{"id":"a1b2c3"}}';
      const sig = crypto.createHmac('sha256', 'gh-secret-0123456789').update(raw).digest('hex');
      const res = await admin.post('/api/v1/webhooks/github', raw, {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': `sha256=${sig}`
      });
      expect(res.status).toBe(200);
      expect(res.json.verified).toBe(true);
      expect(res.json.handled).toBe(1);
    });

    it('dockerhub hooks match token & repo', async () => {
      let res = await admin.post('/api/v1/webhooks/dockerhub', {
        repository: { repo_name: 'acme/app' },
        push_data: { tag: '1.2.0', token: 'dh-token-0123456789' }
      });
      expect(res.status).toBe(200);
      expect(res.json.handled).toBe(1);
      res = await admin.post('/api/v1/webhooks/dockerhub', {
        repository: { repo_name: 'other/app' },
        push_data: { tag: 'x', token: 'dh-token-0123456789' }
      });
      expect(res.status).toBe(200);
      expect(res.json.handled).toBe(0);
      res = await admin.post('/api/v1/webhooks/dockerhub?token=dh-token-0123456789', {
        repository: { repo_name: 'acme/app' },
        push_data: { tag: '1.2.1' }
      });
      expect(res.json.handled).toBe(1);
      // No token, a wrong one, or a tag that is not a valid image tag: nothing is deployed.
      res = await admin.post('/api/v1/webhooks/dockerhub', { repository: { repo_name: 'acme/app' }, push_data: {} });
      expect(res.status).toBe(401);
      res = await admin.post('/api/v1/webhooks/dockerhub?token=wrong-token-0123456', {
        repository: { repo_name: 'acme/app' },
        push_data: { tag: '1' }
      });
      expect(res.json.handled).toBe(0);
      res = await admin.post('/api/v1/webhooks/dockerhub?token=dh-token-0123456789', {
        repository: { repo_name: 'acme/app' },
        push_data: { tag: '1.0\nEVIL=1' }
      });
      expect(res.status).toBe(400);
      // The token in the URL does not end up in the server log.
      expect(server.logs()).not.toContain('dh-token-0123456789');
    });

    it('generic hooks deploy with a per-hook token', { timeout: 120000 }, async () => {
      const bad = await admin.post('/api/v1/webhooks/deploy/alpha', undefined, { 'x-stack-token': 'wrong' });
      expect(bad.status).toBe(401);
      // An unknown stack looks the same as a wrong token.
      const unknown = await admin.post('/api/v1/webhooks/deploy/nope', undefined, {
        'x-stack-token': 'gen-secret-0123456789'
      });
      expect(unknown.status).toBe(401);
      // While a deploy is running (started by the hooks above) the caller is told nothing was started.
      if ((await admin.get('/api/stacks/alpha/status')).json.deploying) {
        const busy = await admin.post('/api/v1/webhooks/deploy/alpha', undefined, {
          'x-stack-token': 'gen-secret-0123456789'
        });
        expect(busy.status).toBe(409);
        expect(busy.json.error.code).toBe('DEPLOY_NOT_STARTED');
      }
      await waitForCondition(
        async () => (await admin.get('/api/stacks/alpha/status')).json.deploying === false,
        90000,
        500
      );
      const good = await admin.post('/api/v1/webhooks/deploy/alpha', undefined, {
        'x-stack-token': 'gen-secret-0123456789'
      });
      expect(good.status).toBe(200);
      expect(good.json.ok).toBe(true);
      expect(good.json.jobId).toBeGreaterThan(0);
      const list = await admin.get('/api/webhooks/inbound');
      expect(list.json.hooks.find((h: any) => h.id === genericHookId).last_triggered_at).toBeTruthy();
    });

    it('webhooks are admin-only', async () => {
      await expectStatus(member, 'GET', '/api/webhooks/inbound', 403);
      await expectStatus(operator, 'POST', '/api/webhooks/inbound', 403, {
        kind: 'github',
        name: 'x',
        stackName: 'alpha'
      });
    });

    let outWebhookId: number;
    let listener: http.Server;
    const received: Array<{ raw: string; body: any; headers: http.IncomingHttpHeaders }> = [];

    it('delivers outbound notifications with an HMAC-signed generic channel', { timeout: 60000 }, async () => {
      const port = await freePort();
      listener = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          received.push({ raw, body: JSON.parse(raw), headers: req.headers });
          res.writeHead(200);
          res.end('ok');
        });
      });
      await new Promise<void>((res) => listener.listen(port, '127.0.0.1', res));

      const created = await admin.post('/api/webhooks/outbound', {
        name: 'test-generic',
        targetType: 'generic',
        url: `http://127.0.0.1:${port}/hook`,
        signingSecret: 'out-secret-0123456789',
        events: ['test']
      });
      expect(created.status).toBe(200);
      outWebhookId = created.json.id;

      const r = await admin.post('/api/webhooks/notify-test');
      expect(r.status).toBe(200);
      await waitForCondition(() => received.length >= 1, 10000, 300);

      const sent = received[0];
      expect(sent.headers['x-webhook-signature']).toBeTruthy();
      expect(sent.body.event).toBe('test');
      // The signature covers exactly the bytes received, prefixed with the timestamp header.
      const ts = String(sent.headers['x-webhook-timestamp']);
      expect(Math.abs(Date.now() / 1000 - Number(ts))).toBeLessThan(60);
      const expected = crypto.createHmac('sha256', 'out-secret-0123456789').update(`${ts}.${sent.raw}`).digest('hex');
      expect(sent.headers['x-webhook-signature']).toBe(`sha256=${expected}`);

      const test = await admin.post(`/api/webhooks/outbound/${outWebhookId}/test`);
      expect(test.status).toBe(200);
      expect(test.json.status).toBe('success');

      const deliveries = await admin.get('/api/webhooks/deliveries?limit=25');
      const rec = deliveries.json.deliveries.find((d: any) => d.event === 'test' && d.status === 'success');
      expect(rec).toBeDefined();
      expect(rec.request_snapshot.url.url).toContain('/hook');
      expect(rec.request_snapshot.event).toBe('test');

      listener.closeAllConnections?.();
      await new Promise<void>((res) => listener.close(() => res()));
    });

    it('records failed deliveries with retries', { timeout: 60000 }, async () => {
      const dead = await admin.post('/api/webhooks/outbound', {
        name: 'dead-webhook',
        targetType: 'generic',
        url: `http://127.0.0.1:${await freePort()}/dead`,
        events: ['test'],
        retry: 2
      });
      expect(dead.status).toBe(200);
      const test = await admin.post(`/api/webhooks/outbound/${dead.json.id}/test`);
      expect(test.status).toBe(200);
      expect(test.json.status).toBe('failed');
      const deliveries = await admin.get('/api/webhooks/deliveries?limit=50');
      expect(deliveries.json.deliveries.some((d: any) => d.webhook_id === dead.json.id && d.status === 'failed')).toBe(
        true
      );
      await expectStatus(admin, 'DELETE', `/api/webhooks/outbound/${dead.json.id}`, 200);
      await expectStatus(admin, 'PUT', `/api/webhooks/outbound/${outWebhookId}`, 200, { enabled: false });
      await expectStatus(admin, 'DELETE', `/api/webhooks/inbound/${githubHookId}`, 200);
      await expectStatus(admin, 'DELETE', `/api/webhooks/inbound/${genericHookId}`, 200);
      await expectStatus(admin, 'DELETE', `/api/webhooks/inbound/${dockerHubHookId}`, 200);
    });
  });

  describe('environments', () => {
    let remoteId = 0;
    const sql = async (text: string, params: unknown[] = []) => {
      const c = new pg.Client({ connectionString: databaseUrl });
      await c.connect();
      try {
        return (await c.query(text, params)).rows;
      } finally {
        await c.end();
      }
    };

    it('lists the local host as an environment', async () => {
      const r = await expectStatus(member, 'GET', '/api/environments', 200);
      expect(r.json.environments[0]).toMatchObject({
        id: 1,
        slug: 'local',
        kind: 'local',
        status: { state: 'connected' }
      });
    });

    it('keeps stacks with the same name apart per environment', async () => {
      // Phase 2 has no SSH driver yet: an environment row is enough for stacks to be addressed in it.
      remoteId = Number(
        (await sql(`INSERT INTO environments (slug, name, kind) VALUES ('remote', 'Remote', 'ssh') RETURNING id`))[0].id
      );
      await expectStatus(admin, 'POST', '/api/envs/remote/stacks', 200, { name: 'alpha' });
      await expectStatus(admin, 'POST', '/api/envs/remote/stacks', 400, { name: 'alpha' });
      const remote = (await admin.get('/api/envs/remote/stacks')).json.stacks.map((s: any) => s.name);
      expect(remote).toEqual(['alpha']);
      // Plain /api paths still address the local host, whose alpha is untouched.
      const local = (await admin.get('/api/stacks')).json.stacks.map((s: any) => s.name);
      expect(local).toContain('alpha');
      expect((await admin.get('/api/envs/local/stacks')).json.stacks.map((s: any) => s.name)).toEqual(local);
      await expectStatus(admin, 'GET', '/api/envs/nope/stacks', 404);
      // A grant on local alpha says nothing about remote alpha.
      expect((await member.get('/api/envs/remote/stacks')).json.stacks).toEqual([]);
      expect((await member.get('/api/stacks')).json.stacks.map((s: any) => s.name)).toContain('alpha');
      await expectStatus(member, 'GET', '/api/envs/remote/stacks/alpha/status', 403);
    });

    it('lets MCP agents pick the server, and asks when a stack name is ambiguous', async () => {
      const token = (await admin.post('/api/mcp-tokens', { name: 'env-agent', access: 'read' })).json.token;
      const mcp = new ApiClient(server.url);
      const rpc = async (method: string, params?: unknown) =>
        (await mcp.post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { authorization: `Bearer ${token}` })).json
          .result;
      const call = (name: string, args: unknown = {}) => rpc('tools/call', { name, arguments: args });

      const tools = (await rpc('tools/list')).tools;
      expect(tools.find((t: any) => t.name === 'get_stack').inputSchema.properties.environment).toBeDefined();
      expect(tools.find((t: any) => t.name === 'list_environments').inputSchema.properties.environment).toBeUndefined();

      const envs = (await call('list_environments')).structuredContent.result.map((e: any) => e.environment);
      expect(envs).toEqual(expect.arrayContaining(['local', 'remote']));

      const listed = (await call('list_stacks')).structuredContent.managed.filter((s: any) => s.name === 'alpha');
      expect(listed.map((s: any) => s.environment).sort()).toEqual(['local', 'remote']);
      const onlyLocal = (await call('list_stacks', { environment: 'local' })).structuredContent.managed;
      expect(onlyLocal.every((s: any) => s.environment === 'local')).toBe(true);

      // alpha exists on two servers: the agent has to say which.
      const ambiguous = await call('get_stack', { name: 'alpha' });
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content[0].text).toContain('environment');
      const local = await call('get_stack', { name: 'alpha', environment: 'local' });
      expect(local.isError).toBeFalsy();
      expect(local.structuredContent.environment).toBe('local');
      // A name that exists once is found without naming the server.
      const unique = (await call('list_stacks', { environment: 'local' })).structuredContent.managed.find(
        (s: any) => s.name !== 'alpha'
      );
      if (unique) expect((await call('get_stack', { name: unique.name })).isError).toBeFalsy();
      const unknown = await call('list_containers', { environment: 'nope' });
      expect(unknown.isError).toBe(true);
      expect(unknown.content[0].text).toContain('list_environments');
    });

    it('cleans up the test environment', async () => {
      await sql('DELETE FROM stacks WHERE environment_id = $1', [remoteId]);
      await sql('DELETE FROM environments WHERE id = $1', [remoteId]);
    });
  });

  describe('SSH environments', () => {
    const SSHD_IMAGE = 'dwui-test-sshd:3';
    const ROOT_PASSWORD = 'test-root-password-1';
    let sshd = '';
    let envId = 0;
    let stacksDir = '';
    const api = '/api/envs/sshtest';
    const sshdDockerfile = [
      `FROM ${ALPINE}`,
      'RUN apk add --no-cache openssh openssh-sftp-server && ssh-keygen -A && mkdir -p /root/.ssh /srv/stacks \\',
      `  && chmod 700 /root/.ssh && echo 'root:${ROOT_PASSWORD}' | chpasswd \\`,
      "  && sed -i -e '/^#\\?\\(PermitRootLogin\\|PasswordAuthentication\\|AllowTcpForwarding\\|AllowStreamLocalForwarding\\)/d' /etc/ssh/sshd_config \\",
      "  && printf 'PermitRootLogin yes\\nPasswordAuthentication yes\\nAllowStreamLocalForwarding yes\\n' >> /etc/ssh/sshd_config",
      'CMD ["/usr/sbin/sshd", "-D", "-e"]'
    ].join('\n');
    const status = async () =>
      (await admin.get('/api/admin/environments')).json.environments.find((e: any) => e.id === envId)?.status;

    it(
      'connects over SSH with a generated key and a confirmed host key, and deploys a stack there',
      { timeout: 300000 },
      async () => {
        if (!netOk) return;
        execFileSync(dockerPath(), ['build', '-q', '-t', SSHD_IMAGE, '-'], {
          input: sshdDockerfile,
          stdio: ['pipe', 'ignore', 'pipe']
        });
        const port = await freePort();
        // The "remote" stacks folder is a host folder mounted at the same path into the sshd container, as on a
        // real server where sshd and the engine see the same files. Docker Desktop only mounts paths in home.
        const osName = execFileSync(dockerPath(), ['info', '--format', '{{.OperatingSystem}}']).toString();
        const base = /docker desktop/i.test(osName) ? path.join(os.homedir(), '.cache') : os.tmpdir();
        fs.mkdirSync(base, { recursive: true });
        stacksDir = fs.mkdtempSync(path.join(base, 'dwui-it-stacks-'));
        const created = await expectStatus(admin, 'POST', '/api/admin/environments', 200, {
          slug: 'sshtest',
          name: 'SSH test',
          host: '127.0.0.1',
          port,
          username: 'root',
          stacksDir
        });
        envId = created.json.environment.id;
        const publicKey: string = created.json.environment.config.publicKey;
        expect(publicKey).toMatch(/^ssh-ed25519 /);
        expect(JSON.stringify(created.json)).not.toContain('PRIVATE KEY');
        await expectStatus(member, 'GET', '/api/admin/environments', 403);

        sshd = execFileSync(dockerPath(), [
          'run',
          '-d',
          '-p',
          `127.0.0.1:${port}:22`,
          '-v',
          '/var/run/docker.sock:/var/run/docker.sock',
          '-v',
          `${stacksDir}:${stacksDir}`,
          SSHD_IMAGE
        ])
          .toString()
          .trim();

        // Not trusted yet: the driver refuses to connect until the host key is confirmed.
        expect((await status()).state).toBe('error');
        // Installing the key with a password needs a trusted host key first (the password must not go to an impostor).
        await expectStatus(admin, 'POST', `/api/admin/environments/${envId}/install-key`, 400, {
          password: ROOT_PASSWORD
        });
        // The key is not on the server yet: the test still shows the host key, but cannot log in.
        let probe: any = null;
        await waitForCondition(
          async () => {
            probe = (await admin.post(`/api/admin/environments/${envId}/test`)).json;
            return !!probe.fingerprint;
          },
          30000,
          1000
        ).catch(() => {
          const logs = execFileSync(dockerPath(), ['logs', sshd], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
          throw new Error(`SSH test never reached Docker: ${JSON.stringify(probe)}\n${logs.slice(-1500)}`);
        });
        expect(probe.trusted).toBe(false);
        expect(probe.fingerprint).toMatch(/^[A-Za-z0-9+/]{43}$/);
        expect(probe.dockerVersion).toBeUndefined();
        expect(probe.error).toContain('authorized_keys');
        // A wrong fingerprint never connects; the confirmed one does.
        await expectStatus(admin, 'PUT', `/api/admin/environments/${envId}`, 200, { hostKey: 'A'.repeat(43) });
        await new Promise((r) => setTimeout(r, 2000));
        expect((await status()).state).not.toBe('connected');
        await expectStatus(admin, 'PUT', `/api/admin/environments/${envId}`, 200, { hostKey: probe.fingerprint });
        // Trusted, but the key is still missing; the user's password installs it, once.
        const wrong = await expectStatus(admin, 'POST', `/api/admin/environments/${envId}/install-key`, 400, {
          password: 'not-the-password'
        });
        expect(wrong.json.error.message).toContain('refused the password');
        await expectStatus(admin, 'POST', `/api/admin/environments/${envId}/install-key`, 200, {
          password: ROOT_PASSWORD
        });
        // Installing twice does not add the key twice.
        await expectStatus(admin, 'POST', `/api/admin/environments/${envId}/install-key`, 200, {
          password: ROOT_PASSWORD
        });
        const authorized = execFileSync(dockerPath(), ['exec', sshd, 'cat', '/root/.ssh/authorized_keys']).toString();
        expect(authorized.trim().split('\n')).toEqual([publicKey]);
        await waitForCondition(async () => (await status())?.state === 'connected', 30000, 500);
        expect((await admin.post(`/api/admin/environments/${envId}/test`)).json).toMatchObject({ trusted: true });
        // The password is in no log and no activity entry.
        expect(server.logs()).not.toContain(ROOT_PASSWORD);
        const audit = await admin.get('/api/admin/audit?action=environment.install_key&limit=10');
        expect(JSON.stringify(audit.json)).not.toContain(ROOT_PASSWORD);
        expect(audit.json.entries.length).toBeGreaterThanOrEqual(1);
        // Port links open on the server the container runs on: its SSH host, or the address set for links.
        const linkHost = async (slug: string) =>
          (await admin.get('/api/environments')).json.environments.find((e: any) => e.slug === slug)?.publicHost;
        expect(await linkHost('sshtest')).toBe('127.0.0.1');
        expect(await linkHost('local')).toBeNull(); // PUBLIC_HOST is not set in tests: the UI's own address
        await expectStatus(admin, 'PUT', `/api/admin/environments/${envId}`, 200, { publicHost: 'docker.example.lan' });
        expect(await linkHost('sshtest')).toBe('docker.example.lan');
        await expectStatus(admin, 'PUT', `/api/admin/environments/${envId}`, 422, { publicHost: 'bad host!' });
        await expectStatus(admin, 'PUT', `/api/admin/environments/${envId}`, 200, { publicHost: '' });
        expect(await linkHost('sshtest')).toBe('127.0.0.1');
        await waitForCondition(async () => (await status())?.state === 'connected', 30000, 500);

        // A stack on the remote host: its files go there, and ./data points at the remote stack folder.
        await expectStatus(admin, 'POST', `${api}/stacks`, 200, { name: 'rweb' });
        await expectStatus(admin, 'PUT', `${api}/stacks/rweb/flags`, 200, { trusted: true });
        const yaml = `services:\n  app:\n    image: ${ALPINE}\n    command: ['sleep', '3600']\n    volumes:\n      - ./data:/data\n    mem_limit: 64m\n    cpus: 0.1\n`;
        await expectStatus(admin, 'PUT', `${api}/stacks/rweb/manifest`, 200, { yaml });
        expect((await admin.get(`${api}/stacks/rweb`)).json.files_dir).toBe(`${stacksDir}/rweb`);
        await expectStatus(admin, 'POST', `${api}/stacks/rweb/deploy`, 200, { action: 'up', pull: 'missing' });
        try {
          await pollStack(admin, 'rweb', 'success', 120000, api);
        } catch (err) {
          const jobs = (await admin.get(`${api}/stacks/rweb/jobs`)).json.jobs ?? [];
          const status = (await admin.get(`${api}/stacks/rweb/status`)).json;
          throw new Error(`deploy did not succeed: ${JSON.stringify({ status, jobs }).slice(0, 4000)}`, { cause: err });
        }
        expect(fs.readFileSync(path.join(stacksDir, 'rweb', 'docker-compose.yml'), 'utf8')).toBe(yaml);
        const containers = (await admin.get(`${api}/containers`)).json;
        const app = containers.find((c: any) => c.Labels?.['com.docker.compose.project'] === 'rweb');
        expect(app).toBeDefined();
        // Docker Desktop reports host paths with a /host_mnt prefix.
        const source: string = app.Mounts.find((m: any) => m.Destination === '/data').Source;
        expect(source.replace(/^\/host_mnt/, '')).toBe(`${stacksDir}/rweb/data`);
        // The local host does not list the remote stack.
        expect((await admin.get('/api/stacks')).json.stacks.map((s: any) => s.name)).not.toContain('rweb');

        // A dropped connection is noticed and re-established.
        execFileSync(dockerPath(), ['restart', '-t', '0', sshd]);
        await waitForCondition(async () => (await status())?.state === 'connected', 90000, 1000);
        await expectStatus(admin, 'GET', `${api}/stacks/rweb/status`, 200);

        await expectStatus(admin, 'DELETE', `/api/admin/environments/${envId}`, 400);
        await expectStatus(admin, 'DELETE', `${api}/stacks/rweb?data=true`, 200);
        expect(fs.existsSync(path.join(stacksDir, 'rweb'))).toBe(false);
        await expectStatus(admin, 'DELETE', `/api/admin/environments/${envId}`, 200);
        envId = 0;
      }
    );

    afterAll(async () => {
      if (envId) {
        await admin.del(`${api}/stacks/rweb?data=true`).catch(() => {});
        await admin.del(`/api/admin/environments/${envId}`).catch(() => {});
      }
      if (sshd) execFileSync(dockerPath(), ['rm', '-f', sshd], { stdio: 'ignore' });
      if (stacksDir) fs.rmSync(stacksDir, { recursive: true, force: true });
    });
  });

  describe('external v1 API', () => {
    let beta: Client;
    let token: string;

    it('creates a second stack and a scoped token', async () => {
      await expectStatus(admin, 'POST', '/api/stacks', 200, { name: 'beta' });
      await expectStatus(admin, 'PUT', '/api/stacks/beta/manifest', 200, { yaml: NGINX_YAML_BETA });
      const created = await admin.post('/api/admin/tokens', {
        name: 'ci-token',
        stackName: 'beta',
        scopes: ['manifest', 'deploy', 'down', 'status', 'logs']
      });
      expect(created.status).toBe(200);
      token = created.json.token;
      beta = new ApiClient(server.url);
    });

    it('GET /api/v1/stacks resolves the bound stack', async () => {
      const r = await beta.get('/api/v1/stacks', { authorization: `Bearer ${token}` });
      expect(r.status).toBe(200);
      expect(r.json.stack.name).toBe('beta');
      expect(r.json.stack.has_manifest).toBe(true);
    });

    it('updates manifests with env, enforcing safe-compose', async () => {
      const r = await beta.put(
        '/api/v1/stacks/beta/manifest',
        { yaml: NGINX_YAML_BETA, env: 'FOO=v1' },
        { authorization: `Bearer ${token}` }
      );
      expect(r.status).toBe(200);
      expect(r.json.ok).toBe(true);
      const bad = await beta.put(
        '/api/v1/stacks/beta/manifest',
        { yaml: UNSAFE_YAML },
        { authorization: `Bearer ${token}` }
      );
      expect(bad.status).toBe(400);
      console.log('bad.json:', JSON.stringify(bad.json, null, 2));
      // Fastify error format has code at top level
      expect(bad.json.error.code).toBe('SAFE_COMPOSE_VIOLATION');
    });

    it('deploys and shows jobs via token', { timeout: 180000 }, async () => {
      if (!netOk) return;
      const up = await beta.post('/api/v1/stacks/beta/deploy', undefined, { authorization: `Bearer ${token}` });
      expect(up.status).toBe(200);
      expect(up.json.ok).toBe(true);

      await waitForCondition(
        async () => {
          const s = await beta.get('/api/v1/stacks/beta/status', { authorization: `Bearer ${token}` });
          return s.json.recentJobs[0]?.status === 'success' && s.json.stack.last_deploy_status === 'success';
        },
        120000,
        1000
      );

      const status = await beta.get('/api/v1/stacks/beta/status', { authorization: `Bearer ${token}` });
      expect(status.json.recentJobs[0].action).toBe('up');

      await beta.post('/api/v1/stacks/beta/down', undefined, { authorization: `Bearer ${token}` });
      await waitForCondition(
        async () => {
          const s = await beta.get('/api/v1/stacks/beta/status', { authorization: `Bearer ${token}` });
          return s.json.recentJobs[0]?.action === 'down' && s.json.recentJobs[0]?.status === 'success';
        },
        120000,
        1000
      );
    });

    it('enforces scopes, stack binding, expiry and revocation', async () => {
      const scoped = await admin.post('/api/admin/tokens', {
        name: 'status-only',
        stackName: 'beta',
        scopes: ['status']
      });
      const statusToken = scoped.json.token;
      await beta.get('/api/v1/stacks', { authorization: `Bearer ${statusToken}` });
      const deploy = await beta.post('/api/v1/stacks/beta/deploy', undefined, {
        authorization: `Bearer ${statusToken}`
      });
      expect(deploy.status).toBe(403);

      await expectStatus(admin, 'POST', '/api/stacks', 200, { name: 'gamma' });
      const w = await beta.put(
        '/api/v1/stacks/gamma/manifest',
        { yaml: NGINX_YAML },
        { authorization: `Bearer ${token}` }
      );
      expect(w.status).toBe(403);

      const expired = await admin.post('/api/admin/tokens', {
        name: 'expired',
        stackName: 'beta',
        scopes: ['status'],
        expiresAt: '2020-01-01T00:00:00Z'
      });
      const e = await beta.get('/api/v1/stacks', { authorization: `Bearer ${expired.json.token}` });
      expect(e.status).toBe(401);

      const created = await admin.post('/api/admin/tokens', {
        name: 'revoke-me',
        stackName: 'beta',
        scopes: ['status']
      });
      const tokens = await admin.get('/api/admin/tokens');
      const row = tokens.json.tokens.find((t: any) => t.name === 'revoke-me');
      await expectStatus(admin, 'POST', `/api/admin/tokens/${row.id}/revoke`, 200);
      const rv = await beta.get('/api/v1/stacks', { authorization: `Bearer ${created.json.token}` });
      expect(rv.status).toBe(401);

      await expectStatus(admin, 'DELETE', `/api/admin/tokens/${row.id}`, 200);
    });

    it('no auth header / short token is rejected', async () => {
      await expectStatus(beta, 'GET', '/api/v1/stacks', 401);
      await expectStatus(beta, 'GET', '/api/v1/stacks', 401, undefined, { authorization: 'Bearer short' });
    });
  });

  describe('usage history', () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const thisHour = Math.floor(Date.now() / HOUR) * HOUR;
    let repo: typeof import('../../src/db/repos/usage');
    let db: pg.Client;
    let env = 0;
    const row = (name: string, time: number, over: Record<string, unknown> = {}) => ({
      environmentId: env,
      project: 'blog',
      name,
      time,
      samples: 30,
      cpuAvg: 10,
      cpuMax: 20,
      memAvg: 1000,
      memMax: 2000,
      netIn: 5,
      netOut: 1,
      netMax: 9,
      blkRead: 0,
      blkWrite: 0,
      blkMax: 0,
      ...over
    });

    beforeAll(async () => {
      process.env.DATABASE_URL = databaseUrl;
      repo = await import('../../src/db/repos/usage');
      db = new pg.Client({ connectionString: databaseUrl });
      await db.connect();
      // A server of its own, so the readings of this host do not mix in.
      const r = await db.query(
        `INSERT INTO environments (slug, name, kind, enabled) VALUES ('usage-it', 'Usage', 'ssh', false) RETURNING id`
      );
      env = Number(r.rows[0].id);
    });

    afterAll(async () => {
      await db.query('DELETE FROM environments WHERE id = $1', [env]);
      await db.end();
      await (await import('../../src/db/pool')).pool.end();
    });

    it('condenses finished hours, once, and answers from them and the minutes not condensed yet', async () => {
      const old = thisHour - 5 * HOUR;
      await repo.insertMinutes([
        row('web', old, { samples: 10, cpuAvg: 40, cpuMax: 90 }),
        row('web', old + MIN, { samples: 30, cpuAvg: 20, cpuMax: 30 }),
        row('web', thisHour, { cpuAvg: 7 }),
        // A server that no longer exists does not fail the rest.
        row('web', old, { environmentId: 999_999 })
      ]);
      const container = { project: 'blog', name: 'web' };
      await repo.rollUpHours();
      await repo.rollUpHours();
      const hours = await db.query(
        'SELECT h.* FROM usage_hours h JOIN usage_series s ON s.id = series_id WHERE environment_id = $1',
        [env]
      );
      expect(hours.rows).toHaveLength(1);
      expect(hours.rows[0]).toMatchObject({ samples: 40, cpu_avg: 25, cpu_max: 90 });

      const points = await repo.usageHistory(env, '7d', { container });
      expect(points.map((p) => [p.time, p.cpu, p.cpuMax])).toEqual([
        [old, 25, 90],
        [thisHour, 7, 20]
      ]);
      expect(await repo.usageHistory(env, '7d', { container: { ...container, project: 'other' } })).toEqual([]);
    });

    it('counts a container in a sum only for the time it ran', async () => {
      const t = thisHour - 10 * HOUR;
      await repo.insertMinutes([
        row('web', t, { samples: 30, cpuAvg: 10 }),
        row('job', t, { samples: 3, cpuAvg: 100 }),
        row('db', t, { samples: 30, cpuAvg: 5, project: 'other' })
      ]);
      const at = (points: Array<{ time: number }>) => points.find((p) => p.time === t);
      expect(at(await repo.usageHistory(env, '24h', { projects: ['blog'] }))).toMatchObject({ cpu: 20, cpuMax: null });
      expect(at(await repo.usageHistory(env, '24h'))).toMatchObject({ cpu: 25 });
      expect(at(await repo.usageHistory(env, '24h', { projects: [] }))).toBeUndefined();
    });

    it('deletes what is past its time', async () => {
      await repo.insertMinutes([row('gone', Date.now() - 40 * 24 * HOUR), row('kept', Date.now() - 2 * 24 * HOUR)]);
      await repo.rollUpHours();
      await repo.pruneUsage(30);
      const series = await db.query('SELECT name FROM usage_series WHERE environment_id = $1', [env]);
      const names = series.rows.map((r) => r.name);
      expect(names).toContain('kept');
      expect(names).not.toContain('gone');
      const minutes = await db.query(`SELECT 1 FROM usage_minutes WHERE time < now() - interval '25 hours'`);
      expect(minutes.rows).toEqual([]);
    });

    it('shows users only what they may see', async () => {
      const r = await admin.get('/api/usage/history?range=1h');
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ recording: true, stepMs: MIN });
      await expectStatus(admin, 'GET', '/api/usage/history?range=2y', 422);
      await expectStatus(member, 'GET', '/api/usage/history?range=1h', 200);
      await expectStatus(member, 'GET', '/api/usage/history?range=1h&project=someone-elses', 404);
      const fixture = (globalThis as any).__fixtureName;
      await expectStatus(admin, 'GET', `/api/usage/history?range=1h&container=${fixture}`, 200);
      await expectStatus(member, 'GET', `/api/usage/history?range=1h&container=${fixture}`, 404);
    });

    it('records the containers of this host', { timeout: 100_000 }, async () => {
      const fixture = (globalThis as any).__fixtureName;
      await waitForCondition(
        async () =>
          (await admin.get(`/api/usage/history?range=1h&container=${fixture}`)).json.points.some(
            (p: any) => p.mem > 0 && p.memMax >= p.mem
          ),
        90_000,
        2000
      );
    });
  });

  describe('MCP for AI agents', () => {
    let agent: ApiClient;
    let readToken = '';
    let operateToken = '';
    let rpcId = 0;
    const rpc = (token: string, method: string, params?: unknown) => {
      agent ??= new ApiClient(server.url);
      return agent.post('/mcp', { jsonrpc: '2.0', id: ++rpcId, method, params }, { authorization: `Bearer ${token}` });
    };
    const call = async (token: string, name: string, args: unknown = {}) => {
      const r = await rpc(token, 'tools/call', { name, arguments: args });
      expect(r.status).toBe(200);
      return r.json.result;
    };

    it('creates read-only and operate tokens', async () => {
      const r = await admin.post('/api/mcp-tokens', { name: 'claude-read', access: 'read' });
      expect(r.status).toBe(200);
      readToken = r.json.token;
      operateToken = (await admin.post('/api/mcp-tokens', { name: 'claude-ops', access: 'operate' })).json.token;
      expect(operateToken.length).toBeGreaterThan(20);
      const list = await admin.get('/api/mcp-tokens');
      expect(list.json.tokens.map((t: any) => t.name)).toEqual(expect.arrayContaining(['claude-read', 'claude-ops']));
      expect(JSON.stringify(list.json)).not.toContain('token_hash');
    });

    it('revokes, restores and deletes a token', async () => {
      const { token } = (await admin.post('/api/mcp-tokens', { name: 'claude-temp', access: 'read' })).json;
      const find = async () =>
        (await admin.get('/api/mcp-tokens')).json.tokens.find((t: any) => t.name === 'claude-temp');
      const { id } = await find();
      const path = `/api/mcp-tokens/${id}`;
      await expectStatus(admin, 'POST', `${path}/restore`, 404);
      // Someone else's token cannot be touched by a non-admin.
      await expectStatus(member, 'POST', `${path}/restore`, 404);
      await expectStatus(member, 'DELETE', path, 404);

      await expectStatus(admin, 'POST', `${path}/revoke`, 200);
      expect((await rpc(token, 'tools/list')).status).toBe(401);
      expect((await find()).revoked_at).toBeTruthy();

      await expectStatus(admin, 'POST', `${path}/restore`, 200);
      expect((await rpc(token, 'tools/list')).status).toBe(200);

      await expectStatus(admin, 'DELETE', path, 200);
      expect((await rpc(token, 'tools/list')).status).toBe(401);
      expect(await find()).toBeUndefined();
      await expectStatus(admin, 'DELETE', path, 404);
    });

    it('rejects missing, wrong and non-MCP tokens', async () => {
      const anon = new ApiClient(server.url);
      expect((await anon.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
      expect((await rpc('x'.repeat(40), 'ping')).status).toBe(401);
      const v1 = await admin.post('/api/admin/tokens', { name: 'v1-only', stackName: 'alpha', scopes: ['status'] });
      expect((await rpc(v1.json.token, 'ping')).status).toBe(403);
      // and MCP tokens do not work on the v1 API
      const res = await new ApiClient(server.url).get('/api/v1/stacks', { authorization: `Bearer ${readToken}` });
      expect(res.status).toBe(403);
    });

    it('speaks the MCP handshake', async () => {
      const init = await rpc(readToken, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' }
      });
      expect(init.json.result.protocolVersion).toBe('2025-06-18');
      expect(init.json.result.capabilities.tools).toBeTruthy();
      expect(init.json.result.serverInfo.name).toBe('docker-web-ui');
      const note = await agent.post(
        '/mcp',
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { authorization: `Bearer ${readToken}` }
      );
      expect(note.status).toBe(202);
      expect((await rpc(readToken, 'nope')).json.error.code).toBe(-32601);
      expect((await new ApiClient(server.url).get('/mcp')).status).toBe(405);
    });

    it('lists only read tools for read-only tokens, and all for operate tokens', async () => {
      const read = (await rpc(readToken, 'tools/list')).json.result.tools.map((t: any) => t.name);
      expect(read).toContain('list_containers');
      expect(read).not.toContain('container_action');
      const ops = (await rpc(operateToken, 'tools/list')).json.result.tools.map((t: any) => t.name);
      expect(ops).toEqual(expect.arrayContaining(['container_action', 'stack_action']));
      for (const t of (await rpc(operateToken, 'tools/list')).json.result.tools) {
        expect(t.inputSchema.type).toBe('object');
      }
    });

    it('answers read tools without leaking env values', async () => {
      const stacks = await call(readToken, 'list_stacks');
      expect(stacks.structuredContent.managed.map((s: any) => s.name)).toContain('alpha');
      const stack = await call(readToken, 'get_stack', { name: 'alpha' });
      expect(stack.isError).toBeFalsy();
      expect(stack.structuredContent.compose_yaml).toContain('services');
      const containers = await call(readToken, 'list_containers', { filter: 'alpha' });
      expect(Array.isArray(containers.structuredContent.result)).toBe(true);
      const info = await call(readToken, 'system_info');
      expect(info.structuredContent.docker_version).toBeTruthy();
      const bad = await call(readToken, 'get_container', { container: 'does-not-exist-xyz' });
      expect(bad.isError).toBe(true);
      const invalid = await call(readToken, 'container_logs', { tail: 5 });
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0].text).toContain('container');
    });

    it('refuses operate tools for read-only tokens', async () => {
      const r = await call(readToken, 'stack_action', { stack: 'alpha', action: 'deploy' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('read-only');
    });

    it('edits compose files with an operate token, within the safe-compose policy', async () => {
      const read = (await rpc(readToken, 'tools/list')).json.result.tools.map((t: any) => t.name);
      expect(read).toContain('preview_import');
      expect(read).not.toContain('update_compose');
      expect(read).not.toContain('import_stack');
      const ops = (await rpc(operateToken, 'tools/list')).json.result.tools.map((t: any) => t.name);
      expect(ops).toEqual(expect.arrayContaining(['update_compose', 'import_stack', 'preview_import']));

      const original = (await admin.get('/api/stacks/alpha')).json.manifest as string;
      try {
        const edited = `# edited by an agent\n${original}`;
        const r = await call(operateToken, 'update_compose', { stack: 'alpha', compose_yaml: edited });
        expect(r.isError).toBeFalsy();
        expect((await admin.get('/api/stacks/alpha')).json.manifest).toBe(edited);
        const log = await admin.get('/api/admin/audit?actor=claude-ops&action=stack.manifest.update&limit=10');
        expect(log.json.entries.length).toBeGreaterThanOrEqual(1);

        const unsafe = `services:\n  x:\n    image: ${ALPINE}\n    privileged: true\n`;
        const bad = await call(operateToken, 'update_compose', { stack: 'alpha', compose_yaml: unsafe });
        expect(bad.isError).toBe(true);
        expect((await admin.get('/api/stacks/alpha')).json.manifest).toBe(edited);

        const ro = await call(readToken, 'update_compose', { stack: 'alpha', compose_yaml: original });
        expect(ro.isError).toBe(true);
        expect(ro.content[0].text).toContain('read-only');
        const missing = await call(operateToken, 'update_compose', { stack: 'no-such-stack', compose_yaml: original });
        expect(missing.isError).toBe(true);
      } finally {
        await expectStatus(admin, 'PUT', '/api/stacks/alpha/manifest', 200, { yaml: original });
      }
    });

    it('reaches .env values only on stacks where an admin allowed it', async () => {
      const before = (await admin.get('/api/stacks/alpha')).json.env ?? '';
      const env = 'GREETING=mcp-env-value\n';
      const edited = `${env}ADDED=mcp-env-added\n`;
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/env', 200, { env });
      try {
        // Off by default.
        expect((await admin.get('/api/stacks/alpha')).json.mcp_env_access).toBe(false);
        for (const [tool, args] of [
          ['get_env', { stack: 'alpha' }],
          ['update_env', { stack: 'alpha', env: edited }]
        ] as const) {
          const r = await call(operateToken, tool, args);
          expect(r.isError, tool).toBe(true);
          expect(JSON.stringify(r)).not.toContain('mcp-env-value');
        }
        expect((await admin.get('/api/stacks/alpha')).json.env).toBe(env);

        await expectStatus(operator, 'PUT', '/api/stacks/alpha/flags', 403, { mcpEnvAccess: true });
        await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { mcpEnvAccess: true });
        const stack = await call(readToken, 'get_stack', { name: 'alpha' });
        expect(stack.structuredContent).toMatchObject({ env_access: true, env_variable_names: ['GREETING'] });
        expect(JSON.stringify(stack)).not.toContain('mcp-env-value');
        expect((await call(readToken, 'get_env', { stack: 'alpha' })).structuredContent.env).toBe(env);

        const ro = await call(readToken, 'update_env', { stack: 'alpha', env: edited });
        expect(ro.content[0].text).toContain('read-only');
        expect((await call(operateToken, 'update_env', { stack: 'alpha', env: edited })).isError).toBeFalsy();
        expect((await admin.get('/api/stacks/alpha')).json.env).toBe(edited);

        // Other settings leave it alone, and the values stay out of the activity log.
        await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { allowBuild: false });
        expect((await admin.get('/api/stacks/alpha')).json.mcp_env_access).toBe(true);
        const log = await admin.get('/api/admin/audit?actor=claude-ops&limit=100');
        expect(log.json.entries.map((e: any) => e.action)).toContain('stack.env.update');
        expect(JSON.stringify(log.json)).not.toContain('mcp-env-');
      } finally {
        await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { mcpEnvAccess: false });
        await expectStatus(admin, 'PUT', '/api/stacks/alpha/env', 200, { env: before });
      }
    });

    it(
      'deploys with an operate token, waits for the result, and records it under the token',
      { timeout: 120000 },
      async () => {
        await waitForCondition(
          async () => (await admin.get('/api/stacks/alpha/status')).json.deploying === false,
          30000,
          500
        );
        const r = await call(operateToken, 'stack_action', { stack: 'alpha', action: 'deploy' });
        expect(r.isError).toBeFalsy();
        expect(['success', 'failed']).toContain(r.structuredContent.status);
        const log = await admin.get('/api/admin/audit?actor=claude-ops&limit=100');
        const actions = log.json.entries.map((e: any) => e.action);
        expect(actions).toContain('stack.up');
        expect(log.json.entries.find((e: any) => e.action === 'stack.up').actor_type).toBe('token');
        const reads = await admin.get('/api/admin/audit?actor=claude-read&action=mcp.call&limit=100');
        expect(reads.json.entries.map((e: any) => e.resource_id)).toContain('get_stack');
      }
    );
    describe('tokens of non-admin users', () => {
      let memberOps = '';
      let member2Ops = '';
      let auditorRead = '';
      const names = (r: any) => r.structuredContent.result.map((c: any) => c.name);

      it('lets every user create agent tokens, limited to what their role allows', async () => {
        memberOps = (
          await expectStatus(member, 'POST', '/api/mcp-tokens', 200, { name: 'member-ops', access: 'operate' })
        ).json.token;
        member2Ops = (
          await expectStatus(member2, 'POST', '/api/mcp-tokens', 200, { name: 'member2-ops', access: 'operate' })
        ).json.token;
        await expectStatus(auditor, 'POST', '/api/mcp-tokens', 403, { name: 'auditor-ops', access: 'operate' });
        auditorRead = (
          await expectStatus(auditor, 'POST', '/api/mcp-tokens', 200, { name: 'auditor-read', access: 'read' })
        ).json.token;

        // Users see only their own tokens; admins see everyone's, with the creator.
        const mine = (await member.get('/api/mcp-tokens')).json.tokens;
        expect(mine.map((t: any) => t.name)).toEqual(['member-ops']);
        const all = (await admin.get('/api/mcp-tokens')).json.tokens;
        expect(all.find((t: any) => t.name === 'member-ops').mine).toBe(false);
        expect(all.find((t: any) => t.name === 'member-ops').created_by_email).toBeTruthy();
        // Nobody but admins can revoke someone else's token.
        const adminToken = all.find((t: any) => t.name === 'claude-read');
        await expectStatus(member, 'POST', `/api/mcp-tokens/${adminToken.id}/revoke`, 404);
      });

      it("scopes a stack member's agent to the stacks they have a grant on", async () => {
        const tools = (await rpc(memberOps, 'tools/list')).json.result.tools.map((t: any) => t.name);
        expect(tools).toContain('stack_action');
        expect(tools).toContain('container_action');
        expect(tools).toContain('update_compose');
        expect(tools).not.toContain('import_stack');
        expect(tools).not.toContain('preview_import');

        const stacks = (await call(memberOps, 'list_stacks')).structuredContent;
        const granted = (await member.get('/api/stacks')).json.stacks.map((s: any) => s.name);
        expect(stacks.managed.map((s: any) => s.name).sort()).toEqual(granted.sort());
        expect(stacks.external).toEqual([]);

        const containers = (await call(memberOps, 'list_containers')).structuredContent.result;
        expect(containers.length).toBeGreaterThanOrEqual(1);
        expect(containers.every((c: any) => c.stack === 'alpha')).toBe(true);
        const fixture = (globalThis as any).__fixtureName;
        if (fixture) {
          expect((await call(memberOps, 'get_container', { container: fixture })).isError).toBe(true);
          expect((await call(memberOps, 'container_logs', { container: fixture })).isError).toBe(true);
          expect(names(await call(auditorRead, 'list_containers'))).toContain(fixture);
        }
        const action = await call(memberOps, 'container_action', { container: containers[0].name, action: 'restart' });
        expect(action.isError).toBeFalsy();
        if (fixture) {
          const foreign = await call(memberOps, 'container_action', { container: fixture, action: 'restart' });
          expect(foreign.isError).toBe(true);
        }

        const info = (await call(memberOps, 'system_info')).structuredContent;
        expect(info.containers.total).toBe((await member.get('/api/status')).json.counts.total);
        expect((await call(memberOps, 'get_stack', { name: 'alpha' })).isError).toBeFalsy();
      });

      it('lets a member without a grant see and change nothing', async () => {
        expect((await call(member2Ops, 'list_containers')).structuredContent.result).toEqual([]);
        expect((await call(member2Ops, 'list_stacks')).structuredContent.managed).toEqual([]);
        expect((await call(member2Ops, 'get_stack', { name: 'alpha' })).isError).toBe(true);
        const deploy = await call(member2Ops, 'stack_action', { stack: 'alpha', action: 'deploy' });
        expect(deploy.isError).toBe(true);
        expect(deploy.content[0].text).toContain("No stack 'alpha'");
        const edit = await call(member2Ops, 'update_compose', { stack: 'alpha', compose_yaml: 'services: {}' });
        expect(edit.isError).toBe(true);
        // Reported like a stack that does not exist: nothing reveals that alpha is there.
        expect(edit.content[0].text).toMatch(/No (managed )?stack 'alpha'/);
      });

      it("gives an auditor's agent read access only", async () => {
        const tools = (await rpc(auditorRead, 'tools/list')).json.result.tools.map((t: any) => t.name);
        expect(tools).not.toContain('stack_action');
        expect((await call(auditorRead, 'list_stacks')).structuredContent.managed.length).toBeGreaterThanOrEqual(1);
      });

      it('stops working while its creator is disabled', async () => {
        const id = (await member2.get('/api/auth/me')).json.user.id;
        await expectStatus(admin, 'PUT', `/api/admin/users/${id}`, 200, { isActive: false });
        try {
          expect((await rpc(member2Ops, 'ping')).status).toBe(403);
          expect((await rpc(memberOps, 'ping')).status).toBe(200);
        } finally {
          await expectStatus(admin, 'PUT', `/api/admin/users/${id}`, 200, { isActive: true });
        }
      });
    });
  });

  describe('audit trail', () => {
    it('records security-relevant actions and never leaks secrets', async () => {
      const r = await admin.get('/api/admin/audit?limit=1000');
      expect(r.status).toBe(200);
      const actions = r.json.entries.map((e: any) => e.action);
      for (const want of [
        'auth.setup',
        'auth.login',
        'stack.create',
        'stack.manifest.update',
        'stack.grant',
        'user.create',
        'token.create',
        'registry.create',
        'webhook.inbound.create',
        'webhook.outbound.create',
        'stack.up'
      ]) {
        expect(actions, want).toContain(want);
      }
      for (const e of r.json.entries) {
        expect(JSON.stringify(e)).not.toMatch(/mock-token|dh-token-123|gh-secret|out-secret/);
      }
    });

    it('records failed logins with a reason but never the password', async () => {
      const anon = new ApiClient(server.url);
      await anon.post('/api/auth/login', { email: 'nobody@example.com', password: 'Sup3r-Secret-Guess!' });
      const r = await admin.get('/api/admin/audit?action=auth.login.failed&actor=nobody@example.com');
      expect(r.json.entries.length).toBeGreaterThan(0);
      expect(r.json.entries[0].detail.reason).toBe('unknown user');
      expect(JSON.stringify(r.json.entries)).not.toContain('Sup3r-Secret-Guess!');
    });

    it('attributes deploys to the user who started them, including the outcome', async () => {
      const r = await admin.get('/api/admin/audit?resource=stack&resourceId=alpha&action=stack.up&limit=1000');
      // Webhook- and token-started deploys exist too; take one the admin started from the UI.
      const started = r.json.entries.find((e: any) => e.action === 'stack.up' && e.actor_type === 'user');
      expect(started.actor_label).toBe('admin@example.com');
      expect(started.ip).toBeTruthy();
      const outcome = r.json.entries.find(
        (e: any) => /^stack\.up\.(succeeded|failed)$/.test(e.action) && e.detail?.job === started.detail.job
      );
      expect(outcome?.actor_label).toBe('admin@example.com');
      expect(outcome?.actor_type).toBe('user');
      expect(outcome?.detail.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('filters and pages through the log', async () => {
      const first = await admin.get('/api/admin/audit?limit=10');
      expect(first.json.entries).toHaveLength(10);
      expect(first.json.nextBefore).toBeTruthy();
      const second = await admin.get(`/api/admin/audit?limit=10&before=${first.json.nextBefore}`);
      const ids = new Set(first.json.entries.map((e: any) => e.id));
      expect(second.json.entries.some((e: any) => ids.has(e.id))).toBe(false);
      const failures = await admin.get('/api/admin/audit?failures=1&limit=1000');
      expect(failures.json.entries.every((e: any) => /\.(failed|rejected)$/.test(e.action))).toBe(true);
      const search = await admin.get('/api/admin/audit?q=nobody@example&limit=1000');
      expect(search.json.entries.length).toBeGreaterThan(0);
      const actors = await admin.get('/api/admin/audit/actors');
      expect(actors.json.actors.map((a: any) => a.actor_label)).toContain('admin@example.com');
      await expectStatus(new ApiClient(server.url), 'GET', '/api/admin/audit', 401);
    });
  });

  it(
    'deletes a stack with its containers and networks, keeping or deleting its data',
    { timeout: 240000 },
    async () => {
      if (!netOk) return;
      const yaml = `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 128m\n    cpus: 0.25\n    volumes:\n      - store:/data\nvolumes:\n  store:\n`;
      const label = (name: string) => `label=com.docker.compose.project=${name}`;
      const count = (kind: 'ps' | 'network' | 'volume', name: string) =>
        execFileSync(
          dockerPath(),
          kind === 'ps' ? ['ps', '-aq', '--filter', label(name)] : [kind, 'ls', '-q', '--filter', label(name)]
        )
          .toString()
          .trim()
          .split('\n')
          .filter(Boolean).length;

      for (const [name, data] of [
        ['delta', false],
        ['epsilon', true]
      ] as const) {
        await expectStatus(admin, 'POST', '/api/stacks', 200, { name });
        await expectStatus(admin, 'PUT', `/api/stacks/${name}/manifest`, 200, { yaml });
        await expectStatus(admin, 'POST', `/api/stacks/${name}/deploy`, 200, { action: 'up' });
        await pollStack(admin, name, 'success');
        expect(count('ps', name)).toBe(1);
        expect(count('volume', name)).toBe(1);

        await expectStatus(member, 'DELETE', `/api/stacks/${name}`, 403);
        await expectStatus(operator, 'DELETE', `/api/stacks/${name}`, 403);
        const r = await expectStatus(admin, 'DELETE', `/api/stacks/${name}?data=${data}&images=${data}`, 200);
        expect(r.json.removed).toMatchObject({ containers: 1, networks: 1, volumes: data ? 1 : 0, folder: data });
        // alpha's compose file still names the same image, so it is kept even when images are deleted.
        expect(r.json.removed.images).toBe(0);
        expect(r.json.removed.imagesKept).toEqual(data ? [NGINX] : []);
        await expectStatus(admin, 'GET', `/api/stacks/${name}`, 404);
        expect(count('ps', name)).toBe(0);
        expect(count('network', name)).toBe(0);
        expect(count('volume', name)).toBe(data ? 0 : 1);
      }
      execFileSync(dockerPath(), ['volume', 'rm', 'delta_store'], { stdio: 'ignore' });

      // An image only this stack uses is deleted; only the stack's tag goes, the image's other tags stay.
      const own = `dwui-it-delete-${process.pid}:1`;
      const imageExists = (ref: string) => {
        try {
          execFileSync(dockerPath(), ['image', 'inspect', ref], { stdio: 'ignore' });
          return true;
        } catch {
          return false;
        }
      };
      execFileSync(dockerPath(), ['tag', ALPINE, own]);
      try {
        const zeta = `services:\n  app:\n    image: ${own}\n    command: ['sleep', '3600']\n    mem_limit: 64m\n    cpus: 0.1\n`;
        await expectStatus(admin, 'POST', '/api/stacks', 200, { name: 'zeta' });
        await expectStatus(admin, 'PUT', '/api/stacks/zeta/manifest', 200, { yaml: zeta });
        // The tag exists only locally: deploy like the UI's Deploy button, which pulls only missing images.
        await expectStatus(admin, 'POST', '/api/stacks/zeta/deploy', 200, { action: 'up', pull: 'missing' });
        await pollStack(admin, 'zeta', 'success');
        const r = await expectStatus(admin, 'DELETE', '/api/stacks/zeta?data=true&images=true', 200);
        expect(r.json.removed).toMatchObject({ containers: 1, images: 1, imagesKept: [] });
        expect(imageExists(own)).toBe(false);
        expect(imageExists(ALPINE)).toBe(true);
      } finally {
        await admin.del('/api/stacks/zeta').catch(() => {});
        if (imageExists(own)) execFileSync(dockerPath(), ['rmi', own], { stdio: 'ignore' });
      }
    }
  );

  it(
    'checks a deploy on the file as compose resolves it, and keeps its own settings out',
    { timeout: 180000 },
    async () => {
      if (!netOk) return;
      const name = 'policy-it';
      const yaml = (extra: string) =>
        `services:\n  app:\n    image: ${ALPINE}\n    command: ['sleep', '3600']\n    init: true\n    cpus: 0.1\n${extra}`;
      const save = (extra: string, status = 200) =>
        expectStatus(admin, 'PUT', `/api/stacks/${name}/manifest`, status, { yaml: yaml(extra) });
      const env = (text: string) => expectStatus(admin, 'PUT', `/api/stacks/${name}/env`, 200, { env: text });
      const deploy = () => admin.post(`/api/stacks/${name}/deploy`, { action: 'up', pull: 'missing' });
      await expectStatus(admin, 'POST', '/api/stacks', 200, { name });
      try {
        await save('    mem_limit: 64m\nvolumes: { x: { driver_opts: { type: none, o: bind, device: / } } }\n', 400);

        // Harmless when saved; the .env makes it a host folder afterwards.
        await env('SRC=data\n');
        await save('    mem_limit: 64m\n    volumes: ["${SRC}:/h"]\nvolumes: { data: {} }\n');
        await env('SRC=/etc\n');
        const refused = await deploy();
        expect(refused.status).toBe(400);
        expect(refused.json.error.message).toContain('host bind mount');

        // `!reset` removes the limit, which only compose itself knows.
        await env('');
        await save('    mem_limit: !reset 64m\n');
        expect((await deploy()).status).toBe(200);
        await pollStack(admin, name, 'failed');
        const [job] = (await admin.get(`/api/stacks/${name}/jobs`)).json.jobs;
        expect(JSON.stringify(job)).toContain('memory limit');
        expect((await admin.get(`/api/stacks/${name}/status`)).json.containers ?? []).toEqual([]);

        await save('    mem_limit: 64m\n    environment: ["APP_SECRET", "DB=<${DATABASE_URL}>", "OK=${OK:-fine}"]\n');
        expect((await deploy()).status).toBe(200);
        await pollStack(admin, name, 'success');
        const vars = execFileSync(dockerPath(), [
          'inspect',
          `${name}-app-1`,
          '--format',
          '{{json .Config.Env}}'
        ]).toString();
        expect(vars).toContain('DB=<>');
        expect(vars).toContain('OK=fine');
        expect(vars).not.toMatch(/APP_SECRET=\w/);
      } finally {
        await admin.del(`/api/stacks/${name}?data=true`);
      }
    }
  );

  it('deletes containers and stacks started outside the app, keeping their data', { timeout: 120000 }, async () => {
    if (!netOk) return;
    const name = `dwui-it-ext-${process.pid}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwui-it-ext-'));
    const file = path.join(dir, 'compose.yml');
    const service = `    image: ${ALPINE}\n    command: ['sleep', '3600']\n    init: true\n`;
    fs.writeFileSync(
      file,
      `services:\n  a:\n${service}    volumes: ['store:/data']\n  b:\n${service}volumes:\n  store:\n`
    );
    const compose = (...args: string[]) =>
      execFileSync(dockerPath(), ['compose', '-p', name, '-f', file, ...args], { stdio: 'ignore' });
    const url = `/api/external-stacks/${name}`;
    try {
      compose('up', '-d');
      const [a] = (await admin.get(url)).json.containers.filter((c: any) => c.name.includes('-a-'));
      await expectStatus(auditor, 'DELETE', `/api/containers/${a.id}`, 403);
      await expectStatus(admin, 'DELETE', `/api/containers/${a.id}`, 200);
      expect((await admin.get(url)).json.containers).toHaveLength(1);

      await expectStatus(auditor, 'DELETE', url, 403);
      await expectStatus(member, 'DELETE', url, 403);
      const r = await expectStatus(operator, 'DELETE', url, 200);
      expect(r.json.removed).toEqual({ containers: 1, failed: 0, networks: 1 });
      await expectStatus(admin, 'GET', url, 404);
      await expectStatus(admin, 'DELETE', url, 404);
      const volumes = execFileSync(dockerPath(), ['volume', 'ls', '-q', '--filter', `name=${name}_store`]).toString();
      expect(volumes.trim()).toBe(`${name}_store`);
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      compose('down', '-v');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('imports stacks started outside the app, from their compose file or generated', { timeout: 240000 }, async () => {
    if (!netOk) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwui-it-import-'));
    const compose = (name: string, ...args: string[]) =>
      execFileSync(dockerPath(), ['compose', '-p', name, '-f', path.join(dir, 'compose.yml'), ...args], {
        cwd: dir,
        stdio: 'ignore'
      });
    const yaml = `services:\n  web:\n    image: ${NGINX}\n    ports:\n      - "18097:80"\n    environment:\n      GREETING: \${GREETING}\n    volumes:\n      - html:/usr/share/nginx/html\n    mem_limit: 128m\n    cpus: 0.25\nvolumes:\n  html:\n`;
    fs.writeFileSync(path.join(dir, 'compose.yml'), yaml);
    fs.writeFileSync(path.join(dir, '.env'), "GREETING='hello world'\n");
    const containerId = (name: string) =>
      execFileSync(dockerPath(), ['ps', '-q', '--no-trunc', '--filter', `label=com.docker.compose.project=${name}`])
        .toString()
        .trim();
    const envOf = (name: string) =>
      execFileSync(dockerPath(), ['inspect', containerId(name), '--format', '{{json .Config.Env}}']).toString();
    try {
      // 1. The compose file is readable: it is used as is, with its .env.
      compose('ext-file', 'up', '-d');
      await expectStatus(operator, 'GET', '/api/external-stacks/ext-file/import', 403);
      const p1 = (await expectStatus(admin, 'GET', '/api/external-stacks/ext-file/import', 200)).json;
      expect(p1).toMatchObject({ source: 'file', composeYaml: yaml, env: "GREETING='hello world'\n", blockers: [] });
      const before = containerId('ext-file');
      // A stack folder the app cannot write to: a clear error, and nothing is half-imported.
      if (process.getuid?.() !== 0) {
        const stacksDir = path.join(server.dataDir, 'stacks');
        fs.mkdirSync(stacksDir, { recursive: true });
        fs.chmodSync(stacksDir, 0o500);
        try {
          const failed = await expectStatus(admin, 'POST', '/api/external-stacks/ext-file/import', 500, {
            composeYaml: p1.composeYaml,
            env: p1.env
          });
          expect(failed.json.error.code).toBe('STACKS_DIR_NOT_WRITABLE');
          expect(failed.json.error.message).toContain(stacksDir);
        } finally {
          fs.chmodSync(stacksDir, 0o700);
        }
        await expectStatus(admin, 'GET', '/api/stacks/ext-file', 404);
        expect((await admin.get('/api/external-stacks')).json.stacks.map((s: any) => s.name)).toContain('ext-file');
      }
      await expectStatus(admin, 'POST', '/api/external-stacks/ext-file/import', 200, {
        composeYaml: p1.composeYaml,
        env: p1.env
      });
      expect((await admin.get('/api/stacks/ext-file')).json.manifest).toBe(yaml);
      expect((await admin.get('/api/external-stacks')).json.stacks.map((s: any) => s.name)).not.toContain('ext-file');
      expect(containerId('ext-file')).toBe(before); // imported without a deploy: the container is untouched
      await expectStatus(admin, 'GET', '/api/external-stacks/ext-file/import', 404);
      await expectStatus(admin, 'DELETE', '/api/stacks/ext-file?data=true', 200);

      // 1b. The same through MCP: preview without .env values, then import with an admin's operate token.
      compose('ext-mcp', 'up', '-d');
      const mcpToken = (await admin.post('/api/mcp-tokens', { name: 'import-agent', access: 'operate' })).json.token;
      const mcp = new ApiClient(server.url);
      const mcpCall = async (name: string, args: unknown) =>
        (
          await mcp.post(
            '/mcp',
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
            { authorization: `Bearer ${mcpToken}` }
          )
        ).json.result;
      const pm = await mcpCall('preview_import', { name: 'ext-mcp' });
      expect(pm.structuredContent).toMatchObject({
        source: 'file',
        importable: true,
        env_variable_names: ['GREETING']
      });
      expect(JSON.stringify(pm)).not.toContain('hello world');
      const beforeMcp = containerId('ext-mcp');
      const im = await mcpCall('import_stack', { name: 'ext-mcp' });
      expect(im.isError).toBeFalsy();
      const imported = (await admin.get('/api/stacks/ext-mcp')).json;
      expect(imported.manifest).toBe(yaml);
      expect(imported.env).toBe("GREETING='hello world'\n");
      expect(containerId('ext-mcp')).toBe(beforeMcp);
      expect((await mcpCall('import_stack', { name: 'ext-mcp' })).isError).toBe(true);
      await expectStatus(admin, 'DELETE', '/api/stacks/ext-mcp?data=true', 200);

      // 2. The compose file is gone: one is generated from the containers, values go into .env.
      compose('ext-gen', 'up', '-d');
      execFileSync(dockerPath(), [
        'exec',
        containerId('ext-gen'),
        'sh',
        '-c',
        'echo kept > /usr/share/nginx/html/marker'
      ]);
      fs.rmSync(path.join(dir, 'compose.yml'));
      const p2 = (await expectStatus(admin, 'GET', '/api/external-stacks/ext-gen/import', 200)).json;
      expect(p2.source).toBe('generated');
      expect(p2.composeYaml).toContain(`image: ${NGINX}`);
      expect(p2.composeYaml).toContain('18097:80');
      expect(p2.composeYaml).toContain('html:/usr/share/nginx/html');
      expect(p2.composeYaml).toContain('GREETING: ${GREETING}');
      expect(p2.composeYaml).toContain('mem_limit: 128m');
      expect(p2.env).toContain("GREETING='hello world'");
      const envBefore = envOf('ext-gen');
      const r = await expectStatus(admin, 'POST', '/api/external-stacks/ext-gen/import', 200, {
        composeYaml: p2.composeYaml,
        env: p2.env,
        deploy: true
      });
      expect(r.json.jobId).toBeGreaterThan(0);
      await pollStack(admin, 'ext-gen', 'success');
      // compose took over the same volume (data kept) and the same environment
      const marker = execFileSync(dockerPath(), ['exec', containerId('ext-gen'), 'cat', '/usr/share/nginx/html/marker'])
        .toString()
        .trim();
      expect(marker).toBe('kept');
      expect(envOf('ext-gen')).toBe(envBefore);
      await expectStatus(admin, 'DELETE', '/api/stacks/ext-gen?data=true', 200);
    } finally {
      for (const name of ['ext-file', 'ext-mcp', 'ext-gen']) {
        await admin.del(`/api/stacks/${name}?data=true`).catch(() => {});
        try {
          fs.writeFileSync(path.join(dir, 'compose.yml'), yaml);
          compose(name, 'down', '-v');
        } catch {
          // already gone
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans up stacks', { timeout: 60000 }, async () => {
    await waitForCondition(
      async () => {
        const s = await admin.get('/api/stacks/alpha/status');
        return s.json.deploying === false;
      },
      30000,
      500
    ).catch(() => {});
    await admin.post('/api/stacks/alpha/deploy', { action: 'down' }).catch(() => {});
    await waitForCondition(
      async () => {
        const s = await admin.get('/api/stacks/alpha/status');
        return s.json.deploying === false;
      },
      30000,
      500
    ).catch(() => {});
    for (const name of ['alpha', 'beta', 'gamma']) {
      await admin.del(`/api/stacks/${name}`).catch(() => {});
    }
    const res = await admin.get('/api/stacks');
    expect(res.json.stacks).toEqual([]);
  });

  void header;

  describe('backups and rollback', () => {
    const STACK = `dwui-bak-${process.pid}`;
    const VOLUME = `${STACK}_data`;
    const REF = `dwui-it/app-${process.pid}:latest`;
    const base = `/api/stacks/${STACK}`;
    const docker = (...args: string[]) =>
      execFileSync(dockerPath(), args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const read = () => docker('run', '--rm', '-v', `${VOLUME}:/d`, ALPINE, 'sh', '-c', 'cat /d/*');
    const write = (file: string, text: string) =>
      docker('run', '--rm', '-v', `${VOLUME}:/d`, ALPINE, 'sh', '-c', `echo ${text} > /d/${file}`);
    const running = () => docker('inspect', '-f', '{{.Image}}', `${STACK}-app-1`);
    const imageId = (ref: string) => docker('inspect', '-f', '{{.Id}}', ref);
    const overview = async () => (await admin.get(`${base}/backups`)).json;
    const yaml = (extra = '') =>
      `services:\n  app:\n    image: ${REF}\n    init: true\n    command: sleep 600\n    mem_limit: 64m\n    cpus: 0.2\n` +
      `    volumes: ["data:/d"]\n${extra}volumes: { data: }\n`;

    /** Waits for the running job and returns the newest one. */
    async function finished() {
      await waitForCondition(async () => !(await admin.get(`${base}/status`)).json.deploying, 90000, 300);
      return (await admin.get(`${base}/jobs`)).json.jobs[0];
    }
    async function ok(method: string, path: string, body?: any) {
      await expectStatus(admin, method, path, 200, body);
      const job = await finished();
      expect(job.status, job.output).toBe('success');
      return job;
    }

    beforeAll(async () => {
      if (!netOk) return;
      docker('tag', ALPINE, REF);
      await expectStatus(admin, 'POST', '/api/stacks', 200, { name: STACK });
      await expectStatus(admin, 'PUT', `${base}/manifest`, 200, { yaml: yaml() });
      await ok('POST', `${base}/deploy`, { action: 'up', pull: 'missing' });
    }, 90000);

    afterAll(async () => {
      if (!netOk) return;
      await finished().catch(() => {});
      await admin.del(`${base}?data=true&backups=true`);
      for (const ref of [REF]) {
        try {
          docker('rmi', ref);
        } catch {
          // gone already
        }
      }
    }, 60000);

    it('backs up while the stack runs, and restores exactly that', { timeout: 120000 }, async () => {
      if (!netOk) return;
      write('a', 'one');
      // As a program that does not run as root needs it.
      const top = (cmd: string) => docker('run', '--rm', '-v', `${VOLUME}:/d`, ALPINE, 'sh', '-c', cmd);
      top('chown 472:473 /d && chmod 750 /d');
      const job = await ok('POST', `${base}/backups`);
      expect(job.action).toBe('backup');
      expect(job.output).toContain(`Volume ${VOLUME} Backed up`);
      expect(docker('inspect', '-f', '{{.State.Status}}', `${STACK}-app-1`)).toBe('running');
      const [backup] = (await overview()).backups;
      expect(backup).toMatchObject({ kind: 'manual', status: 'success' });
      expect(backup.volumes[0].bytes).toBeGreaterThan(0);

      write('a', 'changed');
      write('b', 'added-later');
      await ok('POST', `${base}/backups/${backup.id}/restore`);
      expect(read()).toBe('one');
      expect(top('stat -c "%a %u:%g" /d')).toBe('750 472:473');
      expect(docker('inspect', '-f', '{{.State.Status}}', `${STACK}-app-1`)).toBe('running');
      // The volume still belongs to the stack, and what was replaced can be had back.
      expect(docker('volume', 'inspect', '-f', '{{index .Labels "com.docker.compose.project"}}', VOLUME)).toBe(STACK);
      const safety = (await overview()).backups[0];
      expect(safety.kind).toBe('restore');
      await ok('POST', `${base}/backups/${safety.id}/restore`);
      expect(read().split('\n').sort()).toEqual(['added-later', 'changed']);
    });

    it('offers archives to those who manage the stack only', { timeout: 60000 }, async () => {
      if (!netOk) return;
      const { backups } = await overview();
      const path = `${base}/backups/${backups[0].id}/files/${VOLUME}`;
      const r = await fetch(server.url + path, { headers: { cookie: admin.cookieHeader() } });
      expect(r.status).toBe(200);
      const body = Buffer.from(await r.arrayBuffer());
      expect(body.length).toBe(backups[0].volumes[0].bytes);
      expect(body.subarray(0, 2).toString('hex')).toBe('1f8b');
      await expectStatus(admin, 'GET', `${base}/backups/${backups[0].id}/files/..%2F..%2Fetc`, 404);
      await expectStatus(auditor, 'GET', path, 403);
      await expectStatus(auditor, 'POST', `${base}/backups`, 403);
      await expectStatus(auditor, 'POST', `${base}/backups/${backups[0].id}/restore`, 403);
      await expectStatus(member, 'GET', `${base}/backups`, 403);
    });

    it('rolls an update back, with the data from before it', { timeout: 180000 }, async () => {
      if (!netOk) return;
      const old = imageId(ALPINE);
      write('a', 'before-update');
      await ok('POST', `${base}/backups`);
      // "Update": the tag moves on to another image, and the compose file changes with it.
      docker('tag', NGINX, REF);
      await expectStatus(admin, 'PUT', `${base}/manifest`, 200, { yaml: yaml('    environment: { NEW: "1" }\n') });
      await ok('POST', `${base}/deploy`, { action: 'up', pull: 'missing' });
      expect(running()).toBe(imageId(NGINX));
      write('a', 'migrated');

      const { versions } = await overview();
      expect(versions).toHaveLength(2);
      expect(versions[1]).toMatchObject({ current: false, configChanged: true });
      expect(versions[1].images[0].imageId).toBe(old);
      expect(versions[1].backup).not.toBeNull();
      expect(docker('images', '--format', '{{.Repository}}:{{.Tag}}')).toMatch(
        new RegExp(`dwui-rollback/stack-\\d+:${versions[1].id}-app`)
      );

      const job = await ok('POST', `${base}/rollback`, { versionId: versions[1].id, restoreData: true });
      expect(job.action).toBe('rollback');
      expect(running()).toBe(old);
      expect(read()).toContain('before-update');
      expect((await admin.get(base)).json.manifest).not.toContain('NEW');

      // And forward again, this time only the version.
      write('a', 'kept');
      const after = (await overview()).versions;
      expect(after).toHaveLength(2);
      expect(after[0].id).toBe(versions[1].id);
      await ok('POST', `${base}/rollback`, { versionId: after[1].id });
      expect(running()).toBe(imageId(NGINX));
      expect(read()).toContain('kept');
      expect((await admin.get(base)).json.manifest).toContain('NEW');
    });

    it('backs up before every pull & redeploy, and does not update without', { timeout: 120000 }, async () => {
      if (!netOk) return;
      await expectStatus(admin, 'PUT', `${base}/manifest`, 200, { yaml: yaml().replace(REF, ALPINE) });
      await ok('POST', `${base}/deploy`, { action: 'up', pull: 'always' });
      const { backups, config } = await overview();
      expect(backups[0]).toMatchObject({ kind: 'update', status: 'success' });

      // A file where the folder of its backups should be: nothing can be written (not even by root).
      const folder = path.join(server.dataDir, 'backups', '1', STACK);
      fs.renameSync(folder, `${folder}.aside`);
      fs.writeFileSync(folder, '');
      try {
        const before = docker('inspect', '-f', '{{.Id}}', `${STACK}-app-1`);
        await expectStatus(admin, 'PUT', `${base}/manifest`, 200, {
          yaml: yaml('    environment: { X: "2" }\n').replace(REF, ALPINE)
        });
        await expectStatus(admin, 'POST', `${base}/deploy`, 200, { action: 'up', pull: 'always' });
        const job = await finished();
        expect(job.status).toBe('failed');
        expect(job.output).toContain('Not updated, because the backup before it failed');
        expect(docker('inspect', '-f', '{{.Id}}', `${STACK}-app-1`)).toBe(before);

        const off = { ...config.settings, beforeUpdate: false };
        await expectStatus(admin, 'PUT', `${base}/backups/settings`, 200, off);
        await ok('POST', `${base}/deploy`, { action: 'up', pull: 'always' });
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
        fs.renameSync(`${folder}.aside`, folder);
      }
    });

    it(
      'updates a stack whose services wait for a healthy one, right after its backup',
      { timeout: 240000 },
      async () => {
        if (!netOk || !dockerPull('registry:2')) return;
        const name = `dwui-upd-${process.pid}`;
        const api = `/api/stacks/${name}`;
        const registry = `${name}-registry`;
        const image = `localhost:${await freePort()}/app:latest`;
        const onlyHere = `dwui-it/only-here-${process.pid}:latest`;
        const deploy = async () => {
          await expectStatus(admin, 'POST', `${api}/deploy`, 200, { action: 'up', pull: 'always' });
          await waitForCondition(async () => !(await admin.get(`${api}/status`)).json.deploying, 90000, 300);
          return (await admin.get(`${api}/jobs`)).json.jobs[0];
        };
        // Asked in the container: an image from a registry can have another id than the one it was pushed from.
        const runsNginx = (service: string) =>
          docker('exec', `${name}-${service}-1`, 'sh', '-c', 'command -v nginx || echo no') !== 'no';
        const push = (from: string) => {
          docker('tag', from, image);
          docker('push', '-q', image);
        };
        docker('run', '-d', '--name', registry, '-p', `127.0.0.1:${image.split(/[:/]/)[1]}:5000`, 'registry:2');
        try {
          await waitForCondition(async () => {
            try {
              push(ALPINE);
              return true;
            } catch {
              return false;
            }
          }, 30000);
          docker('tag', ALPINE, onlyHere);
          await expectStatus(admin, 'POST', '/api/stacks', 200, { name });
          // Without it a compose file with `build` is refused; building stays off.
          await expectStatus(admin, 'PUT', `${api}/flags`, 200, { trusted: true });
          await expectStatus(admin, 'PUT', `${api}/manifest`, 200, {
            yaml:
              `services:\n` +
              `  app:\n    image: ${image}\n    build: .\n    init: true\n    command: sleep 600\n` +
              `    depends_on: { database: { condition: service_healthy } }\n` +
              `  local:\n    image: ${onlyHere}\n    build: .\n    init: true\n    command: sleep 600\n` +
              `  database:\n    image: ${ALPINE}\n    init: true\n    command: sleep 600\n    volumes: ["data:/d"]\n` +
              `    healthcheck: { test: ["CMD", "true"], interval: 8s, start_period: 5s, start_interval: 1s }\n` +
              `volumes: { data: }\n`
          });
          await expectStatus(admin, 'POST', `${api}/deploy`, 200, { action: 'up', pull: 'missing' });
          await waitForCondition(async () => !(await admin.get(`${api}/status`)).json.deploying, 90000, 300);
          expect(runsNginx('app')).toBe(false);
          await new Promise((r) => setTimeout(r, 6000)); // past the start period, in which checks are more frequent

          // A new version in the registry; on this host the tag is still the old one.
          push(NGINX);
          docker('tag', ALPINE, image);
          const job = await deploy();
          expect(job.status, job.output).toBe('success');
          expect(job.output).toContain(`Volume ${name}_data Backed up`);
          expect(runsNginx('app')).toBe(true);
          // What no registry has is no reason to fail, but is said.
          expect(runsNginx('local')).toBe(false);
          expect(job.output).toContain('could not be downloaded');
        } finally {
          await admin.del(`${api}?data=true&backups=true`);
          dockerRm(registry);
          for (const ref of [image, onlyHere]) {
            try {
              docker('rmi', ref);
            } catch {
              // gone already
            }
          }
        }
      }
    );

    it('checks settings and cleans up old backups', { timeout: 120000 }, async () => {
      if (!netOk) return;
      const { settings, volumes } = (await overview()).config;
      expect(volumes).toEqual([{ kind: 'volume', name: VOLUME, excluded: false, reason: null }]);
      const put = (over: object, status: number) =>
        expectStatus(admin, 'PUT', `${base}/backups/settings`, status, { ...settings, ...over });
      await put({ cron: 'nonsense' }, 422);
      await put({ keep: 0 }, 422);
      await put({ cron: '30 3 * * *', timezone: 'Europe/Vienna', beforeUpdate: true, keepUpdates: 1 }, 200);
      const saved = await overview();
      expect(saved.config.settings.cron).toBe('30 3 * * *');
      for (let i = 0; i < 2; i++) await ok('POST', `${base}/deploy`, { action: 'up', pull: 'always' });
      const { backups, versions } = await overview();
      const needed = versions.slice(0, 2).map((v: any) => backups.find((b: any) => b.version_id === v.id)?.id);
      const updates = backups.filter((b: any) => b.kind === 'update' && b.status === 'success');
      // One is kept; any other only because a rollback could need it.
      expect(updates.slice(1).every((b: any) => needed.includes(b.id))).toBe(true);
      await expectStatus(admin, 'DELETE', `${base}/backups/${updates[0].id}`, 200);
      await put({ cron: null, exclude: [VOLUME] }, 200);
      expect((await ok('POST', `${base}/backups`)).output).toContain('nothing to back up');
      await put({ cron: null, exclude: [] }, 200);
    });

    it('backs up host folders of the stack, and restores exactly that', { timeout: 180000 }, async () => {
      if (!netOk) return;
      const dir = (await admin.get(base)).json.files_dir as string;
      const files = [path.join(dir, 'data', 'sub', 'a'), path.join(dir, 'app.conf')];
      fs.mkdirSync(path.dirname(files[0]), { recursive: true });
      for (const f of files) fs.writeFileSync(f, 'one');
      // Docker Desktop cannot set the owner of a link in a shared folder.
      fs.symlinkSync('sub/a', path.join(dir, 'data', 'link'));
      await expectStatus(admin, 'PUT', `${base}/flags`, 200, { trusted: true });
      await expectStatus(admin, 'PUT', `${base}/manifest`, 200, {
        yaml: yaml().replace(
          '["data:/d"]',
          '["data:/d", "./data:/e", "./app.conf:/app.conf", "/var/run/docker.sock:/s"]'
        )
      });
      await ok('POST', `${base}/deploy`, { action: 'up', pull: 'missing' });
      const { volumes } = (await overview()).config;
      const folder = volumes.find((v: any) => v.name === path.join(dir, 'data'));
      expect(folder).toEqual({
        kind: 'folder',
        name: path.join(dir, 'data'),
        own: true,
        excluded: false,
        reason: null
      });
      expect(volumes.find((v: any) => v.name.endsWith('docker.sock')).reason).not.toBeNull();

      await ok('POST', `${base}/backups`);
      const [backup] = (await overview()).backups;
      expect(backup.volumes.map((v: any) => v.kind).sort()).toEqual(['file', 'folder', 'volume']);
      for (const f of files) fs.writeFileSync(f, 'changed');
      fs.writeFileSync(path.join(dir, 'data', '.added'), 'later');
      await ok('POST', `${base}/backups/${backup.id}/restore`);
      for (const f of files) expect(fs.readFileSync(f, 'utf8')).toBe('one');
      expect(fs.readdirSync(path.join(dir, 'data'))).toEqual(['link', 'sub']);
      expect(fs.readlinkSync(path.join(dir, 'data', 'link'))).toBe('sub/a');
      expect(docker('exec', `${STACK}-app-1`, 'cat', '/app.conf')).toBe('one');
    });

    it('resumes containers that were paused when the app was cut off', { timeout: 60000 }, async () => {
      if (!netOk) return;
      const container = docker('inspect', '-f', '{{.Id}}', `${STACK}-app-1`);
      docker('pause', container);
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(
        `INSERT INTO stack_backups (stack_id, kind, folder, paused)
         SELECT id, 'scheduled', '1/${STACK}/cut-off', ARRAY[$1] FROM stacks WHERE name = $2`,
        [container, STACK]
      );
      await client.end();
      const second = await bootServer({ databaseUrl, port: await freePort(), dockerSocket: dockerSocket() });
      await waitForCondition(() => docker('inspect', '-f', '{{.State.Status}}', container) === 'running', 20000);
      process.kill(second.pid, 'SIGTERM');
      await waitForCondition(async () => (await overview()).backups[0].status === 'failed', 10000);
    });
  });
});
