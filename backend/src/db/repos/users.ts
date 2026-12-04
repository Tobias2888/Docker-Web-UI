import { query, queryOne } from '../pool';
import { conflict, notFound } from '../../lib/errors';

export type Role = 'admin' | 'global_operator' | 'global_auditor' | 'stack_member';

export interface User {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  role: Role;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  last_login_at: Date | null;
}

export interface PublicUser {
  id: number;
  email: string;
  name: string;
  role: Role;
  is_active: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

export const toPublic = (u: User): PublicUser => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  is_active: u.is_active,
  created_at: u.created_at,
  last_login_at: u.last_login_at
});

export async function countUsers(): Promise<number> {
  const r = await queryOne<{ c: string }>('SELECT count(*) as c FROM users');
  return Number(r?.c ?? 0);
}

export async function createUser(input: {
  email: string;
  name: string;
  passwordHash: string;
  role?: Role;
}): Promise<User> {
  const rows = await query<User>(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING *`,
    [input.email.toLowerCase().trim(), input.name.trim(), input.passwordHash, input.role ?? 'stack_member']
  );
  if (!rows[0]) throw conflict('Could not create user');
  return rows[0];
}

export async function findByEmail(email: string): Promise<User | null> {
  return queryOne<User>('SELECT * FROM users WHERE lower(email) = $1', [email.toLowerCase().trim()]);
}

export async function findById(id: number): Promise<User | null> {
  return queryOne<User>('SELECT * FROM users WHERE id = $1', [id]);
}

export async function listUsers(): Promise<PublicUser[]> {
  const rows = await query<User>('SELECT * FROM users ORDER BY id');
  return rows.map(toPublic);
}

export async function updateUser(
  id: number,
  patch: { name?: string; email?: string; role?: Role; passwordHash?: string; isActive?: boolean }
): Promise<User> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    params.push(patch.name);
    sets.push(`name = $${params.length}`);
  }
  if (patch.email !== undefined) {
    params.push(patch.email.toLowerCase().trim());
    sets.push(`email = $${params.length}`);
  }
  if (patch.role !== undefined) {
    params.push(patch.role);
    sets.push(`role = $${params.length}`);
  }
  if (patch.passwordHash !== undefined) {
    params.push(patch.passwordHash);
    sets.push(`password_hash = $${params.length}`);
  }
  if (patch.isActive !== undefined) {
    params.push(patch.isActive);
    sets.push(`is_active = $${params.length}`);
  }
  if (sets.length === 0) return (await findById(id))!;
  params.push(id);
  sets.push(`updated_at = now()`);
  const rows = await query<User>(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  if (!rows[0]) throw notFound('User not found');
  return rows[0];
}

export async function touchLogin(id: number): Promise<void> {
  await query('UPDATE users SET last_login_at = now() WHERE id = $1', [id]);
}

export async function deleteUser(id: number): Promise<void> {
  await query('DELETE FROM users WHERE id = $1', [id]);
}
