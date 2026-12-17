import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parse as parseYamlRaw } from 'yaml';
import { config } from '../config';
import type { Stack } from '../db/repos/stacks';
import * as registriesRepo from '../db/repos/registries';
import * as stacksRepo from '../db/repos/stacks';
import { decryptSecret } from '../lib/crypto';
import { badRequest } from '../lib/errors';
import { driverForStack } from '../environments/registry';
import { LOCAL_ENV_ID } from '../environments/types';
import { composeArgs, filesIn } from './commands';
import { dockerConfigDir } from './paths';
import { parseEnvFile } from '../safecompose/interpolate';
import { validateManifest, manifestIssuesToMessage, type PolicyContext } from '../safecompose/policy';

export { dockerConfigDir };

/** Writes the stack's compose file and .env (null: none) where its environment runs compose. */
export async function ensureStackFiles(
  stack: Pick<Stack, 'name'> & { environment_id?: number | null },
  composeYaml: string,
  envContent: string | null
): Promise<void> {
  await driverForStack(stack).writeStackFiles(stack.name, composeYaml, envContent);
}

/** Writes the local stacks' files at startup; stacks on other hosts get theirs written before each deploy. */
export async function writeAllStackFiles(): Promise<void> {
  for (const stack of await stacksRepo.listStacks(LOCAL_ENV_ID)) {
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
    enabledRegistries: regs.filter((r) => r.enabled).map((r) => r.server_url),
    portRange: config.allowedPortRange,
    publicRegistries: config.publicRegistries
  };
}

/** Refuses a compose file that breaks the safe-compose policy. `env` is the stack's .env, for ${VAR}. */
export async function validateStackYaml(
  stack: Pick<Stack, 'trusted' | 'allow_build'>,
  yaml: string,
  env: string | null
): Promise<void> {
  const ctx = { ...(await policyContextFor(stack)), env: parseEnvFile(env) };
  const { issues } = validateManifest(yaml, ctx);
  if (issues.length) throw badRequest(manifestIssuesToMessage(issues).slice(0, 4000), 'SAFE_COMPOSE_VIOLATION');
}

/**
 * The same check on the file as compose itself resolves it, with every variable, merge and included file in place.
 * Call it once the stack's files are written, right before they are deployed.
 */
export async function validateResolved(stack: Stack, withEnvFile: boolean): Promise<void> {
  if (stack.trusted) return;
  const resolved = await resolvedConfig(stack, withEnvFile);
  const { issues } = validateManifest(resolved, { ...(await policyContextFor(stack)), resolved: true });
  if (issues.length)
    throw badRequest(
      `refused by the safe-compose policy:\n${manifestIssuesToMessage(issues).slice(0, 4000)}`,
      'SAFE_COMPOSE_VIOLATION'
    );
}

/** The stack's compose file as compose resolves it, as JSON. Relative paths stay relative. */
export async function resolvedConfig(stack: Pick<Stack, 'name' | 'environment_id'>, withEnvFile: boolean) {
  const child = driverForStack(stack).runCompose(stack.name, { action: 'config', withEnvFile });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
  child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('close', resolve);
    child.on('error', reject);
  });
  if (code !== 0) throw badRequest(`compose cannot read the file: ${stderr.trim().slice(0, 4000)}`);
  return stdout;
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

/** Docker Hub goes by several names. */
export const DOCKER_HUB_HOSTS = ['docker.io', 'index.docker.io', 'registry-1.docker.io'];

function dockerConfigKeyFor(serverUrl: string): string[] {
  const norm = normalizeServer(serverUrl);
  if (DOCKER_HUB_HOSTS.includes(norm)) {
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

/** The stack's folder as its Docker host sees it: compose file, .env and what `./data` and the like refer to. */
export const stackDirFor = (stack: Pick<Stack, 'name'> & { environment_id?: number | null }) =>
  driverForStack(stack).stackDir(stack.name);

/** The local compose command for a stack (as the local driver runs it); kept for tests and tooling. */
export function buildUpCommand(stack: Stack, opts: ComposeOptions = {}): ComposeCommand {
  return {
    args: composeArgs(stack.name, filesIn(path.join(config.stacksDir, stack.name)), {
      action: 'up',
      pull: opts.pull,
      withEnvFile: !!opts.withEnvFile,
      build: stack.allow_build
    })
  };
}

export function buildDownCommand(stack: Stack, opts: ComposeOptions = {}): ComposeCommand {
  return {
    args: composeArgs(stack.name, filesIn(path.join(config.stacksDir, stack.name)), {
      action: 'down',
      withEnvFile: !!opts.withEnvFile
    })
  };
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
