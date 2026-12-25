/**
 * An environment is one Docker host Docker Web UI manages. Everything that talks to Docker or runs compose goes
 * through the environment's driver, so a new way of reaching a host (SSH today, an agent later) is one new
 * driver, not changes all over the code.
 */
import type { Readable } from 'node:stream';
import type Docker from 'dockerode';

export type EnvironmentKind = 'local' | 'ssh';

/** The environment Docker Web UI runs in; it exists on every install and cannot be removed. */
export const LOCAL_ENV_ID = 1;

/** What a compose run does, independent of how a driver carries it out (local CLI, over SSH, by an agent). */
export interface ComposeOperation {
  /** `pull` only downloads the newest images; `config` only prints the file as compose resolved it, as JSON. */
  action: 'up' | 'down' | 'pull' | 'config';
  /** `up` only: `always` re-pulls every image, `missing` pulls only images not on the host. */
  pull?: 'always' | 'missing';
  /** `pull` only: leave out images that compose could also build. */
  ignoreBuildable?: boolean;
  /** The stack has a .env that compose must read for ${VAR} interpolation. */
  withEnvFile: boolean;
  /** `up` only: build images (the stack's allow-build flag). */
  build?: boolean;
}

/** A running compose command: output streams and its exit, shaped like a child process. */
export interface ComposeProcess {
  stdout: Readable;
  stderr: Readable;
  on(event: 'close', listener: (code: number | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface DriverStatus {
  state: 'connected' | 'connecting' | 'error';
  error?: string;
}

export interface EnvironmentDriver {
  readonly id: number;
  readonly kind: EnvironmentKind;
  /** The host's Docker Engine API. */
  docker(): Docker;
  /** The stack's folder as the host's engine sees it: where `./data` in its compose file points. */
  stackDir(stackName: string): string;
  /** Puts the stack's compose file and .env (null: none) where compose runs. */
  writeStackFiles(stackName: string, composeYaml: string, envContent: string | null): Promise<void>;
  /** Deletes the stack's folder with everything in it. */
  removeStackFiles(stackName: string): Promise<void>;
  /** Runs compose for the stack (its files must have been written). */
  runCompose(stackName: string, op: ComposeOperation): ComposeProcess;
  /** Whether this container is the one Docker Web UI itself runs in (only ever true on the local host). */
  isOwnContainer(containerId: string): boolean;
  status(): DriverStatus;
  close(): Promise<void>;
}
