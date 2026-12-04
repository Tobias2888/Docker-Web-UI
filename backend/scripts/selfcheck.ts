import { validateManifest, parseImageRef } from '../src/safecompose/policy';
import { verifyPassword, hashPassword, encryptSecret, decryptSecret, hmacSign, hmacVerify } from '../src/lib/crypto';

const ctx = {
  trusted: false,
  allowBuild: false,
  enabledRegistries: ['ghcr.io'],
  portRange: [1024, 65535],
  publicRegistries: [
    'docker.io',
    'index.docker.io',
    'registry-1.docker.io',
    'ghcr.io',
    'quay.io',
    'gcr.io',
    'registry.gitlab.com',
    'public.ecr.aws'
  ]
};

let failures = 0;
function check(name: string, cond: boolean) {
  if (!cond) {
    failures++;
    console.error('FAIL', name);
  } else {
    console.log('ok  ', name);
  }
}

function issues(yaml: string): string[] {
  return validateManifest(yaml, ctx).issues.map((i) => i.message);
}

check(
  'good manifest passes',
  issues(`
services:
  web:
    image: nginx:1.25
    mem_limit: 512m
    cpus: 0.5
    ports:
      - "8080:80"
`).length === 0
);

check(
  'privileged rejected',
  issues(`
services:
  web:
    image: nginx
    privileged: true
    mem_limit: 512m
    cpus: 0.5
`).some((m) => m.includes('privileged'))
);

check(
  'host bind mount rejected',
  issues(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    volumes:
      - /etc:/etc
`).some((m) => m.includes('bind mount'))
);

check(
  'docker.sock bind rejected',
  issues(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`).some((m) => m.includes('bind mount'))
);

check(
  'host network rejected',
  issues(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    network_mode: host
`).some((m) => m.includes('host network'))
);

check(
  'low port rejected',
  issues(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    ports:
      - "80:80"
`).some((m) => m.includes('within'))
);

check(
  'missing resource limits rejected',
  issues(`
services:
  web:
    image: nginx
`).some((m) => m.includes('memory limit'))
);

check(
  'build rejected when not allowed',
  issues(`
services:
  web:
    build: ./web
    mem_limit: 512m
    cpus: 0.5
`).some((m) => m.includes('build'))
);

check(
  'allowed custom registry passes',
  issues(`
services:
  app:
    image: ghcr.io/me/my-app:1.0
    mem_limit: 512m
    cpus: 0.5
`).length === 0
);

check(
  'unknown registry rejected',
  issues(`
services:
  app:
    image: evil-registry.example.com/me/app
    mem_limit: 512m
    cpus: 0.5
`).some((m) => m.includes('not from an allowed registry'))
);

check(
  'env secret redaction',
  (() => {
    const secret = 'S3CR3T';
    const pw = hashPassword(secret);
    if (!verifyPassword(secret, pw)) return false;
    const enc = encryptSecret(secret, 'k');
    if (decryptSecret(enc, 'k') !== secret) return false;
    return true;
  })()
);

check('hmac roundtrip', hmacVerify('s', 'payload', hmacSign('s', 'payload')));

const ref = parseImageRef('ghcr.io/me/app:1.2');
check('image ref parse', ref.registry === 'ghcr.io' && ref.repository === 'me/app' && ref.tag === '1.2');

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
