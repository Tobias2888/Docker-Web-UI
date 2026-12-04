/**
 * Tools offered to AI agents over MCP. Deliberately limited: agents can inspect everything a global
 * auditor can, and (with an "operate" token) start/stop/restart and deploy, but there are no tools to
 * delete anything, open a shell, or change compose files: with those an agent would effectively be root.
 */
import { z } from 'zod';
import { docker, containerNameFor, portMappings } from '../dockerclient/client';
import { demux } from '../dockerclient/stream';
import { listStacks, findStackByName } from '../db/repos/stacks';
import { getJob, latestJobs } from '../db/repos/jobs';
import { containerStatusesForProject, getActiveJob, startJob } from '../compose/jobs';
import { externalStackAction, getExternal, isOwnContainer, listExternalStacks } from '../routes/externalStacks';
import { scrubSecretsInText } from '../lib/redact';
import { envContentFor } from '../compose/manager';
import { badRequest, forbidden, notFound } from '../lib/errors';

export type Access = 'read' | 'operate';

export interface ToolContext {
  access: Access;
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
const DEPLOY_WAIT_MS = 180_000;

async function inspectContainer(ref: string) {
  try {
    return await docker.getContainer(ref).inspect();
  } catch {
    throw notFound(`No container named or with id '${ref}'`);
  }
}

async function readLogs(ref: string, tail: number, since?: string): Promise<string[]> {
  const info = await inspectContainer(ref);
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
async function awaitJob(stackName: string, jobId: number) {
  const deadline = Date.now() + DEPLOY_WAIT_MS;
  while (Date.now() < deadline) {
    const active = getActiveJob(stackName);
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
    name: 'list_stacks',
    description:
      'List compose stacks: ones managed by Docker Web UI (deployable) and external ones started elsewhere (start/stop/restart only).',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async () => {
      const managed = await listStacks();
      return {
        data: {
          managed: managed.map((s) => ({
            name: s.name,
            last_deploy_status: s.last_deploy_status,
            last_deployed_at: s.last_deployed_at,
            last_deploy_error: s.last_deploy_error
          })),
          external: (await listExternalStacks()).map((s) => ({
            name: s.name,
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
      'Details of one stack: its containers and their state; for managed stacks also the compose file, the names (not values) of its .env variables and recent deploys.',
    access: 'read',
    input: z.object({ name: z.string().min(1) }),
    inputSchema: obj({ name: str('Stack name') }, ['name']),
    run: async ({ name }) => {
      const stack = await findStackByName(name);
      const containers = await containerStatusesForProject(name);
      if (!stack) {
        const { stack: ext } = await getExternal(name);
        return { data: { type: 'external', ...ext, containers } };
      }
      const envKeys = (envContentFor(stack) ?? '')
        .split('\n')
        .map((l) => l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1])
        .filter(Boolean);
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
          last_deploy_status: stack.last_deploy_status,
          last_deploy_error: stack.last_deploy_error,
          compose_yaml: stack.compose_yaml,
          env_variable_names: envKeys,
          containers,
          recent_deploys: jobs
        }
      };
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
    run: async ({ stack: name, job_id }) => {
      const stack = await findStackByName(name);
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
    run: async ({ filter }) => {
      const all = (await docker.listContainers({ all: true })).map(summarizeContainer);
      const f = filter?.toLowerCase();
      return {
        data: f ? all.filter((c) => [c.name, c.image, c.stack ?? ''].some((v) => v.toLowerCase().includes(f))) : all
      };
    }
  }),
  tool({
    name: 'get_container',
    description:
      'Details of a container: state, health, restart count, image, ports, mounts, networks and the names (not values) of its environment variables.',
    access: 'read',
    input: z.object({ container: z.string().min(1) }),
    inputSchema: obj({ container: str('Container name or id') }, ['container']),
    run: async ({ container }) => {
      const i = await inspectContainer(container);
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
          env_variable_names: (i.Config.Env ?? []).map((e) => e.split('=')[0]),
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
    run: async ({ container, tail, since }) => ({ data: await readLogs(container, tail, since) })
  }),
  tool({
    name: 'list_images',
    description: 'List local images with tags, size and how many containers use them.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async () => {
      const [images, containers] = await Promise.all([docker.listImages(), docker.listContainers({ all: true })]);
      return {
        data: images.map((im) => ({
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
    run: async () => {
      const [{ Volumes }, containers] = await Promise.all([docker.listVolumes(), docker.listContainers({ all: true })]);
      return {
        data: (Volumes ?? []).map((v) => ({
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
    run: async () => ({
      data: (await docker.listNetworks()).map((n) => ({
        name: n.Name,
        driver: n.Driver,
        scope: n.Scope,
        internal: n.Internal
      }))
    })
  }),
  tool({
    name: 'system_info',
    description: 'Docker engine version, operating system, CPU/memory and container counts.',
    access: 'read',
    input: z.object({}),
    inputSchema: obj(),
    run: async () => {
      const i = await docker.info();
      return {
        data: {
          docker_version: i.ServerVersion,
          os: i.OperatingSystem,
          cpus: i.NCPU,
          memory_gb: Math.round((i.MemTotal / 1e9) * 10) / 10,
          containers: { total: i.Containers, running: i.ContainersRunning, stopped: i.ContainersStopped },
          images: i.Images
        }
      };
    }
  }),
  tool({
    name: 'container_action',
    description: 'Start, stop or restart a container. Waits until Docker has finished the action.',
    access: 'operate',
    input: z.object({ container: z.string().min(1), action: z.enum(['start', 'stop', 'restart']) }),
    inputSchema: obj(
      { container: str('Container name or id'), action: { type: 'string', enum: ['start', 'stop', 'restart'] } },
      ['container', 'action']
    ),
    run: async ({ container, action }) => {
      const info = await inspectContainer(container);
      if (action !== 'start' && isOwnContainer(info)) throw forbidden('This container runs Docker Web UI itself');
      const name = await containerNameFor(info.Id);
      const c = docker.getContainer(info.Id);
      try {
        await (action === 'start' ? c.start() : action === 'stop' ? c.stop() : c.restart());
      } catch (err) {
        const e = err as { statusCode?: number; reason?: string; message?: string };
        if (e.statusCode !== 304) throw badRequest(e.reason ?? e.message ?? 'operation failed');
      }
      const after = await docker.getContainer(info.Id).inspect();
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
      const managed = await findStackByName(name);
      const actor = { type: 'token' as const, id: ctx.actor.id, label: ctx.actor.label, ip: ctx.actor.ip };
      if (managed) {
        if (action === 'start' || action === 'stop' || action === 'restart')
          throw badRequest(`'${name}' is a managed stack: use deploy, pull_and_deploy or down`);
        const job = await startJob(name, action === 'down' ? 'down' : 'up', actor, {
          pull: action === 'pull_and_deploy' ? 'always' : 'missing'
        });
        // The job audits its own start and outcome under this token.
        return { data: { stack: name, action, ...(await awaitJob(name, job.id)) } };
      }
      if (action !== 'start' && action !== 'stop' && action !== 'restart')
        throw badRequest(`'${name}' is an external stack: use start, stop or restart`);
      const { failed, total } = await externalStackAction(name, action);
      return {
        data: { stack: name, action, containers: total, failed, now: await containerStatusesForProject(name) },
        audit: { action: `external_stack.${action}`, resource: 'stack', resourceId: name, detail: { failed } }
      };
    }
  })
];

export type AnyTool = (typeof TOOLS)[number];
