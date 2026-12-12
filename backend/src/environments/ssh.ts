/**
 * A Docker host reached over SSH. Nothing is installed on the host: one SSH connection per environment
 * (key auth, pinned host key) forwards the remote Docker socket to a local unix socket, which dockerode and
 * the compose CLI use like the local one. Stack files go to the remote stacks folder over SFTP; compose runs
 * here on a local copy with the remote folder as project directory, so `./data` points at the remote path.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Docker from 'dockerode';
import { Client, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { config } from '../config';
import { badRequest } from '../lib/errors';
import { composeArgs, composeEnv, filesIn } from '../compose/commands';
import { dockerConfigDir } from '../compose/paths';
import type { ComposeOperation, ComposeProcess, DriverStatus, EnvironmentDriver } from './types';

/** Settings of an SSH environment (stored in `environments.config`). */
export interface SshConfig {
  host: string;
  port: number;
  username: string;
  /** SHA-256 of the host key, base64 (as `ssh-keygen -lf` shows it, without the `SHA256:` prefix). */
  hostKey?: string;
  /** Absolute folder on the host for stack folders (compose file, .env, ./data …). */
  stacksDir: string;
  /** The Docker socket on the host. */
  dockerSocket: string;
  /** The public half of the key, to show again for authorized_keys. */
  publicKey?: string;
  /** Address browsers use for links to published ports, if not `host` (e.g. a DNS name). */
  publicHost?: string;
}

const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KEEPALIVE_MS = 15_000;
const MAX_BACKOFF_MS = 60_000;

/** `SHA256` fingerprint of a raw host key, as OpenSSH prints it (base64 without padding). */
export const fingerprintOf = (key: Buffer) =>
  crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

export function connectConfig(cfg: SshConfig, privateKey: string): ConnectConfig {
  return {
    host: cfg.host,
    port: cfg.port || 22,
    username: cfg.username,
    privateKey,
    readyTimeout: 15_000,
    keepaliveInterval: KEEPALIVE_MS,
    keepaliveCountMax: 3,
    // Never talk to a host whose key is not the pinned one (that is what a man in the middle looks like).
    hostVerifier: (key: Buffer) => !!cfg.hostKey && fingerprintOf(key) === cfg.hostKey
  };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class SshDriver implements EnvironmentDriver {
  readonly kind = 'ssh' as const;
  private client: Client | null = null;
  private ready: Promise<Client> | null = null;
  private state: DriverStatus = { state: 'connecting' };
  private backoff = 1000;
  private retry: NodeJS.Timeout | null = null;
  private closed = false;
  private server: net.Server | null = null;
  private readonly socketPath: string;
  private readonly mirrorRoot: string;
  private readonly api: Docker;

  constructor(
    readonly id: number,
    private readonly cfg: SshConfig,
    private readonly privateKey: string
  ) {
    this.socketPath = path.join(config.dataDir, 'env-sockets', `${id}.sock`);
    this.mirrorRoot = path.join(config.dataDir, 'env-mirror', String(id));
    this.api = new Docker({ socketPath: this.socketPath });
    this.listen();
    void this.connect().catch(() => {});
  }

  // ---- connection ----

  /** The SSH connection, (re)connecting if needed. */
  private connect(): Promise<Client> {
    if (this.ready) return this.ready;
    if (!this.cfg.hostKey) {
      this.state = { state: 'error', error: 'Host key not confirmed yet: test the connection and trust the key' };
      return Promise.reject(new Error(this.state.error));
    }
    this.state = { state: 'connecting' };
    const client = new Client();
    this.ready = new Promise<Client>((resolve, reject) => {
      client
        .on('ready', () => {
          this.client = client;
          this.state = { state: 'connected' };
          this.backoff = 1000;
          resolve(client);
        })
        .on('error', (err) => {
          this.state = { state: 'error', error: describeSshError(err) };
          reject(err);
        })
        .on('close', () => {
          if (this.client === client) this.client = null;
          this.ready = null;
          if (this.state.state === 'connected') this.state = { state: 'connecting', error: 'connection lost' };
          this.scheduleReconnect();
        })
        .connect(connectConfig(this.cfg, this.privateKey));
    });
    return this.ready;
  }

  private scheduleReconnect() {
    if (this.closed || this.retry) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.connect().catch(() => {});
    }, wait);
    this.retry.unref?.();
  }

  /** The local socket: every connection is piped to the remote Docker socket through the SSH connection. */
  private listen() {
    fsSync.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    fsSync.rmSync(this.socketPath, { force: true });
    this.server = net.createServer((local) => {
      local.on('error', () => {});
      this.connect()
        .then(
          (client) =>
            new Promise<void>((resolve, reject) =>
              client.openssh_forwardOutStreamLocal(this.cfg.dockerSocket, (err, remote) => {
                if (err) return reject(err);
                local.pipe(remote).pipe(local);
                remote.on('error', () => local.destroy());
                local.on('close', () => remote.end());
                resolve();
              })
            )
        )
        .catch(() => local.destroy());
    });
    this.server.on('error', () => {});
    this.server.listen(this.socketPath, () => {
      fsSync.chmodSync(this.socketPath, 0o600);
    });
  }

  private async sftp(): Promise<SFTPWrapper> {
    const client = await this.connect();
    return new Promise((resolve, reject) => client.sftp((err, s) => (err ? reject(err) : resolve(s))));
  }

  /** Runs a command on the host; resolves with its output, rejects on a non-zero exit. */
  private async exec(command: string): Promise<string> {
    const client = await this.connect();
    return new Promise((resolve, reject) =>
      client.exec(command, (err, stream) => {
        if (err) return reject(err);
        let out = '';
        let errOut = '';
        stream.on('data', (d: Buffer) => (out += d.toString()));
        stream.stderr.on('data', (d: Buffer) => (errOut += d.toString()));
        stream.on('close', (code: number | null) =>
          code === 0 ? resolve(out) : reject(new Error(errOut.trim() || `exit code ${code}`))
        );
      })
    );
  }

  // ---- EnvironmentDriver ----

  docker(): Docker {
    return this.api;
  }

  stackDir(stackName: string): string {
    if (!STACK_NAME_RE.test(stackName)) throw badRequest('Invalid stack name');
    return path.posix.join(this.cfg.stacksDir, stackName);
  }

  async writeStackFiles(stackName: string, composeYaml: string, envContent: string | null): Promise<void> {
    const remote = filesIn(this.stackDir(stackName));
    // The local copy is what compose reads; the remote one is what the stack's folder on the host holds.
    const local = filesIn(path.join(this.mirrorRoot, stackName));
    await fs.mkdir(local.projectDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(local.composeFile, composeYaml, { mode: 0o600 });
    if (envContent !== null) await fs.writeFile(local.envFile, envContent, { mode: 0o600 });
    else await fs.rm(local.envFile, { force: true });

    try {
      await this.exec(`mkdir -p -m 700 -- ${quote(remote.projectDir)}`);
      const sftp = await this.sftp();
      try {
        await sftpWrite(sftp, remote.composeFile, composeYaml);
        if (envContent !== null) await sftpWrite(sftp, remote.envFile, envContent);
        else await new Promise<void>((r) => sftp.unlink(remote.envFile, () => r()));
      } finally {
        sftp.end();
      }
    } catch (err) {
      throw badRequest(
        `Could not write the stack files to ${remote.projectDir} on ${this.cfg.host}: ${(err as Error).message}`
      );
    }
  }

  async removeStackFiles(stackName: string): Promise<void> {
    await this.exec(`rm -rf -- ${quote(this.stackDir(stackName))}`);
    await fs.rm(path.join(this.mirrorRoot, stackName), { recursive: true, force: true });
  }

  runCompose(stackName: string, op: ComposeOperation): ComposeProcess {
    if (op.build) throw badRequest('Building images is not supported on SSH environments yet');
    const mirror = path.join(this.mirrorRoot, stackName);
    return spawn('docker', composeArgs(stackName, filesIn(mirror, this.stackDir(stackName)), op), {
      cwd: mirror,
      env: composeEnv({ DOCKER_CONFIG: dockerConfigDir, DOCKER_HOST: `unix://${this.socketPath}` })
    });
  }

  isOwnContainer(): boolean {
    return false;
  }

  status(): DriverStatus {
    return this.state;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.client?.end();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    await fs.rm(this.socketPath, { force: true });
  }
}

function sftpWrite(sftp: SFTPWrapper, file: string, content: string): Promise<void> {
  return new Promise((resolve, reject) =>
    sftp.writeFile(file, content, { mode: 0o600 }, (err) => (err ? reject(err) : resolve()))
  );
}

/** SSH errors in words an admin can act on. */
export function describeSshError(err: Error & { level?: string; code?: string }): string {
  const msg = err.message || String(err);
  if (/host key|hostverifier|verification failed|host denied/i.test(msg))
    return `The host key does not match the trusted one (${msg}). If the server was reinstalled, test the connection and trust the new key.`;
  if (err.level === 'client-authentication' || /authentication/i.test(msg))
    return 'The server refused the key: add the public key to ~/.ssh/authorized_keys of that user.';
  if (err.code === 'ECONNREFUSED') return 'Connection refused: is SSH running on that host and port?';
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'Host name not found.';
  if (err.code === 'ETIMEDOUT' || /timed out/i.test(msg)) return 'Connection timed out: is the host reachable?';
  return msg;
}

export interface ProbeResult {
  /** The host's key fingerprint (to confirm and pin). */
  fingerprint: string | null;
  /** Whether it equals the pinned key (false if none is pinned yet). */
  trusted: boolean;
  dockerVersion?: string;
  error?: string;
}

/**
 * Connects once to check an SSH environment: reports the host key fingerprint (accepted only for this check,
 * so it can be shown for confirmation), then asks the remote Docker socket for its version.
 */
export async function probeSsh(cfg: SshConfig, privateKey: string): Promise<ProbeResult> {
  let fingerprint: string | null = null;
  const client = new Client();
  try {
    await new Promise<void>((resolve, reject) => {
      client
        .on('ready', () => resolve())
        .on('error', reject)
        .connect({
          ...connectConfig(cfg, privateKey),
          keepaliveInterval: 0,
          hostVerifier: (key: Buffer) => {
            fingerprint = fingerprintOf(key);
            return true;
          }
        });
    });
    const trusted = !!cfg.hostKey && fingerprint === cfg.hostKey;
    const raw = await new Promise<string>((resolve, reject) =>
      client.openssh_forwardOutStreamLocal(cfg.dockerSocket, (err, stream) => {
        if (err)
          return reject(
            new Error(
              `Cannot reach ${cfg.dockerSocket} on the host (${err.message}). The SSH server must allow socket ` +
                `forwarding (AllowStreamLocalForwarding yes in sshd_config, the default on most systems) and ` +
                `${cfg.username} needs access to the socket (e.g. be in the docker group).`
            )
          );
        let data = '';
        stream.on('data', (d: Buffer) => (data += d.toString()));
        // Docker ends its side after the response; then close ours.
        stream.on('end', () => {
          stream.end();
          resolve(data);
        });
        stream.on('close', () => resolve(data));
        stream.on('error', reject);
        // Write, do not end: a half-closed connection is a cancelled request to Docker (status 499). With
        // HTTP/1.0 Docker closes the connection itself once the response is sent.
        stream.write('GET /version HTTP/1.0\r\nHost: docker\r\n\r\n');
      })
    );
    const body = raw.slice(raw.indexOf('\r\n\r\n') + 4);
    const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(raw)?.[1] ?? 0);
    if (status !== 200)
      return {
        fingerprint,
        trusted,
        error: `The Docker socket answered ${status || 'nothing'}: does ${cfg.username} have access to ${cfg.dockerSocket}?`
      };
    return { fingerprint, trusted, dockerVersion: (JSON.parse(body) as { Version?: string }).Version };
  } catch (err) {
    return {
      fingerprint,
      trusted: !!cfg.hostKey && fingerprint === cfg.hostKey,
      error: describeSshError(err as Error)
    };
  } finally {
    client.end();
  }
}

/** An authorized_keys line Docker Web UI wrote itself: nothing a shell could misread. */
const PUBLIC_KEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [A-Za-z0-9._@-]+)?$/;

/**
 * Logs in once with the user's password and appends the environment's public key to ~/.ssh/authorized_keys
 * (if it is not there yet). Only to a host whose key is already trusted, so the password cannot go to an
 * impostor; the password is used for this one login and kept nowhere.
 */
export async function installKeyWithPassword(cfg: SshConfig, password: string): Promise<void> {
  if (!cfg.hostKey) throw badRequest('Test the connection and trust the host key first');
  const publicKey = cfg.publicKey ?? '';
  if (!PUBLIC_KEY_RE.test(publicKey)) throw badRequest('This server has no usable public key');
  const client = new Client();
  try {
    await new Promise<void>((resolve, reject) => {
      client
        .on('ready', () => resolve())
        .on('error', reject)
        // Servers that only offer keyboard-interactive ("Password:" prompts) get the password there.
        .on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) =>
          finish(prompts.map(() => password))
        )
        .connect({
          host: cfg.host,
          port: cfg.port || 22,
          username: cfg.username,
          password,
          tryKeyboard: true,
          readyTimeout: 15_000,
          hostVerifier: (key: Buffer) => fingerprintOf(key) === cfg.hostKey
        });
    });
    const line = quote(publicKey);
    const script =
      `umask 077 && mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && ` +
      `(grep -qxF ${line} ~/.ssh/authorized_keys || printf '%s\\n' ${line} >> ~/.ssh/authorized_keys) && ` +
      `chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys`;
    await new Promise<void>((resolve, reject) =>
      client.exec(script, (err, stream) => {
        if (err) return reject(err);
        let errOut = '';
        stream.on('data', () => {});
        stream.stderr.on('data', (d: Buffer) => (errOut += d.toString()));
        stream.on('close', (code: number | null) =>
          code === 0 ? resolve() : reject(new Error(errOut.trim() || `exit code ${code}`))
        );
      })
    );
  } catch (err) {
    const e = err as Error & { level?: string };
    if (e.level === 'client-authentication')
      throw badRequest(
        'The server refused the password (wrong password, or password login is disabled: PasswordAuthentication in sshd_config).'
      );
    throw badRequest(`Could not install the key: ${describeSshError(e)}`);
  } finally {
    client.end();
  }
}
