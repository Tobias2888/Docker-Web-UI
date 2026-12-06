/**
 * One driver per environment, created on first use. Phase 1: only the local host exists; environments from the
 * database (SSH, later agents) plug in here by kind.
 */
import type { FastifyRequest } from 'fastify';
import type Docker from 'dockerode';
import { LocalDriver } from './local';
import { LOCAL_ENV_ID, type EnvironmentDriver } from './types';

const drivers = new Map<number, EnvironmentDriver>();

export function getDriver(envId: number = LOCAL_ENV_ID): EnvironmentDriver {
  let driver = drivers.get(envId);
  if (!driver) {
    if (envId !== LOCAL_ENV_ID) throw new Error(`Unknown environment ${envId}`);
    driver = new LocalDriver();
    drivers.set(envId, driver);
  }
  return driver;
}

/** Drivers created so far (for monitors that watch every connected host). */
export function activeDrivers(): EnvironmentDriver[] {
  if (!drivers.has(LOCAL_ENV_ID)) getDriver(LOCAL_ENV_ID);
  return [...drivers.values()];
}

/** The driver of the environment a stack belongs to. */
export const driverForStack = (stack: { environment_id?: number | null }) =>
  getDriver(stack.environment_id ?? LOCAL_ENV_ID);

/** The environment a request addresses (resolved from its URL in the context plugin). */
export const envIdFor = (req: FastifyRequest): number => req.envId ?? LOCAL_ENV_ID;

export const driverFor = (req: FastifyRequest): EnvironmentDriver => getDriver(envIdFor(req));

/** Shorthand for the Engine API of the environment a request addresses. */
export const dockerFor = (req: FastifyRequest): Docker => driverFor(req).docker();
