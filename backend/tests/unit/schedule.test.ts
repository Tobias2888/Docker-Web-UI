import { describe, expect, it } from 'vitest';
import { assertSchedule, nextRuns } from '../../src/lib/schedule';

describe('schedule', () => {
  it('accepts five-field schedules and says what is wrong with others', () => {
    for (const ok of ['0 4 * * *', '*/15 * * * 1-5', '0 4 1 * *', '0 4 L * *'])
      expect(() => assertSchedule(ok, 'Europe/Vienna')).not.toThrow();
    for (const parts of ['', 'not-a-cron', '@daily', '* * * * * *', '2030-01-01T00:00:00'])
      expect(() => assertSchedule(parts, null)).toThrow('five parts');
    expect(() => assertSchedule('0 25 * * *', null)).toThrow('hour');
    expect(() => assertSchedule('0 4 30 2 *', null)).toThrow('never runs');
    expect(() => assertSchedule('0 4 * * *', 'Nope/Zone')).toThrow('time zone');
  });

  it('runs at the same time of day in its time zone, summer and winter', () => {
    const hour = (d: Date) =>
      new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit' }).format(d);
    const runs = nextRuns('0 4 1 * *', 'Europe/Vienna', 12);
    expect(new Set(runs.map(hour))).toEqual(new Set(['04']));
    expect(new Set(runs.map((d) => d.getUTCHours()))).toEqual(new Set([2, 3]));
  });

  it('has no next run for an invalid schedule', () => {
    expect(nextRuns('not-a-cron', null)).toEqual([]);
  });
});
