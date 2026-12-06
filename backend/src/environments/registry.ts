/**
 * One driver per environment. Drivers for the environments in the database are created at startup
 * (`loadEnvironmentDrivers`) and rebuilt or dropped when an admin changes an environment. A new kind of
 * connection is one more case in `createDriver`.
 */
import type { FastifyRequest } from 'fastify';
import type Docker from 'dockerode';
import { config } from '../config';
import { decryptSecret } from '../lib/crypto';
import { badRequest } from '../lib/errors';
import { listEnvironments, type Environment } from '../db/repos/environments';
import { LocalDriver } from './local';
import { SshDriver, type SshConfig } from './ssh';
import { LOCAL_ENV_ID, type EnvironmentDriver } from './types';

const drivers = new Map<number, EnvironmentDriver>();

/** Encrypted driver secrets, as stored in `environments.secrets_enc`. */
export interface EnvironmentSecrets {
  privateKey?: string;
}

export function readSecrets(env: Pick<Environment, 'secrets_enc'>): EnvironmentSecrets {
  if (!env.secrets_enc) return {};
  try {
    return JSON.parse(decryptSecret(env.secrets_enc, config.appSecret)) as EnvironmentSecrets;
  } catch {
    return {};
  }
}

function createDriver(env: Environment): EnvironmentDriver {
  switch (env.kind) {
    case 'local':
      return new LocalDriver();
    case 'ssh':
      return new SshDriver(env.id, env.config as unknown as SshConfig, readSecrets(env).privateKey ?? '');
    default:
      throw new Error(`Unsupported environment kind '${String(env.kind)}'`);
  }
}

export function getDriver(envId: number = LOCAL_ENV_ID): EnvironmentDriver {
  let driver = drivers.get(envId);
  if (!driver && envId === LOCAL_ENV_ID) {
    driver = new LocalDriver();
    drivers.set(envId, driver);
  }
  if (!driver) throw badRequest('This server is disabled or unknown');
  return driver;
}

/** Creates the drivers of all enabled environments (at startup). */
export async function loadEnvironmentDrivers(): Promise<void> {
  for (const env of await listEnvironments()) if (env.enabled) await refreshDriver(env);
}

/** (Re)creates an environment's driver after it changed; a disabled environment gets none. */
export async function refreshDriver(env: Environment): Promise<void> {
  await dropDriver(env.id);
  if (env.enabled) drivers.set(env.id, createDriver(env));
}

export async function dropDriver(envId: number): Promise<void> {
  const old = drivers.get(envId);
  if (!old || envId === LOCAL_ENV_ID) return;
  drivers.delete(envId);
  await old.close().catch(() => {});
}

/** Drivers that exist (enabled environments), for monitors that watch every host. */
export function activeDrivers(): EnvironmentDriver[] {
  if (!drivers.has(LOCAL_ENV_ID)) getDriver(LOCAL_ENV_ID);
  return [...drivers.values()];
}

/** Drivers whose host is reachable right now. */
export const connectedDrivers = () => activeDrivers().filter((d) => d.status().state === 'connected');

/** The driver of the environment a stack belongs to. */
export const driverForStack = (stack: { environment_id?: number | null }) =>
  getDriver(stack.environment_id ?? LOCAL_ENV_ID);

/** The environment a request addresses (resolved from its URL in the context plugin). */
export const envIdFor = (req: FastifyRequest): number => req.envId ?? LOCAL_ENV_ID;

export const driverFor = (req: FastifyRequest): EnvironmentDriver => getDriver(envIdFor(req));

/** Shorthand for the Engine API of the environment a request addresses. */
export const dockerFor = (req: FastifyRequest): Docker => driverFor(req).docker();
