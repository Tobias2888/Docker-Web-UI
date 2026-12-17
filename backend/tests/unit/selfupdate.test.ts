import os from 'node:os';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/dockerclient/client', () => ({
  pullImage: vi.fn(async () => {}),
  registryAuthFor: vi.fn(async () => null)
}));

vi.mock('../../src/backups/app', () => ({ backupBeforeUpdate: vi.fn(async () => {}) }));

import {
  HELPER_SCRIPT,
  helperOptions,
  ownFromInspect,
  unsupportedReason,
  type OwnContainer
} from '../../src/selfupdate';
import { pullImage } from '../../src/dockerclient/client';
import { backupBeforeUpdate } from '../../src/backups/app';

const composeLabels = {
  'com.docker.compose.project': 'dwui',
  'com.docker.compose.service': 'app',
  'com.docker.compose.project.working_dir': '/opt/dwui',
  'com.docker.compose.project.config_files': '/opt/dwui/docker-compose.yml,/etc/dwui/override.yml'
};

function own(over: Partial<OwnContainer> = {}): OwnContainer {
  return {
    id: 'abc123def456abc123def456',
    image: 'ghcr.io/tobias2888/docker-web-ui:latest',
    imageId: 'sha256:old',
    labels: composeLabels,
    socketSource: '/var/run/docker.sock',
    ...over
  };
}

describe('self-update support', () => {
  it('is supported for a compose-started container on a tag', () => {
    expect(unsupportedReason(own())).toBeNull();
  });

  it('refuses outside a container, without compose labels or on a pinned image', () => {
    expect(unsupportedReason(null)).toMatch(/container/);
    expect(unsupportedReason(own({ labels: {} }))).toMatch(/Docker Compose/);
    expect(unsupportedReason(own({ image: 'ghcr.io/x/y@sha256:abc' }))).toMatch(/pinned/);
    expect(unsupportedReason(own({ image: 'sha256:0123456789abcdef' }))).toMatch(/pinned/);
  });

  it('reads the socket host path from the mounts', () => {
    const o = ownFromInspect(
      {
        Id: 'x',
        Image: 'sha256:i',
        Config: { Image: 'a:b', Labels: { l: 'v' } },
        Mounts: [{ Source: '/run/user/1000/docker.sock', Destination: '/var/run/docker.sock' }]
      } as never,
      '/var/run/docker.sock'
    );
    expect(o).toEqual({
      id: 'x',
      image: 'a:b',
      imageId: 'sha256:i',
      labels: { l: 'v' },
      socketSource: '/run/user/1000/docker.sock'
    });
  });
});

describe('helperOptions', () => {
  it('recreates only the given services with the host compose files, values as argv', () => {
    const opts = helperOptions(own(), ['app', 'db']);
    expect(opts.Image).toBe('ghcr.io/tobias2888/docker-web-ui:latest');
    expect(opts.Entrypoint).toEqual(['sh', '-c', HELPER_SCRIPT, 'dwui-self-update']);
    // The image's own variables (PORT=3000, …) must not win over the project's .env.
    expect(HELPER_SCRIPT).toContain('env -i');
    expect(opts.Cmd).toEqual([
      '-p',
      'dwui',
      '--project-directory',
      '/opt/dwui',
      '-f',
      '/opt/dwui/docker-compose.yml',
      '-f',
      '/etc/dwui/override.yml',
      'up',
      '-d',
      '--no-deps',
      'app',
      'db'
    ]);
    expect(opts.HostConfig?.Binds).toEqual([
      '/var/run/docker.sock:/var/run/docker.sock',
      '/opt/dwui:/opt/dwui:ro',
      '/etc/dwui:/etc/dwui:ro'
    ]);
    expect(opts.Labels).toEqual({ 'dwui.self-update': own().id });
    expect(Object.keys(opts.Labels ?? {}).some((k) => k.startsWith('com.docker.compose'))).toBe(false);
  });
});

describe('startSelfUpdate', () => {
  beforeEach(() => {
    vi.spyOn(os, 'hostname').mockReturnValue('abc123def456');
    vi.mocked(pullImage).mockReset().mockResolvedValue(undefined);
    vi.mocked(backupBeforeUpdate).mockClear();
    vi.resetModules();
  });

  const DB_IMAGE = 'postgres:17-alpine';
  const dbLabels = { ...composeLabels, 'com.docker.compose.service': 'db' };

  /** The app and a database, both running `sha256:old` images; `pulled` is what each tag points to after a pull. */
  function fakeDocker(pulled: { app: string; db: string }, siblingLabels: Record<string, string> = dbLabels) {
    const helper = { start: vi.fn(async () => {}), wait: vi.fn(() => new Promise(() => {})) };
    const containers: Record<string, unknown> = {
      abc123def456: {
        Id: own().id,
        Image: 'sha256:old',
        Config: { Image: own().image, Labels: composeLabels },
        Mounts: []
      },
      dbid: { Id: 'dbid', Image: 'sha256:old', Config: { Image: DB_IMAGE, Labels: siblingLabels }, Mounts: [] }
    };
    const docker = {
      getContainer: (id: string) => ({ inspect: async () => containers[id] }),
      listContainers: vi.fn(async () => [
        { Id: own().id, Labels: composeLabels },
        { Id: 'dbid', Labels: siblingLabels }
      ]),
      getImage: (ref: string) => ({ inspect: async () => ({ Id: ref === DB_IMAGE ? pulled.db : pulled.app }) }),
      createContainer: vi.fn(async (_opts: { Cmd: string[] }) => helper)
    };
    return { docker, helper };
  }

  /** The module remembers a running update, so every test gets a fresh one. */
  async function start(docker: unknown) {
    const mod = await import('../../src/selfupdate');
    return mod.startSelfUpdate(docker as never);
  }
  const servicesOf = (docker: ReturnType<typeof fakeDocker>['docker']) => {
    const cmd = docker.createContainer.mock.calls[0][0].Cmd;
    return cmd.slice(cmd.indexOf('--no-deps') + 1);
  };

  it('does nothing when the pulled images are the ones running', async () => {
    const { docker } = fakeDocker({ app: 'sha256:old', db: 'sha256:old' });
    expect(await start(docker)).toMatchObject({ started: false, upToDate: true, services: [] });
    expect(vi.mocked(pullImage).mock.calls.map((c) => c[1])).toEqual([own().image, DB_IMAGE]);
    expect(docker.createContainer).not.toHaveBeenCalled();
    expect(backupBeforeUpdate).not.toHaveBeenCalled();
  });

  it('changes nothing when the backup before the update fails', async () => {
    const { docker } = fakeDocker({ app: 'sha256:new', db: 'sha256:new' });
    vi.mocked(backupBeforeUpdate).mockRejectedValueOnce(new Error('disk full'));
    await expect(start(docker)).rejects.toThrow('disk full');
    expect(docker.createContainer).not.toHaveBeenCalled();
    // And another try is possible right away.
    expect(await start(docker)).toMatchObject({ started: true });
  });

  it('recreates only the app when only its image changed, and refuses a second update meanwhile', async () => {
    const { docker, helper } = fakeDocker({ app: 'sha256:new', db: 'sha256:old' });
    expect(await start(docker)).toMatchObject({ started: true, upToDate: false, services: ['app'] });
    expect(servicesOf(docker)).toEqual(['app']);
    expect(helper.start).toHaveBeenCalled();
    await expect(start(docker)).rejects.toThrow(/already running/);
  });

  it('recreates the database when only its image changed', async () => {
    const { docker, helper } = fakeDocker({ app: 'sha256:old', db: 'sha256:new' });
    expect(await start(docker)).toMatchObject({ started: true, upToDate: false, services: ['db'] });
    expect(servicesOf(docker)).toEqual(['db']);
    expect(helper.start).toHaveBeenCalled();
  });

  it('recreates both when both changed', async () => {
    const { docker } = fakeDocker({ app: 'sha256:new', db: 'sha256:new' });
    await start(docker);
    expect(servicesOf(docker)).toEqual(['app', 'db']);
  });

  it('still updates the app when another image cannot be pulled, and says so', async () => {
    vi.mocked(pullImage).mockImplementation(async (_d, image) => {
      if (image === DB_IMAGE) throw new Error('rate limited');
    });
    const skipped = [{ service: 'db', image: DB_IMAGE, error: 'rate limited' }];
    const { docker } = fakeDocker({ app: 'sha256:new', db: 'sha256:new' });
    expect(await start(docker)).toMatchObject({ started: true, services: ['app'], skipped });
    expect(servicesOf(docker)).toEqual(['app']);
  });

  it('does not claim to be up to date when an image could not be pulled', async () => {
    vi.mocked(pullImage).mockImplementation(async (_d, image) => {
      if (image === DB_IMAGE) throw new Error('rate limited');
    });
    const { docker } = fakeDocker({ app: 'sha256:old', db: 'sha256:new' });
    expect(await start(docker)).toMatchObject({ started: false, upToDate: false });
  });

  it('leaves containers of other compose files and one-off runs alone', async () => {
    for (const extra of [
      { 'com.docker.compose.project.config_files': '/elsewhere/compose.yml' },
      { 'com.docker.compose.oneoff': 'True' }
    ]) {
      const { docker } = fakeDocker({ app: 'sha256:old', db: 'sha256:new' }, { ...dbLabels, ...extra });
      expect(await start(docker)).toMatchObject({ started: false, upToDate: true });
    }
  });
});
