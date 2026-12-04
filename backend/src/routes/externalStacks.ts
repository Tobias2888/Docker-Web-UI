import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import type Docker from 'dockerode';
import { z } from 'zod';
import { docker } from '../dockerclient/client';
import { requireGlobalManage, requireGlobalRead } from '../auth/guard';
import { badRequest, notFound } from '../lib/errors';
import { listStacks } from '../db/repos/stacks';
import { containerStatusesForProject } from '../compose/jobs';
import { parseLogQuery, streamProjectLogs } from '../compose/logs';
import { auditUser } from '../audit';

/**
 * "External" stacks: compose projects that run on this host but were not created in this app
 * (e.g. `docker compose up` in a terminal, Portainer, ...). They are detected from the labels
 * Compose puts on every container. The compose file lives on the host and is not managed here,
 * so only container-level control is offered (like Portainer's "limited" stacks).
 */

const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const WORKDIR_LABEL = 'com.docker.compose.project.working_dir';
const CONFIG_LABEL = 'com.docker.compose.project.config_files';

const nameParam = z.object({ name: z.string().min(1).max(200) });
const actionParams = nameParam.extend({ action: z.enum(['start', 'stop', 'restart']) });

export interface ExternalStack {
  name: string;
  services: string[];
  containers: number;
  running: number;
  workingDir: string | null;
  configFiles: string[];
  /** The project this app itself runs in; stopping it from the UI would take the UI down. */
  self: boolean;
}

/** Container id prefix of this process when running in Docker (Docker sets the hostname to it). */
const ownHostname = os.hostname();
export const isOwnContainer = (c: Pick<Docker.ContainerInfo, 'Id'>) =>
  ownHostname.length >= 12 && c.Id.startsWith(ownHostname);

async function projectContainers(): Promise<Map<string, Docker.ContainerInfo[]>> {
  const containers = await docker.listContainers({ all: true, filters: JSON.stringify({ label: [PROJECT_LABEL] }) });
  const managed = new Set((await listStacks()).map((s) => s.name));
  const byProject = new Map<string, Docker.ContainerInfo[]>();
  for (const c of containers) {
    const project = c.Labels[PROJECT_LABEL];
    if (!project || managed.has(project)) continue;
    byProject.set(project, [...(byProject.get(project) ?? []), c]);
  }
  return byProject;
}

function summarize(name: string, containers: Docker.ContainerInfo[]): ExternalStack {
  const first = containers[0]?.Labels ?? {};
  return {
    name,
    services: [...new Set(containers.map((c) => c.Labels[SERVICE_LABEL]).filter(Boolean))].sort(),
    containers: containers.length,
    running: containers.filter((c) => c.State === 'running').length,
    workingDir: first[WORKDIR_LABEL] ?? null,
    configFiles: (first[CONFIG_LABEL] ?? '').split(',').filter(Boolean),
    self: containers.some(isOwnContainer)
  };
}

export async function getExternal(name: string): Promise<{ stack: ExternalStack; containers: Docker.ContainerInfo[] }> {
  const containers = (await projectContainers()).get(name);
  if (!containers) throw notFound('External stack not found');
  return { stack: summarize(name, containers), containers };
}

export type ExternalAction = 'start' | 'stop' | 'restart';

/** Runs an action on every container of an external project. Refuses to stop this app's own project. */
export async function externalStackAction(
  name: string,
  action: ExternalAction
): Promise<{ failed: number; total: number }> {
  const { stack, containers } = await getExternal(name);
  if (stack.self && action !== 'start')
    throw badRequest('This stack runs Docker Web UI itself and cannot be stopped from here');
  const results = await Promise.allSettled(
    containers.map((c) => {
      const container = docker.getContainer(c.Id);
      if (action === 'start') return c.State === 'running' ? Promise.resolve() : container.start();
      if (action === 'stop') return c.State === 'running' ? container.stop() : Promise.resolve();
      return container.restart();
    })
  );
  return { failed: results.filter((r) => r.status === 'rejected').length, total: containers.length };
}

/** All compose projects not managed by this app. */
export async function listExternalStacks(): Promise<ExternalStack[]> {
  const byProject = await projectContainers();
  return [...byProject]
    .map(([name, containers]) => summarize(name, containers))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export default async function externalStackRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/external-stacks', async (req) => {
    requireGlobalRead(req);
    return { stacks: await listExternalStacks() };
  });

  app.get('/api/external-stacks/:name', async (req) => {
    requireGlobalRead(req);
    const { name } = nameParam.parse(req.params);
    const { stack } = await getExternal(name);
    return { stack, containers: await containerStatusesForProject(name) };
  });

  app.post('/api/external-stacks/:name/:action', async (req) => {
    const user = requireGlobalManage(req);
    const { name, action } = actionParams.parse(req.params);
    const { failed, total } = await externalStackAction(name, action);
    await auditUser(req, user, {
      action: `external_stack.${action}`,
      resource: 'stack',
      resourceId: name,
      detail: { failed }
    });
    if (failed) throw badRequest(`${failed} of ${total} containers could not be ${action}ed`);
    return { ok: true };
  });

  app.get('/api/external-stacks/:name/logs', async (req, reply) => {
    requireGlobalRead(req);
    const { name } = nameParam.parse(req.params);
    await getExternal(name);
    await streamProjectLogs(req, reply, name, parseLogQuery(req.query, 200));
  });
}
