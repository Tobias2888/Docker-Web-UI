/**
 * Tools offered to AI agents over MCP. Every call acts with the current rights of the user who created
 * the token: a stack member's agent sees only their granted stacks (and what belongs to them), exactly as
 * in the web UI, and what a role cannot see there it cannot get here either. With an "operate" token agents can start/stop/restart, deploy, edit compose files (under the
 * stack's safe-compose policy, like in the web UI) and import external stacks (admins only). The .env values
 * are only within reach for stacks where a stack admin turned that on (mcp_env_access). Still out of reach even for
 * admins: deleting anything, shells, that setting itself, and the trusted / allow-build flags that lift the
 * safe-compose policy: with those an agent would effectively be root.
 */
import { z } from 'zod';
import type Docker from 'dockerode';
import { containerNameFor, portMappings } from '../dockerclient/client';
import { driverForStack, getDriver } from '../environments/registry';
import { listEnvironments } from '../db/repos/environments';
import type { EnvironmentDriver } from '../environments/types';
import { demux } from '../dockerclient/stream';
import {
  listStacksForUser,
  findStack,
  updateStack,
  type GrantLevel,
  type Stack,
  findStacksNamed
} from '../db/repos/stacks';
import type { PublicUser } from '../db/repos/users';
import { hasLevel, requireStackLevel, stackLevelForUser } from '../auth/guard';
import { containerAccess, stackLevels } from '../auth/access';
import { inScope, visibleContainers, visibleRefs, type HostScope } from '../auth/scope';
import { getJob, latestJobs } from '../db/repos/jobs';
import { containerStatusesForProject, getActiveJob, startJob } from '../compose/jobs';
import { externalStackAction, getExternal, listExternalStacks } from '../routes/externalStacks';
import { scrubSecretsInText } from '../lib/redact';
import { ensureStackFiles, envContentFor, validateStackYaml } from '../compose/manager';
import { importExternalStack, previewImport } from '../compose/importer';
import { encryptSecret } from '../lib/crypto';
import { config } from '../config';
import { badRequest, forbidden, notFound } from '../lib/errors';

export type Access = 'read' | 'operate';

export interface ToolContext {
  access: Access;
  /** The token's creator, with their current role: the token acts with exactly these rights. */
  user: PublicUser;
  scope: HostScope;
  /** The Docker host the call addresses (managed stacks use their own environment). */
  driver: EnvironmentDriver;
  /** Slug of that environment, and whether the call named it (else it is the local host by default). */
  envSlug: string;
  envExplicit: boolean;
  /** Token identity, for job attribution and the audit log. */
  actor: { id: number; label: string; ip: string | null };
}

export interface ToolResult {
  /** Shown to the agent as JSON text. */
  data: unknown;
  /** Audit entry for state-changing calls; read calls are audited generically. */
  audit?: { action: string; resource: string; resourceId: string; detail?: Record<string, unknown> };
}

interface Tool<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  access: Access;
  /** Only for admins: like the matching web UI action. */
  adminOnly?: boolean;
  input: S;
  /** JSON Schema of `input`, as MCP clients expect. */
  inputSchema: Record<string, unknown>;
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult>;
}

const tool = <S extends z.ZodTypeAny>(t: Tool<S>) => t;
const obj = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
});
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });

const MAX_LOG_LINES = 500;
const MAX_COMPOSE_BYTES = 512 * 1024;
const MAX_ENV_BYTES = 256 * 1024;

const envNames = (env: string) =>
  env
    .split('\n')
    .map((l) => l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1])
    .filter((k): k is string => !!k);

function requireAdmin(ctx: ToolContext): void {
  if (ctx.user.role !== 'admin') throw forbidden('Only admins can do this');
}
const DEPLOY_WAIT_MS = 180_000;

async function inspectContainer(docker: Docker, ref: string) {
  try {
    return await docker.getContainer(ref).inspect();
  } catch {
    throw notFound(`No container named or with id '${ref}'`);
  }
}

/** A container the caller may see; others look the same as missing, so their names do not leak. */
async function inspectVisible(ref: string, ctx: ToolContext) {
  const info = await inspectContainer(ctx.driver.docker(), ref);
  if (!inScope(ctx.scope, info.Config.Labels)) throw notFound(`No container named or with id '${ref}'`);
  return info;
}

async function mayControl(info: Docker.ContainerInspectInfo, ctx: ToolContext): Promise<boolean> {
  const levelOf = await stackLevels(ctx.user, ctx.driver.id);
  return containerAccess(ctx.user, levelOf(info.Config.Labels), ctx.driver.isOwnContainer(info.Id)).control;
}

/**
 * The managed stack `name` if the caller holds at least `need` on it; null if there is no managed stack of
 * that name. A stack the caller has no grant on is reported as missing.
 */
async function managedStack(name: string, ctx: ToolContext, need: GrantLevel): Promise<Stack | null> {
  const stack = ctx.envExplicit ? await findStack(ctx.driver.id, name) : await stackOnAnyServer(name, ctx);
  if (!stack) return null;
  if (!(await stackLevelForUser(ctx.user, stack))) throw notFound(`No stack '${name}'`);
  await requireStackLevel(ctx.user, stack, need);
  return stack;
}

/** A managed stack whose .env values the caller may reach: manage access, and a stack admin allowed it for agents. */
async function stackWithEnvAccess(name: string, ctx: ToolContext): Promise<Stack> {
  const stack = await managedStack(name, ctx, 'manage');
  if (!stack) throw notFound(`No managed stack '${name}'`);
  if (!stack.mcp_env_access)
    throw forbidden(
      `AI agents may not access the .env values of '${name}'. A stack admin can allow it in the web UI, under the ` +
        "stack's Settings & access."
    );
  return stack;
}

/**
 * Without an `environment`, a stack name is looked up on every server: used if exactly one stack of that
 * name is visible to the caller, otherwise the agent is asked to say which server.
 */
async function stackOnAnyServer(name: string, ctx: ToolContext): Promise<Stack | null> {
  const visible: Stack[] = [];
  for (const s of await findStacksNamed(name)) if (await stackLevelForUser(ctx.user, s)) visible.push(s);
  if (visible.length <= 1) return visible[0] ?? null;
  const slugs = await envSlugs();
  throw badRequest(
    `There is a stack '${name}' on several servers (${visible.map((s) => slugs.get(s.environment_id)).join(', ')}): ` +
      'pass "environment" to say which.'
  );
}

/** Environment id → slug, for showing where a stack runs. */
async function envSlugs(): Promise<Map<number, string>> {
  return new Map((await listEnvironments()).map((e) => [e.id, e.slug]));
}

/** External (unmanaged) stacks belong to no grant, so only global roles see them. */
function requireExternalAccess(name: string, ctx: ToolContext): void {
  if (!ctx.scope.all) throw notFound(`No stack '${name}'`);
}

async function readLogs(
  docker: Docker,
  info: Awaited<ReturnType<typeof inspectContainer>>,
  tail: number,
  since?: string
) {
  const buf = (await docker.getContainer(info.Id).logs({
    stdout: true,
    stderr: true,
    follow: false,
    tail,
    timestamps: true,
    ...(since ? { since: Math.floor(new Date(since).getTime() / 1000) } : {})
  })) as unknown as Buffer;
  const lines: string[] = [];
  if (info.Config.Tty) lines.push(...buf.toString('utf8').split(/\r?\n/));
  else demux(buf, (_type, line) => lines.push(line));
  return lines.filter(Boolean).slice(-MAX_LOG_LINES).map(scrubSecretsInText);
}

function summarizeContainer(c: {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Ports: Parameters<typeof portMappings>[0];
  Labels: Record<string, string>;
}) {
  return {
    id: c.Id.slice(0, 12),
    name: c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12),
    image: c.Image,
    state: c.State,
    status: c.Status,
    stack: c.Labels['com.docker.compose.project'] ?? null,
    ports: portMappings(c.Ports)
  };
}

/** Waits for a deploy job to finish (bounded), then returns its result and output tail. */
async function awaitJob(stackId: number, jobId: number) {
  const deadline = Date.now() + DEPLOY_WAIT_MS;
  while (Date.now() < deadline) {
    const active = getActiveJob(stackId);
    if (!active || active.id !== jobId || active.done) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const job = await getJob(jobId);
  const output = scrubSecretsInText(job.output ?? '')
    .split('\n')
    .filter(Boolean)
    .slice(-80);
  return { jobId, status: job.status, output };
}

export const TOOLS = [
  tool({
    name: 'list_environments',
    description:
      'List the servers (Docker hosts) Docker Web UI manages, with their connection state. Pass a slug as "environment" to other tools.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async () => ({
      data: (await listEnvironments())
        .filter((e) => e.enabled)
        .map((e) => {
          let status: { state: string; error?: string };
          try {
            status = getDriver(e.id).status();
          } catch (err) {
            status = { state: 'error', error: (err as Error).message };
          }
          return { environment: e.slug, name: e.name, kind: e.kind, ...status };
        })
    })
  }),
  tool({
    name: 'list_stacks',
    description:
      'List compose stacks: ones managed by Docker Web UI (deployable; on every server unless "environment" is given) and external ones started elsewhere on the server (start/stop/restart only).',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async (_args, ctx) => {
      const managed = await listStacksForUser(ctx.user.id, ctx.scope.all, ctx.envExplicit ? ctx.driver.id : undefined);
      const slugs = await envSlugs();
      return {
        data: {
          managed: managed.map((s) => ({
            name: s.name,
            environment: slugs.get(s.environment_id) ?? String(s.environment_id),
            last_deploy_status: s.last_deploy_status,
            last_deployed_at: s.last_deployed_at,
            last_deploy_error: s.last_deploy_error
          })),
          external: (ctx.scope.all ? await listExternalStacks(ctx.driver) : []).map((s) => ({
            name: s.name,
            environment: ctx.envSlug,
            running: s.running,
            containers: s.containers,
            services: s.services,
            is_docker_web_ui_itself: s.self
          }))
        }
      };
    }
  }),
  tool({
    name: 'get_stack',
    description:
      'Details of one stack: its containers and their state; for managed stacks also recent deploys, whether agents may access the values (env_access: get_env, update_env) and, with manage access, the compose file and the names (not values) of its .env variables.',
    access: 'read',
    input: z.object({ name: z.string().min(1) }),
    inputSchema: obj({ name: str('Stack name') }, ['name']),
    run: async ({ name }, ctx) => {
      const stack = await managedStack(name, ctx, 'view');
      if (!stack) requireExternalAccess(name, ctx);
      const containers = await containerStatusesForProject((stack ? driverForStack(stack) : ctx.driver).docker(), name);
      if (!stack) {
        const { stack: ext } = await getExternal(ctx.driver, name);
        return { data: { type: 'external', environment: ctx.envSlug, ...ext, containers } };
      }
      const canManage = hasLevel(await stackLevelForUser(ctx.user, stack), 'manage');
      const jobs = (await latestJobs(stack.id, 5)).map((j) => ({
        id: j.id,
        action: j.action,
        status: j.status,
        started_at: j.started_at,
        triggered_by: j.triggered_by_label
      }));
      return {
        data: {
          type: 'managed',
          name: stack.name,
          environment: (await envSlugs()).get(stack.environment_id) ?? String(stack.environment_id),
          last_deploy_status: stack.last_deploy_status,
          last_deploy_error: stack.last_deploy_error,
          ...(canManage
            ? { compose_yaml: stack.compose_yaml, env_variable_names: envNames(envContentFor(stack) ?? '') }
            : {}),
          env_access: stack.mcp_env_access,
          containers,
          recent_deploys: jobs
        }
      };
    }
  }),
  tool({
    name: 'get_env',
    description:
      "A managed stack's .env file with its values, which can be secrets: read it only when you need them (get_stack lists the names). Only for stacks where a stack admin allowed it (env_access in get_stack); needs manage access to the stack.",
    access: 'read',
    input: z.object({ stack: z.string().min(1) }),
    inputSchema: obj({ stack: str('Managed stack name') }, ['stack']),
    run: async ({ stack: name }, ctx) => {
      const stack = await stackWithEnvAccess(name, ctx);
      return { data: { stack: name, env: envContentFor(stack) ?? '' } };
    }
  }),
  tool({
    name: 'get_deploy_output',
    description: "Output of a managed stack's deploy job (the latest one if no job id is given).",
    access: 'read',
    input: z.object({ stack: z.string().min(1), job_id: z.number().int().positive().optional() }),
    inputSchema: obj({ stack: str('Managed stack name'), job_id: { type: 'integer', description: 'Deploy job id' } }, [
      'stack'
    ]),
    run: async ({ stack: name, job_id }, ctx) => {
      const stack = await managedStack(name, ctx, 'view');
      if (!stack) throw notFound(`No managed stack '${name}'`);
      const id = job_id ?? (await latestJobs(stack.id, 1))[0]?.id;
      if (!id) return { data: { message: 'This stack has not been deployed yet' } };
      const job = await getJob(id);
      if (job.stack_id !== stack.id) throw notFound('Job belongs to a different stack');
      const output = scrubSecretsInText(job.output ?? '')
        .split('\n')
        .filter(Boolean)
        .slice(-300);
      return { data: { jobId: job.id, action: job.action, status: job.status, output } };
    }
  }),
  tool({
    name: 'list_containers',
    description: 'List containers (running and stopped) with state, image, stack and published ports.',
    access: 'read',
    input: z.object({ filter: z.string().optional() }),
    inputSchema: obj({ filter: str('Only containers whose name, image or stack contains this text') }),
    run: async ({ filter }, ctx) => {
      const all = (await visibleContainers(ctx.driver.docker(), ctx.scope)).map((c) => ({
        ...summarizeContainer(c),
        environment: ctx.envSlug
      }));
      const f = filter?.toLowerCase();
      return {
        data: f ? all.filter((c) => [c.name, c.image, c.stack ?? ''].some((v) => v.toLowerCase().includes(f))) : all
      };
    }
  }),
  tool({
    name: 'get_container',
    description:
      'Details of a container: state, health, restart count, image, ports, mounts, networks and, if you may control it, the names (not values) of its environment variables.',
    access: 'read',
    input: z.object({ container: z.string().min(1) }),
    inputSchema: obj({ container: str('Container name or id') }, ['container']),
    run: async ({ container }, ctx) => {
      const i = await inspectVisible(container, ctx);
      return {
        data: {
          id: i.Id.slice(0, 12),
          name: i.Name.replace(/^\//, ''),
          image: i.Config.Image,
          created: i.Created,
          state: {
            status: i.State.Status,
            health: i.State.Health?.Status ?? null,
            exit_code: i.State.ExitCode,
            started_at: i.State.StartedAt,
            finished_at: i.State.FinishedAt,
            error: i.State.Error || null
          },
          restart_count: i.RestartCount,
          restart_policy: i.HostConfig.RestartPolicy?.Name ?? null,
          stack: i.Config.Labels?.['com.docker.compose.project'] ?? null,
          // Values can hold secrets; agents get the variable names only.
          ...((await mayControl(i, ctx))
            ? { env_variable_names: (i.Config.Env ?? []).map((e) => e.split('=')[0]) }
            : {}),
          ports: i.NetworkSettings.Ports,
          mounts: i.Mounts.map((m) => ({
            type: m.Type,
            source: m.Name ?? m.Source,
            destination: m.Destination,
            rw: m.RW
          })),
          networks: Object.keys(i.NetworkSettings.Networks ?? {})
        }
      };
    }
  }),
  tool({
    name: 'container_logs',
    description: 'Recent log lines of a container (secrets that look like tokens or passwords are masked).',
    access: 'read',
    input: z.object({
      container: z.string().min(1),
      tail: z.number().int().min(1).max(MAX_LOG_LINES).default(100),
      since: z.string().datetime().optional()
    }),
    inputSchema: obj(
      {
        container: str('Container name or id'),
        tail: { type: 'integer', minimum: 1, maximum: MAX_LOG_LINES, default: 100, description: 'Number of lines' },
        since: str('Only lines after this ISO timestamp', { format: 'date-time' })
      },
      ['container']
    ),
    run: async ({ container, tail, since }, ctx) => ({
      data: await readLogs(ctx.driver.docker(), await inspectVisible(container, ctx), tail, since)
    })
  }),
  tool({
    name: 'list_images',
    description: 'List local images with tags, size and how many containers use them.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async (_args, ctx) => {
      const [images, containers, refs] = await Promise.all([
        ctx.driver.docker().listImages(),
        visibleContainers(ctx.driver.docker(), ctx.scope),
        visibleRefs(ctx.driver.docker(), ctx.scope)
      ]);
      return {
        data: images
          .filter((im) => !refs || refs.images.has(im.Id))
          .map((im) => ({
            id: im.Id.replace('sha256:', '').slice(0, 12),
            tags: im.RepoTags ?? [],
            size_mb: Math.round(im.Size / 1e6),
            created: new Date(im.Created * 1000).toISOString(),
            containers: containers.filter((c) => c.ImageID === im.Id).length
          }))
      };
    }
  }),
  tool({
    name: 'list_volumes',
    description: 'List volumes and which containers use them.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async (_args, ctx) => {
      const [{ Volumes }, containers, refs] = await Promise.all([
        ctx.driver.docker().listVolumes(),
        visibleContainers(ctx.driver.docker(), ctx.scope),
        visibleRefs(ctx.driver.docker(), ctx.scope)
      ]);
      return {
        data: (Volumes ?? [])
          .filter((v) => !refs || refs.volumes.has(v.Name) || inScope(ctx.scope, v.Labels))
          .map((v) => ({
            name: v.Name,
            driver: v.Driver,
            used_by: containers
              .filter((c) => c.Mounts?.some((m) => m.Name === v.Name))
              .map((c) => c.Names[0]?.replace(/^\//, ''))
          }))
      };
    }
  }),
  tool({
    name: 'list_networks',
    description: 'List Docker networks.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async (_args, ctx) => {
      const [networks, refs] = await Promise.all([
        ctx.driver.docker().listNetworks(),
        visibleRefs(ctx.driver.docker(), ctx.scope)
      ]);
      return {
        data: networks
          .filter((n) => !refs || refs.networks.has(n.Id) || inScope(ctx.scope, n.Labels))
          .map((n) => ({ name: n.Name, driver: n.Driver, scope: n.Scope, internal: n.Internal }))
      };
    }
  }),
  tool({
    name: 'system_info',
    description:
      'Docker engine version, operating system, CPU/memory, and counts of the containers and images you can see.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async (_args, ctx) => {
      const i = await ctx.driver.docker().info();
      const host = { docker_version: i.ServerVersion, os: i.OperatingSystem, cpus: i.NCPU };
      const memory_gb = Math.round((i.MemTotal / 1e9) * 10) / 10;
      if (ctx.scope.all) {
        return {
          data: {
            ...host,
            memory_gb,
            containers: { total: i.Containers, running: i.ContainersRunning, stopped: i.ContainersStopped },
            images: i.Images
          }
        };
      }
      // Same as the dashboard for stack members: host basics, counts of their own containers only.
      const [mine, refs] = await Promise.all([
        visibleContainers(ctx.driver.docker(), ctx.scope),
        visibleRefs(ctx.driver.docker(), ctx.scope)
      ]);
      const running = mine.filter((c) => c.State === 'running').length;
      return {
        data: {
          ...host,
          memory_gb,
          containers: { total: mine.length, running, stopped: mine.length - running },
          images: refs?.images.size ?? 0
        }
      };
    }
  }),
  tool({
    name: 'preview_import',
    description:
      'Preview importing an external stack (started in a terminal, Portainer, …) as a managed stack: the compose file it would get (the original file if readable, else generated from the containers), the names of its .env variables, warnings and anything blocking the import. Admins only.',
    access: 'read',
    adminOnly: true,
    input: z.object({ name: z.string().min(1).max(200) }),
    inputSchema: obj({ name: str('External stack name') }, ['name']),
    run: async ({ name }, ctx) => {
      requireAdmin(ctx);
      const p = await previewImport(ctx.driver, name);
      return {
        data: {
          name: p.name,
          source: p.source,
          source_path: p.sourcePath,
          compose_yaml: p.composeYaml,
          // Values can hold secrets; agents get the variable names only.
          env_variable_names: envNames(p.env),
          warnings: p.warnings,
          blockers: p.blockers,
          importable: p.blockers.length === 0
        }
      };
    }
  }),
  tool({
    name: 'import_stack',
    description:
      'Import an external stack as a managed stack, keeping its name so compose adopts its containers, volumes and networks. Uses the compose file from preview_import unless compose_yaml is given, and the .env found there. The compose file must pass the safe-compose policy (no trusted / build flags; an admin can set those in the web UI). With deploy=true it runs the deploy right away and returns its output; otherwise the containers keep running untouched until the next deploy. Admins only.',
    access: 'operate',
    adminOnly: true,
    input: z.object({
      name: z.string().min(1).max(200),
      compose_yaml: z.string().min(1).max(MAX_COMPOSE_BYTES).optional(),
      deploy: z.boolean().default(false)
    }),
    inputSchema: obj(
      {
        name: str('External stack name'),
        compose_yaml: str('Compose file to use instead of the previewed one'),
        deploy: { type: 'boolean', default: false, description: 'Deploy right after the import' }
      },
      ['name']
    ),
    run: async ({ name, compose_yaml, deploy }, ctx) => {
      requireAdmin(ctx);
      requireExternalAccess(name, ctx);
      const preview = await previewImport(ctx.driver, name);
      const imported = await importExternalStack({
        driver: ctx.driver,
        name,
        composeYaml: compose_yaml ?? preview.composeYaml,
        env: preview.env,
        trusted: false,
        allowBuild: false,
        ownerId: ctx.user.id
      });
      const audit = {
        action: 'stack.import',
        resource: 'stack',
        resourceId: name,
        detail: { trusted: false, allowBuild: false, deploy, customCompose: !!compose_yaml }
      };
      if (!deploy) return { data: { stack: name, imported: true, warnings: preview.warnings }, audit };
      const actor = { type: 'token' as const, id: ctx.actor.id, label: ctx.actor.label, ip: ctx.actor.ip };
      const job = await startJob(imported, 'up', actor, { pull: 'missing' });
      return {
        data: { stack: name, imported: true, warnings: preview.warnings, deploy: await awaitJob(imported.id, job.id) },
        audit
      };
    }
  }),
  tool({
    name: 'update_compose',
    description:
      "Replace a managed stack's compose file (get the current one with get_stack). It is checked against the stack's safe-compose policy and saved; it takes effect with the next deploy (stack_action). Needs manage access to the stack.",
    access: 'operate',
    input: z.object({ stack: z.string().min(1), compose_yaml: z.string().min(1).max(MAX_COMPOSE_BYTES) }),
    inputSchema: obj({ stack: str('Managed stack name'), compose_yaml: str('The complete new compose file') }, [
      'stack',
      'compose_yaml'
    ]),
    run: async ({ stack: name, compose_yaml }, ctx) => {
      const stack = await managedStack(name, ctx, 'manage');
      if (!stack) throw notFound(`No managed stack '${name}' (import an external stack first with import_stack)`);
      await validateStackYaml(stack, compose_yaml, envContentFor(stack));
      const updated = await updateStack(stack.id, { compose_yaml });
      await ensureStackFiles(updated, compose_yaml, envContentFor(updated));
      return {
        data: { stack: name, saved: true, next: 'Deploy with stack_action to apply the change' },
        audit: { action: 'stack.manifest.update', resource: 'stack', resourceId: name }
      };
    }
  }),
  tool({
    name: 'update_env',
    description:
      "Replace a managed stack's .env file. Pass the complete file: get the current one with get_env first, variables you leave out are removed. It takes effect with the next deploy (stack_action). Only for stacks where a stack admin allowed it (env_access in get_stack); needs manage access to the stack.",
    access: 'operate',
    input: z.object({ stack: z.string().min(1), env: z.string().max(MAX_ENV_BYTES) }),
    inputSchema: obj(
      { stack: str('Managed stack name'), env: str('The complete new .env file, one KEY=value per line') },
      ['stack', 'env']
    ),
    run: async ({ stack: name, env }, ctx) => {
      const stack = await stackWithEnvAccess(name, ctx);
      const updated = await updateStack(stack.id, { env_encrypted: encryptSecret(env, config.appSecret) });
      await ensureStackFiles(updated, updated.compose_yaml, env);
      return {
        data: {
          stack: name,
          saved: true,
          env_variable_names: envNames(env),
          next: 'Deploy with stack_action to apply the change'
        },
        // The values stay out of the activity log.
        audit: { action: 'stack.env.update', resource: 'stack', resourceId: name }
      };
    }
  }),
  tool({
    name: 'container_action',
    description:
      'Start, stop or restart a container. Waits until Docker has finished the action. For containers of a managed stack it needs manage access to that stack.',
    access: 'operate',
    input: z.object({ container: z.string().min(1), action: z.enum(['start', 'stop', 'restart']) }),
    inputSchema: obj(
      { container: str('Container name or id'), action: { type: 'string', enum: ['start', 'stop', 'restart'] } },
      ['container', 'action']
    ),
    run: async ({ container, action }, ctx) => {
      const info = await inspectVisible(container, ctx);
      if (!(await mayControl(info, ctx))) throw forbidden('You do not have sufficient access to this container');
      if (action !== 'start' && ctx.driver.isOwnContainer(info.Id))
        throw forbidden('This container runs Docker Web UI itself');
      const name = await containerNameFor(ctx.driver.docker(), info.Id);
      const c = ctx.driver.docker().getContainer(info.Id);
      try {
        await (action === 'start' ? c.start() : action === 'stop' ? c.stop() : c.restart());
      } catch (err) {
        const e = err as { statusCode?: number; reason?: string; message?: string };
        if (e.statusCode !== 304) throw badRequest(e.reason ?? e.message ?? 'operation failed');
      }
      const after = await ctx.driver.docker().getContainer(info.Id).inspect();
      return {
        data: { container: name, action, state: after.State.Status, health: after.State.Health?.Status ?? null },
        audit: {
          action: `container.${action}`,
          resource: 'container',
          resourceId: name,
          detail: { id: info.Id.slice(0, 12) }
        }
      };
    }
  }),
  tool({
    name: 'stack_action',
    description:
      'Act on a stack. Managed stacks: deploy (local images), pull_and_deploy (download newest images first) or down; waits for the deploy and returns its output. External stacks: start, stop or restart all containers.',
    access: 'operate',
    input: z.object({
      stack: z.string().min(1),
      action: z.enum(['deploy', 'pull_and_deploy', 'down', 'start', 'stop', 'restart'])
    }),
    inputSchema: obj(
      {
        stack: str('Stack name'),
        action: { type: 'string', enum: ['deploy', 'pull_and_deploy', 'down', 'start', 'stop', 'restart'] }
      },
      ['stack', 'action']
    ),
    run: async ({ stack: name, action }, ctx) => {
      const managed = await managedStack(name, ctx, 'deploy');
      if (!managed) requireExternalAccess(name, ctx);
      const actor = { type: 'token' as const, id: ctx.actor.id, label: ctx.actor.label, ip: ctx.actor.ip };
      if (managed) {
        if (action === 'start' || action === 'stop' || action === 'restart')
          throw badRequest(`'${name}' is a managed stack: use deploy, pull_and_deploy or down`);
        const job = await startJob(managed, action === 'down' ? 'down' : 'up', actor, {
          pull: action === 'pull_and_deploy' ? 'always' : 'missing'
        });
        // The job audits its own start and outcome under this token.
        return { data: { stack: name, action, ...(await awaitJob(managed.id, job.id)) } };
      }
      if (action !== 'start' && action !== 'stop' && action !== 'restart')
        throw badRequest(`'${name}' is an external stack: use start, stop or restart`);
      const { failed, total } = await externalStackAction(ctx.driver, name, action);
      return {
        data: {
          stack: name,
          action,
          containers: total,
          failed,
          now: await containerStatusesForProject(ctx.driver.docker(), name)
        },
        audit: { action: `external_stack.${action}`, resource: 'stack', resourceId: name, detail: { failed } }
      };
    }
  })
];

export type AnyTool = (typeof TOOLS)[number];
