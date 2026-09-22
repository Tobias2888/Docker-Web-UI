import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { parse as parseYamlRaw } from 'yaml';
import { config } from '../config';
import type { Stack } from '../db/repos/stacks';
import * as registriesRepo from '../db/repos/registries';
import { decryptSecret } from '../lib/crypto';
import { badRequest } from '../lib/errors';
import { validateManifest, manifestIssuesToMessage, type PolicyContext } from '../safecompose/policy';

export interface ProjectFile {
  stackDir: string;
  composeFile: string;
  envFile: string;
}

export const dockerConfigDir = path.join(config.dataDir, 'docker-config');

export async function ensureStackFiles(stack: Stack, composeYaml: string, envContent: string | null): Promise<ProjectFile> {
  const stackDir = path.join(config.stacksDir, stack.name);
  const safeDir = path.resolve(config.stacksDir);
  const resolved = path.resolve(stackDir);
  if (!resolved.startsWith(safeDir + path.sep)) throw badRequest('stack path outside directory');
  await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
  const composeFile = path.join(resolved, 'docker-compose.yml');
  const envFile = path.join(resolved, '.env');
  await fs.writeFile(composeFile, composeYaml, { mode: 0o600 });
  if (envContent !== null) await fs.writeFile(envFile, envContent, { mode: 0o600 });
  else await fs.rm(envFile, { force: true });
  return { stackDir: resolved, composeFile, envFile };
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
  const auths: Record<string, any> = {};
  for (const r of regs) {
    if (!r.token_enc || !r.username) continue;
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

export function buildUpCommand(stack: Stack): ComposeCommand {
  const args = ['compose', '-p', stack.name, '--project-directory', config.stacksDir, '-f', path.join(config.stacksDir, stack.name, 'docker-compose.yml'), 'up', '-d', '--pull', 'always', '--remove-orphans'];
  if (stack.allow_build) args.push('--build');
  return { args };
}

export function buildDownCommand(stack: Stack): ComposeCommand {
  return {
    args: ['compose', '-p', stack.name, '--project-directory', config.stacksDir, '-f', path.join(config.stacksDir, stack.name, 'docker-compose.yml'), 'down']
  };
}

export type CommandStream = ChildProcessByStdio<null, any, any>;

export function runCommand(cmd: ComposeCommand): CommandStream {
  const child = spawn('docker', cmd.args, {
    cwd: config.stacksDir,
    env: { ...process.env, DOCKER_CONFIG: dockerConfigDir, DOCKER_HOST: `unix://${config.dockerSocket}`, ...cmd.env }
  });
  return child as unknown as CommandStream;
}

export function setDockerConfigEnv(): void {
  process.env.DOCKER_CONFIG = dockerConfigDir;
}

export function parseManifestSafe(yamlText: string): any {
  try {
    return parseYamlRaw(yamlText);
  } catch {
    return null;
  }
}

export function ensureDockerGroupSocketNote(): void {
  void os;
}