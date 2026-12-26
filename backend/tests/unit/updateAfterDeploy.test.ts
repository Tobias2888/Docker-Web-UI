import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentDriver } from '../../src/environments/types';

const mocks = vi.hoisted(() => ({ remoteDigest: vi.fn() }));
vi.mock('../../src/environments/registry', () => ({ connectedDrivers: () => [] }));
vi.mock('../../src/updates/registryClient', () => ({ remoteDigest: mocks.remoteDigest }));
vi.mock('../../src/updates/versions', () => ({
  cachedVersion: () => undefined,
  knownTag: () => undefined,
  resolveVersions: async () => {}
}));

import { checkEnvironment, checkProject, updateReport } from '../../src/updates/checker';

const PROJECT = 'com.docker.compose.project';

/** A host with the stacks `web` (nginx) and `db` (postgres), each on the image with the given digest. */
function fakeHost(id: number) {
  const digests = { web: 'sha256:web1', db: 'sha256:db1' };
  const containers = [
    { Id: 'c1', Image: 'nginx:1', ImageID: 'web', Names: ['/web'], Labels: { [PROJECT]: 'web' } },
    { Id: 'c2', Image: 'postgres:17', ImageID: 'db', Names: ['/db'], Labels: { [PROJECT]: 'db' } }
  ];
  const docker = {
    listContainers: async (opts: { filters?: string }) => {
      const label = opts.filters && (JSON.parse(opts.filters) as { label: string[] }).label[0];
      return containers.filter((c) => !label || label === `${PROJECT}=${c.Labels[PROJECT]}`);
    },
    listImages: async () => Object.entries(digests).map(([Id, d]) => ({ Id, RepoDigests: [`x@${d}`] }))
  };
  return { driver: { id, docker: () => docker } as unknown as EnvironmentDriver, digests };
}

const statuses = async (driver: EnvironmentDriver) =>
  Object.fromEntries((await updateReport(driver)).containers.map((c) => [c.name, c.status]));

describe('checkProject', () => {
  let registry: Record<string, string>;
  beforeEach(() => {
    registry = { 'nginx:1': 'sha256:web1', 'postgres:17': 'sha256:db1' };
    mocks.remoteDigest.mockReset().mockImplementation(async (ref: string) => registry[ref]);
  });

  it('looks up only the deployed stack, also right after a full check', async () => {
    const { driver, digests } = fakeHost(201);
    await checkEnvironment(driver);
    const { checkedAt } = await updateReport(driver);
    // Both images got newer in the registry, and the deploy pulled the one of `web`.
    registry = { 'nginx:1': 'sha256:web2', 'postgres:17': 'sha256:db2' };
    digests.web = 'sha256:web2';
    expect(await statuses(driver)).toEqual({ web: 'update_available', db: 'up_to_date' });
    mocks.remoteDigest.mockClear();

    await checkProject(driver, 'web');
    expect(mocks.remoteDigest.mock.calls).toEqual([['nginx:1']]);
    expect(await statuses(driver)).toEqual({ web: 'up_to_date', db: 'up_to_date' });
    expect((await updateReport(driver)).checkedAt).toBe(checkedAt);
  });

  it('finds an update that a deploy with the images on the host did not install', async () => {
    const { driver } = fakeHost(202);
    await checkEnvironment(driver);
    registry['nginx:1'] = 'sha256:web2';
    await checkProject(driver, 'web');
    expect(await statuses(driver)).toEqual({ web: 'update_available', db: 'up_to_date' });
  });

  it('is not overwritten by a full check that was already running', async () => {
    const { driver } = fakeHost(203);
    let answer = (_digest: string) => {};
    mocks.remoteDigest.mockImplementationOnce(() => new Promise<string>((r) => (answer = r)));
    const full = checkEnvironment(driver);
    await vi.waitFor(() => expect(mocks.remoteDigest).toHaveBeenCalledTimes(2));
    registry['nginx:1'] = 'sha256:web2';
    const after = checkProject(driver, 'web');
    answer('sha256:web1');
    await Promise.all([full, after]);
    expect((await statuses(driver)).web).toBe('update_available');
  });

  it('does not throw when the host is gone', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const driver = {
      id: 204,
      docker: () => {
        throw new Error('offline');
      }
    } as unknown as EnvironmentDriver;
    await expect(checkProject(driver, 'web')).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
