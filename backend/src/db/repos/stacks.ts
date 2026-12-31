import { query, queryOne } from '../pool';
import { notFound, unprocessable } from '../../lib/errors';

export const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type GrantLevel = 'view' | 'deploy' | 'manage' | 'admin';
export type DeployStatus = 'idle' | 'running' | 'success' | 'failed';

export interface Stack {
  id: number;
  /** The Docker host the stack runs on (environments table); 1 is the local host. */
  environment_id: number;
  name: string;
  owner_id: number | null;
  compose_yaml: string;
  env_encrypted: string | null;
  trusted: boolean;
  allow_build: boolean;
  /** AI agents (MCP) may read and change the .env values, within their token's access. */
  mcp_env_access: boolean;
  auto_redeploy_cron: string | null;
  /** The time zone of that schedule; null for the server's. */
  auto_redeploy_timezone: string | null;
  /** When volumes are backed up; null: only by hand and before updates. */
  backup_cron: string | null;
  backup_timezone: string | null;
  /** Before every pull & redeploy, however it was started. */
  backup_before_update: boolean;
  /** Pause the containers while their volumes are read. */
  backup_pause: boolean;
  /** How many scheduled backups are kept, and how many from before an update. */
  backup_keep: number;
  backup_keep_updates: number;
  /** Volumes left out. */
  backup_exclude: string[];
  /** Host folders outside the stack's own one that are backed up too. */
  backup_include: string[];
  /** Backups are also copied to the storage locations. */
  backup_offsite: boolean;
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
  /** Defaults to the local host. */
  environmentId?: number;
  name: string;
  ownerId: number | null;
  composeYaml: string;
  envEncrypted: string | null;
  trusted?: boolean;
  allowBuild?: boolean;
}): Promise<Stack> {
  if (!STACK_NAME_RE.test(input.name)) throw unprocessable('Invalid stack name');
  const rows = await query<Stack>(
    `INSERT INTO stacks (name, owner_id, compose_yaml, env_encrypted, trusted, allow_build, environment_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      input.name,
      input.ownerId,
      input.composeYaml,
      input.envEncrypted,
      input.trusted ?? false,
      input.allowBuild ?? false,
      input.environmentId ?? 1
    ]
  );
  return rows[0];
}

/** The stack `name` in an environment (names are unique per environment, not globally). */
export async function findStack(environmentId: number, name: string): Promise<Stack | null> {
  return queryOne<Stack>('SELECT * FROM stacks WHERE environment_id = $1 AND name = $2', [environmentId, name]);
}

export async function getStack(environmentId: number, name: string): Promise<Stack> {
  const s = await findStack(environmentId, name);
  if (!s) throw notFound('Stack not found');
  return s;
}

/** Every stack with this name, across environments. */
export async function findStacksNamed(name: string): Promise<Stack[]> {
  return query<Stack>('SELECT * FROM stacks WHERE name = $1 ORDER BY environment_id', [name]);
}

/** All stacks, or only those of one environment. */
export async function listStacks(environmentId?: number): Promise<Stack[]> {
  return environmentId === undefined
    ? query<Stack>('SELECT * FROM stacks ORDER BY name, environment_id')
    : query<Stack>('SELECT * FROM stacks WHERE environment_id = $1 ORDER BY name', [environmentId]);
}

/** The stacks a user may see (all for global roles), optionally only those of one environment. */
export async function listStacksForUser(
  userId: number,
  isGlobalAdmin: boolean,
  environmentId?: number
): Promise<Stack[]> {
  if (isGlobalAdmin) return listStacks(environmentId);
  return query<Stack>(
    `SELECT s.* FROM stacks s
     JOIN stack_permissions sp ON sp.stack_id = s.id
     WHERE sp.user_id = $1 AND ($2::bigint IS NULL OR s.environment_id = $2)
     GROUP BY s.id ORDER BY s.name`,
    [userId, environmentId ?? null]
  );
}

type StackPatch = Partial<
  Pick<
    Stack,
    | 'compose_yaml'
    | 'env_encrypted'
    | 'trusted'
    | 'allow_build'
    | 'mcp_env_access'
    | 'auto_redeploy_cron'
    | 'auto_redeploy_timezone'
    | 'backup_cron'
    | 'backup_timezone'
    | 'backup_before_update'
    | 'backup_pause'
    | 'backup_keep'
    | 'backup_keep_updates'
    | 'backup_exclude'
    | 'backup_include'
    | 'backup_offsite'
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
    mcp_env_access: patch.mcp_env_access,
    auto_redeploy_cron: patch.auto_redeploy_cron,
    auto_redeploy_timezone: patch.auto_redeploy_timezone,
    backup_cron: patch.backup_cron,
    backup_timezone: patch.backup_timezone,
    backup_before_update: patch.backup_before_update,
    backup_pause: patch.backup_pause,
    backup_keep: patch.backup_keep,
    backup_keep_updates: patch.backup_keep_updates,
    backup_exclude: patch.backup_exclude,
    backup_include: patch.backup_include,
    backup_offsite: patch.backup_offsite,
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

/** Every managed stack on a server by name, with the level the user was granted on it (null: no grant). */
export async function grantLevelsForUser(
  userId: number,
  environmentId: number
): Promise<Map<string, GrantLevel | null>> {
  const rows = await query<{ name: string; level: GrantLevel | null }>(
    `SELECT s.name, sp.level FROM stacks s
     LEFT JOIN stack_permissions sp ON sp.stack_id = s.id AND sp.user_id = $1
     WHERE s.environment_id = $2`,
    [userId, environmentId]
  );
  return new Map(rows.map((r) => [r.name, r.level]));
}

export async function updateStackStatus(id: number, status: DeployStatus, error: string | null): Promise<void> {
  await query(
    `UPDATE stacks SET last_deploy_status = $2, last_deploy_error = $3, last_deployed_at = CASE WHEN $2 = 'success' THEN now() ELSE last_deployed_at END, updated_at = now() WHERE id = $1`,
    [id, status, error]
  );
}
