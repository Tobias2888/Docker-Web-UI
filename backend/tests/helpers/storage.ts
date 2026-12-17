/** Small in-memory servers for the protocols off-site copies use: just enough to check what the clients send. */
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import ssh2 from 'ssh2';
import { sign } from '../../src/backups/remote/s3';

export interface FakeServer {
  port: number;
  files: Map<string, Buffer>;
  folders: Set<string>;
  close: () => void;
}

const listen = (s: net.Server | ssh2.Server) =>
  new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as net.AddressInfo).port)));
const bodyOf = async (req: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  try {
    for await (const c of req) chunks.push(c as Buffer);
  } catch {
    return null; // the client gave up
  }
  return Buffer.concat(chunks);
};

export const USER = 'backup';
export const PASSWORD = 'p@ss:wörd';

/** `cloud`: behaves as Nextcloud at that path, where the user's id differs from the name they sign in with. */
export async function webdavServer(root = '/dav/my files', cloud?: string): Promise<FakeServer> {
  const files = new Map<string, Buffer>();
  const folders = new Set<string>([root]);
  const server = http.createServer(async (req, res) => {
    const body = await bodyOf(req);
    if (!body) return;
    const end = (status: number, text: string | Buffer = '') => res.writeHead(status).end(text);
    const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname).replace(/\/$/, '');
    if (cloud !== undefined && req.method === 'GET' && path === `${cloud}/status.php`)
      return end(200, JSON.stringify({ installed: true, productname: 'Nextcloud', version: '31.0.0' }));
    const auth = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString();
    if (auth !== `${USER}:${PASSWORD}`) return end(401);
    if (cloud !== undefined && req.method === 'PROPFIND' && path === `${cloud}/remote.php/dav`)
      return end(
        207,
        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${cloud}/remote.php/dav/</d:href>` +
          `<d:propstat><d:prop><d:current-user-principal><d:href>${cloud}/remote.php/dav/principals/users/u%20id/` +
          `</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>`
      );
    const parent = path.slice(0, path.lastIndexOf('/'));
    const entry = (p: string) =>
      `<d:response><d:href>${encodeURI(p)}${folders.has(p) ? '/' : ''}</d:href><d:propstat><d:prop>` +
      (files.has(p)
        ? `<d:resourcetype/><d:getcontentlength>${files.get(p)!.length}</d:getcontentlength>`
        : '<d:resourcetype><d:collection/></d:resourcetype>') +
      `</d:prop></d:propstat></d:response>`;
    switch (req.method) {
      case 'MKCOL':
        if (folders.has(path)) return end(405);
        if (!folders.has(parent)) return end(409);
        folders.add(path);
        return end(201);
      case 'PUT':
        if (!folders.has(parent)) return end(409);
        if (Number(req.headers['content-length']) !== body.length) return end(411);
        files.set(path, body);
        return end(201);
      case 'GET':
        return files.has(path) ? end(200, files.get(path)) : end(404);
      case 'PROPFIND': {
        if (!files.has(path) && !folders.has(path)) return end(404);
        const inside = [...files.keys(), ...folders].filter((p) => p.slice(0, p.lastIndexOf('/')) === path);
        const shown = req.headers.depth === '1' ? [path, ...inside] : [path];
        return end(
          207,
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${shown.map(entry).join('')}</d:multistatus>`
        );
      }
      case 'DELETE':
        if (!folders.has(path) && !files.has(path)) return end(404);
        for (const set of [files, folders])
          for (const p of [...set.keys()]) if (p === path || p.startsWith(`${path}/`)) set.delete(p);
        return end(204);
      default:
        return end(400);
    }
  });
  return { port: await listen(server), files, folders, close: () => server.close() };
}

export async function s3Server(bucket = 'backups'): Promise<FakeServer & { uploads: Map<string, Buffer[]> }> {
  const files = new Map<string, Buffer>();
  const uploads = new Map<string, Buffer[]>();
  const server = http.createServer(async (req, res) => {
    const body = await bodyOf(req);
    if (!body) return;
    const end = (status: number, text: string | Buffer = '', headers = {}) => res.writeHead(status, headers).end(text);
    const error = (status: number, code: string) =>
      end(status, `<Error><Code>${code}</Code><Message>${code}!</Message></Error>`);
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const query = Object.fromEntries(url.searchParams);
    // The same signature from the same secret: what the request says must be what was signed.
    const signed = /SignedHeaders=([^,]+)/.exec(req.headers.authorization ?? '')?.[1].split(';') ?? [];
    const t = String(req.headers['x-amz-date']);
    const now = new Date(t.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, '$1-$2-$3T$4:$5:$6Z'));
    const expected = sign({
      method: req.method!,
      url,
      query,
      headers: Object.fromEntries(
        signed.filter((h) => h !== 'host' && !h.startsWith('x-amz-')).map((h) => [h, String(req.headers[h])])
      ),
      payloadHash: crypto.createHash('sha256').update(body).digest('hex'),
      region: 'eu-test-1',
      accessKey: USER,
      secretKey: PASSWORD,
      now
    });
    if (expected.headers.authorization !== req.headers.authorization) return error(403, 'SignatureDoesNotMatch');
    const [, b, ...rest] = decodeURIComponent(url.pathname).split('/');
    if (b !== bucket) return error(404, 'NoSuchBucket');
    const key = rest.join('/');
    if (req.method === 'POST' && 'uploads' in query) {
      const id = crypto.randomUUID();
      uploads.set(id, []);
      return end(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (query.uploadId) {
      const parts = uploads.get(query.uploadId);
      if (!parts) return error(404, 'NoSuchUpload');
      if (req.method === 'PUT') {
        parts[Number(query.partNumber) - 1] = body;
        return end(200, '', { etag: `"part${query.partNumber}"` });
      }
      uploads.delete(query.uploadId);
      if (req.method === 'DELETE') return end(204);
      if ((body.toString().match(/<PartNumber>/g) ?? []).length !== parts.length) return error(400, 'InvalidPart');
      files.set(key, Buffer.concat(parts));
      return end(200, '<CompleteMultipartUploadResult/>');
    }
    if (req.method === 'PUT') {
      files.set(key, body);
      return end(200);
    }
    if (query['list-type'] === '2') {
      const found = [...files.keys()]
        .filter((k) => k.startsWith(query.prefix))
        .map((k) => k.slice(query.prefix.length));
      const dirs = new Set(found.filter((k) => k.includes('/')).map((k) => k.split('/')[0]));
      const xml =
        found
          .filter((k) => !k.includes('/'))
          .map((k) => `<Contents><Key>${query.prefix}${k}</Key></Contents>`)
          .join('') +
        [...dirs].map((d) => `<CommonPrefixes><Prefix>${query.prefix}${d}/</Prefix></CommonPrefixes>`).join('');
      return end(200, `<ListBucketResult><Prefix>${query.prefix}</Prefix>${xml}</ListBucketResult>`);
    }
    if (req.method === 'DELETE') {
      files.delete(key);
      return end(204);
    }
    const file = files.get(key);
    if (!file) return error(404, 'NoSuchKey');
    return end(200, req.method === 'HEAD' ? '' : file, { 'content-length': file.length });
  });
  return { port: await listen(server), files, folders: new Set(), uploads, close: () => server.close() };
}

export async function sftpServer(): Promise<FakeServer> {
  const { STATUS_CODE, flagsToString } = ssh2.utils.sftp;
  const files = new Map<string, Buffer>();
  const folders = new Set<string>(['.', '/']);
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
  const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) || '/' : '.');
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) =>
      ctx.method === 'password' && ctx.username === USER && ctx.password === PASSWORD
        ? ctx.accept()
        : ctx.reject(['password'])
    );
    client.on('ready', () =>
      client.on('session', (accept) =>
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          const open: { path: string; data: Buffer; write: boolean; writes: [number, Buffer][]; listed?: boolean }[] =
            [];
          const handleOf = (n: number) => Buffer.from([n]);
          const attrs = (p: string) => ({
            mode: folders.has(p) ? 0o40755 : 0o100644,
            uid: 0,
            gid: 0,
            size: files.get(p)?.length ?? 0,
            atime: 0,
            mtime: 0
          });
          const status = (id: number, ok: boolean) => sftp.status(id, ok ? STATUS_CODE.OK : STATUS_CODE.NO_SUCH_FILE);
          const stat = (id: number, p: string) =>
            files.has(p) || folders.has(p) ? sftp.attrs(id, attrs(p)) : status(id, false);
          sftp
            .on('STAT', stat)
            .on('LSTAT', stat)
            .on('MKDIR', (id, p) => {
              const ok = folders.has(parentOf(p)) && !folders.has(p);
              if (ok) folders.add(p);
              status(id, ok);
            })
            .on('OPEN', (id, p, flags) => {
              const write = flagsToString(flags)?.startsWith('w') ?? false;
              if (write ? !folders.has(parentOf(p)) : !files.has(p)) return status(id, false);
              if (write) files.set(p, Buffer.alloc(0));
              open.push({ path: p, data: files.get(p)!, write, writes: [] });
              sftp.handle(id, handleOf(open.length - 1));
            })
            .on('FSTAT', (id, h) => sftp.attrs(id, attrs(open[h[0]].path)))
            .on('FSETSTAT', (id) => status(id, true))
            .on('WRITE', (id, h, offset, data) => {
              open[h[0]].writes.push([offset, Buffer.from(data)]);
              status(id, true);
            })
            .on('READ', (id, h, offset, length) => {
              const part = open[h[0]].data.subarray(offset, offset + length);
              if (part.length) sftp.data(id, part);
              else sftp.status(id, STATUS_CODE.EOF);
            })
            .on('CLOSE', (id, h) => {
              const f = open[h[0]];
              if (f.write) {
                const size = Math.max(0, ...f.writes.map(([at, d]) => at + d.length));
                const all = Buffer.alloc(size);
                for (const [at, d] of f.writes) d.copy(all, at);
                files.set(f.path, all);
              }
              status(id, true);
            })
            .on('RENAME', (id, from, to) => {
              const ok = files.has(from) && !files.has(to);
              if (ok) files.set(to, files.get(from)!);
              if (ok) files.delete(from);
              status(id, ok);
            })
            .on('REMOVE', (id, p) => status(id, files.delete(p)))
            .on('RMDIR', (id, p) => {
              const empty = ![...files.keys(), ...folders].some((f) => f !== p && parentOf(f) === p);
              status(id, empty && folders.delete(p));
            })
            .on('OPENDIR', (id, p) => {
              if (!folders.has(p)) return status(id, false);
              open.push({ path: p, data: Buffer.alloc(0), write: false, writes: [] });
              sftp.handle(id, handleOf(open.length - 1));
            })
            .on('READDIR', (id, h) => {
              const dir = open[h[0]];
              if (dir.listed) return sftp.status(id, STATUS_CODE.EOF);
              dir.listed = true;
              const names = [...files.keys(), ...folders].filter((f) => f !== dir.path && parentOf(f) === dir.path);
              sftp.name(
                id,
                names.map((n) => {
                  const filename = n.slice(n.lastIndexOf('/') + 1);
                  return { filename, longname: filename, attrs: attrs(n) };
                })
              );
            });
        })
      )
    );
  });
  return { port: await listen(server), files, folders, close: () => server.close() };
}

export async function ftpServer(): Promise<FakeServer> {
  const files = new Map<string, Buffer>();
  const folders = new Set<string>(['/', '/home']);
  const server = net.createServer((socket) => {
    let cwd = '/home';
    let data: Promise<net.Socket> | null = null;
    const abs = (p: string) => (p.startsWith('/') ? p : `${cwd === '/' ? '' : cwd}/${p}`).replace(/(.)\/$/, '$1');
    const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
    const say = (text: string) => socket.write(`${text}\r\n`);
    socket.on('error', () => {});
    say('220 ready');
    const run = async (line: string) => {
      const [, cmd, arg = ''] = /^(\S+) ?(.*)$/.exec(line)!;
      const p = abs(arg);
      switch (cmd.toUpperCase()) {
        case 'USER':
          return say('331 password?');
        case 'PASS':
          return say(arg === PASSWORD ? '230 ok' : '530 Login incorrect');
        case 'PWD':
          return say(`257 "${cwd}"`);
        case 'CWD':
          if (!folders.has(p)) return say('550 no such folder');
          cwd = p;
          return say('250 ok');
        case 'MKD':
          if (folders.has(p)) return say('550 exists');
          folders.add(p);
          return say('257 made');
        case 'RMD':
          if ([...files.keys(), ...folders].some((f) => f !== p && parentOf(f) === p)) return say('550 not empty');
          folders.delete(p);
          return say('250 ok');
        case 'SIZE':
          return say(files.has(p) ? `213 ${files.get(p)!.length}` : '450 file not found');
        case 'DELE':
          return say(files.delete(p) ? '250 ok' : '550 no such file');
        case 'EPSV': {
          const passive = net.createServer();
          data = new Promise((resolve) => passive.once('connection', resolve));
          const port = await listen(passive);
          void data.then(() => passive.close());
          return say(`229 ok (|||${port}|)`);
        }
        case 'STOR': {
          say('150 go');
          const chunks: Buffer[] = [];
          for await (const c of await data!) chunks.push(c as Buffer);
          files.set(p, Buffer.concat(chunks));
          return say('226 done');
        }
        case 'RETR':
        case 'MLSD':
        case 'LIST': {
          const target = cmd === 'RETR' ? p : abs(arg.replace(/^-a ?/, '') || cwd);
          if (cmd === 'RETR' ? !files.has(target) : !folders.has(target)) return say('550 no such file');
          say('150 go');
          const names = [...files.keys(), ...folders].filter((f) => f !== target && parentOf(f) === target);
          const list = names
            .map(
              (n) => `-rw-r--r-- 1 u g ${files.get(n)?.length ?? 0} Jan 01 00:00 ${n.slice(n.lastIndexOf('/') + 1)}\r\n`
            )
            .join('');
          (await data!).end(cmd === 'RETR' ? files.get(target) : list);
          return say('226 done');
        }
        case 'TYPE':
        case 'STRU':
        case 'OPTS':
          return say('200 ok');
        case 'QUIT':
          return socket.end();
        default:
          return say('502 unknown');
      }
    };
    let queue = Promise.resolve();
    socket.on('data', (d) => {
      for (const line of d.toString().split('\r\n').filter(Boolean))
        queue = queue.then(async () => void (await run(line)));
    });
  });
  return { port: await listen(server), files, folders, close: () => server.close() };
}
