import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentDriver } from '../../src/environments/types';

const mocks = vi.hoisted(() => ({ drivers: [] as unknown[], remoteDigest: vi.fn() }));
vi.mock('../../src/environments/registry', () => ({ connectedDrivers: () => mocks.drivers }));
vi.mock('../../src/updates/registryClient', () => ({ remoteDigest: mocks.remoteDigest }));
vi.mock('../../src/updates/versions', () => ({
  cachedVersion: () => undefined,
  knownTag: () => undefined,
  resolveVersions: async () => {}
}));

import { checkDue, startUpdateChecks } from '../../src/updates/checker';
import { config } from '../../src/config';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A host with one nginx container; `listContainers` counts the checks that reached it. */
function fakeDriver(id: number) {
  const listContainers = vi.fn(async () => [{ Id: 'c1', Image: 'nginx:1', ImageID: 'i1', Names: ['/web'] }]);
  const driver = { id, docker: () => ({ listContainers, listImages: async () => [] }) };
  return { driver: driver as unknown as EnvironmentDriver, listContainers };
}

describe('checkDue', () => {
  it('waits the interval after a check, and less after a failed one', () => {
    expect(checkDue({ attemptedAt: null, failed: false }, 6 * HOUR, 0)).toBe(true);
    expect(checkDue({ attemptedAt: 0, failed: false }, 6 * HOUR, 6 * HOUR - 1)).toBe(false);
    expect(checkDue({ attemptedAt: 0, failed: false }, 6 * HOUR, 6 * HOUR)).toBe(true);
    expect(checkDue({ attemptedAt: 0, failed: true }, 6 * HOUR, 14 * MINUTE)).toBe(false);
    expect(checkDue({ attemptedAt: 0, failed: true }, 6 * HOUR, 15 * MINUTE)).toBe(true);
  });
});

describe('startUpdateChecks', () => {
  const hours = config.updateCheckHours;
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.drivers = [];
    mocks.remoteDigest.mockReset().mockResolvedValue('sha256:new');
    config.updateCheckHours = 6;
  });
  afterEach(() => {
    vi.useRealTimers();
    config.updateCheckHours = hours;
  });

  it('checks again every interval', async () => {
    const { driver, listContainers } = fakeDriver(101);
    mocks.drivers = [driver];
    startUpdateChecks();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(listContainers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(listContainers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR + MINUTE);
    expect(listContainers).toHaveBeenCalledTimes(2);
  });

  it('checks a server that connects later without waiting for the next interval', async () => {
    startUpdateChecks();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    const { driver, listContainers } = fakeDriver(102);
    mocks.drivers = [driver];
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(listContainers).toHaveBeenCalledTimes(1);
  });

  it('retries soon when no registry could be reached', async () => {
    const { driver, listContainers } = fakeDriver(103);
    mocks.drivers = [driver];
    mocks.remoteDigest.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'EAI_AGAIN' } }));
    startUpdateChecks();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(listContainers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    expect(listContainers).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(listContainers).toHaveBeenCalledTimes(2);
  });

  it('does nothing when switched off', async () => {
    const { driver, listContainers } = fakeDriver(104);
    mocks.drivers = [driver];
    config.updateCheckHours = 0;
    startUpdateChecks();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(listContainers).not.toHaveBeenCalled();
  });
});
