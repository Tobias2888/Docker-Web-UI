import { query, queryOne } from '../pool';
import { notFound, unprocessable } from '../../lib/errors';

export const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type GrantLevel = 'view' | 'deploy' | 'manage';
export type DeployStatus = 'idle' | 'running' | 'success' | 'failed';

export interface Stack {
  id: number;
  /** The Docker host the stack runs on (environments table); 1 is the local host. */
  environment_id?: number;
  name: string;
  owner_id: number | null;
  compose_yaml: string;
  env_encrypted: string | null;
  trusted: boolean;
  allow_build: boolean;
  auto_redeploy_cron: string | null;
  last_deploy_status: DeployStatus | null;
  last_deploy_error: string | null;
  last_deployed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface StackGrant {
  user_id: number;
  email: string;
  name: string;
  level: GrantLevel;
}

export async function createStack(input: {
  name: string;
  ownerId: number | null;
  composeYaml: string;
  envEncrypted: string | null;
  trusted?: boolean;
  allowBuild?: boolean;
}): Promise<Stack> {
  if (!STACK_NAME_RE.test(input.name)) throw unprocessable('Invalid stack name');
  const rows = await query<Stack>(
    `INSERT INTO stacks (name, owner_id, compose_yaml, env_encrypted, trusted, allow_build)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [
      input.name,
      input.ownerId,
      input.composeYaml,
      input.envEncrypted,
      input.trusted ?? false,
      input.allowBuild ?? false
    ]
  );
  return rows[0];
}

export async function findStackByName(name: string): Promise<Stack | null> {
  return queryOne<Stack>('SELECT * FROM stacks WHERE name = $1', [name]);
}

export async function getStackByName(name: string): Promise<Stack> {
  const s = await findStackByName(name);
  if (!s) throw notFound('Stack not found');
  return s;
}

export async function listStacks(): Promise<Stack[]> {
  return query<Stack>('SELECT * FROM stacks ORDER BY name');
}

export async function listStacksForUser(userId: number, isGlobalAdmin: boolean): Promise<Stack[]> {
  if (isGlobalAdmin) return listStacks();
  return query<Stack>(
    `SELECT s.* FROM stacks s
     JOIN stack_permissions sp ON sp.stack_id = s.id
     WHERE sp.user_id = $1 GROUP BY s.id ORDER BY s.name`,
    [userId]
  );
}

type StackPatch = Partial<
  Pick<
    Stack,
    | 'compose_yaml'
    | 'env_encrypted'
    | 'trusted'
    | 'allow_build'
    | 'auto_redeploy_cron'
    | 'last_deploy_status'
    | 'last_deploy_error'
    | 'last_deployed_at'
  >
>;

export async function updateStack(id: number, patch: StackPatch): Promise<Stack> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const mapping: Record<keyof StackPatch, unknown> = {
    compose_yaml: patch.compose_yaml,
    env_encrypted: patch.env_encrypted,
    trusted: patch.trusted,
    allow_build: patch.allow_build,
    auto_redeploy_cron: patch.auto_redeploy_cron,
    last_deploy_status: patch.last_deploy_status,
    last_deploy_error: patch.last_deploy_error,
    last_deployed_at: patch.last_deployed_at
  };
  for (const [col, val] of Object.entries(mapping)) {
    if (val !== undefined) {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    }
  }
  if (sets.length === 0) {
    const current = await findStackById(id);
    if (!current) throw notFound('Stack not found');
    return current;
  }
  params.push(id);
  sets.push('updated_at = now()');
  const rows = await query<Stack>(
    `UPDATE stacks SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  if (!rows[0]) throw notFound('Stack not found');
  return rows[0];
}

export async function findStackById(id: number): Promise<Stack | null> {
  return queryOne<Stack>('SELECT * FROM stacks WHERE id = $1', [id]);
}

export async function deleteStack(id: number): Promise<void> {
  await query('DELETE FROM stacks WHERE id = $1', [id]);
}

export async function setGrant(stackId: number, userId: number, level: GrantLevel, grantedBy: number): Promise<void> {
  await query(
    `INSERT INTO stack_permissions (stack_id, user_id, level, granted_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (stack_id, user_id) DO UPDATE SET level = $3, granted_by = $4`,
    [stackId, userId, level, grantedBy]
  );
}

export async function removeGrant(stackId: number, userId: number): Promise<void> {
  await query('DELETE FROM stack_permissions WHERE stack_id = $1 AND user_id = $2', [stackId, userId]);
}

export async function listGrants(stackId: number): Promise<StackGrant[]> {
  return query<StackGrant>(
    `SELECT sp.user_id, u.email, u.name, sp.level FROM stack_permissions sp
     JOIN users u ON u.id = sp.user_id WHERE sp.stack_id = $1 ORDER BY u.email`,
    [stackId]
  );
}

export async function levelForUser(stackId: number, userId: number): Promise<GrantLevel | null> {
  const r = await queryOne<{ level: GrantLevel }>(
    'SELECT level FROM stack_permissions WHERE stack_id = $1 AND user_id = $2',
    [stackId, userId]
  );
  return r?.level ?? null;
}

export async function updateStackStatus(id: number, status: DeployStatus, error: string | null): Promise<void> {
  await query(
    `UPDATE stacks SET last_deploy_status = $2, last_deploy_error = $3, last_deployed_at = CASE WHEN $2 = 'success' THEN now() ELSE last_deployed_at END, updated_at = now() WHERE id = $1`,
    [id, status, error]
  );
}
