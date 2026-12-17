/**
 * Cloud drives through rclone: Google Drive, OneDrive, Dropbox, Box and Proton Drive, and any other remote rclone
 * knows, from a pasted section of its config. rclone gets a config file of its own for every connection; what it
 * writes into it (a renewed token, a Proton session) is handed back to be saved.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline, Transform, type Readable } from 'node:stream';
import { config } from '../../config';
import { joinPath, type RemoteStore, type TargetConfig, type TargetSecrets } from './types';

/** The settings of one rclone remote, as in a section of rclone.conf. */
export type Section = Record<string, string>;

/** Signed in through the provider's page in the browser. */
export const OAUTH_PROVIDERS = ['drive', 'onedrive', 'dropbox', 'box'] as const;
export const PROVIDERS = [...OAUTH_PROVIDERS, 'protondrive', 'other'] as const;
export type Provider = (typeof PROVIDERS)[number];
export const isOauth = (p: string | undefined): p is (typeof OAUTH_PROVIDERS)[number] =>
  (OAUTH_PROVIDERS as readonly string[]).includes(p ?? '');

const REMOTE = 'dwui';
/** Keys of a Proton session; without them rclone signs in again, which may take a new two-factor code. */
const PROTON_SESSION = ['client_uid', 'client_access_token', 'client_refresh_token', 'client_salted_key_pass'];

/** rclone's exit codes for "no such folder" and "no such file". */
const NOT_FOUND = [3, 4];

// ---- config files ----

export function parseSection(text: string): Section {
  const section: Section = {};
  let sections = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (/^\[.*\]$/.test(line)) {
      if (++sections > 1) throw new Error('paste the settings of one remote only');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 1) throw new Error(`"${line.slice(0, 40)}" is not a setting (name = value)`);
    section[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  if (!section.type) throw new Error('the settings need a line "type = …", e.g. type = pcloud');
  return section;
}

function render(section: Section): string {
  const lines = Object.entries(section).map(([k, v]) => {
    if (/[\r\n]/.test(k + v) || !/^[\w.-]+$/.test(k)) throw new Error(`the setting ${k} cannot be written`);
    return `${k} = ${v}`;
  });
  return `[${REMOTE}]\n${lines.join('\n')}\n`;
}

function readConfig(text: string): Section {
  try {
    return parseSection(text);
  } catch {
    return {};
  }
}

/** The remote as rclone gets it: what was saved, with the settings of the form over it. */
export function sectionOf(cfg: TargetConfig, secrets: TargetSecrets): Section {
  const section: Section = secrets.rclone ? (JSON.parse(secrets.rclone) as Section) : {};
  if (cfg.provider && cfg.provider !== 'other') section.type = cfg.provider;
  if (cfg.clientId) section.client_id = cfg.clientId;
  if (secrets.clientSecret) section.client_secret = secrets.clientSecret;
  if (!section.type) throw new Error('not signed in yet');
  return section;
}

// ---- running rclone ----

interface Workspace {
  dir: string;
  file: string;
  args: (...rest: string[]) => string[];
  env: NodeJS.ProcessEnv;
}

async function workspace(section: Section | null): Promise<Workspace> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dwui-rclone-'));
  const file = path.join(dir, 'rclone.conf');
  await fs.writeFile(file, section ? render(section) : '', { mode: 0o600 });
  return {
    dir,
    file,
    // Errors only, but a sign-in prints its link as a notice.
    args: (...rest) => [
      '--config',
      file,
      '--cache-dir',
      path.join(dir, 'cache'),
      '--log-level',
      rest[0] === 'authorize' ? 'NOTICE' : 'ERROR',
      ...rest
    ],
    // Nothing of the app's own environment, such as RCLONE_ settings of whoever started it.
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }
  };
}

function start(ws: Workspace, args: string[]): ChildProcessWithoutNullStreams {
  return spawn(config.rclonePath, ws.args(...args), { env: ws.env, stdio: 'pipe' });
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** `collect`: keeps what it prints; not for a file it streams. */
function finished(child: ChildProcessWithoutNullStreams, collect = true): Promise<Result> {
  let stdout = '';
  let stderr = '';
  if (collect) child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
  child.stderr.on('data', (b: Buffer) => (stderr = (stderr + b.toString()).slice(-20_000)));
  return new Promise((resolve, reject) => {
    child.once('error', (err: NodeJS.ErrnoException) =>
      reject(err.code === 'ENOENT' ? new Error('rclone is not installed on this server') : err)
    );
    child.once('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function exec(ws: Workspace, args: string[], input?: string): Promise<Result> {
  const child = start(ws, args);
  const done = finished(child);
  child.stdin.on('error', () => {}); // ended before reading it all: its exit code tells
  child.stdin.end(input);
  return done;
}

/** What went wrong, from what rclone printed. */
export function describeFailure(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) =>
      l
        .replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s+/, '')
        .replace(/^(ERROR|CRITICAL|NOTICE|Fatal error)\s*:\s*/i, '')
        .trim()
    )
    .filter(Boolean);
  const text = lines.slice(-2).join('; ') || 'rclone failed';
  if (/invalid_grant|token (has been )?(expired|revoked)|couldn't fetch token|empty token/i.test(text))
    return `the sign-in has expired or was withdrawn: edit the location and sign in again (${text.slice(0, 300)})`;
  if (/2fa|two.?factor/i.test(text) && /proton/i.test(stderr + text))
    return 'Proton asks for a two-factor code: edit the location and enter a current one';
  return text.slice(0, 600);
}

function check(r: Result): Result {
  if (r.code !== 0) throw new Error(describeFailure(r.stderr));
  return r;
}

/** A password as rclone wants it in its config file. */
export async function obscure(password: string): Promise<string> {
  const ws = await workspace(null);
  try {
    return check(await exec(ws, ['obscure', '-'], password)).stdout.trim();
  } finally {
    await fs.rm(ws.dir, { recursive: true, force: true });
  }
}

// ---- the store ----

export async function openRclone(
  cfg: TargetConfig,
  secrets: TargetSecrets,
  onChange?: (secrets: TargetSecrets) => Promise<void> | void
): Promise<RemoteStore> {
  const section = sectionOf(cfg, secrets);
  const ws = await workspace(section);
  const remote = (p: string) => `${REMOTE}:${joinPath(cfg.folder ?? '', p)}`;
  const run = (...args: string[]) => exec(ws, args);

  return {
    async put(p, body, size) {
      const child = start(ws, ['rcat', '--size', String(size), remote(p)]);
      const done = finished(child);
      child.stdin.on('error', () => {});
      const sent = new Promise<void>((resolve, reject) =>
        pipeline(body, child.stdin, (err) => (err ? reject(err) : resolve()))
      );
      try {
        await sent;
      } catch (err) {
        child.kill();
        await done.catch(() => {});
        throw err;
      }
      check(await done);
    },
    async get(p) {
      const child = start(ws, ['cat', remote(p)]);
      const done = finished(child, false);
      // Ends only once rclone has said that everything arrived.
      const out = new Transform({
        transform: (chunk, _enc, next) => next(null, chunk),
        flush: (next) =>
          void done.then(
            (r) => next(r.code === 0 ? null : new Error(describeFailure(r.stderr))),
            (err: Error) => next(err)
          )
      });
      done.catch((err: Error) => out.destroy(err));
      out.on('close', () => child.exitCode === null && child.kill());
      return pipeline(child.stdout as Readable, out, () => {});
    },
    async size(p) {
      const r = await run('lsjson', '--stat', '--no-mimetype', '--no-modtime', remote(p));
      if (NOT_FOUND.includes(r.code)) return null;
      const { Size, IsDir } = JSON.parse(check(r).stdout) as { Size: number; IsDir: boolean };
      return IsDir ? null : Size;
    },
    async list(folder) {
      const r = await run('lsf', '--max-depth', '1', remote(folder));
      if (NOT_FOUND.includes(r.code)) return [];
      return check(r)
        .stdout.split('\n')
        .map((l) => l.replace(/\/$/, ''))
        .filter(Boolean);
    },
    async tree(folder) {
      const r = await run('lsf', '-R', '--files-only', remote(folder));
      if (NOT_FOUND.includes(r.code)) return [];
      return check(r).stdout.split('\n').filter(Boolean);
    },
    async remove(folder, files) {
      for (const f of files) {
        const r = await run('deletefile', remote(joinPath(folder, f)));
        if (!NOT_FOUND.includes(r.code)) check(r);
      }
      // Stays if something else is in it.
      await run('rmdir', remote(folder));
    },
    async close() {
      try {
        const now = readConfig(await fs.readFile(ws.file, 'utf8'));
        // A two-factor code is used once: once the session is saved, it is not needed again.
        if (PROTON_SESSION.some((k) => now[k])) delete now['2fa'];
        // What came from the form is saved there, not in here.
        const added = [cfg.clientId && 'client_id', secrets.clientSecret && 'client_secret'];
        const own = (s: Section) => Object.fromEntries(Object.entries(s).filter(([k]) => !added.includes(k)));
        const key = (s: Section) => JSON.stringify(Object.entries(own(s)).sort());
        if (now.type && key(now) !== key(section)) await onChange?.({ ...secrets, rclone: JSON.stringify(own(now)) });
      } finally {
        await fs.rm(ws.dir, { recursive: true, force: true });
      }
    }
  };
}

/**
 * The settings for Proton Drive. A new password or two-factor code starts a new sign-in; otherwise the saved
 * session goes on.
 */
export async function protonSection(
  saved: Section | null,
  input: { username: string; password?: string; code?: string }
): Promise<Section> {
  const same = saved?.type === 'protondrive' && saved.username === input.username;
  if (!input.password && !same) throw new Error('enter the password of the Proton account');
  const section: Section = same ? { ...saved } : { type: 'protondrive', username: input.username };
  if (input.password) section.password = await obscure(input.password);
  if (input.password || input.code) for (const k of PROTON_SESSION) delete section[k];
  if (input.code) section['2fa'] = input.code;
  return section;
}

// ---- signing in through the browser ----

/** Where rclone waits for the browser to come back from the provider's page. */
const CALLBACK = 'http://127.0.0.1:53682';
const SIGN_IN_MINUTES = 10;

interface SignIn {
  id: string;
  provider: string;
  child: ChildProcessWithoutNullStreams;
  done: Promise<Result>;
  ws: Workspace;
  timer: NodeJS.Timeout;
  /** Comes back in the address the browser ends on. */
  state?: string;
}

let current: SignIn | null = null;
const finishedSignIns = new Map<string, { provider: string; section: Section; until: number }>();

function endSignIn(s: SignIn): void {
  clearTimeout(s.timer);
  if (s.child.exitCode === null) s.child.kill();
  void fs.rm(s.ws.dir, { recursive: true, force: true });
  if (current === s) current = null;
}

/** Ends a sign-in that is waiting, e.g. when the app stops. */
export function cancelSignIn(): void {
  if (current) endSignIn(current);
}

const encode = (map: object) => Buffer.from(JSON.stringify(map)).toString('base64url');

/** Asks without following a redirect: where it points to. */
function locationOf(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.resume();
      if (res.headers.location) resolve(res.headers.location);
      else reject(new Error(`rclone answered ${res.statusCode}`));
    });
    req.setTimeout(10_000, () => req.destroy(new Error('rclone did not answer')));
    req.on('error', reject);
  });
}

/**
 * Starts a sign-in: rclone waits on this server for the provider to send the browser back. Returns the address of
 * the provider's page. `options`: settings for the provider, such as an own client id, or other addresses in tests.
 */
export async function startSignIn(provider: string, options: Section = {}): Promise<{ id: string; url: string }> {
  if (!isOauth(provider)) throw new Error(`${provider} is not signed in through the browser`);
  if (current) endSignIn(current);
  const settings: Section = { ...options };
  // The whole Drive: with access to only its own files (drive.file), a sign-in through another app registration would
  // no longer see the backups made before.
  if (provider === 'drive') settings.scope ??= 'drive';
  const ws = await workspace(null);
  const child = start(ws, ['authorize', provider, encode(settings), '--auth-no-open-browser']);
  const done = finished(child);
  const s: SignIn = {
    id: crypto.randomBytes(16).toString('hex'),
    provider,
    child,
    done,
    ws,
    timer: setTimeout(() => endSignIn(s), SIGN_IN_MINUTES * 60_000)
  };
  current = s;
  try {
    const local = await new Promise<string>((resolve, reject) => {
      let seen = '';
      const timer = setTimeout(() => reject(new Error('rclone did not start the sign-in')), 15_000);
      child.stderr.on('data', (b: Buffer) => {
        seen += b.toString();
        const m = /http:\/\/127\.0\.0\.1:53682\/auth\?state=[\w-]+/.exec(seen);
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      });
      void done.then(
        (r) => reject(new Error(describeFailure(r.stderr))),
        (err: Error) => reject(err)
      );
    });
    s.state = new URL(local).searchParams.get('state') ?? undefined;
    return { id: s.id, url: await locationOf(local) };
  } catch (err) {
    endSignIn(s);
    if (/address already in use/i.test((err as Error).message))
      throw new Error('another program on this server uses port 53682, which the sign-in needs');
    throw err;
  }
}

/**
 * Finishes a sign-in with the address the browser was sent back to, which only this server can open. Keeps what
 * rclone got for `takeSignIn`.
 */
export async function finishSignIn(id: string, address: string): Promise<void> {
  const s = current;
  if (!s || s.id !== id) throw new Error('this sign-in is over: start it again');
  let back: URL;
  try {
    back = new URL(address.trim());
  } catch {
    throw new Error('paste the whole address from the address bar, starting with http://');
  }
  const error = back.searchParams.get('error_description') ?? back.searchParams.get('error');
  if (error) throw new Error(`the provider did not allow it: ${error}`);
  if (!back.searchParams.get('code')) throw new Error('this address has no code: paste the one the browser ended on');
  if (back.searchParams.get('state') !== s.state)
    throw new Error('this address is from another sign-in: paste the one from the tab that opened last');
  try {
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${CALLBACK}${back.pathname}${back.search}`, (res) => {
        res.resume();
        resolve();
      });
      req.setTimeout(30_000, () => req.destroy(new Error('rclone did not answer')));
      req.on('error', () => reject(new Error('this sign-in is over: start it again')));
    });
    const r = await Promise.race([
      s.done,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('rclone did not finish')), 60_000))
    ]);
    const blob = /--->\s*(\S+)\s*<---End paste/.exec(r.stdout)?.[1];
    if (r.code !== 0 || !blob) throw new Error(describeFailure(r.stderr));
    const section = JSON.parse(Buffer.from(blob, 'base64url').toString()) as Section;
    if (s.provider === 'onedrive') Object.assign(section, await oneDriveOf(section.token));
    finishedSignIns.set(id, { provider: s.provider, section, until: Date.now() + SIGN_IN_MINUTES * 60_000 });
  } finally {
    endSignIn(s);
  }
}

/** The settings a finished sign-in brought; once. */
export function takeSignIn(id: string, provider: string): Section {
  const done = finishedSignIns.get(id);
  finishedSignIns.delete(id);
  for (const [k, v] of finishedSignIns) if (v.until < Date.now()) finishedSignIns.delete(k);
  if (!done || done.until < Date.now() || done.provider !== provider) throw new Error('sign in again: it has expired');
  return done.section;
}

/** OneDrive needs to know which drive: the personal one of whoever signed in. */
async function oneDriveOf(token: string | undefined): Promise<Section> {
  const access = (JSON.parse(token ?? '{}') as { access_token?: string }).access_token;
  const res = await fetch('https://graph.microsoft.com/v1.0/me/drive', {
    headers: { Authorization: `Bearer ${access}` },
    signal: AbortSignal.timeout(20_000)
  });
  if (!res.ok) throw new Error(`OneDrive did not say which drive to use (${res.status})`);
  const drive = (await res.json()) as { id: string; driveType: string };
  return { drive_id: drive.id, drive_type: drive.driveType, region: 'global' };
}
