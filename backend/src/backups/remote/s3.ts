/** S3 and the many services that speak its API (MinIO, Backblaze B2, Cloudflare R2, Wasabi, Hetzner …). */
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { send, textOf, xmlValues } from './http';
import { joinPath, type RemoteStore, type TargetConfig, type TargetSecrets } from './types';

const PART_SIZE = 16 * 1024 * 1024;
/** S3 allows 10,000. */
const MAX_PARTS = 9000;

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => crypto.createHmac('sha256', key).update(data).digest();
/** Percent-encoding as AWS wants it for signatures. */
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: URL;
  query: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  accessKey: string;
  secretKey: string;
  now: Date;
}

/** AWS Signature Version 4. Returns the query string to use and the headers with the signature. */
export function sign(i: SignInput): { query: string; headers: Record<string, string> } {
  const time = i.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = time.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(i.headers).map(([k, v]) => [k.toLowerCase(), v])),
    host: i.url.host,
    'x-amz-content-sha256': i.payloadHash,
    'x-amz-date': time
  };
  const names = Object.keys(headers).sort();
  const query = Object.keys(i.query)
    .sort()
    .map((k) => `${encode(k)}=${encode(i.query[k])}`)
    .join('&');
  const canonical = [
    i.method,
    i.url.pathname,
    query,
    ...names.map((n) => `${n}:${headers[n].trim()}`),
    '',
    names.join(';'),
    i.payloadHash
  ].join('\n');
  const scope = `${day}/${i.region}/s3/aws4_request`;
  const key = [i.region, 's3', 'aws4_request'].reduce(hmac, hmac(`AWS4${i.secretKey}`, day));
  const signature = hmac(key, ['AWS4-HMAC-SHA256', time, scope, sha256(canonical)].join('\n')).toString('hex');
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${i.accessKey}/${scope}, ` +
    `SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { query, headers };
}

/** Cuts a stream into buffers of `size` bytes; the last one may be shorter. */
async function* parts(body: Readable, size: number): AsyncGenerator<Buffer> {
  let chunks: Buffer[] = [];
  let length = 0;
  for await (const data of body as AsyncIterable<Buffer>) {
    let rest = data;
    while (length + rest.length >= size) {
      const take = size - length;
      yield Buffer.concat([...chunks, rest.subarray(0, take)], size);
      rest = rest.subarray(take);
      chunks = [];
      length = 0;
    }
    if (rest.length) {
      chunks.push(rest);
      length += rest.length;
    }
  }
  if (length) yield Buffer.concat(chunks, length);
}

export async function openS3(cfg: TargetConfig, secrets: TargetSecrets): Promise<RemoteStore> {
  const region = cfg.region || 'us-east-1';
  const endpoint = new URL(cfg.url || `https://s3.${region}.amazonaws.com`);
  const root = endpoint.pathname.replace(/\/+$/, '');
  const keyOf = (p: string) => joinPath(cfg.folder ?? '', p).replace(/^\//, '');

  async function call(
    method: string,
    key: string,
    opts: { query?: Record<string, string>; body?: Buffer; accept?: number[] } = {}
  ): Promise<IncomingMessage> {
    const url = new URL(endpoint);
    // Set as a string: `URL` would leave characters unescaped that the signature has escaped.
    const path = [root, encode(cfg.bucket!), ...key.split('/').filter(Boolean).map(encode)].join('/');
    url.pathname = path;
    const { query, headers } = sign({
      method,
      url,
      query: opts.query ?? {},
      headers: opts.body ? { 'content-length': String(opts.body.length) } : {},
      payloadHash: sha256(opts.body ?? ''),
      region,
      accessKey: cfg.username ?? '',
      secretKey: secrets.password ?? '',
      now: new Date()
    });
    const res = await send({
      method,
      url: url.origin + url.pathname + (query ? `?${query}` : ''),
      headers,
      body: opts.body,
      insecureTls: cfg.insecureTls
    });
    const status = res.statusCode ?? 0;
    if ((status >= 200 && status < 300) || opts.accept?.includes(status)) return res;
    const text = await textOf(res).catch(() => '');
    const code = xmlValues(text, 'Code')[0];
    if (code === 'NoSuchBucket') throw new Error(`there is no bucket named ${cfg.bucket}`);
    if (code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch')
      throw new Error(`the server does not accept the access key and secret key (${code})`);
    const hint = xmlValues(text, 'Message')[0];
    throw new Error(`the server answered ${status}${code ? ` ${code}` : ''}${hint ? `: ${hint}` : ''}`);
  }

  async function putParts(key: string, body: Readable, partSize: number): Promise<void> {
    const started = await textOf(await call('POST', key, { query: { uploads: '' } }));
    const uploadId = xmlValues(started, 'UploadId')[0];
    if (!uploadId) throw new Error('the server did not start the upload');
    try {
      const etags: string[] = [];
      for await (const part of parts(body, partSize)) {
        const query = { partNumber: String(etags.length + 1), uploadId };
        const res = await call('PUT', key, { query, body: part });
        res.resume();
        etags.push(res.headers.etag ?? '');
      }
      const xml =
        '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        etags
          .map((e, n) => `<Part><PartNumber>${n + 1}</PartNumber><ETag>${e.replace(/"/g, '&quot;')}</ETag></Part>`)
          .join('') +
        '</CompleteMultipartUpload>';
      // Can fail although the status says 200.
      const result = await textOf(await call('POST', key, { query: { uploadId }, body: Buffer.from(xml) }));
      if (/<Error>/.test(result))
        throw new Error(`the upload could not be completed: ${xmlValues(result, 'Message')[0] ?? 'unknown error'}`);
    } catch (err) {
      // Parts of an unfinished upload would be kept, and paid for.
      await call('DELETE', key, { query: { uploadId }, accept: [404] }).then(
        (r) => r.resume(),
        () => {}
      );
      throw err;
    }
  }

  return {
    async put(path, body, size) {
      const key = keyOf(path);
      if (size > PART_SIZE) return putParts(key, body, Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS)));
      const chunks: Buffer[] = [];
      for await (const c of body as AsyncIterable<Buffer>) chunks.push(c);
      (await call('PUT', key, { body: Buffer.concat(chunks) })).resume();
    },
    get: (path) => call('GET', keyOf(path)),
    async size(path) {
      const res = await call('HEAD', keyOf(path), { accept: [404] });
      res.resume();
      return res.statusCode === 404 ? null : Number(res.headers['content-length']);
    },
    async list(folder) {
      const prefix = `${keyOf(folder)}/`;
      const names = new Set<string>();
      let token: string | undefined;
      do {
        const query: Record<string, string> = { 'list-type': '2', prefix, delimiter: '/' };
        if (token) query['continuation-token'] = token;
        const xml = await textOf(await call('GET', '', { query }));
        for (const found of [...xmlValues(xml, 'Prefix'), ...xmlValues(xml, 'Key')])
          if (found.startsWith(prefix) && found !== prefix) names.add(found.slice(prefix.length).replace(/\/$/, ''));
        token = xmlValues(xml, 'NextContinuationToken')[0];
      } while (token);
      return [...names];
    },
    async remove(folder, files) {
      // There are no folders, only names with slashes in them.
      for (const f of files) (await call('DELETE', keyOf(joinPath(folder, f)), { accept: [404] })).resume();
    },
    close: async () => {}
  };
}
