/**
 * Which environment a request addresses. `/api/envs/<slug>/...` is rewritten to `/api/...` (so every route
 * exists once) with the slug remembered; plain `/api/...` addresses the local host, which keeps old URLs,
 * scripts and webhooks working.
 */
import type { IncomingMessage } from 'node:http';
import type { FastifyRequest } from 'fastify';
import { findEnvironmentBySlug } from '../db/repos/environments';
import { notFound } from '../lib/errors';
import { LOCAL_ENV_ID } from './types';

const ENV_PREFIX_RE = /^\/api\/envs\/([a-z0-9][a-z0-9_-]{0,63})(?=\/)/;
const SLUG = Symbol('dwui.envSlug');

type WithSlug = IncomingMessage & { [SLUG]?: string };

/** Fastify `rewriteUrl`: strips the environment prefix and keeps the slug on the raw request. */
export function rewriteEnvUrl(raw: IncomingMessage): string {
  const url = raw.url ?? '/';
  const m = ENV_PREFIX_RE.exec(url);
  if (!m) return url;
  (raw as WithSlug)[SLUG] = m[1];
  return '/api' + url.slice(m[0].length);
}

/** The slug from the URL prefix, or null for plain `/api/...` URLs. */
export const envSlugOf = (req: FastifyRequest): string | null => (req.raw as WithSlug)[SLUG] ?? null;

/** Resolves the request's environment once per request (onRequest hook); unknown slugs are a 404. */
export async function resolveRequestEnv(req: FastifyRequest): Promise<void> {
  const slug = envSlugOf(req);
  if (!slug) {
    req.envId = LOCAL_ENV_ID;
    return;
  }
  const env = await findEnvironmentBySlug(slug);
  if (!env) throw notFound(`No environment '${slug}'`);
  req.envId = env.id;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The environment (Docker host) this request addresses; the local host unless the URL names another. */
    envId: number;
  }
}
