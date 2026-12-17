import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { send, textOf, xmlValues } from './http';
import { joinPath, parentOf, type RemoteStore, type TargetConfig, type TargetSecrets } from './types';

const APP_PASSWORD =
  'If two-factor sign-in is on, it needs an app password: Personal settings → Security → Create new app password.';

/**
 * Nextcloud and ownCloud keep the files of a user under /remote.php/dav/files/<user id>/. Given only the address of
 * the cloud, this finds that folder; the user id is not always the name one signs in with. Null if it is no such
 * cloud, or the address already points into its WebDAV.
 */
async function cloudFiles(base: URL, cfg: TargetConfig, auth: string): Promise<{ url: URL; product: string } | null> {
  if (base.pathname.includes('/remote.php/')) return null;
  const prefix = base.pathname.replace(/\/+$/, '');
  const at = (p: string) => new URL(`${prefix}${p}`, base).href;
  let product: string;
  try {
    const res = await send({ method: 'GET', url: at('/status.php'), insecureTls: cfg.insecureTls });
    const status = JSON.parse(await textOf(res, 100_000)) as { installed?: boolean; productname?: string };
    if (res.statusCode !== 200 || typeof status.installed !== 'boolean') return null;
    product = status.productname || 'Nextcloud';
  } catch {
    return null; // no such file, or not JSON: a plain WebDAV server
  }
  const res = await send({
    method: 'PROPFIND',
    url: at('/remote.php/dav/'),
    headers: { Authorization: auth, Depth: '0', 'Content-Type': 'application/xml' },
    body: Buffer.from('<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>'),
    insecureTls: cfg.insecureTls
  });
  const xml = await textOf(res);
  if (res.statusCode === 401) throw new Error(`${product} does not accept the user name and password. ${APP_PASSWORD}`);
  const id = xmlValues(xml, 'href')
    .map((h) => /\/principals\/users\/([^/]+)/.exec(h)?.[1])
    .find(Boolean);
  const user = id ? decodeURIComponent(id) : (cfg.username ?? '');
  return { url: new URL(at(`/remote.php/dav/files/${encodeURIComponent(user)}/`)), product };
}

export async function openWebdav(cfg: TargetConfig, secrets: TargetSecrets): Promise<RemoteStore> {
  const auth = `Basic ${Buffer.from(`${cfg.username ?? ''}:${secrets.password ?? ''}`).toString('base64')}`;
  const cloud = await cloudFiles(new URL(cfg.url!), cfg, auth);
  const base = cloud?.url ?? new URL(cfg.url!);
  const root = base.pathname.replace(/\/+$/, '');

  async function call(
    method: string,
    path: string,
    accept: number[],
    opts: { headers?: Record<string, string>; body?: Readable; folder?: boolean } = {}
  ): Promise<IncomingMessage> {
    const url = new URL(base);
    const parts = path.split('/').filter(Boolean).map(encodeURIComponent);
    url.pathname = [root, ...parts].join('/') + (opts.folder ? '/' : '');
    const res = await send({
      method,
      url: url.href,
      headers: { ...(cfg.username ? { Authorization: auth } : {}), ...opts.headers },
      body: opts.body,
      insecureTls: cfg.insecureTls
    });
    const status = res.statusCode ?? 0;
    if (accept.includes(status) || (status >= 200 && status < 300)) return res;
    res.resume();
    if (status === 401)
      throw new Error(
        cloud
          ? `${cloud.product} does not accept the user name and password. ${APP_PASSWORD}`
          : 'the server does not accept the user name and password'
      );
    if (status === 403) throw new Error(`the server does not allow this (${method} ${url.pathname})`);
    if (status === 507 || status === 413) throw new Error('the storage is full, or the file too large for it');
    if (status >= 300 && status < 400)
      throw new Error(`the server redirects to ${res.headers.location}: use that address`);
    throw new Error(`the server answered ${method} ${url.pathname} with ${status} ${res.statusMessage ?? ''}`.trim());
  }

  const inFolder = (p: string) => joinPath(cfg.folder ?? '', p);
  const made = new Set<string>();
  async function makeFolder(dir: string): Promise<void> {
    if (!dir || made.has(dir)) return;
    await makeFolder(parentOf(dir));
    // 405: it exists.
    (await call('MKCOL', dir, [405], { folder: true })).resume();
    made.add(dir);
  }

  return {
    async put(path, body, size) {
      const target = inFolder(path);
      await makeFolder(parentOf(target));
      const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) };
      (await call('PUT', target, [], { body, headers })).resume();
    },
    get: (path) => call('GET', inFolder(path), []),
    async size(path) {
      const res = await call('PROPFIND', inFolder(path), [404], { headers: { Depth: '0' } });
      const xml = await textOf(res);
      if (res.statusCode === 404) return null;
      const length = xmlValues(xml, 'getcontentlength')[0];
      if (!length) throw new Error('the server does not say how large the file is');
      return Number(length);
    },
    async list(folder) {
      const res = await call('PROPFIND', inFolder(folder), [404], { headers: { Depth: '1' }, folder: true });
      const xml = await textOf(res);
      if (res.statusCode === 404) return [];
      const own = decodeURIComponent(joinPath(root, inFolder(folder)));
      return xmlValues(xml, 'href')
        .map((h) => decodeURIComponent(new URL(h, base).pathname).replace(/\/+$/, ''))
        .filter((p) => p !== own && p !== `/${own}`)
        .map((p) => p.slice(p.lastIndexOf('/') + 1));
    },
    async remove(folder) {
      (await call('DELETE', inFolder(folder), [404], { folder: true })).resume();
    },
    close: async () => {}
  };
}
