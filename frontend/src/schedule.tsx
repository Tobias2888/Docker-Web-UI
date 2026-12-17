/** Picking when a stack is redeployed or backed up automatically, without having to write a cron expression. */
import { useEffect, useState } from 'react';
import { api, errorMessage } from './api';
import { Badge, Field, Input, Select } from './ui';
import type { StackSummary } from './types';

export interface Schedule {
  /** Five-field cron expression; null: never. */
  cron: string | null;
  timezone: string;
}

type Kind = 'off' | 'daily' | 'weekly' | 'monthly' | 'custom';

interface Parsed {
  kind: Kind;
  /** HH:MM */
  time: string;
  /** 0 is Sunday. */
  weekday: number;
  /** Day of the month, up to the 28th, which every month has. */
  day: number;
}

const DEFAULTS = { time: '04:00', weekday: 0, day: 1 };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const myTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function parse(cron: string | null): Parsed {
  if (cron === null) return { kind: 'off', ...DEFAULTS };
  const custom: Parsed = { kind: 'custom', ...DEFAULTS };
  const m = cron.trim().match(/^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|[0-7])$/);
  if (!m) return custom;
  const [minute, hour] = [Number(m[1]), Number(m[2])];
  if (minute > 59 || hour > 23) return custom;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  if (m[3] === '*' && m[4] === '*') return { ...DEFAULTS, kind: 'daily', time };
  if (m[3] === '*') return { ...DEFAULTS, kind: 'weekly', time, weekday: Number(m[4]) % 7 };
  const day = Number(m[3]);
  if (m[4] === '*' && day >= 1 && day <= 28) return { ...DEFAULTS, kind: 'monthly', time, day };
  return custom;
}

function build({ kind, time, weekday, day }: Parsed): string | null {
  if (kind === 'off') return null;
  const [hour, minute] = time.split(':').map(Number);
  return `${minute} ${hour} ${kind === 'monthly' ? day : '*'} * ${kind === 'weekly' ? weekday : '*'}`;
}

/** Date and time an instant shows on a clock in this time zone, as if it were UTC. */
function wallClock(at: number, zone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric'
    })
      .formatToParts(at)
      .map((p) => [p.type, Number(p.value)])
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

/** The instant at which a clock in this time zone shows `wall`. */
function instantOf(wall: number, zone: string): number {
  let at = wall;
  for (let i = 0; i < 2; i++) at = wall - (wallClock(at, zone) - at);
  return at;
}

/**
 * A simple schedule of one time zone as it reads in another, with today's offset between them. Null if it cannot
 * be shown there as a simple schedule (custom ones, or a day of the month that moves past the 28th).
 */
export function inZone(p: Parsed, from: string, to: string): Parsed | null {
  if (from === to || p.kind === 'off') return p;
  if (p.kind === 'custom') return null;
  try {
    const today = new Date(wallClock(Date.now(), from));
    const [hour, minute] = p.time.split(':').map(Number);
    const day =
      p.kind === 'weekly'
        ? today.getUTCDate() + ((p.weekday - today.getUTCDay() + 7) % 7)
        : p.kind === 'monthly'
          ? p.day
          : today.getUTCDate();
    const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), day, hour, minute);
    const there = new Date(wallClock(instantOf(wall, from), to));
    const time = `${String(there.getUTCHours()).padStart(2, '0')}:${String(there.getUTCMinutes()).padStart(2, '0')}`;
    const out = { ...p, time, weekday: there.getUTCDay(), day: there.getUTCDate() };
    return p.kind === 'monthly' && (out.day > 28 || Math.abs(out.day - p.day) > 1) ? null : out;
  } catch {
    return null; // a time zone this browser does not know
  }
}

/** The schedule in a few words in the viewer's time, e.g. "Sundays 04:00". */
function describe(cron: string, zone: string): string {
  const p = inZone(parse(cron), zone, myTimezone);
  if (!p) return `${cron} (${zone})`;
  if (p.kind === 'daily') return `daily ${p.time}`;
  if (p.kind === 'weekly') return `${WEEKDAYS[p.weekday]}s ${p.time}`;
  if (p.kind === 'monthly') return `monthly on day ${p.day}, ${p.time}`;
  return cron;
}

const fmtRun = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });

/** Shown on a stack that is redeployed on a schedule. */
export function ScheduleBadge({ stack }: { stack: StackSummary }) {
  if (!stack.auto_redeploy_cron) return null;
  if (!stack.next_redeploy_at)
    return (
      <Badge tone="rose" title="Not a valid schedule, or no date matches it. Change it in the stack's settings.">
        redeploy schedule never runs
      </Badge>
    );
  return (
    <Badge tone="cyan" title={`Next automatic redeploy: ${fmtRun(stack.next_redeploy_at)}, your time`}>
      redeploys {describe(stack.auto_redeploy_cron, stack.auto_redeploy_timezone)}
    </Badge>
  );
}

export function ScheduleField({
  value,
  onChange,
  label = 'Redeploy automatically',
  note = 'Pulls the newest images and recreates the containers that changed. Also starts the stack if it is down.'
}: {
  value: Schedule;
  onChange: (value: Schedule) => void;
  label?: string;
  note?: string;
}) {
  // Shown, and changed, in the viewer's time zone; one saved in another zone is converted.
  const converted = inZone(parse(value.cron), value.timezone, myTimezone);
  const parsed = converted ?? parse(value.cron);
  // Stays on "Custom" also while what is typed happens to be one of the simple schedules.
  const [custom, setCustom] = useState(false);
  const kind = custom && value.cron !== null ? 'custom' : parsed.kind;
  const [next, setNext] = useState<{ runs?: string[]; error?: string }>({});

  useEffect(() => {
    setNext({});
    if (value.cron === null) return;
    let stale = false;
    const query = new URLSearchParams({ cron: value.cron, timezone: value.timezone });
    const timer = setTimeout(() => {
      api
        .get<{ nextRuns: string[] }>(`/api/schedule/preview?${query}`)
        .then((r) => !stale && setNext({ runs: r.nextRuns }))
        .catch((e: unknown) => !stale && setNext({ error: errorMessage(e) }));
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [value.cron, value.timezone]);

  function pick(to: Kind) {
    setCustom(to === 'custom');
    // A custom expression in another time zone stays as it is: it cannot be converted.
    if (to === 'custom' && value.cron !== null && !converted) return;
    if (to === 'custom') {
      const cron =
        value.cron === null
          ? build({ kind: 'daily', ...DEFAULTS })
          : parsed.kind === 'custom'
            ? value.cron
            : build(parsed);
      return onChange({ cron, timezone: myTimezone });
    }
    onChange({ cron: build({ ...parsed, kind: to }), timezone: myTimezone });
  }
  const change = (part: Partial<Parsed>) =>
    onChange({ cron: build({ ...parsed, kind, ...part }), timezone: myTimezone });
  // Only a custom expression can be in another time zone than the viewer's.
  const foreign = value.cron !== null && !converted;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <Field label={label}>
          <Select value={kind} onChange={(e) => pick(e.target.value as Kind)} aria-label={label}>
            <option value="off">Off</option>
            <option value="daily">Every day</option>
            <option value="weekly">Every week</option>
            <option value="monthly">Every month</option>
            <option value="custom">Custom (cron)</option>
          </Select>
        </Field>
        {kind === 'weekly' && (
          <Field label="On">
            <Select
              value={parsed.weekday}
              onChange={(e) => change({ weekday: Number(e.target.value) })}
              aria-label="Day of the week"
            >
              {/* Monday first. */}
              {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                <option key={d} value={d}>
                  {WEEKDAYS[d]}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {kind === 'monthly' && (
          <Field label="On day">
            <Select
              value={parsed.day}
              onChange={(e) => change({ day: Number(e.target.value) })}
              aria-label="Day of the month"
            >
              {Array.from({ length: 28 }, (_, i) => (
                <option key={i} value={i + 1}>
                  {i + 1}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {(kind === 'daily' || kind === 'weekly' || kind === 'monthly') && (
          <Field label="At">
            <Input
              type="time"
              value={parsed.time}
              // Empty while a part of it is being cleared.
              onChange={(e) => e.target.value && change({ time: e.target.value })}
              aria-label="Time"
            />
          </Field>
        )}
        {kind === 'custom' && (
          <Field label="Minute, hour, day of month, month, weekday">
            <Input
              value={value.cron ?? ''}
              onChange={(e) => onChange({ ...value, cron: e.target.value })}
              placeholder="0 4 * * 1-5"
              className="w-56 font-mono"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-label="Cron expression"
            />
          </Field>
        )}
      </div>
      {value.cron !== null && (
        <>
          <p className={`min-h-[1rem] text-xs ${next.error ? 'text-rose-400' : 'text-slate-300'}`}>
            {next.error ?? (next.runs?.length ? `Next: ${next.runs.map(fmtRun).join(', then ')}` : '')}
          </p>
          <p className="text-xs text-slate-500">
            {foreign ? `This expression is in ${value.timezone}. ` : `Times are in your time zone, ${myTimezone}.`}
            {foreign && (
              <button
                type="button"
                className="text-cyan-400 hover:underline"
                onClick={() => onChange({ ...value, timezone: myTimezone })}
              >
                Use my time zone instead
              </button>
            )}
          </p>
        </>
      )}
      <p className="text-xs text-slate-500">{note}</p>
    </div>
  );
}
