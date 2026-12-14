import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';

export type JobAction = 'up' | 'down' | 'backup' | 'restore' | 'rollback';

export interface DeployJob {
  id: number;
  stack_id: number;
  action: JobAction;
  status: 'running' | 'success' | 'failed';
  triggered_by: number | null;
  triggered_by_label: string | null;
  output: string;
  started_at: Date;
  finished_at: Date | null;
}

export async function createJob(input: {
  stackId: number;
  action: JobAction;
  userId: number | null;
  label: string | null;
}): Promise<DeployJob> {
  const rows = await query<DeployJob>(
    `INSERT INTO deploy_jobs (stack_id, action, triggered_by, triggered_by_label) VALUES ($1,$2,$3,$4) RETURNING *`,
    [input.stackId, input.action, input.userId, input.label]
  );
  return rows[0];
}

export async function appendJobOutput(id: number, chunk: string): Promise<void> {
  await query(`UPDATE deploy_jobs SET output = output || $2 WHERE id = $1`, [id, chunk]);
}

export async function finishJob(id: number, status: 'success' | 'failed'): Promise<void> {
  await query(`UPDATE deploy_jobs SET status = $2, finished_at = now() WHERE id = $1`, [id, status]);
}

/**
 * Deploys still marked running when the app starts were cut off by a restart (e.g. Docker Web UI was
 * replaced mid-deploy): mark them and their stacks failed instead of "running" forever.
 */
export async function failInterruptedJobs(): Promise<number> {
  const note = 'interrupted: Docker Web UI restarted during this deploy';
  const jobs = await query<{ id: number }>(
    `UPDATE deploy_jobs SET status = 'failed', finished_at = now(), output = coalesce(output, '') || $1
     WHERE status = 'running' RETURNING id`,
    [`\n[${note}]\n`]
  );
  await query(
    `UPDATE stacks SET last_deploy_status = 'failed', last_deploy_error = $1 WHERE last_deploy_status = 'running'`,
    [note]
  );
  return jobs.length;
}

export async function getJob(id: number): Promise<DeployJob> {
  const r = await queryOne<DeployJob>('SELECT * FROM deploy_jobs WHERE id = $1', [id]);
  if (!r) throw notFound('Job not found');
  return r;
}

export async function latestJobs(stackId: number, limit = 20): Promise<DeployJob[]> {
  return query<DeployJob>('SELECT * FROM deploy_jobs WHERE stack_id = $1 ORDER BY id DESC LIMIT $2', [stackId, limit]);
}
