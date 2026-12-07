import type { FastifyInstance, FastifyRequest } from 'fastify';
import type Docker from 'dockerode';
import { z } from 'zod';
import { driverFor, driverForStack, envIdFor } from '../environments/registry';
import { requireGlobalManage, requireStackLevel, requireUser } from '../auth/guard';
import { hostScope, inScope } from '../auth/scope';
import { invalidInput, notFound } from '../lib/errors';
import { auditUser } from '../audit';
import { getStack } from '../db/repos/stacks';
import { getLimit, setLimit, type Rates } from '../db/repos/bandwidth';
import {
  applyToContainer,
  applyToStack,
  composeProject,
  containerName,
  effectiveLimit,
  skipReason,
  statusFor
} from '../bandwidth/apply';
import { MAX_KBIT } from '../bandwidth/script';

const idParam = z.object({ id: z.string().min(1) });
const nameParam = z.object({ name: z.string().min(1) });
const mbit = z
  .number()
  .positive()
  .max(MAX_KBIT / 1000)
  .nullable();
const ratesSchema = z.object({ downMbit: mbit, upMbit: mbit });

/** The API speaks Mbit/s (decimals allowed), the database and tc kbit/s. */
const toKbit = (v: number | null) => (v === null ? null : Math.max(1, Math.round(v * 1000)));
const toMbit = (r: Rates | null) =>
  r
    ? { downMbit: r.downKbit === null ? null : r.downKbit / 1000, upMbit: r.upKbit === null ? null : r.upKbit / 1000 }
    : null;

function parseRates(body: unknown): Rates {
  const parsed = ratesSchema.safeParse(body);
  if (!parsed.success) throw invalidInput('Invalid bandwidth limit', parsed.error);
  return { downKbit: toKbit(parsed.data.downMbit), upKbit: toKbit(parsed.data.upMbit) };
}

async function inspectInScope(req: FastifyRequest): Promise<Docker.ContainerInspectInfo> {
  const scope = await hostScope(req);
  const { id } = idParam.parse(req.params);
  let info: Docker.ContainerInspectInfo;
  try {
    info = await driverFor(req).docker().getContainer(id).inspect();
  } catch {
    throw notFound('Container not found');
  }
  if (!inScope(scope, info.Config?.Labels)) throw notFound('Container not found');
  return info;
}

async function containerBandwidth(req: FastifyRequest, info: Docker.ContainerInspectInfo) {
  const env = envIdFor(req);
  const name = containerName(info);
  const project = composeProject(info.Config?.Labels);
  const effective = await effectiveLimit(env, name, project);
  return {
    name,
    stack: project,
    own: toMbit(await getLimit(env, 'container', name)),
    stackDefault: project ? toMbit(await getLimit(env, 'stack', project)) : null,
    effective: effective ? { ...toMbit(effective), source: effective.source } : null,
    skipReason: skipReason(info),
    status: statusFor(env, info.Id)
  };
}

export default async function bandwidthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/containers/:id/bandwidth', async (req) => {
    const info = await inspectInScope(req);
    return containerBandwidth(req, info);
  });

  app.put('/api/containers/:id/bandwidth', async (req) => {
    const u = requireGlobalManage(req);
    const info = await inspectInScope(req);
    const rates = parseRates(req.body);
    const name = containerName(info);
    await setLimit(envIdFor(req), 'container', name, rates, u.id);
    await applyToContainer(driverFor(req), info.Id, { clear: true });
    await auditUser(req, u, {
      action: 'container.bandwidth.update',
      resource: 'container',
      resourceId: name,
      detail: rates
    });
    return containerBandwidth(req, await driverFor(req).docker().getContainer(info.Id).inspect());
  });

  app.get('/api/stacks/:name/bandwidth', async (req) => {
    const user = requireUser(req);
    const { name } = nameParam.parse(req.params);
    const stack = await getStack(req.envId, name);
    await requireStackLevel(user, stack, 'view');
    return { stack: stack.name, limit: toMbit(await getLimit(stack.environment_id, 'stack', stack.name)) };
  });

  app.put('/api/stacks/:name/bandwidth', async (req) => {
    const user = requireUser(req);
    const { name } = nameParam.parse(req.params);
    const stack = await getStack(req.envId, name);
    await requireStackLevel(user, stack, 'manage');
    const rates = parseRates(req.body);
    await setLimit(stack.environment_id, 'stack', stack.name, rates, user.id);
    await applyToStack(driverForStack(stack), stack.name, { clear: true });
    await auditUser(req, user, {
      action: 'stack.bandwidth.update',
      resource: 'stack',
      resourceId: stack.name,
      detail: rates
    });
    return { stack: stack.name, limit: toMbit(await getLimit(stack.environment_id, 'stack', stack.name)) };
  });
}
