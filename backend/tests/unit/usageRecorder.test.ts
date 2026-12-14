import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedStats } from '../../src/dockerclient/stream';

const insertMinutes = vi.fn(async (_rows: unknown[]) => {});
vi.mock('../../src/db/repos/usage', () => ({ insertMinutes, rollUpHours: vi.fn(), pruneUsage: vi.fn() }));

const { recordUsage, resetUsageRecorder, writeUsage } = await import('../../src/dockerclient/usageRecorder');

const T0 = 1_700_000_040_000; // the start of a minute
const web = { id: 'c1', name: 'web', project: 'blog' };
const reading = (over: Partial<NormalizedStats>): NormalizedStats => ({
  time: 0,
  cpuPct: 0,
  cpuCores: 4,
  memUsage: 0,
  memLimit: 0,
  memPct: 0,
  netIn: 0,
  netOut: 0,
  blkRead: 0,
  blkWrite: 0,
  ...over
});
const written = async (at: number) => {
  await writeUsage({ now: () => at });
  return (insertMinutes.mock.calls.at(-1)?.[0] ?? []) as Array<Record<string, number>>;
};

describe('usage recorder', () => {
  beforeEach(() => {
    resetUsageRecorder();
    insertMinutes.mockClear();
  });

  it('sums up a minute as average and peak, and writes it once it is over', async () => {
    recordUsage(1, T0, [web], { c1: reading({ cpuPct: 10, memUsage: 100, netIn: 1000, blkWrite: 50 }) });
    recordUsage(1, T0 + 10_000, [web], { c1: reading({ cpuPct: 50, memUsage: 300, netIn: 2000, blkWrite: 50 }) });
    recordUsage(1, T0 + 20_000, [web], { c1: reading({ cpuPct: 30, memUsage: 200, netIn: 7000, blkWrite: 250 }) });
    expect(await written(T0 + 59_000)).toEqual([]);
    expect(await written(T0 + 60_000)).toEqual([
      {
        environmentId: 1,
        project: 'blog',
        name: 'web',
        time: T0,
        samples: 3,
        cpuAvg: 30,
        cpuMax: 50,
        memAvg: 200,
        memMax: 300,
        netIn: 300,
        netOut: 0,
        netMax: 500,
        blkRead: 0,
        blkWrite: 10,
        blkMax: 20
      }
    ]);
    expect(await written(T0 + 120_000)).toEqual([]);
  });

  it('counts throughput across the minute boundary', async () => {
    recordUsage(1, T0 + 58_000, [web], { c1: reading({ netIn: 0 }) });
    recordUsage(1, T0 + 60_000, [web], { c1: reading({ netIn: 400 }) });
    const rows = await written(T0 + 120_000);
    expect(rows.map((r) => [r.time, r.netIn])).toEqual([
      [T0, 0],
      [T0 + 60_000, 200]
    ]);
  });

  it('reads neither a counter reset nor a long gap as traffic', async () => {
    recordUsage(1, T0, [web], { c1: reading({ netIn: 9000 }) });
    recordUsage(1, T0 + 2000, [web], { c1: reading({ netIn: 10 }) });
    recordUsage(1, T0 + 120_000, [web], { c1: reading({ netIn: 99_999 }) });
    const rows = await written(T0 + 180_000);
    expect(rows.map((r) => [r.netIn, r.netMax])).toEqual([
      [0, 0],
      [0, 0]
    ]);
  });

  it('keeps a recreated container in the same series, without a burst from its new counters', async () => {
    recordUsage(1, T0, [web], { c1: reading({ cpuPct: 10, netIn: 5 }) });
    recordUsage(1, T0 + 2000, [{ ...web, id: 'c2' }], { c2: reading({ cpuPct: 30, netIn: 8000 }) });
    const rows = await written(T0 + 60_000);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'web', samples: 2, cpuAvg: 20, netIn: 0 });
  });

  it('drops minutes that cannot be written and goes on', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    insertMinutes.mockRejectedValueOnce(new Error('database is down'));
    recordUsage(1, T0, [web], { c1: reading({}) });
    await writeUsage({ now: () => T0 + 60_000 });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    recordUsage(1, T0 + 60_000, [web], { c1: reading({}) });
    expect((await written(T0 + 120_000)).map((r) => r.time)).toEqual([T0 + 60_000]);
  });

  it('writes the minute under way on shutdown', async () => {
    recordUsage(1, T0, [web], { c1: reading({}) });
    await writeUsage({ all: true, now: () => T0 + 5000 });
    expect(insertMinutes.mock.calls.at(-1)?.[0]).toHaveLength(1);
  });
});
