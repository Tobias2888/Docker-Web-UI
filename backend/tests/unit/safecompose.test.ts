import { composeEnv } from '../../src/compose/commands';
import { interpolateText, parseEnvFile } from '../../src/safecompose/interpolate';
import { describe, it, expect } from 'vitest';
import {
  validateManifest,
  parseImageRef,
  manifestIssuesToMessage,
  policyRequirements,
  POLICY_RULES
} from '../../src/safecompose/policy';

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
  it('names the registry that would have to be allowed', () => {
    const n8n = `
services:
  n8n:
    image: docker.n8n.io/n8nio/n8n:latest
    mem_limit: 512m
    cpus: 0.5
`;
    expect(messages(n8n)).toEqual([expect.stringContaining('an admin can allow docker.n8n.io under Registries')]);
    expect(messages(n8n, { enabledRegistries: ['docker.n8n.io'] })).toEqual([]);
    const images = policyRequirements(n8n, ctx()).requirements.find((r) => r.rule === 'images');
    expect(images?.problems).toEqual([
      {
        message: "image 'docker.n8n.io/n8nio/n8n:latest' is not from an allowed registry",
        services: ['n8n'],
        registry: 'docker.n8n.io'
      }
    ]);
    // Only that very host, not one that looks like it.
    expect(messages(n8n, { enabledRegistries: ['n8n.io'] })).toHaveLength(1);
    expect(
      messages(n8n.replace('docker.n8n.io', 'docker.n8n.io.evil.net'), { enabledRegistries: ['docker.n8n.io'] })
    ).toHaveLength(1);
  });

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

describe('policyRequirements', () => {
  const good = `
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
`;

  it('lists every rule as met for a file that passes', () => {
    const r = policyRequirements(good, ctx());
    expect(r.error).toBeNull();
    expect(r.requirements.map((q) => q.rule)).toEqual([...POLICY_RULES]);
    expect(r.requirements.every((q) => q.met)).toBe(true);
  });

  it('says what is missing and where, also for a trusted stack', () => {
    const yaml = `
services:
  web:
    image: nginx
    privileged: true
    ports: ["80:80"]
  db:
    image: postgres
    cpus: 1
`;
    for (const trusted of [false, true]) {
      const { requirements } = policyRequirements(yaml, ctx({ trusted }));
      const broken = Object.fromEntries(requirements.filter((q) => !q.met).map((q) => [q.rule, q.problems]));
      expect(Object.keys(broken)).toEqual(['privileges', 'ports', 'memory', 'cpu']);
      expect(broken.privileges).toEqual([{ message: 'privileged mode is not allowed', services: ['web'] }]);
      expect(broken.ports[0].message).toBe('published host ports must be within 1024-65535');
      expect(broken.memory).toEqual([{ message: expect.not.stringContaining('trusted'), services: ['web', 'db'] }]);
    }
  });

  it('agrees with the check a deploy makes', () => {
    for (const yaml of [good, good.replace('mem_limit: 512m', ''), good + '    build: .\n']) {
      const passes = policyRequirements(yaml, ctx()).requirements.every((q) => q.met);
      expect(passes).toBe(validateManifest(yaml, ctx()).issues.length === 0);
    }
  });

  it('says why a file cannot be checked', () => {
    expect(policyRequirements('services: {}', ctx())).toEqual({
      error: 'compose file must define at least one service',
      requirements: []
    });
  });
});

describe('ways around the policy', () => {
  const base = `
services:
  web:
    image: nginx
    mem_limit: 512m
    cpus: 0.5
`;
  const broken = (yaml: string, over: Partial<Parameters<typeof validateManifest>[1]> = {}) => [
    ...new Set(issues(yaml, ctx(over)).map((i) => i.rule))
  ];

  it('refuses them, each under the right requirement', () => {
    const cases: Array<[string, string]> = [
      ['    privileged: "true"\n', 'privileges'],
      ['    privileged: yes\n', 'privileges'],
      ['    privileged: "${P}"\n', 'privileges'],
      ['    cap_add: ["${C:-SYS_ADMIN}"]\n', 'privileges'],
      ['    device_cgroup_rules: ["a *:* rwm"]\n', 'privileges'],
      ['    gpus: all\n', 'privileges'],
      ['    cgroup_parent: /\n', 'privileges'],
      ['    post_start: [{ command: id, privileged: true }]\n', 'privileges'],
      ['    provider: { type: sh }\n', 'privileges'],
      ['    pid: container:other\n', 'namespaces'],
      ['    ipc: container:other\n', 'namespaces'],
      ['    cgroup: host\n', 'namespaces'],
      ['networks: { default: { external: true, name: host } }\n', 'namespaces'],
      ['    volumes: ["${HOME_DIR}:/h"]\n', 'mounts'],
      ['    volumes: ["${UNSET:-/etc}:/h"]\n', 'mounts'],
      ['    volumes: [{ type: volume, source: /etc, target: /h }]\n', 'mounts'],
      ['    volumes: [{ type: npipe, source: x, target: /h }]\n', 'mounts'],
      ['    volumes_from: ["container:other"]\n', 'mounts'],
      ['    use_api_socket: true\n', 'mounts'],
      ['volumes: { x: { driver_opts: { type: none, o: bind, device: / } } }\n', 'mounts'],
      ['volumes: { x: { driver_opts: { type: ext4, device: /dev/sda1 } } }\n', 'mounts'],
      ['volumes: { x: { driver_opts: { type: nfs, o: "rbind", device: / } } }\n', 'mounts'],
      ['volumes: { x: { driver: local-persist, driver_opts: { mountpoint: / } } }\n', 'mounts'],
      ['    label_file: /etc/labels\n', 'files'],
      ['include: ["../other/compose.yml"]\n', 'files'],
      ['include: ["oci://example.com/x"]\n', 'files'],
      ['    ports: ["0.0.0.0:80:80"]\n', 'ports'],
      ['    ports: ["[::1]:80:80"]\n', 'ports'],
      ['    ports: ["${LOW}:80"]\n', 'ports'],
      ['    ports: ["80:80/udp"]\n', 'ports'],
      ['    ports: [{ target: 80, published: "80" }]\n', 'ports']
    ];
    const env = { P: 'true', HOME_DIR: '/root', LOW: '80' };
    for (const [yaml, rule] of cases) expect(broken(base + yaml, { env }), yaml).toEqual([rule]);
    expect(broken(base.replace('512m', '0'))).toEqual(['memory']);
    expect(broken(base.replace('0.5', '0'))).toEqual(['cpu']);
    expect(broken(`x-a: &a { privileged: true }${base}    <<: *a\n`)).toEqual(['privileges']);
    const build = (b: string) => broken(`${base}    build: ${b}\n`, { allowBuild: true });
    expect(build('/etc')).toEqual(['files']);
    expect(build('{ context: ., dockerfile: ../x }')).toEqual(['files']);
    expect(build('{ context: ., additional_contexts: ["x=/etc"] }')).toEqual(['files']);
    expect(build('{ context: ., entitlements: [security.insecure] }')).toEqual(['privileges']);
    expect(build('{ context: ., network: host }')).toEqual(['namespaces']);
  });

  it('still lets ordinary files through', () => {
    const fine = [
      '    privileged: false\n',
      '    volumes: ["data:/data:ro", "/anonymous", { type: tmpfs, target: /t }]\n',
      '    volumes_from: [db]\n',
      '    network_mode: "service:vpn"\n',
      '    ports: [80, "90", "8080:80", "127.0.0.1:8081:80/udp", "9000-9002:80-82", "127.0.0.1::80", "${PORT:-8080}:80"]\n',
      '    env_file: [./web.env, { path: other.env, required: false }]\n',
      '    post_start: [{ command: id }]\n',
      'volumes: { data: {}, nas: { driver_opts: { type: nfs, o: "addr=10.0.0.2,rw", device: ":/export" } } }\n',
      'networks: { proxy: { external: true } }\n'
    ];
    for (const yaml of fine) expect(broken(base + yaml), yaml).toEqual([]);
    expect(broken(`${base}    build: ./web\n`, { allowBuild: true })).toEqual([]);
    expect(broken(`${base}    build: https://github.com/a/b.git\n`, { allowBuild: true })).toEqual([]);
  });
});

describe('interpolation', () => {
  it('fills in variables as compose does', () => {
    const vars = { A: 'a', EMPTY: '' };
    const cases: Record<string, string> = {
      'x$A-${A}': 'xa-a',
      '$$A $${A}': '$A ${A}',
      '${NO}|${NO:-d}|${NO-d}': '|d|d',
      '${EMPTY:-d}|${EMPTY-d}': 'd|',
      '${A:+y}|${NO:+y}|${EMPTY+y}': 'y||y',
      '${NO:-${A}b}c': 'abc',
      '${A:?must}': 'a',
      'cost 5$': 'cost 5$'
    };
    for (const [text, out] of Object.entries(cases)) expect(interpolateText(text, vars), text).toBe(out);
  });

  it('reads .env files', () => {
    expect(parseEnvFile(`# c\nA=1\nexport B="two words" # x\nC='$A'\nD=\${A}2 # note\r\nbad line\n`)).toEqual({
      A: '1',
      B: 'two words',
      C: '$A',
      D: '12'
    });
  });
});

describe('composeEnv', () => {
  it("keeps Docker Web UI's own settings away from compose files", () => {
    const env = composeEnv(
      { DOCKER_HOST: 'unix:///x' },
      { PATH: '/bin', https_proxy: 'http://p', APP_SECRET: 's', DATABASE_URL: 'd', DOCKER_HOST: 'other', FOO: 'f' }
    );
    expect(env).toEqual({ PATH: '/bin', https_proxy: 'http://p', DOCKER_HOST: 'unix:///x' });
  });
});
