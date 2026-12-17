import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function dockerPath(): string {
  return process.env.TEST_DOCKER_CLI || 'docker';
}

export function dockerSocket(): string {
  const env = process.env.TEST_DOCKER_SOCKET || process.env.DOCKER_SOCKET;
  if (env && fs.existsSync(env)) return env;
  if (fs.existsSync('/var/run/docker.sock')) return '/var/run/docker.sock';
  const desktop = path.join(os.homedir(), '.docker', 'desktop', 'docker.sock');
  if (fs.existsSync(desktop)) return desktop;
  return '/var/run/docker.sock';
}

export function daemonOk(): boolean {
  try {
    execFileSync(dockerPath(), ['info'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function dockerPull(ref: string): boolean {
  try {
    execFileSync(dockerPath(), ['pull', ref], { stdio: 'ignore', timeout: 120000 });
    return true;
  } catch {
    return false;
  }
}

export function dockerRun(opts: { name: string; image: string; cmd: string[]; env?: string[] }): boolean {
  try {
    const args = ['run', '-d', '--name', opts.name];
    for (const e of opts.env ?? []) args.push('-e', e);
    args.push(opts.image, ...opts.cmd);
    execFileSync(dockerPath(), args, { stdio: 'ignore', timeout: 60000 });
    return true;
  } catch {
    return false;
  }
}

export function dockerRm(name: string): void {
  try {
    execFileSync(dockerPath(), ['rm', '-f', '-v', name], { stdio: 'ignore' });
  } catch {
    // container did not exist
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

let pending: Array<() => void> = [];

export function onCleanup(fn: () => void): void {
  pending.push(fn);
}

export async function runCleanup(): Promise<void> {
  for (const fn of pending.reverse()) {
    try {
      fn();
    } catch {
      // keep running the remaining cleanups
    }
  }
  pending = [];
}

async function waitFor(attempts: number, ms: number, probe: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await probe()) return true;
    await new Promise((r) => setTimeout(r, ms));
  }
  return false;
}

export interface Postgres {
  url: string;
  container: string;
}

export async function provisionPostgres(): Promise<Postgres> {
  const port = await freePort();
  const name = `dwui-it-pg-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  await dockerRm(name);
  execFileSync(
    dockerPath(),
    [
      'run',
      '-d',
      '--name',
      name,
      '-e',
      'POSTGRES_USER=dwui',
      '-e',
      'POSTGRES_PASSWORD=dwui',
      '-e',
      'POSTGRES_DB=dwui',
      '-p',
      `127.0.0.1:${port}:5432`,
      'postgres:17-alpine'
    ],
    { stdio: 'ignore' }
  );
  const ready = await waitFor(60, 1000, () => {
    try {
      execFileSync(dockerPath(), ['exec', name, 'pg_isready', '-U', 'dwui'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
  if (!ready) {
    dockerRm(name);
    throw new Error('postgres test container not ready');
  }
  onCleanup(() => dockerRm(name));
  return { url: `postgres://dwui:dwui@127.0.0.1:${port}/dwui`, container: name };
}

export interface ServerHandle {
  url: string;
  wsUrl: string;
  pid: number;
  dataDir: string;
  appSecret: string;
  /** Everything the server wrote to stdout / stderr so far. */
  logs: () => string;
}

export async function bootServer(opts: {
  databaseUrl: string;
  port: number;
  dockerSocket: string;
  /** To start again where another server stopped. */
  dataDir?: string;
  appSecret?: string;
}): Promise<ServerHandle> {
  const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dwui-it-data-'));
  const appSecret = opts.appSecret ?? crypto.randomBytes(32).toString('hex');
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(opts.port),
    DATABASE_URL: opts.databaseUrl,
    APP_SECRET: appSecret,
    DATA_DIR: dataDir,
    DOCKER_SOCKET: opts.dockerSocket,
    // Every test client shares 127.0.0.1, so the whole suite would count against one client's limit.
    RATE_LIMIT_PER_MINUTE: '100000'
  };
  const tsxCli = path.resolve(__dirname, '..', '..', 'node_modules', '.bin', 'tsx');
  const child = spawn(tsxCli, [path.resolve(__dirname, '..', '..', 'src', 'server.ts')], {
    cwd: path.resolve(__dirname, '..', '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', (b: Buffer) => (logs += b.toString()));
  child.stderr.on('data', (b: Buffer) => (logs += b.toString()));
  const handle: ServerHandle = {
    url: `http://127.0.0.1:${opts.port}`,
    wsUrl: `ws://127.0.0.1:${opts.port}`,
    pid: child.pid!,
    dataDir,
    appSecret,
    logs: () => logs
  };
  const up = await waitFor(90, 1000, async () => {
    try {
      const res = await fetch(`${handle.url}/healthz`);
      return res.ok;
    } catch {
      return false;
    }
  });
  if (!up) {
    child.kill('SIGKILL');
    throw new Error(`server did not boot:\n${logs}`);
  }
  onCleanup(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
  });
  return handle;
}

export async function waitForCondition(
  probe: () => Promise<boolean> | boolean,
  timeoutMs = 70000,
  ms = 500
): Promise<void> {
  const ok = await waitFor(Math.ceil(timeoutMs / ms), ms, probe);
  if (!ok) throw new Error('condition not met within timeout');
}
