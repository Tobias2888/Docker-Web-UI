import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { parse as parseYamlRaw } from 'yaml';
import { config } from '../config';
import type { Stack } from '../db/repos/stacks';
import * as registriesRepo from '../db/repos/registries';
import * as stacksRepo from '../db/repos/stacks';
import { decryptSecret } from '../lib/crypto';
import { AppError, badRequest } from '../lib/errors';
import { validateManifest, manifestIssuesToMessage, type PolicyContext } from '../safecompose/policy';

export interface ProjectFile {
  stackDir: string;
  composeFile: string;
  envFile: string;
}

export const dockerConfigDir = path.join(config.dataDir, 'docker-config');

export async function ensureStackFiles(
  stack: Stack,
  composeYaml: string,
  envContent: string | null
): Promise<ProjectFile> {
  const stackDir = path.join(config.stacksDir, stack.name);
  const safeDir = path.resolve(config.stacksDir);
  const resolved = path.resolve(stackDir);
  if (!resolved.startsWith(safeDir + path.sep)) throw badRequest('stack path outside directory');
  const composeFile = path.join(resolved, 'docker-compose.yml');
  const envFile = path.join(resolved, '.env');
  try {
    await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
    await fs.writeFile(composeFile, composeYaml, { mode: 0o600 });
    if (envContent !== null) await fs.writeFile(envFile, envContent, { mode: 0o600 });
    else await fs.rm(envFile, { force: true });
  } catch (err) {
    throw stackDirError(err);
  }
  return { stackDir: resolved, composeFile, envFile };
}

/** A file-system error in STACKS_DIR as a message an admin can act on, instead of a bare 500. */
function stackDirError(err: unknown): unknown {
  const e = err as NodeJS.ErrnoException;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (e?.code === 'EACCES' || e?.code === 'EPERM')
    return new AppError(
      500,
      'STACKS_DIR_NOT_WRITABLE',
      `Docker Web UI cannot write to its stack folder ${config.stacksDir}: permission denied (${e.path ?? ''}). ` +
        `Make the folder writable for the app's user${uid !== null ? ` (uid ${uid})` : ''}, e.g. on the host: ` +
        `sudo chown ${uid ?? '<uid>'} ${config.stacksDir}, or restart the app so its entrypoint can fix it.`
    );
  if (e?.code === 'EROFS')
    return new AppError(500, 'STACKS_DIR_NOT_WRITABLE', `The stack folder ${config.stacksDir} is mounted read-only.`);
  if (e?.code === 'ENOSPC')
    return new AppError(500, 'STACKS_DIR_FULL', `No space left on the device holding ${config.stacksDir}.`);
  return err;
}

export async function writeAllStackFiles(): Promise<void> {
  for (const stack of await stacksRepo.listStacks()) {
    await ensureStackFiles(stack, stack.compose_yaml, envContentFor(stack));
  }
}

export function envContentFor(stack: Stack): string | null {
  if (!stack.env_encrypted) return null;
  try {
    return decryptSecret(stack.env_encrypted, config.appSecret);
  } catch {
    return null;
  }
}

export async function policyContextFor(stack: Pick<Stack, 'trusted' | 'allow_build'>): Promise<PolicyContext> {
  const regs = await registriesRepo.listRegistries();
  return {
    trusted: stack.trusted,
    allowBuild: stack.allow_build,
    enabledRegistries: regs.filter((r) => r.enabled && r.token_enc).map((r) => r.server_url),
    portRange: config.allowedPortRange,
    publicRegistries: config.publicRegistries
  };
}

export async function validateStackYaml(stack: Pick<Stack, 'trusted' | 'allow_build'>, yaml: string): Promise<void> {
  const ctx = await policyContextFor(stack);
  const { issues } = validateManifest(yaml, ctx);
  if (issues.length) throw badRequest(manifestIssuesToMessage(issues).slice(0, 4000), 'SAFE_COMPOSE_VIOLATION');
}

export async function syncDockerConfig(): Promise<void> {
  await fs.mkdir(dockerConfigDir, { recursive: true, mode: 0o700 });
  const regs = await registriesRepo.listRegistries();
  const auths: Record<string, { auth: string }> = {};
  for (const r of regs) {
    // A disabled registry must not send its credentials: wrong ones break even public pulls from that host.
    if (!r.enabled || !r.token_enc || !r.username) continue;
    let token = '';
    try {
      token = decryptSecret(r.token_enc, config.appSecret);
    } catch {
      continue;
    }
    const key = dockerConfigKeyFor(r.server_url);
    for (const k of key) {
      auths[k] = { auth: Buffer.from(`${r.username}:${token}`).toString('base64') };
    }
  }
  const payload = { auths };
  await fs.writeFile(path.join(dockerConfigDir, 'config.json'), JSON.stringify(payload), { mode: 0o600 });
}

function dockerConfigKeyFor(serverUrl: string): string[] {
  const norm = normalizeServer(serverUrl);
  if (['docker.io', 'index.docker.io', 'registry-1.docker.io'].includes(norm)) {
    return ['https://index.docker.io/v1/'];
  }
  return [`https://${norm}`];
}

export function normalizeServer(url: string): string {
  let s = url.trim().toLowerCase().replace(/\/+$/, '');
  if (s.includes('://')) {
    try {
      return new URL(s).host;
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    }
  }
  return s;
}

export interface ComposeCommand {
  args: string[];
  env?: Record<string, string>;
}

export type PullPolicy = 'always' | 'missing';

export interface ComposeOptions {
  /** The stack has a .env (written by ensureStackFiles) that compose must read for ${VAR} interpolation. */
  withEnvFile?: boolean;
  /** `always` re-pulls every image (default), `missing` only pulls images that are not present locally. */
  pull?: PullPolicy;
}

/** The stack's own folder: compose file, .env and any files its relative paths (./data, ./config) refer to. */
export const stackDirFor = (stackName: string) => path.join(config.stacksDir, stackName);

/**
 * Arguments that select the stack's files. The project directory is the stack's own folder, so
 * relative paths stay inside it; `.env` is still passed explicitly so it is used however compose is invoked.
 */
function projectArgs(stack: Stack, opts: ComposeOptions): string[] {
  const dir = stackDirFor(stack.name);
  return [
    'compose',
    '-p',
    stack.name,
    '--project-directory',
    dir,
    '-f',
    path.join(dir, 'docker-compose.yml'),
    ...(opts.withEnvFile ? ['--env-file', path.join(dir, '.env')] : [])
  ];
}

export function buildUpCommand(stack: Stack, opts: ComposeOptions = {}): ComposeCommand {
  const args = [...projectArgs(stack, opts), 'up', '-d', '--pull', opts.pull ?? 'always', '--remove-orphans'];
  if (stack.allow_build) args.push('--build');
  return { args };
}

export function buildDownCommand(stack: Stack, opts: ComposeOptions = {}): ComposeCommand {
  return { args: [...projectArgs(stack, opts), 'down'] };
}

export type CommandStream = ChildProcessWithoutNullStreams;

export function runCommand(cmd: ComposeCommand): CommandStream {
  const child = spawn('docker', cmd.args, {
    cwd: config.stacksDir,
    env: { ...process.env, DOCKER_CONFIG: dockerConfigDir, DOCKER_HOST: `unix://${config.dockerSocket}`, ...cmd.env }
  });
  return child;
}

export function setDockerConfigEnv(): void {
  process.env.DOCKER_CONFIG = dockerConfigDir;
}

/** Parses a compose file without validating it; returns null if it is not a YAML mapping. */
export function parseManifestSafe(yamlText: string): Record<string, unknown> | null {
  try {
    const doc: unknown = parseYamlRaw(yamlText);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function ensureDockerGroupSocketNote(): void {
  void os;
}
