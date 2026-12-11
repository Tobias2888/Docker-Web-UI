/**
 * Which version a moving tag (`latest`, `stable`, `2`, `1.25-alpine`) stands for: the version tag in the same
 * repository that points to the same digest. Tags are listed once per check, the likely ones (versions that fit
 * the tag, newest first) are looked up one by one, and what was found is cached by digest.
 */
import { listTags, parseImageRef, remoteDigest } from './registryClient';

/** Words that name a channel, not a variant: `latest` fits `1.2.3`, but `alpine` fits `1.2.3-alpine`. */
const CHANNELS = new Set(['latest', 'stable', 'lts', 'mainline', 'release', 'current', 'main', 'master']);
/** Most manifest lookups per tag and check. */
const MAX_LOOKUPS = 30;
const VERSION = /^(v?)(\d+(?:\.\d+)*)(-.+)?$/;

interface Parsed {
  prefix: string;
  parts: number[];
  suffix: string;
}

function parseVersion(tag: string): Parsed | null {
  const m = VERSION.exec(tag);
  if (!m) return null;
  return { prefix: m[1], parts: m[2].split('.').map(Number), suffix: m[3] ?? '' };
}

/** Whether a tag already names one exact version (three or more numbers), so there is nothing to look up. */
export function isExactVersion(tag: string): boolean {
  const v = parseVersion(tag);
  return !!v && v.parts.length >= 3;
}

/**
 * The tags that may stand for the same image as `tag`, most likely first: versions with the tag's variant suffix
 * (and inside its version, for `2` or `1.25`), the most precise ones only, newest first.
 */
export function versionCandidates(tag: string, tags: string[]): string[] {
  const own = parseVersion(tag);
  let suffix: string;
  let within: number[] = [];
  if (own) {
    suffix = own.suffix;
    within = own.parts;
  } else if (CHANNELS.has(tag)) {
    suffix = '';
  } else {
    // `stable-alpine` → `-alpine`; a bare variant like `alpine` → `-alpine`.
    const dash = tag.indexOf('-');
    suffix = dash >= 0 && CHANNELS.has(tag.slice(0, dash)) ? tag.slice(dash) : `-${tag}`;
  }
  const fitting = tags
    .filter((t) => t !== tag)
    .map((t) => ({ t, v: parseVersion(t) }))
    .filter(
      (x): x is { t: string; v: Parsed } =>
        !!x.v &&
        x.v.suffix === suffix &&
        x.v.parts.length > within.length &&
        within.every((n, i) => x.v!.parts[i] === n)
    );
  if (fitting.length === 0) return [];
  // `1.2.3` rather than `1.2` or `1` when the repository has full versions: they point to the same image too.
  const precision = Math.max(...fitting.map((x) => Math.min(x.v.parts.length, 3)));
  return fitting
    .filter((x) => x.v.parts.length >= precision)
    .sort((a, b) => compareParts(b.v.parts, a.v.parts))
    .map((x) => x.t);
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

/** repository + digest → version tag (permanent: a version tag that matched once is the answer). */
const found = new Map<string, string>();
const repoKey = (ref: string) => {
  const p = parseImageRef(ref);
  return p ? `${p.host}/${p.repository}` : ref;
};

export function cachedVersion(ref: string, digest: string): string | undefined {
  return found.get(`${repoKey(ref)}@${digest}`);
}

/** Digests whose version was looked for and not found: not looked for again until this time. */
const misses = new Map<string, number>();
const MISS_TTL_MS = 24 * 60 * 60_000;
/** The tags each repository had when last listed. */
const repoTags = new Map<string, Set<string>>();

/**
 * `version` as a tag of the image's repository (as is or with a `v`), if the repository has such a tag. An image's
 * version label is only trusted this way: it often names the base image's version instead (an Ubuntu `22.04`).
 */
export function knownTag(ref: string, version: string): string | undefined {
  const tags = repoTags.get(repoKey(ref));
  if (!tags) return undefined;
  return [version, `v${version}`, version.replace(/^v/, '')].find((t) => tags.has(t));
}

/**
 * Finds the version tags for the given digests of `ref` (the current one in the registry and the ones containers
 * run). Digests already known are skipped; ones not found within `MAX_LOOKUPS` lookups stay unknown.
 */
export async function resolveVersions(ref: string, digests: string[]): Promise<void> {
  const parsed = parseImageRef(ref);
  if (!parsed || isExactVersion(parsed.tag)) return;
  const key = repoKey(ref);
  const wanted = new Set(
    digests.filter((d) => !cachedVersion(ref, d) && (misses.get(`${key}@${d}`) ?? 0) < Date.now())
  );
  if (wanted.size === 0) return;
  const tags = await listTags(ref);
  repoTags.set(key, new Set(tags));
  const candidates = versionCandidates(parsed.tag, tags).slice(0, MAX_LOOKUPS);
  const base = ref.slice(0, ref.length - (ref.endsWith(`:${parsed.tag}`) ? parsed.tag.length + 1 : 0));
  for (const tag of candidates) {
    if (wanted.size === 0) break;
    let digest: string;
    try {
      digest = await remoteDigest(`${base}:${tag}`);
    } catch {
      continue;
    }
    if (wanted.has(digest)) {
      found.set(`${key}@${digest}`, tag);
      wanted.delete(digest);
    }
  }
  for (const d of wanted) misses.set(`${key}@${d}`, Date.now() + MISS_TTL_MS);
}
