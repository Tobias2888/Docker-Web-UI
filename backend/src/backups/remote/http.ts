import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Without any sign of life for this long the request has failed; servers may take a while to store a big file. */
const IDLE_MS = 5 * 60_000;

export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Buffer | Readable;
  insecureTls?: boolean;
}

/**
 * One request. Not `fetch`: that can neither send a stream with a fixed length nor accept a self-signed certificate.
 * Redirects are not followed, they would send the login somewhere else.
 */
export async function send(req: HttpRequest): Promise<IncomingMessage> {
  const url = new URL(req.url);
  const lib = url.protocol === 'https:' ? https : http;
  let request: http.ClientRequest;
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    request = lib.request(
      url,
      { method: req.method, headers: req.headers, rejectUnauthorized: !req.insecureTls },
      resolve
    );
    request.setTimeout(IDLE_MS, () => request.destroy(new Error('the server did not answer in time')));
    request.on('error', (err: NodeJS.ErrnoException) => reject(new Error(describeNetError(err))));
  });
  if (req.body && !Buffer.isBuffer(req.body)) {
    // Both: the server may answer (and refuse) before everything is sent.
    const sent = pipeline(req.body, request!);
    sent.catch(() => {});
    const res = await Promise.race([response, sent.then(() => response)]);
    return res;
  }
  request!.end(req.body);
  return response;
}

/** What went wrong with a connection, in words. */
export function describeNetError(err: NodeJS.ErrnoException): string {
  if (err.code === 'ENOTFOUND') return 'the host name is not known';
  if (err.code === 'ECONNREFUSED') return 'the server refused the connection';
  if (/SELF_SIGNED|UNABLE_TO_VERIFY|CERT_/.test(err.code ?? ''))
    return `the server's certificate is not trusted (${err.code})`;
  return err.message || String(err.code);
}

export async function textOf(res: IncomingMessage, max = 5_000_000): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const c of res as AsyncIterable<Buffer>) {
    length += c.length;
    if (length > max) throw new Error('the answer of the server is too long');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The texts of all elements with this name, whatever namespace prefix they carry. */
export function xmlValues(xml: string, name: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([^<]*)</`, 'g');
  return [...xml.matchAll(re)].map((m) =>
    m[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&')
      .trim()
  );
}
