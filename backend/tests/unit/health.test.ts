import type Docker from 'dockerode';
import { describe, expect, it } from 'vitest';
import { healthBeforePause, healthWaitMs, waitUntilHealthy } from '../../src/backups/health';

const SECOND = 1e9; // Docker counts in nanoseconds

/** An engine with one container, which answers with the next state on each question and then keeps the last one. */
function engine(...states: unknown[]) {
  let asked = 0;
  const inspect = async () => {
    const state = states[Math.min(asked++, states.length - 1)];
    if (state instanceof Error) throw state;
    return { Name: '/shop-db-1', State: state, Config: { Healthcheck: { Interval: 10 * SECOND, Timeout: SECOND } } };
  };
  return { docker: { getContainer: () => ({ inspect }) } as unknown as Docker, asked: () => asked };
}
const state = (Status?: string, Running = true) => ({ Running, ...(Status ? { Health: { Status } } : {}) });
const check = { id: 'x', name: 'shop-db-1', timeoutMs: 1200 };

describe('health after a backup', () => {
  it('waits for two checks, but not forever', () => {
    expect(healthWaitMs({ Interval: 30 * SECOND, Timeout: 5 * SECOND })).toBe(75_000);
    expect(healthWaitMs({ Interval: 0 })).toBe(125_000); // Docker's defaults
    expect(healthWaitMs({ Interval: 3600 * SECOND })).toBe(300_000);
  });

  it('only expects back what was there', async () => {
    const before = (s: unknown) => healthBeforePause(engine(s).docker, 'x');
    expect(await before(state('healthy'))).toEqual({ id: 'x', name: 'shop-db-1', timeoutMs: 27_000 });
    expect(await before(state('starting'))).not.toBeNull();
    expect(await before(state('unhealthy'))).toBeNull();
    expect(await before(state())).toBeNull();
  });

  it('waits until the next check succeeded, also if the engine does not answer once', async () => {
    const { docker, asked } = engine(state('unhealthy'), new Error('timeout'), state('healthy'));
    expect(await waitUntilHealthy(docker, [{ ...check, timeoutMs: 5000 }])).toEqual([]);
    expect(asked()).toBe(3);
  });

  it('names what does not get healthy, and does not wait for what is gone', async () => {
    expect(await waitUntilHealthy(engine(state('unhealthy')).docker, [check])).toEqual(['shop-db-1']);
    expect(await waitUntilHealthy(engine(state('unhealthy', false)).docker, [check])).toEqual([]);
    const gone = Object.assign(new Error('no such container'), { statusCode: 404 });
    expect(await waitUntilHealthy(engine(gone).docker, [check])).toEqual([]);
  });
});
