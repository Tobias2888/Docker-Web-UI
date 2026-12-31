import { stopAndRemove } from '../compose/remove';
import type { FastifyInstance } from 'fastify';
import type Docker from 'dockerode';
import { z } from 'zod';
import { driverFor } from '../environments/registry';
import { LOCAL_ENV_ID, type EnvironmentDriver } from '../environments/types';
import { isGlobalManager, requireGlobalManage, requireGlobalRead } from '../auth/guard';
import { badRequest, notFound } from '../lib/errors';
import { listStacks } from '../db/repos/stacks';
import { containerStatusesForProject } from '../compose/jobs';
import { stackVolumes } from '../compose/volumes';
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

/** Compose projects on the environment's host, without the ones Docker Web UI manages there. */
async function projectContainers(driver: EnvironmentDriver): Promise<Map<string, Docker.ContainerInfo[]>> {
  const containers = await driver
    .docker()
    .listContainers({ all: true, filters: JSON.stringify({ label: [PROJECT_LABEL] }) });
  const managed = new Set(
    (await listStacks()).filter((s) => (s.environment_id ?? LOCAL_ENV_ID) === driver.id).map((s) => s.name)
  );
  const byProject = new Map<string, Docker.ContainerInfo[]>();
  for (const c of containers) {
    const project = c.Labels[PROJECT_LABEL];
    if (!project || managed.has(project)) continue;
    byProject.set(project, [...(byProject.get(project) ?? []), c]);
  }
  return byProject;
}

function summarize(driver: EnvironmentDriver, name: string, containers: Docker.ContainerInfo[]): ExternalStack {
  const first = containers[0]?.Labels ?? {};
  return {
    name,
    services: [...new Set(containers.map((c) => c.Labels[SERVICE_LABEL]).filter(Boolean))].sort(),
    containers: containers.length,
    running: containers.filter((c) => c.State === 'running').length,
    workingDir: first[WORKDIR_LABEL] ?? null,
    configFiles: (first[CONFIG_LABEL] ?? '').split(',').filter(Boolean),
    self: containers.some((c) => driver.isOwnContainer(c.Id))
  };
}

export async function getExternal(
  driver: EnvironmentDriver,
  name: string
): Promise<{ stack: ExternalStack; containers: Docker.ContainerInfo[] }> {
  const containers = (await projectContainers(driver)).get(name);
  if (!containers) throw notFound('External stack not found');
  return { stack: summarize(driver, name, containers), containers };
}

export type ExternalAction = 'start' | 'stop' | 'restart';

/** Runs an action on every container of an external project. Refuses to stop this app's own project. */
export async function externalStackAction(
  driver: EnvironmentDriver,
  name: string,
  action: ExternalAction
): Promise<{ failed: number; total: number }> {
  const { stack, containers } = await getExternal(driver, name);
  if (stack.self && action !== 'start')
    throw badRequest('This stack runs Docker Web UI itself and cannot be stopped from here');
  const results = await Promise.allSettled(
    containers.map((c) => {
      const container = driver.docker().getContainer(c.Id);
      if (action === 'start') return c.State === 'running' ? Promise.resolve() : container.start();
      if (action === 'stop') return c.State === 'running' ? container.stop() : Promise.resolve();
      return container.restart();
    })
  );
  return { failed: results.filter((r) => r.status === 'rejected').length, total: containers.length };
}

/**
 * Deletes an external project's containers and networks, like `docker compose down`. Volumes, images and the
 * project's files on the host stay, so whoever made it can bring it back.
 */
export async function deleteExternalStack(
  driver: EnvironmentDriver,
  name: string
): Promise<{ containers: number; failed: number; networks: number }> {
  const { stack, containers } = await getExternal(driver, name);
  if (stack.self) throw badRequest('This stack runs Docker Web UI itself and cannot be deleted from here');
  const docker = driver.docker();
  const removed = await Promise.allSettled(containers.map((c) => stopAndRemove(docker, c.Id)));
  const failed = removed.filter((r) => r.status === 'rejected').length;
  if (failed) return { containers: containers.length - failed, failed, networks: 0 };
  const networks = await docker.listNetworks({ filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${name}`] }) });
  // One that a container outside the stack still uses stays.
  const gone = await Promise.allSettled(networks.map((n) => docker.getNetwork(n.Id).remove()));
  return { containers: containers.length, failed, networks: gone.filter((r) => r.status === 'fulfilled').length };
}

/** All compose projects not managed by this app. */
export async function listExternalStacks(driver: EnvironmentDriver): Promise<ExternalStack[]> {
  const byProject = await projectContainers(driver);
  return [...byProject]
    .map(([name, containers]) => summarize(driver, name, containers))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export default async function externalStackRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/external-stacks', async (req) => {
    requireGlobalRead(req);
    return { stacks: await listExternalStacks(driverFor(req)) };
  });

  app.get('/api/external-stacks/:name', async (req) => {
    requireGlobalRead(req);
    const { name } = nameParam.parse(req.params);
    const driver = driverFor(req);
    const { stack } = await getExternal(driver, name);
    return { stack, containers: await containerStatusesForProject(driver.docker(), name) };
  });

  app.get('/api/external-stacks/:name/volumes', async (req) => {
    const user = requireGlobalRead(req);
    const { name } = nameParam.parse(req.params);
    const driver = driverFor(req);
    await getExternal(driver, name);
    const volumes = await stackVolumes(driver.docker(), name, { showForeignNames: true });
    return { volumes: volumes.map((v) => ({ ...v, files: isGlobalManager(user) })) };
  });

  app.delete('/api/external-stacks/:name', async (req) => {
    const user = requireGlobalManage(req);
    const { name } = nameParam.parse(req.params);
    const removed = await deleteExternalStack(driverFor(req), name);
    await auditUser(req, user, {
      action: 'external_stack.delete',
      resource: 'stack',
      resourceId: name,
      detail: removed
    });
    if (removed.failed)
      throw badRequest(`${removed.failed} of ${removed.failed + removed.containers} containers could not be deleted`);
    return { ok: true, removed };
  });

  app.post('/api/external-stacks/:name/:action', async (req) => {
    const user = requireGlobalManage(req);
    const { name, action } = actionParams.parse(req.params);
    const { failed, total } = await externalStackAction(driverFor(req), name, action);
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
    const driver = driverFor(req);
    await getExternal(driver, name);
    await streamProjectLogs(req, reply, driver.docker(), name, parseLogQuery(req.query, 200));
  });
}
