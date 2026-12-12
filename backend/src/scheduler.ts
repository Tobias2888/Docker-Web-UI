import { Cron } from 'croner';
import { listStacks, type Stack } from './db/repos/stacks';
import { startJob, getActiveJob } from './compose/jobs';
import { serverTimezone } from './lib/schedule';
import { notify } from './notifications/dispatch';

/** Running schedules by stack, with what they were made from. */
const jobs = new Map<number, { key: string; cron: Cron }>();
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
  if (getActiveJob(stack.id)) {
    void notify('deploy.skipped', { stack: stack.name, reason: 'already deploying' });
    return;
  }
  try {
    await startJob(stack, 'up', { type: 'system', id: null, label: 'schedule' });
  } catch (err) {
    void notify('deploy.failed', {
      stack: stack.name,
      action: 'up',
      error: err instanceof Error ? err.message : 'scheduled deploy could not start'
    });
  }
}
