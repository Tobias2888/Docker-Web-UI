import { Cron } from 'croner';
import { listStacks, type Stack } from './db/repos/stacks';
import { startJob, getActiveJob } from './compose/jobs';
import { notify } from './notifications/dispatch';

const jobs = new Map<number, Cron>();
let initialized = false;

export async function initScheduler(): Promise<void> {
  if (initialized) return;
  initialized = true;
  await refresh();
  setInterval(() => {
    void refresh();
  }, 60_000);
  setInterval(() => {
    void tick();
  }, 60_000);
}

async function refresh(): Promise<void> {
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
    const patternKey = s.auto_redeploy_cron;
    if (existing && existing.getPattern() !== patternKey) {
      existing.stop();
      jobs.delete(s.id);
    }
    if (!jobs.has(s.id)) {
      try {
        const cron = new Cron(patternKey, { protect: true, maxRuns: Infinity }, () => {
          void triggerAuto(s.id);
        });
        if (cron.nextRun()) {
          jobs.set(s.id, cron);
        }
      } catch {
        // invalid cron expression - ignore
      }
    }
  }
  for (const [id, cron] of jobs) {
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
    const cron = jobs.get(s.id);
    if (!cron) continue;
    const next = cron.nextRun();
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
  if (getActiveJob(stack.name)) {
    void notify('deploy.skipped', { stack: stack.name, reason: 'already deploying' });
    return;
  }
  try {
    await startJob(stack.name, 'up', { type: 'system', id: null, label: 'schedule' });
  } catch (err) {
    void notify('deploy.failed', {
      stack: stack.name,
      action: 'up',
      error: err instanceof Error ? err.message : 'scheduled deploy could not start'
    });
  }
}
