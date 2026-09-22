import { ApiClient } from '/home/tobias/Dokumente/Dev/docker-web-ui/backend/tests/helpers/client';
import {
  provisionPostgres,
  bootServer,
  freePort,
  dockerSocket,
  dockerPull,
  runCleanup,
  dockerRm
} from '/home/tobias/Dokumente/Dev/docker-web-ui/backend/tests/helpers/env';

const NGINX = 'nginx:1.25-alpine';

async function main() {
  dockerRm('dbg-dh-app');
  dockerPull('alpine:3.19');
  dockerPull(NGINX);
  const db = await provisionPostgres();
  const port = await freePort();
  const server = await bootServer({ databaseUrl: db.url, port, dockerSocket: dockerSocket() });
  const c = new ApiClient(server.url);
  await c.post('/api/auth/setup', { email: 'admin@example.com', name: 'Admin', password: 'S3cure-Passw0rd!' });

  console.log('--- create alpha ---');
  const a1 = await c.post('/api/stacks', { name: 'alpha' });
  console.log('status', a1.status, 'body', a1.text.slice(0, 120));

  console.log('--- unsafe manifest (should be 400 nested) ---');
  const unsafe = `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 512m\n    cpus: 0.5\n    privileged: true\n`;
  const r = await c.put('/api/stacks/alpha/manifest', { yaml: unsafe });
  console.log('status', r.status, 'body', r.text.slice(0, 900));

  console.log('--- dockerhub inbound create (should be 200) ---');
  const dh = await c.post('/api/webhooks/inbound', {
    kind: 'dockerhub',
    name: 'dh-alpha',
    stackName: 'alpha',
    secret: 'dh-secret-0123456789',
    config: { repo: 'acme/app', token: 'dh-token-123' }
  });
  console.log('status', dh.status, 'body', dh.text.slice(0, 900));

  await runCleanup();
  process.exit(0);
}

main().catch((e) => {
  console.error('DBG-FAIL', e);
  process.exit(1);
});