/**
 * Importing a compose project that was started outside Docker Web UI (a terminal, Portainer, …) as a
 * managed stack. The stack keeps the project name, so `docker compose` adopts its existing containers,
 * volumes and networks.
 *
 * The compose file comes, in this order of preference, from:
 *  1. the original file named in the containers' compose labels, read from this app's filesystem, or out of
 *     a container that has it mounted (Portainer keeps stacks under its /data volume), via the Docker API;
 *  2. otherwise, a compose file generated from the running containers.
 * Either way the admin reviews and edits it before the import.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type Docker from 'dockerode';
import { stringify as toYaml } from 'yaml';
import type { EnvironmentDriver } from '../environments/types';
import { badRequest } from '../lib/errors';
import { getExternal } from '../routes/externalStacks';
import { createStack, deleteStack, findStack, STACK_NAME_RE, type Stack } from '../db/repos/stacks';
import { encryptSecret } from '../lib/crypto';
import { config } from '../config';
import { ensureStackFiles, parseManifestSafe, validateStackYaml } from './manager';

const L = {
  project: 'com.docker.compose.project',
  service: 'com.docker.compose.service',
  workdir: 'com.docker.compose.project.working_dir',
  configFiles: 'com.docker.compose.project.config_files',
  envFile: 'com.docker.compose.project.environment_file',
  number: 'com.docker.compose.container-number',
  oneoff: 'com.docker.compose.oneoff',
  dependsOn: 'com.docker.compose.depends_on',
  volume: 'com.docker.compose.volume',
  network: 'com.docker.compose.network'
};
const MAX_FILE_BYTES = 1024 * 1024;

export interface ImportPreview {
  name: string;
  composeYaml: string;
  env: string;
  /** Where the compose file came from: the original file, or generated from the containers. */
  source: 'file' | 'generated';
  sourcePath: string | null;
  warnings: string[];
  /** Problems that block the import as is (the name), as opposed to warnings. */
  blockers: string[];
}

export async function previewImport(driver: EnvironmentDriver, name: string): Promise<ImportPreview> {
  const { stack, containers } = await getExternal(driver, name);
  const blockers: string[] = [];
  if (stack.self) blockers.push('This stack runs Docker Web UI itself and cannot be imported.');
  if (!STACK_NAME_RE.test(name))
    blockers.push(
      `'${name}' is not a valid stack name (lowercase letters, digits, dash, underscore; max 64), so its containers cannot be adopted.`
    );
  if (await findStack(driver.id, name)) blockers.push(`A managed stack named '${name}' already exists here.`);

  const labels = containers[0]?.Labels ?? {};
  const original = await readOriginal(driver, labels);
  if (original) {
    return {
      name,
      composeYaml: original.compose,
      env: original.env,
      source: 'file',
      sourcePath: original.path,
      warnings: [
        ...(/^\/data\/compose\/\d+\//.test(original.path)
          ? [
              'This looks like a Portainer stack. After the import Portainer still lists it: remove it there only with care, since deleting a stack in Portainer also removes its containers.'
            ]
          : []),
        ...original.warnings,
        ...manifestWarnings(original.compose, labels[L.workdir] ?? null)
      ],
      blockers
    };
  }
  const generated = await generateCompose(driver.docker(), name, containers);
  const configFiles = (labels[L.configFiles] ?? '').split(',').filter(Boolean);
  return {
    name,
    composeYaml: generated.yaml,
    env: generated.env,
    source: 'generated',
    sourcePath: null,
    warnings: [
      configFiles.length
        ? `The original compose file (${configFiles.join(', ')}) could not be read, so this one was generated from the running containers. Check it, especially commands and health checks.`
        : 'There is no original compose file, so this one was generated from the running containers. Check it, especially commands and health checks.',
      ...generated.warnings,
      ...manifestWarnings(generated.yaml, null)
    ],
    blockers
  };
}

// ---------------------------------------------------------------------------------------------------------
// Reading the original files

interface Original {
  path: string;
  compose: string;
  env: string;
  warnings: string[];
}

async function readOriginal(driver: EnvironmentDriver, labels: Record<string, string>): Promise<Original | null> {
  const files = (labels[L.configFiles] ?? '').split(',').filter(Boolean);
  if (files.length === 0) return null;
  const warnings: string[] = [];
  if (files.length > 1) {
    // Compose merges several files; we would have to do the same to get the effective configuration.
    warnings.push(`This stack was started from ${files.length} compose files; only ${files[0]} was imported.`);
  }
  const compose = await readAnywhere(driver, files[0]);
  if (compose === null) return null;

  // The env file: an explicit one from the labels, else `.env` (compose) or `stack.env` (Portainer) beside it.
  const dir = labels[L.workdir] || path.posix.dirname(files[0]);
  const envCandidates = [
    ...(labels[L.envFile] ?? '').split(',').filter(Boolean),
    path.posix.join(dir, '.env'),
    path.posix.join(dir, 'stack.env')
  ];
  let env = '';
  for (const candidate of envCandidates) {
    const text = await readAnywhere(driver, candidate);
    if (text !== null) {
      env = text;
      break;
    }
  }
  return { path: files[0], compose, env, warnings };
}

/**
 * Reads a file of the environment's host: from this app's filesystem (local host only), or out of a running
 * container that has it mounted.
 */
async function readAnywhere(driver: EnvironmentDriver, file: string): Promise<string | null> {
  if (!path.posix.isAbsolute(file)) return null;
  if (driver.kind === 'local') {
    try {
      const stat = await fs.stat(file);
      if (stat.isFile() && stat.size <= MAX_FILE_BYTES) return await fs.readFile(file, 'utf8');
    } catch {
      // not on this filesystem; try the containers
    }
  }
  const docker = driver.docker();
  const running = await docker.listContainers({ filters: JSON.stringify({ status: ['running'] }) });
  for (const c of running) {
    // Only containers that mount the folder: whatever made the stack (Portainer) sees its files there.
    if (!c.Mounts.some((m) => file.startsWith(m.Destination.replace(/\/$/, '') + '/'))) continue;
    const text = await readFromContainer(docker, c.Id, file);
    if (text !== null) return text;
  }
  return null;
}

async function readFromContainer(docker: Docker, id: string, file: string): Promise<string | null> {
  try {
    const stream = (await docker.getContainer(id).getArchive({ path: file })) as NodeJS.ReadableStream;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > MAX_FILE_BYTES + 1024) return null;
      chunks.push(buf);
    }
    return firstFileInTar(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

/** The contents of the first regular file in a tar archive (Docker's archive API returns one file as a tar). */
export function firstFileInTar(tar: Buffer): string | null {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return null;
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48); // '0' (or NUL) = regular file
    const start = offset + 512;
    if (type === '0') return tar.subarray(start, start + size).toString('utf8');
    offset = start + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** Things in a compose file that will not work unchanged once the stack lives in its own folder here. */
function manifestWarnings(yamlText: string, originalDir: string | null): string[] {
  const doc = parseManifestSafe(yamlText);
  const services = (doc?.services ?? {}) as Record<string, Record<string, unknown>>;
  const warnings: string[] = [];
  const relative = new Set<string>();
  let binds = false;
  for (const [svc, def] of Object.entries(services)) {
    for (const v of (def.volumes ?? []) as unknown[]) {
      const source = typeof v === 'string' ? v.split(':')[0] : (v as { source?: string; type?: string })?.source;
      const type = typeof v === 'string' ? null : (v as { type?: string })?.type;
      if (!source) continue;
      if (source.startsWith('.')) relative.add(source);
      else if (source.startsWith('/') || source.startsWith('~') || type === 'bind') binds = true;
    }
    if (def.build) warnings.push(`Service '${svc}' builds its image: tick 'Allow build' or replace build with image.`);
    if (def.env_file)
      warnings.push(`Service '${svc}' reads an env_file: put those variables into the .env below instead.`);
  }
  if (relative.size)
    warnings.push(
      `Relative paths (${[...relative].join(', ')}) will point into this stack's folder here${originalDir ? `, not ${originalDir}` : ''}: copy those files there, or use absolute paths.`
    );
  if (binds || relative.size) warnings.push("The stack mounts host paths, so it has to be marked 'Trusted' to deploy.");
  return warnings;
}

// ---------------------------------------------------------------------------------------------------------
// Generating a compose file from running containers

interface Generated {
  yaml: string;
  env: string;
  warnings: string[];
}

async function generateCompose(docker: Docker, project: string, list: Docker.ContainerInfo[]): Promise<Generated> {
  const warnings: string[] = [];
  // One container per service (the first replica); one-off `compose run` containers are not part of it.
  const byService = new Map<string, Docker.ContainerInfo[]>();
  for (const c of list) {
    if (c.Labels[L.oneoff] === 'True') continue;
    const svc = c.Labels[L.service] ?? c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
    byService.set(svc, [...(byService.get(svc) ?? []), c]);
  }

  const services: Record<string, Record<string, unknown>> = {};
  const topVolumes: Record<string, Record<string, unknown>> = {};
  const topNetworks: Record<string, Record<string, unknown>> = {};
  const env = new EnvCollector();
  // Docker Desktop reports host paths as the VM sees them (/host_mnt/home/…); compose expects /home/….
  const desktop = /docker desktop/i.test((await docker.info()).OperatingSystem ?? '');

  for (const [svc, replicas] of [...byService].sort(([a], [b]) => a.localeCompare(b))) {
    const first = replicas.sort((a, b) => Number(a.Labels[L.number] ?? 1) - Number(b.Labels[L.number] ?? 1))[0];
    if (replicas.length > 1)
      warnings.push(
        `Service '${svc}' runs ${replicas.length} replicas; add 'scale: ${replicas.length}' if you want to keep that.`
      );
    const info = await docker.getContainer(first.Id).inspect();
    const image = await docker
      .getImage(info.Image)
      .inspect()
      .catch(() => null);
    services[svc] = escapeLiterals(
      await serviceFrom(docker, project, svc, info, image, env, topVolumes, topNetworks, warnings, desktop)
    );
  }

  const doc: Record<string, unknown> = { services };
  if (Object.keys(topVolumes).length) doc.volumes = topVolumes;
  if (Object.keys(topNetworks).length) doc.networks = topNetworks;
  return { yaml: toYaml(doc, { lineWidth: 0 }), env: env.toFile(), warnings };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const seconds = (ns: number | undefined) => (ns ? `${Math.round(ns / 1e9)}s` : undefined);

async function serviceFrom(
  docker: Docker,
  project: string,
  svc: string,
  info: Docker.ContainerInspectInfo,
  image: Docker.ImageInspectInfo | null,
  env: EnvCollector,
  topVolumes: Record<string, Record<string, unknown>>,
  topNetworks: Record<string, Record<string, unknown>>,
  warnings: string[],
  desktop: boolean
): Promise<Record<string, unknown>> {
  const cfg = info.Config;
  const host = info.HostConfig;
  const imgCfg = image?.Config;
  const out: Record<string, unknown> = {};

  if (cfg.Image.startsWith('sha256:'))
    warnings.push(`Service '${svc}' runs an untagged image (${cfg.Image.slice(7, 19)}); set its image name.`);
  out.image = cfg.Image;
  const defaultName = [`${project}-${svc}-1`, `${project}_${svc}_1`];
  const name = info.Name.replace(/^\//, '');
  if (!defaultName.includes(name)) out.container_name = name;
  if (cfg.Entrypoint && !same(cfg.Entrypoint, imgCfg?.Entrypoint)) out.entrypoint = cfg.Entrypoint;
  if (cfg.Cmd && !same(cfg.Cmd, imgCfg?.Cmd)) out.command = cfg.Cmd;
  if (cfg.User && cfg.User !== imgCfg?.User) out.user = cfg.User;
  if (cfg.WorkingDir && cfg.WorkingDir !== imgCfg?.WorkingDir) out.working_dir = cfg.WorkingDir;

  // Environment: what the image does not already set. Values go into .env, the compose file references them.
  const imageEnv = new Set(imgCfg?.Env ?? []);
  const environment: Record<string, string> = {};
  for (const entry of cfg.Env ?? []) {
    if (imageEnv.has(entry)) continue;
    const i = entry.indexOf('=');
    const key = i === -1 ? entry : entry.slice(0, i);
    environment[key] = `\${${env.add(svc, key, i === -1 ? '' : entry.slice(i + 1))}}`;
  }
  if (Object.keys(environment).length) out.environment = environment;

  const ports: string[] = [];
  for (const [containerPort, bindings] of Object.entries(host.PortBindings ?? {})) {
    const [port, proto] = containerPort.split('/');
    for (const b of (bindings ?? []) as Array<{ HostIp?: string; HostPort?: string }>) {
      const hostPart = b.HostPort ? `${b.HostIp ? `${b.HostIp}:` : ''}${b.HostPort}:` : '';
      ports.push(`${hostPart}${port}${proto && proto !== 'tcp' ? `/${proto}` : ''}`);
    }
  }
  if (ports.length) out.ports = ports;

  const volumes: string[] = [];
  const tmpfs: string[] = [];
  const imageVolumes = new Set(Object.keys(imgCfg?.Volumes ?? {}));
  for (const m of info.Mounts) {
    const ro = m.RW ? '' : ':ro';
    if (m.Type === 'bind') {
      const source = desktop ? m.Source.replace(/^\/host_mnt(?=\/)/, '') : m.Source;
      volumes.push(`${source}:${m.Destination}${ro}`);
    } else if (m.Type === 'volume' && m.Name) {
      const vol = await docker
        .getVolume(m.Name)
        .inspect()
        .catch(() => null);
      const key = vol?.Labels?.[L.volume];
      if (vol?.Labels?.[L.project] === project && key) {
        topVolumes[key] = m.Name === `${project}_${key}` ? {} : { name: m.Name };
        volumes.push(`${key}:${m.Destination}${ro}`);
      } else if (/^[0-9a-f]{64}$/.test(m.Name) && imageVolumes.has(m.Destination)) {
        // An anonymous volume for a VOLUME in the image: compose creates it again by itself.
      } else {
        topVolumes[m.Name] = { external: true };
        volumes.push(`${m.Name}:${m.Destination}${ro}`);
      }
    } else if (m.Type === 'tmpfs') {
      tmpfs.push(m.Destination);
    }
  }
  if (volumes.length) out.volumes = volumes;
  if (tmpfs.length) out.tmpfs = tmpfs;

  const mode = host.NetworkMode ?? '';
  if (mode === 'host' || mode === 'none' || mode.startsWith('container:') || mode.startsWith('service:')) {
    out.network_mode = mode;
  } else {
    const nets: string[] = [];
    for (const netName of Object.keys(info.NetworkSettings.Networks ?? {})) {
      const net = await docker
        .getNetwork(netName)
        .inspect()
        .catch(() => null);
      const labels = (net as { Labels?: Record<string, string> } | null)?.Labels ?? {};
      const key = labels[L.network];
      if (labels[L.project] === project && key) {
        if (key !== 'default') topNetworks[key] = netName === `${project}_${key}` ? {} : { name: netName };
        nets.push(key);
      } else if (netName !== 'bridge') {
        topNetworks[netName] = { external: true };
        nets.push(netName);
      }
    }
    if (nets.length && !(nets.length === 1 && nets[0] === 'default')) out.networks = nets;
  }

  const policy = host.RestartPolicy?.Name;
  if (policy && policy !== 'no')
    out.restart =
      policy === 'on-failure' && host.RestartPolicy?.MaximumRetryCount
        ? `on-failure:${host.RestartPolicy.MaximumRetryCount}`
        : policy;
  if (host.Memory) out.mem_limit = `${Math.round(host.Memory / 1048576)}m`;
  if (host.NanoCpus) out.cpus = host.NanoCpus / 1e9;
  if (host.Privileged) out.privileged = true;
  if (host.CapAdd?.length) out.cap_add = host.CapAdd;
  if (host.ExtraHosts?.length) out.extra_hosts = host.ExtraHosts;

  const hc = cfg.Healthcheck;
  if (hc?.Test && !same(hc, imgCfg?.Healthcheck)) {
    out.healthcheck =
      hc.Test[0] === 'NONE'
        ? { disable: true }
        : Object.fromEntries(
            Object.entries({
              test: hc.Test,
              interval: seconds(hc.Interval),
              timeout: seconds(hc.Timeout),
              retries: hc.Retries || undefined,
              start_period: seconds(hc.StartPeriod)
            }).filter(([, v]) => v !== undefined)
          );
  }

  // "db:service_healthy:false,n8n:service_started:true" (service:condition:restart)
  const deps = (cfg.Labels?.[L.dependsOn] ?? '').split(',').filter(Boolean);
  if (deps.length) {
    out.depends_on = Object.fromEntries(
      deps.map((d) => {
        const [service, condition] = d.split(':');
        return [service, { condition: condition || 'service_started' }];
      })
    );
  }

  const imageLabels = imgCfg?.Labels ?? {};
  const labels = Object.fromEntries(
    Object.entries(cfg.Labels ?? {}).filter(
      ([k, v]) => !k.startsWith('com.docker.compose.') && !k.startsWith('io.portainer.') && imageLabels[k] !== v
    )
  );
  if (Object.keys(labels).length) out.labels = labels;
  return out;
}

/**
 * Compose replaces `$NAME` and `${NAME}` in the file with variables, so every literal `$` in what the
 * containers run (commands, health checks, labels) must be written as `$$`. Environment values are the
 * exception: they are `${KEY}` references to the generated .env on purpose.
 */
export function escapeLiterals(service: Record<string, unknown>): Record<string, unknown> {
  const escape = (v: unknown): unknown =>
    typeof v === 'string'
      ? v.replace(/\$/g, '$$$$')
      : Array.isArray(v)
        ? v.map(escape)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, escape(x)]))
          : v;
  return Object.fromEntries(Object.entries(service).map(([k, v]) => [k, k === 'environment' ? v : escape(v)]));
}

/** Collects environment values for the .env file, renaming a key when two services set it differently. */
class EnvCollector {
  private values = new Map<string, string>();

  add(service: string, key: string, value: string): string {
    const existing = this.values.get(key);
    if (existing === undefined || existing === value) {
      this.values.set(key, value);
      return key;
    }
    const renamed = `${service.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${key}`;
    this.values.set(renamed, value);
    return renamed;
  }

  toFile(): string {
    return [...this.values]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${quoteEnv(v)}`)
      .join('\n')
      .concat(this.values.size ? '\n' : '');
  }
}

/**
 * Quotes a value for a compose .env file. Single quotes are taken literally (no ${} interpolation);
 * a value containing one goes in double quotes with `\`, `"` and `$` escaped.
 */
export function quoteEnv(value: string): string {
  if (/^[A-Za-z0-9_./:@+,-]*$/.test(value)) return value;
  if (!value.includes("'") && !value.includes('\n')) return `'${value}'`;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$').replace(/\n/g, '\\n')}"`;
}

export function assertImportable(preview: ImportPreview): void {
  if (preview.blockers.length) throw badRequest(preview.blockers.join(' '));
}

/**
 * Turns the external project `name` into a managed stack with the given (reviewed) compose file and .env.
 * Importability is re-checked here rather than trusted from an earlier preview: the stack may have changed or
 * been imported meanwhile. Does not deploy.
 */
export async function importExternalStack(input: {
  driver: EnvironmentDriver;
  name: string;
  composeYaml: string;
  env: string;
  trusted: boolean;
  allowBuild: boolean;
  ownerId: number;
}): Promise<Stack> {
  const { driver, name, composeYaml, env, trusted, allowBuild, ownerId } = input;
  assertImportable(await previewImport(driver, name));
  await validateStackYaml({ trusted, allow_build: allowBuild }, composeYaml, env);
  const stack = await createStack({
    environmentId: driver.id,
    name,
    ownerId,
    composeYaml,
    envEncrypted: env.trim() ? encryptSecret(env, config.appSecret) : null,
    trusted,
    allowBuild
  });
  try {
    await ensureStackFiles(stack, composeYaml, env.trim() ? env : null);
  } catch (err) {
    // Without its files the stack cannot be deployed, and the external stack would vanish from the list:
    // undo, so it stays external and the import can be retried once the problem is fixed.
    await deleteStack(stack.id).catch(() => {});
    throw err;
  }
  return stack;
}
