import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Docker from 'dockerode';
import type { EnvironmentDriver } from '../../src/environments/types';

vi.mock('../../src/db/repos/environments', () => ({ listEnvironments: async () => [] }));

const { latestSnapshot, resetStatsHistory, snapshotsSince, takeSnapshot, HISTORY_MS } =
  await import('../../src/dockerclient/statsHistory');
const { resetStatsBaselines } = await import('../../src/dockerclient/statsSampler');

/** A host with one running container whose stats requests are counted. */
function fakeDriver(id = 1) {
  let reads = 0;
  const docker = {
    listContainers: async () => [{ Id: 'c1', State: 'running' }],
    getContainer: () => ({
      stats: async () => {
        reads++;
        return {
          cpu_stats: { cpu_usage: { total_usage: reads * 10 }, system_cpu_usage: reads * 100, online_cpus: 1 },
          precpu_stats: {
            cpu_usage: { total_usage: (reads - 1) * 10 },
            system_cpu_usage: (reads - 1) * 100 + 1,
            online_cpus: 1
          },
          memory_stats: { usage: 100, limit: 1000 }
        };
      }
    })
  } as unknown as Docker;
  const driver = { id, docker: () => docker, status: () => ({ state: 'connected' }) } as unknown as EnvironmentDriver;
  return { driver, reads: () => reads };
}

describe('stats history', () => {
  beforeEach(() => {
    resetStatsHistory();
    resetStatsBaselines();
  });

  it('hands out a fresh reading again instead of reading Docker for every request', async () => {
    const { driver, reads } = fakeDriver();
    let t = 1_000_000;
    const now = () => t;
    await latestSnapshot(driver, now);
    t += 500;
    await latestSnapshot(driver, now);
    expect(reads()).toBe(1);
    t += 2000;
    await latestSnapshot(driver, now);
    expect(reads()).toBe(2);
  });

  it('shares one reading among requests that come in while it runs', async () => {
    const { driver, reads } = fakeDriver();
    await Promise.all([takeSnapshot(driver), takeSnapshot(driver), latestSnapshot(driver)]);
    expect(reads()).toBe(1);
  });

  it('returns the last two minutes, or what came after a given time', async () => {
    const { driver } = fakeDriver();
    let t = 1_000_000;
    const now = () => t;
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      times.push((await takeSnapshot(driver, now)).time);
      t += 2000;
    }
    t -= 2000; // the newest reading is still fresh: no new one is taken
    expect((await snapshotsSince(driver, undefined, now)).map((s) => s.time)).toEqual(times);
    expect((await snapshotsSince(driver, times[2], now)).map((s) => s.time)).toEqual(times.slice(3));

    t += HISTORY_MS; // everything is too old now; one new reading is taken
    const after = await snapshotsSince(driver, undefined, now);
    expect(after).toHaveLength(1);
    expect(after[0].stats.c1).toMatchObject({ memUsage: 100 });
  });

  it('keeps each host apart', async () => {
    const a = fakeDriver(1);
    const b = fakeDriver(2);
    await takeSnapshot(a.driver);
    expect(await snapshotsSince(b.driver)).toHaveLength(1);
    expect(b.reads()).toBe(1);
    expect(a.reads()).toBe(1);
  });
});
