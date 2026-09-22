import { provisionPostgres, bootServer, freePort, dockerSocket, dockerPull, runCleanup, onCleanup } from '/home/tobias/Dokumente/Dev/docker-web-ui/backend/tests/helpers/env';
import { ApiClient } from '/home/tobias/Dokumente/Dev/docker-web-ui/backend/tests/helpers/client';

const NGINX = 'nginx:1.25-alpine';
const UNSAFE = `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 512m\n    cpus: 0.5\n    privileged: true\n`;
const SAFE = `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 512m\n    cpus: 0.5\n    ports: ["18000:80"]\n`;

async function main() {
  await Promise.all([runCommand('docker', 'pull', 'alpine:3.19'), runCommand('docker', 'pull', NGINX)]);
  const db = await provisionPostgres();
  const port = await freePort();
  const server = await bootServer({ databaseUrl: db.url, port, dockerSocket: dockerSocket() });
  const c = new ApiClient(server.url);
  console.log('boot', server.url);
  await c.post('/api/auth/setup', { email: 'a@example.com', name: 'Admin', password: 'S3cure-Passw0rd!' });
  await c.post('/api/stacks', { name: 'alpha' });

  console.log('--- untrusted unsafe ---');
  let r = await c.post('/api/stacks/alpha/manifest', { yaml: UNSAFE }, {});
  if (!r) { r = await (c as any).req('PUT', '/api/stacks/alpha/manifest', { yaml: UNSAFE }); }
  console.log('status', r.status, 'body', JSON.stringify(r.json));

  console.log('--- set trusted flag ---');
  const f = await (c as any).req('PUT', '/api/stacks/alpha/flags', { trusted: true });
  console.log('flags', f.status, JSON.stringify(f.json));

  console.log('--- trusted unsafe ---');
  const t = await (c as any).req('PUT', '/api/stacks/alpha/manifest', { yaml: UNSAFE });
  console.log('status', t.status, 'body', JSON.stringify(t.json));

  // grants
  console.log('--- grants ---');
  let members: any;
  try { members = await c.get('/api/admin/users'); } catch {}
  const g = await (c as any).req('POST', '/api/stacks/alpha/grants', { userId: 2, level: 'view' });
  console.log('grant', g.status, JSON.stringify(g.json));
  await runCleanup();
  process.exit(0);
}
main().catch((e) => { console.error('TFAIL', e); process.exit(1); });
