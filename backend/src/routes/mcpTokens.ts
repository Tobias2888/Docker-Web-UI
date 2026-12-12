import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireActiveUser } from '../auth/guard';
import { forbidden, invalidInput, notFound } from '../lib/errors';
import * as tokensRepo from '../db/repos/tokens';
import { MCP_SCOPES } from '../mcp/server';
import { auditUser } from '../audit';
import { idParam } from '../lib/params';

const createSchema = z.object({
  name: z.string().min(1).max(100),
  access: z.enum(['read', 'operate']),
  expiresAt: z.string().datetime().nullish()
});

const isMcp = (t: tokensRepo.ApiToken) => (t.scopes ?? []).includes(MCP_SCOPES.read);

/** The agent token named in the URL, if the user may manage it. */
async function manageableToken(req: FastifyRequest) {
  const user = requireActiveUser(req);
  const { id } = idParam.parse(req.params);
  const token = (await tokensRepo.listTokens()).find((t) => Number(t.id) === id && isMcp(t));
  // Someone else's token looks the same as a missing one.
  if (!token || (user.role !== 'admin' && Number(token.created_by) !== user.id)) throw notFound('Token not found');
  return { user, id, token };
}

/**
 * AI-agent (MCP) tokens, for every user. A token acts with its creator's current rights (see mcp/server.ts),
 * so anyone may create one for themselves: it can never reach more than they can in the web UI.
 * Users see and manage (revoke, restore, delete) their own tokens; admins everyone's.
 */
export default async function mcpTokenRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/mcp-tokens', async (req) => {
    const user = requireActiveUser(req);
    const all = (await tokensRepo.listTokens()).filter(isMcp);
    const visible = user.role === 'admin' ? all : all.filter((t) => Number(t.created_by) === user.id);
    // The hash identifies the token for authentication; it never needs to leave the server.
    return { tokens: visible.map(({ token_hash: _hash, ...t }) => ({ ...t, mine: Number(t.created_by) === user.id })) };
  });

  app.post('/api/mcp-tokens', async (req) => {
    const user = requireActiveUser(req);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid token input', parsed.error);
    const { name, access } = parsed.data;
    if (access === 'operate' && user.role === 'global_auditor')
      throw forbidden('Auditors can only create read-only agent tokens');
    const { plain, hash } = tokensRepo.newTokenPair();
    const expiresAt = parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null;
    const scopes = access === 'operate' ? [MCP_SCOPES.read, MCP_SCOPES.operate] : [MCP_SCOPES.read];
    await tokensRepo.createToken({ name, tokenHash: hash, createdBy: user.id, stackId: null, scopes, expiresAt });
    await auditUser(req, user, {
      action: 'token.create',
      resource: 'token',
      resourceId: name,
      detail: { kind: 'mcp', access }
    });
    return { token: plain, name, access, expiresAt };
  });

  app.post('/api/mcp-tokens/:id/revoke', async (req) => {
    const { user, id, token } = await manageableToken(req);
    await tokensRepo.revokeToken(id);
    await auditUser(req, user, { action: 'token.revoke', resource: 'token', resourceId: token.name });
    return { ok: true };
  });

  app.post('/api/mcp-tokens/:id/restore', async (req) => {
    const { user, id, token } = await manageableToken(req);
    await tokensRepo.restoreToken(id);
    await auditUser(req, user, { action: 'token.restore', resource: 'token', resourceId: token.name });
    return { ok: true };
  });

  app.delete('/api/mcp-tokens/:id', async (req) => {
    const { user, id, token } = await manageableToken(req);
    await tokensRepo.deleteToken(id);
    await auditUser(req, user, { action: 'token.delete', resource: 'token', resourceId: token.name });
    return { ok: true };
  });
}
