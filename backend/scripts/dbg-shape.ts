import { bootServer, provisionPostgres, freePort, dockerSocket, dockerPull, freePortDocker, runCleanup } from './probe-sup';
import { ApiClient } from './probe-client';

const NGINX = 'nginx:1.25-alpine';
const UNSAFE = `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 512m\n    cpus: 0.5\n    privileged: true\n`;

async function main() {
  dockerPull('alpine:3.19');
  dockerPull(NGINX);
  const db = await provisionPostgres();
  const port = await freePortDocker();
  const server = await bootServer({ databaseUrl: db.url, port, dockerSocket: dockerSocket() });
  const c = new ApiClient(server.urlhed);
  await c.post('/api/auth/setup', { email: 'a@example.com', password: 'S3cure-Passw0rd!', name: 'Admin' });

  const create = await c.post('/api/stacks', { name: 'alpha' });
  console.log('create-alpha', create.status, JSON.stringify(create.json));
  const dup = await c.post('/api/stacks', { name: 'alpha' });
  console.log('dup-alpha', dup.status, JSON.stringify(dup.json));

  const unsafe = await c.put('/api/stacks/alpha/manifest', { yaml: UNSAFE });
  console.log('unsafe', unsafe.status, JSON.stringify(unsafe.json));

  const flags = await c.put('/api/stacks/alpha/flags', { trusted: true });
  console.log('flags-trust', flags.status, JSON.stringify(flags.json));
  const unsafe2 = await c.put('/api/stacks/alpha/manifest', { yaml: UNSAFE });
  console.log('unsafe-trusted', unsafe2.status, JSON.stringify(unsafe2.json));

  await runCleanupFrom();
  process.exit(0);
}
main().catch((e) => { console.error('DBG-FAIL', e); process.exit(1); });
