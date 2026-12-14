/**
 * What a stack ran after each deploy, so that an update can be rolled back. A version is the compose file, the
 * .env and the exact images. The images of the version before the current one are kept on the host under a tag of
 * their own (else Docker would list them as unused once `latest` moves on); older ones are downloaded again by
 * their digest when needed.
 */
import type Docker from 'dockerode';
import { PROJECT_LABEL } from '../auth/scope';
import { config } from '../config';
import { hostOfImage, pullImage, registryAuthFor } from '../dockerclient/client';
import { decryptSecret, encryptSecret, hmacSign } from '../lib/crypto';
import * as repo from '../db/repos/versions';
import type { StackVersion, VersionImage } from '../db/repos/versions';
import type { Stack } from '../db/repos/stacks';
import { parseImageRef } from '../safecompose/policy';

const SERVICE_LABEL = 'com.docker.compose.service';
const ONE_OFF_LABEL = 'com.docker.compose.oneoff';
const KEEP_VERSIONS = 10;

/** Repository of the tags that keep images for a rollback: `dwui-rollback/stack-<id>:<version>-<service>`. */
export const ROLLBACK_REPO = 'dwui-rollback';
const keepRepo = (stackId: number) => `${ROLLBACK_REPO}/stack-${stackId}`;
const keepTag = (version: number, service: string) => `${version}-${service}`.slice(0, 120);

const repoOf = (ref: string) => {
  const { registry, repository } = parseImageRef(ref);
  return `${registry ?? hostOfImage(ref)}/${repository}`.replace(/^docker\.io\/(library\/)?/, '');
};

/** The images the stack's containers run, one per service. */
export async function runningImages(docker: Docker, stack: string): Promise<VersionImage[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [`${PROJECT_LABEL}=${stack}`] })
  });
  const services = new Map<string, string>();
  for (const c of containers) {
    const service = c.Labels?.[SERVICE_LABEL];
    if (service && c.Labels[ONE_OFF_LABEL] !== 'True' && !services.has(service)) services.set(service, c.Id);
  }
  const images = await Promise.all(
    [...services].map(async ([service, id]): Promise<VersionImage> => {
      const info = await docker.getContainer(id).inspect();
      const ref = info.Config.Image;
      const digests = await docker
        .getImage(info.Image)
        .inspect()
        .then(
          // Our own tags show up as a repository too, one that nothing can be downloaded from.
          (i) => (i.RepoDigests ?? []).filter((d) => !d.startsWith(`${ROLLBACK_REPO}/`)),
          () => []
        );
      const own = digests.find((d) => repoOf(d.split('@')[0]) === repoOf(ref.split('@')[0]));
      return { service, ref, imageId: info.Image, digest: own ?? digests[0] ?? null };
    })
  );
  return images.sort((a, b) => a.service.localeCompare(b.service));
}

export interface DeployedFiles {
  composeYaml: string;
  env: string | null;
  overrides: Record<string, string> | null;
}

function fingerprint(files: DeployedFiles, images: VersionImage[]): string {
  const content = JSON.stringify([
    files.composeYaml,
    files.env,
    Object.entries(files.overrides ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    images.map((i) => [i.service, i.ref, i.imageId])
  ]);
  // Keyed, because it covers the .env: a plain hash would let one guess short secrets from the database.
  return hmacSign(config.appSecret, content);
}

const seal = (text: string | null) => (text === null ? null : encryptSecret(text, config.appSecret));
const open = (sealed: string | null) => (sealed === null ? null : decryptSecret(sealed, config.appSecret));

export function filesOf(version: StackVersion): DeployedFiles {
  const overrides = open(version.overrides_encrypted);
  return {
    composeYaml: version.compose_yaml,
    env: open(version.env_encrypted),
    overrides: overrides ? (JSON.parse(overrides) as Record<string, string>) : null
  };
}

/** Records what the stack runs now; null if it has no containers. */
export async function recordVersion(
  docker: Docker,
  stack: Pick<Stack, 'id' | 'name'>,
  files: DeployedFiles
): Promise<StackVersion | null> {
  const images = await runningImages(docker, stack.name);
  if (images.length === 0) return null;
  const overrides = files.overrides && Object.keys(files.overrides).length ? files.overrides : null;
  return repo.saveVersion({
    stack_id: stack.id,
    fingerprint: fingerprint({ ...files, overrides }, images),
    compose_yaml: files.composeYaml,
    env_encrypted: seal(files.env),
    overrides_encrypted: seal(overrides && JSON.stringify(overrides)),
    images
  });
}

/**
 * Before a deploy: the version that runs now, with its images tagged so that nothing can clean them up. Stacks
 * deployed before versions were recorded, or updated outside the app, get one from their containers.
 */
export async function secureCurrentVersion(
  docker: Docker,
  stack: Stack,
  env: string | null
): Promise<StackVersion | null> {
  const latest = (await repo.listVersions(stack.id))[0] ?? null;
  const images = await runningImages(docker, stack.name);
  if (images.length === 0) return latest;
  const known = latest && JSON.stringify(ids(latest.images)) === JSON.stringify(ids(images));
  // After a failed deploy the containers can be a mix of two versions: not one to go back to.
  const current =
    known || (latest && stack.last_deploy_status === 'failed')
      ? latest
      : await recordVersion(
          docker,
          stack,
          latest ? filesOf(latest) : { composeYaml: stack.compose_yaml, env, overrides: null }
        );
  if (current) await keepImages(docker, stack.id, current);
  return current;
}

const ids = (images: VersionImage[]) => images.map((i) => [i.service, i.imageId]);

async function keepImages(docker: Docker, stackId: number, version: StackVersion): Promise<void> {
  for (const i of version.images)
    await docker
      .getImage(i.imageId)
      .tag({ repo: keepRepo(stackId), tag: keepTag(version.id, i.service) })
      .catch(() => {}); // the image is gone already: a rollback downloads it again
}

/** After a deploy: keeps the images of the version before the current one, and forgets the oldest versions. */
export async function tidyVersions(docker: Docker, stackId: number): Promise<void> {
  const versions = await repo.listVersions(stackId);
  const previous = versions[1];
  for (const old of versions.slice(KEEP_VERSIONS)) await repo.deleteVersion(old.id);
  await dropKeptImages(docker, stackId, (tag) => !!previous && tag.startsWith(`${previous.id}-`));
}

/** Removes the tags that keep images for a stack; Docker deletes an image once nothing else refers to it. */
export async function dropKeptImages(
  docker: Docker,
  stackId: number,
  keep: (tag: string) => boolean = () => false
): Promise<void> {
  const prefix = `${keepRepo(stackId)}:`;
  for (const image of await docker.listImages())
    for (const ref of image.RepoTags ?? [])
      if (ref.startsWith(prefix) && !keep(ref.slice(prefix.length)))
        await docker
          .getImage(ref)
          .remove()
          .catch(() => {});
}

/** Makes sure every image of a version is on the host, downloading the missing ones by digest. */
export async function fetchImages(docker: Docker, version: StackVersion, print: (line: string) => void): Promise<void> {
  for (const i of version.images) {
    const present = () =>
      docker
        .getImage(i.imageId)
        .inspect()
        .then(
          () => true,
          () => false
        );
    if (await present()) continue;
    if (!i.digest) throw new Error(`the image of ${i.service} (${i.ref}) was built here and is no longer on the host`);
    print(` Image ${i.digest} Pulling`);
    try {
      await pullImage(docker, i.digest, await registryAuthFor(i.digest));
    } catch (err) {
      print(` Image ${i.digest} Error ${(err as Error).message}`);
      throw new Error(`the old image of ${i.service} can no longer be downloaded: ${(err as Error).message}`);
    }
    if (!(await present())) throw new Error(`the registry has a different image under ${i.digest}`);
    print(` Image ${i.digest} Pulled`);
  }
}

/** Points the names in the compose file back at a version's images, so that compose starts those. */
export async function applyImages(docker: Docker, stack: string, version: StackVersion, print: (line: string) => void) {
  const others = (await docker.listContainers({ all: true })).filter((c) => c.Labels?.[PROJECT_LABEL] !== stack);
  for (const i of version.images) {
    if (i.ref.includes('@') || i.ref.startsWith('sha256:')) continue; // pinned: that name cannot move
    const colon = i.ref.lastIndexOf(':');
    const tagged = colon > i.ref.lastIndexOf('/');
    await docker.getImage(i.imageId).tag({
      repo: tagged ? i.ref.slice(0, colon) : i.ref,
      tag: tagged ? i.ref.slice(colon + 1) : 'latest'
    });
    const shared = others.filter((c) => c.Image === i.ref).map((c) => c.Names[0]?.replace(/^\//, '') ?? c.Id);
    if (shared.length)
      print(`Note: ${shared.join(', ')} also use ${i.ref} and get this version too when they are deployed next`);
  }
}

/** The services that do not run the image a version has for them. */
export async function wrongImages(docker: Docker, stack: string, version: StackVersion): Promise<string[]> {
  const now = new Map((await runningImages(docker, stack)).map((i) => [i.service, i.imageId]));
  return version.images.filter((i) => now.has(i.service) && now.get(i.service) !== i.imageId).map((i) => i.service);
}
