import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import { ApiClient, openWs } from '../helpers/client';
import {
  provisionPostgres,
  bootServer,
  freePort,
  dockerSocket,
  daemonOk,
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

async function pollStack(client: Client, name: string, want: string, timeoutMs = 120000): Promise<any> {
  let last: any = null;
  await waitForCondition(
    async () => {
      const r = await client.get(`/api/stacks/${name}/status`);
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
      await expectStatus(c, 'POST', '/api/auth/login', 401, { email: 'dis@example.com', password: PASSWORD });
      await expectStatus(admin, 'PUT', `/api/admin/users/${disId}`, 200, { isActive: true });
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
      expect(r.json.level).toBe('manage');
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

    it('persists an auto-redeploy cron and tolerates invalid ones', async () => {
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { autoRedeployCron: '0 3 * * *' });
      const r = await admin.get('/api/stacks/alpha');
      expect(r.json.auto_redeploy_cron).toBe('0 3 * * *');
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { autoRedeployCron: 'not-a-cron' });
      await expectStatus(admin, 'PUT', '/api/stacks/alpha/flags', 200, { autoRedeployCron: null });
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
      expect(r.json.level).toBe('view');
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
    });
  });

  describe('containers / images / volumes / networks', () => {
    it('lists docker resources for read roles', async () => {
      await expectStatus(operator, 'GET', '/api/containers', 200);
      await expectStatus(operator, 'GET', '/api/status', 200);
      await expectStatus(operator, 'GET', '/api/images', 200);
      await expectStatus(operator, 'GET', '/api/volumes', 200);
      await expectStatus(operator, 'GET', '/api/networks', 200);
      await expectStatus(member, 'GET', '/api/containers', 403);
      await expectStatus(member, 'GET', '/api/status', 403);
      await expectStatus(member, 'GET', '/api/images', 403);
    });

    it('creates, starts, pauses, restarts, stops and removes a container', { timeout: 90000 }, async () => {
      if (!netOk) return;
      const name = `dwui-ui-lifecycle-${process.pid}`;
      const created = await operator.post('/api/containers', {
        name,
        image: ALPINE,
        cmd: ['sleep', '300'],
        restart: 'no'
      });
      expect(created.status).toBe(200);
      const containerId = created.json.id;
      await expectStatus(operator, 'GET', `/api/containers/${containerId}`, 200);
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

    it('tags and inspects images, prunes unused', async () => {
      const images = await operator.get('/api/images');
      expect(images.status).toBe(200);
      const first = images.json[0];
      expect(first).toBeDefined();
      await expectStatus(operator, 'GET', `/api/images/${first.Id}`, 200);
      await expectStatus(operator, 'POST', `/api/images/${first.Id}/tag`, 200, { repo: 'uitest/tagged', tag: 'v1' });
      const pruned = await operator.post('/api/images/prune');
      expect(pruned.status).toBe(200);
      await expectStatus(operator, 'DELETE', '/api/images/nothere', 404);
    });

    it('manages volumes', async () => {
      await expectStatus(operator, 'POST', '/api/volumes', 200, { name: 'uitest-vol' });
      await expectStatus(operator, 'GET', '/api/volumes/uitest-vol', 200);
      const list = await operator.get('/api/volumes');
      expect(list.json.some((v: any) => v.Name === 'uitest-vol')).toBe(true);
      await expectStatus(operator, 'DELETE', '/api/volumes/uitest-vol', 200);
      await expectStatus(operator, 'GET', '/api/volumes/uitest-vol', 404);
    });

    it('manages networks', async () => {
      const netName = 'uitest-net-' + Date.now();
      const created = await operator.post('/api/networks', { name: netName, driver: 'bridge' });
      expect(created.status).toBe(200);
      const id = created.json.id;
      await expectStatus(operator, 'GET', `/api/networks/${id}`, 200);
      const list = await operator.get('/api/networks');
      expect(list.json.some((n: any) => n.Name === netName)).toBe(true);
      await expectStatus(operator, 'DELETE', `/api/networks/${id}`, 200);
      await expectStatus(operator, 'GET', `/api/networks/${id}`, 404);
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
      const msg = await ws.waitFor((m) => m?.t === 'o' || m?.t === 'c', 12000);
      expect(['o', 'c']).toContain(msg.t);
      ws.close();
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
        config: { repo: 'acme/app', token: 'dh-token-123' }
      });
      expect(dh.status).toBe(200);
      dockerHubHookId = dh.json.id;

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
        push_data: { tag: '1.2.0', token: 'dh-token-123' }
      });
      expect(res.status).toBe(200);
      expect(res.json.handled).toBe(1);
      res = await admin.post('/api/v1/webhooks/dockerhub', {
        repository: { repo_name: 'other/app' },
        push_data: { tag: 'x', token: 'dh-token-123' }
      });
      expect(res.status).toBe(200);
      expect(res.json.handled).toBe(0);
      res = await admin.post('/api/v1/webhooks/dockerhub?token=dh-token-123', {
        repository: { repo_name: 'acme/app' },
        push_data: { tag: '1.2.1' }
      });
      expect(res.json.handled).toBe(1);
    });

    it('generic hooks deploy with a per-hook token', async () => {
      const bad = await admin.post('/api/v1/webhooks/deploy/alpha', undefined, { 'x-stack-token': 'wrong' });
      expect(bad.status).toBe(401);
      const good = await admin.post('/api/v1/webhooks/deploy/alpha', undefined, {
        'x-stack-token': 'gen-secret-0123456789'
      });
      expect(good.status).toBe(200);
      expect(good.json.ok).toBe(true);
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
    const received: Array<{ body: any; headers: http.IncomingHttpHeaders }> = [];

    it('delivers outbound notifications with an HMAC-signed generic channel', { timeout: 60000 }, async () => {
      const port = await freePort();
      listener = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          received.push({ body: JSON.parse(Buffer.concat(chunks).toString()), headers: req.headers });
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
      const expected = crypto
        .createHmac('sha256', 'out-secret-0123456789')
        .update(JSON.stringify({ event: 'test', text: 'Test message from Docker Web UI', data: {} }))
        .digest('hex');
      expect(sent.headers['x-webhook-signature']).toBe(expected);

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
      const r = await admin.post('/api/admin/mcp-tokens', { name: 'claude-read', access: 'read' });
      expect(r.status).toBe(200);
      readToken = r.json.token;
      operateToken = (await admin.post('/api/admin/mcp-tokens', { name: 'claude-ops', access: 'operate' })).json.token;
      expect(operateToken.length).toBeGreaterThan(20);
      const list = await admin.get('/api/admin/tokens');
      expect(JSON.stringify(list.json)).not.toContain('token_hash');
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
});
