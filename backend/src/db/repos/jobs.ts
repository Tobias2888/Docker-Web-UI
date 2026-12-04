import { query, queryOne } from '../pool';
import { notFound } from '../../lib/errors';

export interface DeployJob {
  id: number;
  stack_id: number;
  action: 'up' | 'down';
  status: 'running' | 'success' | 'failed';
  triggered_by: number | null;
  triggered_by_label: string | null;
  output: string;
  started_at: Date;
  finished_at: Date | null;
}

export async function createJob(input: {
  stackId: number;
  action: 'up' | 'down';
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

export async function getJob(id: number): Promise<DeployJob> {
  const r = await queryOne<DeployJob>('SELECT * FROM deploy_jobs WHERE id = $1', [id]);
  if (!r) throw notFound('Job not found');
  return r;
}

export async function latestJobs(stackId: number, limit = 20): Promise<DeployJob[]> {
  return query<DeployJob>('SELECT * FROM deploy_jobs WHERE stack_id = $1 ORDER BY id DESC LIMIT $2', [stackId, limit]);
}
