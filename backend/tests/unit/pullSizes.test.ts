import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Docker from 'dockerode';

const mocks = vi.hoisted(() => ({ remoteDigest: vi.fn(), manifestFor: vi.fn(), imageConfigDiffIds: vi.fn() }));
vi.mock('../../src/updates/registryClient', () => mocks);

import { pullSizes, wantedImages } from '../../src/updates/pullSizes';

const sha = (c: string) => `sha256:${c.repeat(64)}`;
const short = (c: string) => c.repeat(12);

/** A host with the given images: name to digest and unpacked layers. */
const host = (images: Record<string, { digest: string; layers: string[] }>) =>
  ({
    version: async () => ({ Os: 'linux', Arch: 'amd64' }),
    info: async () => ({ Architecture: 'x86_64' }),
    listImages: async () => Object.keys(images).map((Id) => ({ Id })),
    getImage: (name: string) => ({
      inspect: async () => {
        if (!images[name]) throw new Error('no such image');
        return { RepoDigests: [`x@${images[name].digest}`], RootFS: { Layers: images[name].layers } };
      }
    })
  }) as unknown as Docker;

const config = (services: object) => JSON.stringify({ services });
const all = { onlyMissing: false, skipBuildable: false };

describe('wantedImages', () => {
  it('names each image once, and leaves out what compose does not pull', () => {
    const services = {
      a: { image: 'app:1' },
      b: { image: 'app:1' },
      built: { build: {}, image: 'own:1' },
      unnamed: { build: {} },
      off: { image: 'debug:1', profiles: ['debug'] },
      never: { image: 'local:1', pull_policy: 'never' }
    };
    expect(wantedImages(config(services), true)).toEqual([{ image: 'app:1', platform: null, services: ['a', 'b'] }]);
    expect(wantedImages(config(services), false).map((w) => w.image)).toEqual(['app:1', 'own:1']);
  });
});

describe('pullSizes', () => {
  beforeEach(() => {
    mocks.remoteDigest.mockReset().mockResolvedValue(sha('9'));
    mocks.imageConfigDiffIds.mockReset().mockResolvedValue(['base', 'app']);
    mocks.manifestFor.mockReset().mockResolvedValue({
      config: { digest: sha('c'), size: 1 },
      layers: [
        { digest: sha('a'), size: 1000 },
        { digest: sha('b'), size: 200 }
      ]
    });
  });
  const app = config({ web: { image: 'app:1' } });

  it('lists every layer of an image the host does not have', async () => {
    expect(await pullSizes(host({}), app, all)).toEqual([
      { image: 'app:1', services: ['web'], layers: { [short('a')]: 1000, [short('b')]: 200 } }
    ]);
  });

  it('leaves out layers the host has on top of the same ones', async () => {
    const old = { digest: sha('8'), layers: ['base', 'old'] };
    expect((await pullSizes(host({ 'app:1': old }), app, all))[0].layers).toEqual({ [short('b')]: 200 });
    const other = { digest: sha('8'), layers: ['other', 'app'] };
    expect(Object.keys((await pullSizes(host({ 'app:1': other }), app, all))[0].layers)).toHaveLength(2);
  });

  it('asks for no manifest of an image that is up to date, or on the host when that is enough', async () => {
    const nothing = [{ image: 'app:1', services: ['web'], layers: {} }];
    expect(await pullSizes(host({ 'app:1': { digest: sha('9'), layers: [] } }), app, all)).toEqual(nothing);
    const missing = { ...all, onlyMissing: true };
    expect(await pullSizes(host({ 'app:1': { digest: sha('8'), layers: [] } }), app, missing)).toEqual(nothing);
    expect(mocks.manifestFor).not.toHaveBeenCalled();
  });

  it('leaves out an image whose registry does not answer, and keeps the others', async () => {
    const ok = await mocks.manifestFor();
    mocks.manifestFor.mockImplementation(async (image: string) => {
      if (image === 'app:1') throw new Error('refused');
      return ok;
    });
    const two = config({ web: { image: 'app:1' }, db: { image: 'db:1' } });
    expect((await pullSizes(host({}), two, all)).map((p) => p.image)).toEqual(['db:1']);
  });
});
