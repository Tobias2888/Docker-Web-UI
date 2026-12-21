import { Cron } from 'croner';
import { listStacks, type Stack } from './db/repos/stacks';
import { getActiveJob, startBackup, startJob, whenIdle } from './compose/jobs';
import { appBackupSettings, backupApp } from './backups/app';
import { serverTimezone } from './lib/schedule';
import { AppError } from './lib/errors';
import { notify } from './notifications/dispatch';

/** Running redeploy schedules by stack, with what they were made from. */
const jobs = new Map<number, { key: string; cron: Cron }>();
/** The same for backups. */
const backups = new Map<number, { key: string; cron: Cron }>();
let initialized = false;

export async function initScheduler(): Promise<void> {
  if (initialized) return;
  initialized = true;
  await refreshSchedules();
  setInterval(() => {
    void refreshSchedules();
  }, 60_000);
  setInterval(() => {
    void tick();
  }, 60_000);
}

/** Takes over what changed in the stacks' schedules. Runs every minute; call it after a change, to apply it at once. */
export async function refreshSchedules(): Promise<void> {
  let stacks: Stack[];
  try {
    stacks = await listStacks();
  } catch {
    return;
  }
  const seen = new Set<number>();
  for (const s of stacks) {
    if (!s.auto_redeploy_cron) continue;
    seen.add(s.id);
    const existing = jobs.get(s.id);
    const timezone = s.auto_redeploy_timezone ?? serverTimezone();
    const key = `${s.auto_redeploy_cron} ${timezone}`;
    if (existing && existing.key !== key) {
      existing.cron.stop();
      jobs.delete(s.id);
    }
    if (!jobs.has(s.id)) {
      try {
        const cron = new Cron(s.auto_redeploy_cron, { protect: true, maxRuns: Infinity, timezone }, () => {
          void triggerAuto(s.id);
        });
        if (cron.nextRun()) {
          jobs.set(s.id, { key, cron });
        }
      } catch {
        // invalid cron expression - ignore
      }
    }
  }
  for (const [id, { cron }] of jobs) {
    if (!seen.has(id)) {
      cron.stop();
      jobs.delete(id);
    }
  }
  refreshBackups(stacks);
  await refreshAppBackup();
}

let appBackup: { key: string; cron: Cron } | null = null;

/** The backup of Docker Web UI itself. */
async function refreshAppBackup(): Promise<void> {
  const s = await appBackupSettings().catch(() => null);
  if (!s) return;
  const timezone = s.timezone ?? serverTimezone();
  const key = `${s.cron} ${timezone}`;
  if (appBackup?.key === key) return;
  appBackup?.cron.stop();
  appBackup = null;
  if (!s.cron) return;
  try {
    const cron = new Cron(s.cron, { timezone }, () => {
      // Reported by a notification and in the UI.
      backupApp('scheduled').catch((err: unknown) => console.error('[scheduler] backup of Docker Web UI:', err));
    });
    appBackup = { key, cron };
  } catch {
    // checked when it was saved
  }
}

function refreshBackups(stacks: Stack[]): void {
  const wanted = new Map(stacks.filter((s) => s.backup_cron).map((s) => [s.id, s]));
  for (const [id, { key, cron }] of backups) {
    const s = wanted.get(id);
    if (s && key === `${s.backup_cron} ${s.backup_timezone ?? serverTimezone()}`) continue;
    cron.stop();
    backups.delete(id);
  }
  for (const [id, s] of wanted) {
    if (backups.has(id)) continue;
    const timezone = s.backup_timezone ?? serverTimezone();
    try {
      const cron = new Cron(s.backup_cron!, { timezone }, () => queueBackup(id));
      backups.set(id, { key: `${s.backup_cron} ${timezone}`, cron });
    } catch {
      // checked when it was saved
    }
  }
}

/** One scheduled backup after the other, also of different stacks: most are set to the same hour. */
let queue: Promise<void> = Promise.resolve();

/** Stacks with a scheduled backup that is queued or running, so a redeploy set to the same hour waits for it. */
const pendingBackups = new Map<number, number>();

function queueBackup(stackId: number): void {
  pendingBackups.set(stackId, (pendingBackups.get(stackId) ?? 0) + 1);
  queue = queue
    .then(() => backupNow(stackId))
    .catch((err: unknown) => console.error('[scheduler] backup:', err))
    .finally(() => {
      const left = (pendingBackups.get(stackId) ?? 1) - 1;
      if (left > 0) pendingBackups.set(stackId, left);
      else pendingBackups.delete(stackId);
    });
}

const BACKUP_WAIT_MS = 60 * 60_000;

async function backupNow(stackId: number): Promise<void> {
  const { findStackById } = await import('./db/repos/stacks');
  const stack = await findStackById(stackId);
  if (!stack?.backup_cron) return;
  // A deploy that is running right now is waited for, not skipped: a missed backup is missed for a day.
  const idle = await whenIdle(stackId, BACKUP_WAIT_MS);
  try {
    if (!idle) throw new Error('something else was running for an hour');
    await startBackup(stack, 'scheduled', { type: 'system', id: null, label: 'schedule' });
    await whenIdle(stackId, BACKUP_WAIT_MS);
  } catch (err) {
    console.error(`[scheduler] backup of ${stack.name} could not start:`, err);
    void notify('backup.failed', { stack: stack.name });
  }
}

async function tick(): Promise<void> {
  let stacks: Stack[];
  try {
    stacks = await listStacks();
  } catch {
    return;
  }
  for (const s of stacks) {
    if (!s.auto_redeploy_cron) continue;
    const next = jobs.get(s.id)?.cron.nextRun();
    if (!next) continue;
    if (next.getTime() <= Date.now()) {
      void triggerAuto(s.id);
    }
  }
}

async function triggerAuto(stackId: number): Promise<void> {
  const { findStackById } = await import('./db/repos/stacks');
  const stack: Stack | null = await findStackById(stackId);
  if (!stack) return;
  // A backup set to the same hour goes first, and is waited for: also one that is only queued, or that reserved
  // the stack while this deploy was still being checked (startJob looks at the server before it reserves).
  const until = Date.now() + BACKUP_WAIT_MS;
  for (;;) {
    while (pendingBackups.has(stack.id) && Date.now() < until) await new Promise((r) => setTimeout(r, 2000));
    if (getActiveJob(stack.id)?.action === 'backup') await whenIdle(stack.id, Math.max(0, until - Date.now()));
    if (getActiveJob(stack.id)) {
      void notify('deploy.skipped', { stack: stack.name, reason: 'already deploying' });
      return;
    }
    try {
      await startJob(stack, 'up', { type: 'system', id: null, label: 'schedule' });
      return;
    } catch (err) {
      if (err instanceof AppError && err.status === 409) {
        if (Date.now() < until && (pendingBackups.has(stack.id) || getActiveJob(stack.id)?.action === 'backup'))
          continue;
        void notify('deploy.skipped', { stack: stack.name, reason: err.message });
        return;
      }
      void notify('deploy.failed', {
        stack: stack.name,
        action: 'up',
        error: err instanceof Error ? err.message : 'scheduled deploy could not start'
      });
      return;
    }
  }
}
