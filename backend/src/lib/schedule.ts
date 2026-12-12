import { Cron } from 'croner';
import { unprocessable } from './errors';

/** What a schedule without a time zone of its own is meant in: UTC in the container, unless TZ is set. */
export const serverTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The next times a schedule runs; none if it never does or is not valid. */
export function nextRuns(cron: string, timezone: string | null, count = 1): Date[] {
  try {
    return new Cron(cron, { paused: true, timezone: timezone ?? serverTimezone() }).nextRuns(count);
  } catch {
    return [];
  }
}

/** Refuses, with the reason, a schedule that could not run. Five fields only: a sixth would mean seconds. */
export function assertSchedule(cron: string, timezone: string | null): void {
  if (cron.trim().split(/\s+/).length !== 5)
    throw unprocessable('A schedule has five parts: minute, hour, day of the month, month and weekday');
  let runs: Date[];
  try {
    runs = new Cron(cron, { paused: true, timezone: timezone ?? serverTimezone() }).nextRuns(1);
  } catch (err) {
    throw unprocessable(`Invalid schedule: ${(err as Error).message.replace(/^CronPattern: /, '')}`);
  }
  if (!runs.length) throw unprocessable('This schedule never runs: no date matches it');
}
