import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { archiveNameFor, chooseFolders, outermost, usesFolder } from '../../src/backups/folders';
import { exportHostPath, hostPathType, importHostPath, topFolderArchive } from '../../src/dockerclient/volumeArchive';

const DIR = '/srv/stacks/web';
const stack = (include: string[] = [], exclude: string[] = []) => ({
  backup_include: include,
  backup_exclude: exclude
});

describe('which host folders are backed up', () => {
  it("takes the stack's own ones unless left out, others only if chosen, and never the system's", () => {
    const sources = [`${DIR}/data`, `${DIR}/cache/`, '/mnt/films', '/srv/shared', '/srv/stacks/web2/data'];
    const chosen = chooseFolders(sources, stack(['/srv/shared'], [`${DIR}/cache`]), DIR);
    expect(chosen.filter((c) => c.included).map((c) => c.path)).toEqual(['/srv/shared', `${DIR}/data`]);
    expect(chosen.filter((c) => c.own).map((c) => c.path)).toEqual([`${DIR}/cache`, `${DIR}/data`]);

    const system = ['/', '/etc', '/etc/localtime', '/var/run/docker.sock', '/proc', '/sys/fs/cgroup', '/home'];
    for (const c of chooseFolders(system, stack(system), DIR)) expect(c, c.path).toMatchObject({ included: false });
    expect(chooseFolders(['/etc/pihole'], stack(['/etc/pihole']), DIR)[0].included).toBe(true);
  });

  it('knows Docker Desktop paths, repeated mounts and folders in folders', () => {
    expect(chooseFolders([`/host_mnt${DIR}/data`, `${DIR}/data`], stack(), DIR).map((c) => c.path)).toEqual([
      `${DIR}/data`
    ]);
    expect(chooseFolders(['/run/host-services/docker.proxy.sock'], stack(), DIR)).toEqual([
      { path: '/var/run/docker.sock', own: false, included: false, reason: 'is the Docker socket' }
    ]);
    expect(outermost(['/a/b', '/a', '/ab', '/c/d'])).toEqual(['/a', '/ab', '/c/d']);
    expect(archiveNameFor('/a/b')).not.toBe(archiveNameFor('/a-b'));
    expect(archiveNameFor(`/x/${'long name/'.repeat(30)}`).length).toBeLessThan(100);
  });

  it('sees who uses a folder, not who mounts the one above it', () => {
    const c = (Source: string) => ({ Mounts: [{ Type: 'bind', Source }] }) as never;
    expect(usesFolder(c(`${DIR}/data/db`), `${DIR}/data`)).toBe(true);
    expect(usesFolder(c('/srv/stacks'), `${DIR}/data`)).toBe(false);
    expect(usesFolder(c(`${DIR}/database`), `${DIR}/data`)).toBe(false);
  });
});

it("finds the owner and permissions of an archive's top folder", () => {
  const entry = (name: string, type: string, mode = '0000750', size = 0) => {
    const h = Buffer.alloc(512);
    h.write(name);
    h.write(mode, 100);
    h.write(size.toString(8).padStart(11, '0'), 124);
    h.write(type, 156);
    return h;
  };
  const extra = Buffer.concat([entry('PaxHeaders/x', 'x', '0000644', 600), Buffer.alloc(1024)]);
  const rest = Buffer.alloc(200_000, 'x');
  for (const tar of [entry('./', '5'), Buffer.concat([extra, entry('./', '5'), rest])])
    for (const start of [tar, gzipSync(tar).subarray(0, 60_000)]) {
      const top = topFolderArchive(start)!;
      expect(top.length).toBe(1536);
      expect(top.toString('latin1', 0, 8)).toBe('volume/\0');
      expect(top.toString('latin1', 100, 107)).toBe('0000750');
      const sum = top.subarray(0, 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
      expect(parseInt(top.toString('latin1', 148, 154), 8)).toBe(sum);
    }
  expect(topFolderArchive(entry('./a', '0'))).toBeNull();
  expect(topFolderArchive(entry('data/', '5'))).toBeNull();
  expect(topFolderArchive(Buffer.from([0x1f, 0x8b, 1, 2]))).toBeNull();
  expect(topFolderArchive(Buffer.alloc(0))).toBeNull();
});

describe('reading and writing host folders', () => {
  function fakeDocker(over: { mode?: number; exit?: number } = {}) {
    const calls: string[] = [];
    const container = {
      infoArchive: async () => ({
        headers: {
          'x-docker-container-path-stat': Buffer.from(JSON.stringify({ mode: over.mode ?? 0o644 })).toString('base64')
        }
      }),
      getArchive: async ({ path }: { path: string }) => {
        calls.push(`get ${path}`);
        return Readable.from(['tar']);
      },
      start: async () => void calls.push('empty'),
      wait: async () => ({ StatusCode: over.exit ?? 0 }),
      logs: async () => Buffer.from('rm: busy'),
      putArchive: async (_a: unknown, { path }: { path: string }) => void calls.push(`put ${path}`),
      remove: async () => void calls.push('removed')
    };
    const createContainer = vi.fn(async (_opts: any) => container);
    return { calls, createContainer, getImage: () => ({ inspect: async () => ({}) }) } as any;
  }

  it('tells folders, files and everything else apart', async () => {
    expect(await hostPathType(fakeDocker({ mode: 2 ** 31 + 0o755 }), '/x')).toBe('folder');
    expect(await hostPathType(fakeDocker({ mode: 2 ** 31 + 2 ** 20 + 0o777 }), '/x')).toBe('folder');
    expect(await hostPathType(fakeDocker({ mode: 0o600 }), '/x')).toBe('file');
    expect(await hostPathType(fakeDocker({ mode: 2 ** 24 + 0o660 }), '/x.sock')).toBeNull();
    const gone = fakeDocker();
    gone.createContainer.mockRejectedValue(new Error('invalid mount config: bind source path does not exist: /x'));
    expect(await hostPathType(gone, '/x')).toBeNull();
  });

  it('reads read-only, and a single file through its folder', async () => {
    const d = fakeDocker();
    await (await exportHostPath(d, '/a/b.conf', 'file')).tar.toArray();
    const [mount] = d.createContainer.mock.calls[0][0].HostConfig.Mounts;
    expect(mount).toMatchObject({ Source: '/a', ReadOnly: true });
    expect(d.calls[0]).toBe('get /volume/b.conf');
  });

  it('empties a folder before it is filled again, but nothing around a single file', async () => {
    const folder = fakeDocker();
    await importHostPath(folder, '/a/data', 'folder', () => Readable.from(['x']));
    expect(folder.calls).toEqual(['empty', 'put /volume', 'removed']);
    const file = fakeDocker();
    await importHostPath(file, '/a/b.conf', 'file', () => Readable.from(['x']));
    expect(file.calls).toEqual(['put /volume', 'removed']);
    const busy = fakeDocker({ exit: 1 });
    await expect(importHostPath(busy, '/a/data', 'folder', () => Readable.from(['x']))).rejects.toThrow(/rm: busy/);
    expect(busy.calls).toEqual(['empty', 'removed']);
  });

  it('fails when the archive cannot be read', async () => {
    const d = fakeDocker();
    const { createContainer } = d;
    const putArchive = () => new Promise(() => {}); // as Docker, waiting for the rest
    d.createContainer = async (o: any) => ({ ...(await createContainer(o)), putArchive });
    const broken = () =>
      new Readable({
        read() {
          this.destroy(new Error('gone'));
        }
      });
    await expect(importHostPath(d, '/a/data', 'folder', broken)).rejects.toThrow('gone');
    expect(d.calls).toEqual(['empty', 'removed']);
  });

  it('copies the files where their owner cannot be set, but gives up on other errors', async () => {
    const d = fakeDocker();
    const put = vi
      .fn(async (_a: unknown, _o: { path: string }) => {})
      .mockRejectedValueOnce(new Error('failed to Lchown "ln": operation not permitted'));
    const { createContainer } = d;
    d.createContainer = vi.fn(async (o: any) => ({ ...(await createContainer(o)), putArchive: put }));
    expect(await importHostPath(d, '/a/data', 'folder', () => Readable.from(['x']))).toBe(true);
    expect(put.mock.calls.map((c) => c[1].path)).toEqual(['/volume', '/tmp']);
    expect(d.createContainer.mock.calls[1][0].Cmd[2]).toMatch(/rm -rf .* && .*cp -a /);
    expect(d.calls.filter((c: string) => c === 'removed')).toHaveLength(2);

    put.mockReset().mockRejectedValue(new Error('no space left on device'));
    await expect(importHostPath(d, '/a/data', 'folder', () => Readable.from(['x']))).rejects.toThrow(/no space/);
    expect(put).toHaveBeenCalledTimes(1);
  });
});
