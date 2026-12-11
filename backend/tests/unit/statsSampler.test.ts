import { beforeEach, describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { resetStatsBaselines, sampleStats } from '../../src/dockerclient/statsSampler';

/** A fake engine whose CPU counters advance by `cpuStep` (container) and `sysStep` (host) per request. */
function fakeDocker({ cpuStep = 50, sysStep = 1000, cpus = 2, precpu = false } = {}) {
  let calls = 0;
  const docker = {
    getContainer: (id: string) => ({
      stats: async (opts: Record<string, unknown>) => {
        calls++;
        if (id === 'gone') throw new Error('no such container');
        expect(opts).toMatchObject({ stream: false, 'one-shot': true });
        // Counters start well above zero, as on a host that has been up for a while.
        const cpu = (n: number) => ({
          cpu_usage: { total_usage: (n + 10) * cpuStep },
          system_cpu_usage: (n + 10) * sysStep,
          online_cpus: cpus
        });
        return {
          cpu_stats: cpu(calls),
          precpu_stats: precpu ? cpu(calls - 1) : { cpu_usage: { total_usage: 0 } },
          memory_stats: { usage: 1000, limit: 4000, stats: { inactive_file: 200 } }
        };
      }
    })
  } as unknown as Docker;
  return { docker, calls: () => calls };
}

describe('sampleStats', () => {
  beforeEach(() => resetStatsBaselines());

  it('takes a second reading the first time, then measures against the previous answer', async () => {
    const { docker, calls } = fakeDocker();
    const first = await sampleStats(docker, ['a'], { gapMs: 0 });
    expect(calls()).toBe(2);
    // 50 of 1000 host ticks on 2 CPUs: 10% (100% = one core).
    expect(first.a).toMatchObject({ cpuPct: 10, memUsage: 800, memLimit: 4000, memPct: 20 });

    const second = await sampleStats(docker, ['a'], { gapMs: 0 });
    expect(calls()).toBe(3);
    expect(second.a?.cpuPct).toBe(10);
  });

  it("uses the engine's own previous reading when it sends one", async () => {
    const { docker, calls } = fakeDocker({ precpu: true });
    const stats = await sampleStats(docker, ['a'], { gapMs: 0 });
    expect(calls()).toBe(1);
    expect(stats.a?.cpuPct).toBe(10);
  });

  it('returns null for a container it cannot read', async () => {
    const { docker } = fakeDocker();
    const stats = await sampleStats(docker, ['a', 'gone'], { gapMs: 0 });
    expect(stats.gone).toBeNull();
    expect(stats.a).not.toBeNull();
  });

  it('measures again from scratch when the previous reading is stale', async () => {
    const { docker, calls } = fakeDocker();
    let t = 1_000_000;
    await sampleStats(docker, ['a'], { gapMs: 0, now: () => t });
    t += 120_000;
    await sampleStats(docker, ['a'], { gapMs: 0, now: () => t });
    expect(calls()).toBe(4);
  });
});
