import os from 'node:os';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/dockerclient/client', () => ({
  pullImage: vi.fn(async () => {}),
  registryAuthFor: vi.fn(async () => null)
}));

import {
  HELPER_SCRIPT,
  helperOptions,
  ownFromInspect,
  startSelfUpdate,
  unsupportedReason,
  type OwnContainer
} from '../../src/selfupdate';
import { pullImage } from '../../src/dockerclient/client';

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
  it('recreates only the app service with the host compose files, values as argv', () => {
    const opts = helperOptions(own());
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
      'app'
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
    vi.mocked(pullImage).mockClear();
  });

  function fakeDocker(pulledId: string) {
    const helper = { start: vi.fn(async () => {}), wait: vi.fn(() => new Promise(() => {})) };
    const docker = {
      getContainer: () => ({
        inspect: async () => ({
          Id: own().id,
          Image: 'sha256:old',
          Config: { Image: own().image, Labels: composeLabels },
          Mounts: []
        })
      }),
      getImage: () => ({ inspect: async () => ({ Id: pulledId }) }),
      createContainer: vi.fn(async () => helper)
    };
    return { docker, helper };
  }

  it('does nothing when the pulled image is the one running', async () => {
    const { docker } = fakeDocker('sha256:old');
    const r = await startSelfUpdate(docker as never);
    expect(r).toMatchObject({ started: false, upToDate: true });
    expect(pullImage).toHaveBeenCalledOnce();
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it('starts the helper for a new image, and refuses a second update meanwhile', async () => {
    const { docker, helper } = fakeDocker('sha256:new');
    const r = await startSelfUpdate(docker as never);
    expect(r).toMatchObject({ started: true, upToDate: false });
    expect(helper.start).toHaveBeenCalled();
    await expect(startSelfUpdate(docker as never)).rejects.toThrow(/already running/);
  });
});
