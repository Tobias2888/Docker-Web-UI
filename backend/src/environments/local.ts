/** The Docker host Docker Web UI runs on: its socket, the compose CLI, and stack files in STACKS_DIR. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Docker from 'dockerode';
import { config } from '../config';
import { AppError, badRequest } from '../lib/errors';
import { composeArgs, composeEnv, filesIn } from '../compose/commands';
import { dockerConfigDir } from '../compose/paths';
import type { ComposeOperation, ComposeProcess, DriverStatus, EnvironmentDriver } from './types';
import { LOCAL_ENV_ID } from './types';

/** Inside a container the hostname is the container id's prefix: how Docker Web UI recognizes itself. */
const ownHostname = os.hostname();

export class LocalDriver implements EnvironmentDriver {
  readonly id = LOCAL_ENV_ID;
  readonly kind = 'local' as const;
  private readonly client: Docker;

  constructor(private readonly socketPath = config.dockerSocket) {
    this.client = new Docker({ socketPath });
  }

  docker(): Docker {
    return this.client;
  }

  stackDir(stackName: string): string {
    const root = path.resolve(config.stacksDir);
    const dir = path.resolve(root, stackName);
    if (!dir.startsWith(root + path.sep)) throw badRequest('stack path outside directory');
    return dir;
  }

  async writeStackFiles(stackName: string, composeYaml: string, envContent: string | null): Promise<void> {
    const files = filesIn(this.stackDir(stackName));
    try {
      await fs.mkdir(files.projectDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(files.composeFile, composeYaml, { mode: 0o600 });
      if (envContent !== null) await fs.writeFile(files.envFile, envContent, { mode: 0o600 });
      else await fs.rm(files.envFile, { force: true });
    } catch (err) {
      throw stackDirError(err);
    }
  }

  async removeStackFiles(stackName: string): Promise<void> {
    await fs.rm(this.stackDir(stackName), { recursive: true, force: true });
  }

  runCompose(stackName: string, op: ComposeOperation): ComposeProcess {
    return spawn('docker', composeArgs(stackName, filesIn(this.stackDir(stackName)), op), {
      cwd: config.stacksDir,
      env: composeEnv({ DOCKER_CONFIG: dockerConfigDir, DOCKER_HOST: `unix://${this.socketPath}` })
    });
  }

  isOwnContainer(containerId: string): boolean {
    return ownHostname.length >= 12 && containerId.startsWith(ownHostname);
  }

  status(): DriverStatus {
    return { state: 'connected' };
  }

  async close(): Promise<void> {}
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
