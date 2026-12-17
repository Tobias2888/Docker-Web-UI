/**
 * MCP (Model Context Protocol) endpoint for AI agents: stateless Streamable HTTP at POST /mcp,
 * answering JSON-RPC with plain JSON (no server-initiated messages, so no SSE stream is needed).
 *
 * Auth: `Authorization: Bearer <token>` with an AI-agent token (scope `mcp:read`, optionally `mcp:operate`).
 * The token acts with the current role and stack grants of the user who created it, never with more:
 * a stack member's agent sees only their granted stacks, an auditor's agent can only read.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { audit } from '../audit';
import { hashToken } from '../lib/crypto';
import { AppError, describeIssues } from '../lib/errors';
import * as tokensRepo from '../db/repos/tokens';
import * as usersRepo from '../db/repos/users';
import { scopeForUser } from '../auth/scope';
import { getDriver } from '../environments/registry';
import { findEnvironmentBySlug } from '../db/repos/environments';
import { LOCAL_ENV_ID } from '../environments/types';
import { TOOLS, type Access, type AnyTool, type ToolContext, type ToolResult } from './tools';

export const MCP_SCOPES = { read: 'mcp:read', operate: 'mcp:operate' } as const;

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const SERVER_INFO = { name: 'docker-web-ui', version: '1.0.0' };
const INSTRUCTIONS =
  'Docker Web UI manages Docker on one or more servers (list_environments). Every tool takes an optional ' +
  '"environment" (server slug, default "local"); stack tools find a stack by name on any server if the name ' +
  'is unique. Use list_stacks / list_containers to orient yourself, ' +
  'get_container / container_logs / get_deploy_output to investigate, and (if this token may operate) ' +
  'container_action / stack_action to start, stop, restart or deploy, update_compose to change a managed ' +
  "stack's compose file (then deploy), and preview_import / import_stack (admins) to turn an external stack " +
  'into a managed one. get_env / update_env read and change the .env values of stacks where an admin allowed it ' +
  '(env_access in get_stack). Deleting things and shells are not available. Every call is recorded in the ' +
  'Docker Web UI activity log.';

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: RpcRequest['id'], code: number, message: string) => ({
  jsonrpc: '2.0' as const,
  id: id ?? null,
  error: { code, message }
});
const rpcResult = (id: RpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0' as const, id: id ?? null, result });

interface Caller {
  token: tokensRepo.ApiToken;
  access: Access;
  /** The token's creator as of this request. */
  user: usersRepo.PublicUser;
  ip: string;
}

/** Resolves the bearer token to an MCP caller, or null (the reply is then already sent). */
async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<Caller | null> {
  const deny = (status: number, message: string) => {
    void reply
      .code(status)
      .header('WWW-Authenticate', 'Bearer realm="docker-web-ui"')
      .send(rpcError(null, -32001, message));
    return null;
  };
  const auth = String(req.headers.authorization ?? '');
  if (!auth.startsWith('Bearer ')) return deny(401, 'An AI-agent token is required (Authorization: Bearer …)');
  const row = await tokensRepo.findByTokenHash(hashToken(auth.slice(7).trim()));
  if (!row || row.revoked_at) return deny(401, 'Invalid or revoked token');
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return deny(401, 'Token expired');
  const scopes = row.scopes ?? [];
  if (!scopes.includes(MCP_SCOPES.read)) return deny(403, 'This token is not an AI-agent (MCP) token');
  // The token never has more rights than its creator has now; their role and grants are checked per call.
  const creator = await usersRepo.findById(Number(row.created_by));
  if (!creator?.is_active) return deny(403, 'The user who created this token is disabled or no longer exists');
  // Auditors can only read; stack members may operate, limited by their per-stack grants in each tool.
  const canOperate = creator.role !== 'global_auditor';
  void tokensRepo.markTokenUsed(row.id);
  return {
    token: row,
    access: scopes.includes(MCP_SCOPES.operate) && canOperate ? 'operate' : 'read',
    user: usersRepo.toPublic(creator),
    ip: req.ip
  };
}

function visibleTools(caller: Caller): AnyTool[] {
  const isGlobal = caller.user.role !== 'stack_member';
  return TOOLS.filter(
    (t) =>
      (caller.access === 'operate' || t.access === 'read') &&
      (isGlobal || !('globalOnly' in t && t.globalOnly)) &&
      (caller.user.role === 'admin' || !('adminOnly' in t && t.adminOnly))
  );
}

async function callTool(caller: Caller, params: Record<string, unknown> | undefined) {
  const name = String(params?.name ?? '');
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new RpcFault(-32602, `Unknown tool: ${name}`);
  // `environment` (which Docker host) is handled here for every tool, then removed before the tool's own
  // validation, so tools only see the context it resolves to.
  const { environment, ...toolArgs } = (params?.arguments ?? {}) as Record<string, unknown>;
  const actor = { id: Number(caller.token.id), label: caller.token.name, ip: caller.ip };
  const base = { actorType: 'token' as const, actorId: actor.id, actorLabel: actor.label, ip: caller.ip };
  if (tool.access === 'operate' && caller.access !== 'operate') {
    await audit({
      ...base,
      action: 'mcp.call.rejected',
      resource: 'mcp',
      resourceId: name,
      detail: { reason: 'read-only token' }
    });
    return toolError(`'${name}' needs a token with operate access; this token is read-only.`);
  }
  try {
    const env = await resolveEnvironment(environment);
    const ctx: ToolContext = {
      access: caller.access,
      user: caller.user,
      scope: await scopeForUser(caller.user, env.id),
      driver: getDriver(env.id),
      envSlug: env.slug,
      envExplicit: environment !== undefined,
      actor
    };
    const args = (tool.input as { parse: (v: unknown) => unknown }).parse(toolArgs);
    const run = tool.run as (a: unknown, c: ToolContext) => Promise<ToolResult>;
    const result = await run(args, ctx);
    await audit(
      result.audit
        ? { ...base, ...result.audit, detail: { ...result.audit.detail, via: 'mcp' } }
        : {
            ...base,
            action: 'mcp.call',
            resource: 'mcp',
            resourceId: name,
            detail: { arguments: params?.arguments ?? {} }
          }
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      structuredContent: wrap(result.data)
    };
  } catch (err) {
    const message =
      err instanceof ZodError
        ? `Invalid arguments: ${describeIssues(err)}`
        : err instanceof AppError || err instanceof Error
          ? err.message
          : String(err);
    await audit({ ...base, action: 'mcp.call.failed', resource: 'mcp', resourceId: name, detail: { error: message } });
    // Tool failures are results the agent can read and react to, not protocol errors.
    return toolError(message);
  }
}

/** The environment a tool call names (`environment`: slug), the local host if it names none. */
async function resolveEnvironment(arg: unknown): Promise<{ id: number; slug: string }> {
  if (arg === undefined || arg === null || arg === '') return { id: LOCAL_ENV_ID, slug: 'local' };
  if (typeof arg !== 'string') throw new Error('environment must be a server name (slug), e.g. "local"');
  const env = await findEnvironmentBySlug(arg);
  if (!env || !env.enabled) throw new Error(`No server '${arg}' (list_environments shows the servers)`);
  return { id: env.id, slug: env.slug };
}

/** Every tool but list_environments takes `environment`; added here so tools need not repeat it. */
function withEnvironment(t: AnyTool): Record<string, unknown> {
  if (t.name === 'list_environments') return t.inputSchema;
  const schema = t.inputSchema as { properties?: Record<string, unknown> };
  return {
    ...schema,
    properties: {
      ...(schema.properties ?? {}),
      environment: {
        type: 'string',
        description: 'Server (environment slug from list_environments) to act on; default "local".'
      }
    }
  };
}

/** structuredContent must be an object. */
const wrap = (data: unknown) => (data && typeof data === 'object' && !Array.isArray(data) ? data : { result: data });
const toolError = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

class RpcFault extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

async function handle(caller: Caller, msg: RpcRequest): Promise<unknown> {
  switch (msg.method) {
    case 'initialize': {
      const requested = String(msg.params?.protocolVersion ?? '');
      return {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return {
        tools: visibleTools(caller).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: withEnvironment(t),
          annotations: {
            readOnlyHint: t.access === 'read',
            destructiveHint: false,
            openWorldHint: false
          }
        }))
      };
    case 'tools/call':
      return callTool(caller, msg.params);
    default:
      throw new RpcFault(-32601, `Method not found: ${msg.method}`);
  }
}

export default async function mcpRoutes(app: FastifyInstance): Promise<void> {
  app.post('/mcp', async (req, reply) => {
    const caller = await authenticate(req, reply);
    if (!caller) return reply;
    const body = req.body as RpcRequest | RpcRequest[] | undefined;
    const messages = Array.isArray(body) ? body : body ? [body] : [];
    if (messages.length === 0) return reply.code(400).send(rpcError(null, -32600, 'Invalid request'));

    const responses: unknown[] = [];
    for (const msg of messages) {
      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        responses.push(rpcError(msg?.id, -32600, 'Invalid request'));
        continue;
      }
      // Notifications (no id) and client responses get no reply.
      if (msg.id === undefined || msg.id === null) continue;
      try {
        responses.push(rpcResult(msg.id, await handle(caller, msg)));
      } catch (err) {
        responses.push(rpcError(msg.id, err instanceof RpcFault ? err.code : -32603, (err as Error).message));
      }
    }
    if (responses.length === 0) return reply.code(202).send();
    return reply.send(Array.isArray(body) ? responses : responses[0]);
  });

  // No server-to-client stream and no sessions: GET (SSE) and DELETE (end session) are not offered.
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header('Allow', 'POST')
      .send(rpcError(null, -32000, 'Use POST'));
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
