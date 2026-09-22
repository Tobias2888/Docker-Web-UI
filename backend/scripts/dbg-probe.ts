import { ApiClient } from '/home/tobias/Dokumente/Dev/docker-web-ui/backend/tests/helpers/client';
import {
  provisionPostgres,
  bootServer,
  freePort,
  dockerSocket,
  dockerPull,
  runCleanup
} from '/home/tobias/Dokumente/Dev/docker-web-ui/backend/tests/helpers/env';

const NGINX = 'nginx:1.25-alpine';
const UNSAFE = `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 512m\n    cpus: 0.5\n    privileged: true\n`;

interface Shape { status: number; top: any; nested: any }

async function probe(c: ApiClient, method: string, path: string, body?: any, headers?: any): Promise<Shape> {
  const r = await (c as any).req(method, path, body, headers);
  let j: any = null;
  try {
    j = JSON.parse(r.text);
  } catch {}
  return { status: r.status, top: j?.code, nested: j?.error?.code };
}

async function main() {
  dockerPull('alpine:3.19');
  dockerPull(NGINX);
  const db = await provisionPostgres();
  const port = await freePort();
  const server = await bootServer({ databaseUrl: db.url, port, dockerSocket: dockerSocket() });
  const c = new ApiClient(server.url);
  await c.post('/api/auth/setup', { email: 'a@example.com', name: 'Admin', password: 'S3cure-Passw0rd!' });

  const dup = await probe(c, 'POST', '/api/stacks', { name: 'alpha' });
  const dup2 = await probe(c, 'POST', '/api/stacks', { name: 'alpha' });
  console.log('dup-create', dup.status, 'topCode', dup.top, 'nestedCode', dup.nested.Save);
  console.log('dup-create2', dup2.status, 'topCode', dup2.top, 'nestedCode', dup2.nested.Save);
  console.log(await (c as any).req('PUT', '/api/stacks/alpha/manifest', { yaml: UNSAFE }).then((r: any) => ({ status: r.status, text: r.text.slice(0, 300) }))).version;
  // reset to safe for later steps
  await (c as any).req('PUT', '/api/stacks/alpha/manifest', {
    yaml: `services:\n  web:\n    image: ${NGINX}\n    mem_limit: 512m\n    cpus: 0.5\n    ports: ["18080:80"]\n`
  });
  const dh = await (c as any).req('POST', '/api/webhooks/inbound', {
    kind: 'dockerhub',
    name: 'dh',
    stackName: 'alpha',
    secret: 'dh-secret-0123456789',
    config: { repo: 'acme/app', token: 'dh-token-123' }
  });
  console.log('dockerhub-create', dh.status, dh.text.slice(0, 300));

  await runCleanup();
  process.exit(0);
}

main().catch((e) => {
  console.error('DBG-FAIL', e);
  process.exit(1);
});