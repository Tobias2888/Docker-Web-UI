import { describe, it, expect } from 'vitest';
import { validateManifest, parseImageRef, manifestIssuesToMessage } from '../../src/safecompose/policy';

function ctx(over: Partial<Parameters<typeof validateManifest>[1]> = {}) {
  return {
    trusted: false,
    allowBuild: false,
    enabledRegistries: [],
    portRange: [1024, 65535] as [number, number],
    publicRegistries: [
      'docker.io',
      'index.docker.io',
      'registry-1.docker.io',
      'ghcr.io',
      'quay.io',
      'gcr.io',
      'registry.gitlab.com',
      'public.ecr.aws'
    ],
    ...over
  };
}

function issues(yaml: string, over: Parameters<typeof validateManifest>[1] = ctx()) {
  return validateManifest(yaml, over).issues;
}

function messages(yaml: string, over: Partial<Parameters<typeof validateManifest>[1]> = {}) {
  return issues(yaml, ctx(over)).map((i) => i.message);
}

describe('safecompose policy', () => {
  it('accepts a well-formed manifest', () => {
    expect(
      messages(`
services:
  web:
    image: nginx:1.25
    mem_limit: 512m
    cpus: 0.5
    ports:
      - "8080:80"
    volumes:
      - webdata:/data
volumes:
  webdata:
`)
    ).toEqual([]);
  });

  it('rejects privileged, cap_add, security_opt, devices, device_requests, group_add root, custom runtime', () => {
    const m = messages(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    privileged: true
    cap_add: [NET_ADMIN]
    security_opt: [seccomp=unconfined]
    devices: [/dev/sda]
    device_requests:
      - capabilities: [gpu]
    group_add: ["0"]
    userns_mode: host
    runtime: nvidia
`);
    for (const needle of [
      'privileged',
      'cap_add',
      'security_opt',
      'host devices',
      'device requests',
      'group 0',
      'user namespace',
      "runtime 'nvidia'"
    ]) {
      expect(m.some((x) => x.includes(needle))).toBe(true);
    }
  });

  it('rejects host/container network, pid, ipc, uts host modes', () => {
    for (const [key, val] of [
      ['network_mode', 'host'],
      ['network_mode', 'container:foo'],
      ['pid', 'host'],
      ['ipc', 'host'],
      ['uts', 'host']
    ] as const) {
      const m = messages(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    ${key}: ${JSON.stringify(val)}
`);
      expect(m.length).toBeGreaterThan(0);
    }
  });

  it('rejects host bind mounts and docker.sock', () => {
    const m = messages(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    volumes:
      - /etc/passwd:/etc/passwd
      - ~/config:/config
      - ../outside:/x
      - /var/run/docker.sock:/var/run/docker.sock
`);
    for (const needle of ["'/etc/passwd'", 'bind mount', '..', 'docker.sock']) {
      expect(m.some((x) => x.includes(needle))).toBe(true);
    }
  });

  it('rejects out-of-project env_file, extends, secrets/configs file sources, build context', () => {
    const m = messages(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    env_file:
      - /etc/env
      - ../secrets.env
    extends:
      file: /etc/base.yml
secrets:
  dbpw:
    file: /etc/secret.txt
configs:
  conf:
    file: ../../conf.yml
`);
    expect(m.filter((x) => x.includes('env_file')).length).toBe(2);
    expect(m.some((x) => x.includes('extends'))).toBe(true);
    expect(m.some((x) => x.includes('secrets.dbpw'))).toBe(true);
    expect(m.some((x) => x.includes('configs.conf'))).toBe(true);
  });

  it('rejects build unless allowBuild', () => {
    const yaml = `
services:
  web:
    build: ./web
    mem_limit: 512m
    cpus: 0.5
`;
    expect(messages(yaml).some((x) => x.includes('build'))).toBe(true);
    expect(messages(yaml, { allowBuild: true })).toEqual([]);
  });

  it('rejects host ports outside range; permits in-range', () => {
    const low = messages(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    ports:
      - "80:80"
`);
    expect(low.some((x) => x.includes('within 1024-65535'))).toBe(true);
    const ok = messages(`
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
    ports:
      - "8080:80"
      - "8443-8450:443"
`);
    expect(ok.some((x) => x.includes('host ports'))).toBe(false);
  });

  it('requires memory and cpu limits unless trusted', () => {
    const m = messages(`
services:
  web:
    image: nginx
`);
    expect(m.some((x) => x.includes('memory limit'))).toBe(true);
    expect(m.some((x) => x.includes('CPU limit'))).toBe(true);
    expect(
      messages(
        `
services:
  web:
    image: nginx
`,
        { trusted: true }
      ).filter((x) => x.includes('limit'))
    ).toEqual([]);
  });

  it('regulates registries and image refs', () => {
    expect(
      messages(`
services:
  app:
    image: ghcr.io/acme/app:1.0
    mem_limit: 512m
    cpus: 0.5
`)
    ).toEqual([]);
    expect(
      messages(`
services:
  app:
    image: evil.example.net/app
    mem_limit: 512m
    cpus: 0.5
`).some((x) => x.includes('not from an allowed registry'))
    ).toBe(true);
    expect(
      messages(
        `
services:
  app:
    image: custom.example.net/me/app
    mem_limit: 512m
    cpus: 0.5
`,
        { enabledRegistries: ['custom.example.net'] }
      )
    ).toEqual([]);
    expect(
      messages(`
services:
  app:
    image: docker-pullable://nginx
    mem_limit: 512m
    cpus: 0.5
`).some((x) => x.includes('invalid image'))
    ).toBe(true);
  });

  it('requires a top-level services mapping and a defined image', () => {
    expect(messages('foo: 1').some((x) => x.includes('at least one service'))).toBe(true);
    expect(
      messages(`
services:
  web:
    mem_limit: 512m
    cpus: 0.5
`).some((x) => x.includes('must define an image'))
    ).toBe(true);
    expect(issues('!!invalid', ctx()).length).toBeGreaterThan(0);
    expect(issues('{},'.repeat(3), ctx()).length).toBeGreaterThan(0);
  });

  it('rejects huge files', () => {
    const big = 'services:\n  app:\n    image: nginx\n'.padEnd(600 * 1024, 'x');
    expect(messages(big)).toEqual(['compose file exceeds the 512 KiB limit']);
  });
});

describe('parseImageRef', () => {
  it('parses registry/repository/tag combos', () => {
    expect(parseImageRef('nginx')).toEqual({ registry: null, repository: 'nginx', tag: null });
    expect(parseImageRef('nginx:1.25')).toEqual({ registry: null, repository: 'nginx', tag: '1.25' });
    expect(parseImageRef('ghcr.io/me/app:1.2')).toEqual({ registry: 'ghcr.io', repository: 'me/app', tag: '1.2' });
    expect(parseImageRef('ghcr.io/me/app@sha256:abc')).toEqual({
      registry: 'ghcr.io',
      repository: 'me/app',
      tag: 'abc'
    });
    expect(parseImageRef('docker-pullable://host/img').registry).toBe('__prohibited__');
  });
});

it('manifestIssuesToMessage renders entries', () => {
  const msg = manifestIssuesToMessage([{ service: 'web', message: 'boom' }]);
  expect(msg).toContain('- boom');
});
