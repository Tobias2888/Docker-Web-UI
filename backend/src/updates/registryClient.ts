/**
 * Asks a registry which digest an image tag points to now, without pulling it: a HEAD request for the
 * manifest, which Docker Hub does not count against its pull limit. Handles the token handshake (Bearer) and
 * Basic auth, with the credentials saved under Registries when there are any.
 */
import { hostOfImage, registryAuthFor } from '../dockerclient/client';

export interface ImageRef {
  /** Host to talk to, e.g. registry-1.docker.io or ghcr.io. */
  host: string;
  /** Repository path on that host, e.g. library/nginx. */
  repository: string;
  tag: string;
}

const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json'
].join(', ');

const TIMEOUT_MS = 15_000;

/** `nginx` → registry-1.docker.io / library/nginx : latest. Null for references pinned to a digest. */
export function parseImageRef(ref: string): ImageRef | null {
  const r = ref.trim();
  if (!r || r.includes('@')) return null;
  const registry = hostOfImage(r);
  let rest = r.split('/')[0] === registry ? r.slice(registry.length + 1) : r;
  let tag = 'latest';
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  if (!rest) return null;
  const hub = ['docker.io', 'index.docker.io', 'registry-1.docker.io'].includes(registry);
  if (hub && !rest.includes('/')) rest = `library/${rest}`;
  return { host: hub ? 'registry-1.docker.io' : registry, repository: rest, tag };
}

/** `Bearer realm="…",service="…",scope="…"` → its scheme and parameters. */
export function parseChallenge(header: string): { scheme: string; params: Record<string, string> } {
  const space = header.indexOf(' ');
  const scheme = (space < 0 ? header : header.slice(0, space)).toLowerCase();
  const params: Record<string, string> = {};
  for (const m of header.slice(space + 1).matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) params[m[1].toLowerCase()] = m[2];
  return { scheme, params };
}

const tokens = new Map<string, { token: string; expires: number }>();

async function bearerToken(
  params: Record<string, string>,
  repository: string,
  basic: string | null
): Promise<string | null> {
  if (!params.realm) return null;
  const scope = params.scope ?? `repository:${repository}:pull`;
  const key = `${params.realm}|${params.service ?? ''}|${scope}|${basic ?? ''}`;
  const cached = tokens.get(key);
  if (cached && cached.expires > Date.now()) return cached.token;
  const url = new URL(params.realm);
  if (params.service) url.searchParams.set('service', params.service);
  url.searchParams.set('scope', scope);
  const res = await fetch(url, {
    headers: basic ? { authorization: `Basic ${basic}` } : {},
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`the registry refused a token (${res.status})`);
  const body = (await res.json()) as { token?: string; access_token?: string; expires_in?: number };
  const token = body.token ?? body.access_token;
  if (!token) return null;
  tokens.set(key, { token, expires: Date.now() + Math.max(30, (body.expires_in ?? 60) - 10) * 1000 });
  return token;
}

/**
 * A request to the registry for the image's repository at `path` (after `/v2/<repository>/`), answering the auth
 * challenge with the saved credentials. Throws a readable error for refused, missing and rate-limited requests.
 */
async function registryRequest(
  imageRef: string,
  pathFor: (ref: ImageRef) => string,
  init: { method: 'GET' | 'HEAD'; accept?: string },
  notFound = 'tag not found in the registry'
): Promise<Response> {
  const ref = parseImageRef(imageRef.replace(/@.*$/, ''));
  if (!ref) throw new Error('pinned to a digest');
  const creds = await registryAuthFor(imageRef);
  const basic =
    creds?.username || creds?.password
      ? Buffer.from(`${creds.username ?? ''}:${creds.password ?? ''}`).toString('base64')
      : null;
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(ref.host) ? 'http' : 'https';
  const base = `${scheme}://${ref.host}`;
  const url = `${base}/v2/${ref.repository}/${pathFor(ref)}`;

  const send = (authorization?: string) =>
    fetch(url, {
      method: init.method,
      headers: {
        ...(init.accept ? { accept: init.accept } : {}),
        ...(authorization ? { authorization } : {})
      },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });

  let res = await send();
  if (res.status === 401) {
    const { scheme: authScheme, params } = parseChallenge(res.headers.get('www-authenticate') ?? '');
    if (authScheme === 'bearer') {
      const token = await bearerToken(params, ref.repository, basic);
      if (token) res = await send(`Bearer ${token}`);
    } else if (authScheme === 'basic' && basic) {
      res = await send(`Basic ${basic}`);
    }
  }
  if (res.status === 401 || res.status === 403) {
    // Docker Hub answers the same for private and for missing repositories.
    throw new Error(
      basic
        ? 'the registry refused the saved credentials'
        : 'not found in the registry, or it needs credentials (add them under Registries)'
    );
  }
  if (res.status === 404) throw new Error(notFound);
  if (res.status === 429) throw new Error('the registry limits requests right now; try again later');
  if (!res.ok) throw new Error(`the registry answered ${res.status}`);
  return res;
}

/** The digest a tag points to now (the multi-platform index for multi-platform images, as Docker stores it). */
export async function remoteDigest(imageRef: string): Promise<string> {
  const res = await registryRequest(imageRef, (ref) => `manifests/${encodeURIComponent(ref.tag)}`, {
    method: 'HEAD',
    accept: MANIFEST_TYPES
  });
  const digest = res.headers.get('docker-content-digest');
  if (!digest) throw new Error('the registry did not say which digest the tag has');
  return digest;
}

export interface Platform {
  os: string;
  architecture: string;
  variant?: string;
}

interface Blob {
  digest: string;
  size: number;
}

export interface Manifest {
  config: Blob;
  layers: Blob[];
}

interface Index {
  manifests: (Blob & { platform?: Platform })[];
}

/** The manifest an index has for a platform, preferring the exact variant (arm/v7). */
export function pickPlatform(index: Index, want: Platform): string | null {
  const fits = index.manifests.filter(
    (m) => m.platform?.os === want.os && m.platform.architecture === want.architecture
  );
  return (fits.find((m) => m.platform?.variant === want.variant) ?? fits[0])?.digest ?? null;
}

/** An image's manifest for a platform: its layers with their download sizes. Null if there is none for it. */
export async function manifestFor(imageRef: string, platform: Platform): Promise<Manifest | null> {
  const get = async (reference: string) => {
    const res = await registryRequest(imageRef, () => `manifests/${reference}`, {
      method: 'GET',
      accept: MANIFEST_TYPES
    });
    return (await res.json()) as Partial<Manifest & Index>;
  };
  const at = imageRef.indexOf('@');
  const tag = parseImageRef(imageRef)?.tag ?? 'latest';
  let manifest = await get(at < 0 ? encodeURIComponent(tag) : imageRef.slice(at + 1));
  if (manifest.manifests) {
    const digest = pickPlatform(manifest as Index, platform);
    if (!digest) return null;
    manifest = await get(digest);
  }
  return manifest.config && manifest.layers ? (manifest as Manifest) : null;
}

/** Ids of an image's unpacked layers, in the order of its manifest's layers. */
export async function imageConfigDiffIds(imageRef: string, config: Blob): Promise<string[]> {
  const res = await registryRequest(imageRef, () => `blobs/${config.digest}`, { method: 'GET' });
  return ((await res.json()) as { rootfs?: { diff_ids?: string[] } }).rootfs?.diff_ids ?? [];
}

const TAG_PAGE = 1000;
const MAX_TAG_PAGES = 20;

/** Every tag of the image's repository (up to 20 000), following the registry's `Link: <…>; rel="next"` pages. */
export async function listTags(imageRef: string): Promise<string[]> {
  const tags: string[] = [];
  let next: string | null = `tags/list?n=${TAG_PAGE}`;
  for (let page = 0; next && page < MAX_TAG_PAGES; page++) {
    const path: string = next;
    const res = await registryRequest(imageRef, () => path, { method: 'GET' }, 'repository not found');
    const body = (await res.json()) as { tags?: string[] | null };
    tags.push(...(body.tags ?? []));
    next = nextTagPage(res.headers.get('link'));
  }
  return tags;
}

/** `</v2/library/nginx/tags/list?last=x&n=1000>; rel="next"` → `tags/list?last=x&n=1000`. */
export function nextTagPage(link: string | null): string | null {
  const m = link?.match(/<([^>]+)>\s*;\s*rel="?next"?/);
  if (!m) return null;
  const q = m[1].indexOf('tags/list');
  return q < 0 ? null : m[1].slice(q);
}
