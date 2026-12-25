/** `docker compose` arguments for a stack: pure functions, shared by every driver that runs the compose CLI. */
import path from 'node:path';
import type { ComposeOperation } from '../environments/types';

export interface ComposeFiles {
  /** Resolves relative paths (`./data`): must be the folder as the Docker host sees it. */
  projectDir: string;
  composeFile: string;
  envFile: string;
}

/** Compose files laid out in one folder, as Docker Web UI writes them. */
export const filesIn = (dir: string, projectDir = dir): ComposeFiles => ({
  projectDir,
  composeFile: path.join(dir, 'docker-compose.yml'),
  envFile: path.join(dir, '.env')
});

/** What compose needs from this process: how to find its plugins, a proxy, certificates. */
const PASSED_ON =
  /^(PATH|HOME|TMPDIR|LANG|LC_\w+|TZ|SSL_CERT_(FILE|DIR)|(https?|no|all)_proxy|BUILDKIT_\w+|DOCKER_BUILDKIT)$/i;

/**
 * The environment for running compose. Compose files can read it with ${VAR}, so it must not hold Docker Web UI's
 * own settings: APP_SECRET and DATABASE_URL would be there for everyone who may edit a stack.
 */
export function composeEnv(own: Record<string, string>, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(from).filter(([k]) => PASSED_ON.test(k))), ...own };
}

/**
 * Arguments for one compose operation. The project name is the stack name, so compose finds the stack's
 * containers, networks and volumes; `.env` is passed explicitly so it is used however compose is invoked.
 */
export function composeArgs(project: string, files: ComposeFiles, op: ComposeOperation): string[] {
  const args = [
    'compose',
    '-p',
    project,
    '--project-directory',
    files.projectDir,
    '-f',
    files.composeFile,
    ...(op.withEnvFile ? ['--env-file', files.envFile] : [])
  ];
  // Also the services of profiles that are off: they could be switched on later.
  if (op.action === 'config') return [...args, '--profile', '*', 'config', '--format', 'json', '--no-path-resolution'];
  if (op.action === 'down') return [...args, 'down'];
  if (op.action === 'pull') return [...args, 'pull', ...(op.ignoreBuildable ? ['--ignore-buildable'] : [])];
  args.push('up', '-d', '--pull', op.pull ?? 'always', '--remove-orphans');
  if (op.build) args.push('--build');
  return args;
}
