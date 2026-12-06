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
  if (op.action === 'down') return [...args, 'down'];
  args.push('up', '-d', '--pull', op.pull ?? 'always', '--remove-orphans');
  if (op.build) args.push('--build');
  return args;
}
