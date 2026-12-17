import { Readable } from 'node:stream';
import { Client, type SFTPWrapper } from 'ssh2';
import { describeSshError, fingerprintOf } from '../../environments/ssh';
import { HostKeyError, joinPath, parentOf, type RemoteStore, type TargetConfig, type TargetSecrets } from './types';

const NO_SUCH_FILE = 2;
const missing = (err: unknown) => (err as { code?: number }).code === NO_SUCH_FILE;

/** Every server takes blocks of this size. */
const BLOCK = 32 * 1024;
/**
 * Blocks on their way at once. ssh2's own streams wait for the answer to each, which at 30 ms to the server makes
 * for 1 MB/s at best.
 */
const IN_FLIGHT = 64;

const openFile = (sftp: SFTPWrapper, path: string, flags: 'r' | 'w') =>
  new Promise<Buffer>((resolve, reject) => sftp.open(path, flags, (err, h) => (err ? reject(err) : resolve(h))));
const closeFile = (sftp: SFTPWrapper, handle: Buffer) =>
  new Promise<void>((resolve, reject) => sftp.close(handle, (err) => (err ? reject(err) : resolve())));

async function writeFile(sftp: SFTPWrapper, path: string, body: Readable): Promise<void> {
  const handle = await openFile(sftp, path, 'w');
  const pending = new Set<Promise<void>>();
  let offset = 0;
  try {
    for await (const data of body as AsyncIterable<Buffer>) {
      for (let i = 0; i < data.length; i += BLOCK) {
        const block = data.subarray(i, i + BLOCK);
        const at = offset;
        offset += block.length;
        const write = new Promise<void>((resolve, reject) =>
          sftp.write(handle, block, 0, block.length, at, (err) => (err ? reject(err) : resolve()))
        );
        pending.add(write);
        write.then(
          () => pending.delete(write),
          () => {} // stays: the next `race` or `all` reports it
        );
        if (pending.size >= IN_FLIGHT) await Promise.race(pending);
      }
    }
    await Promise.all(pending);
  } catch (err) {
    await closeFile(sftp, handle).catch(() => {});
    throw err;
  }
  await closeFile(sftp, handle);
}

async function* readFile(sftp: SFTPWrapper, path: string, size: number): AsyncGenerator<Buffer> {
  const handle = await openFile(sftp, path, 'r');
  const read = (at: number, length: number) => {
    const block = new Promise<Buffer>((resolve, reject) =>
      sftp.read(handle, Buffer.allocUnsafe(length), 0, length, at, (err, n, data) =>
        err ? reject(err) : resolve(data.subarray(0, n))
      )
    );
    block.catch(() => {}); // reported when its turn comes
    return { at, length, block };
  };
  const queue: ReturnType<typeof read>[] = [];
  let next = 0;
  try {
    while (next < size || queue.length) {
      while (next < size && queue.length < IN_FLIGHT) {
        const length = Math.min(BLOCK, size - next);
        queue.push(read(next, length));
        next += length;
      }
      const { at, length, block } = queue.shift()!;
      const data = await block;
      if (!data.length) throw new Error('the file ended early');
      // A server may send less than was asked for: the rest comes before anything else.
      if (data.length < length) queue.unshift(read(at + data.length, length - data.length));
      yield data;
    }
  } finally {
    await Promise.allSettled(queue.map((q) => q.block));
    await closeFile(sftp, handle).catch(() => {});
  }
}

export async function openSftp(cfg: TargetConfig, secrets: TargetSecrets): Promise<RemoteStore> {
  const client = new Client();
  let keyError: HostKeyError | null = null;
  await new Promise<void>((resolve, reject) => {
    client
      .on('ready', resolve)
      .on('error', (err) => {
        const refused = (err as { level?: string }).level === 'client-authentication';
        reject(keyError ?? new Error(refused ? 'the server does not accept the login' : describeSshError(err)));
      })
      .on('close', () => reject(keyError ?? new Error('the server closed the connection')))
      // Servers that ask for the password in a dialog instead of taking it directly.
      .on('keyboard-interactive', (_name, _instructions, _lang, prompts, answer) =>
        answer(prompts.map(() => secrets.password ?? ''))
      )
      .connect({
        host: cfg.host,
        port: cfg.port || 22,
        username: cfg.username,
        password: secrets.password,
        tryKeyboard: !!secrets.password,
        privateKey: secrets.privateKey,
        passphrase: secrets.passphrase,
        readyTimeout: 20_000,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        hostVerifier: (key: Buffer) => {
          const fingerprint = fingerprintOf(key);
          if (fingerprint === cfg.hostKey) return true;
          keyError = new HostKeyError(fingerprint, !!cfg.hostKey);
          return false;
        }
      });
  }).catch((err: unknown) => {
    client.destroy();
    throw err;
  });

  let sftp: SFTPWrapper;
  try {
    sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
      client.sftp((err, s) => (err ? reject(new Error(`the server offers no SFTP: ${err.message}`)) : resolve(s)))
    );
  } catch (err) {
    client.end();
    throw err;
  }
  const call = (run: (done: (err?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => run((err) => (err ? reject(err) : resolve())));
  const full = (p: string) => joinPath(cfg.folder ?? '', p) || '.';
  const statSize = (p: string) =>
    new Promise<number | null>((resolve, reject) =>
      sftp.stat(p, (err, s) => (!err ? resolve(s.size) : missing(err) ? resolve(null) : reject(err)))
    );

  async function makeFolder(dir: string): Promise<void> {
    if (!dir || dir === '/' || (await statSize(dir)) !== null) return;
    await makeFolder(parentOf(dir));
    await call((done) => sftp.mkdir(dir, done)).catch(async (err: Error) => {
      if ((await statSize(dir)) === null) throw new Error(`could not create the folder ${dir}: ${err.message}`);
    });
  }

  return {
    async put(path: string, body: Readable) {
      const target = full(path);
      await makeFolder(parentOf(target));
      const part = `${target}.part`;
      await writeFile(sftp, part, body);
      // Renaming does not replace a file.
      await call((done) => sftp.unlink(target, done)).catch(() => {});
      await call((done) => sftp.rename(part, target, done));
    },
    async get(path) {
      const size = await statSize(full(path));
      if (size === null) throw new Error(`there is no file ${full(path)}`);
      return Readable.from(readFile(sftp, full(path), size), { objectMode: false });
    },
    size: (path) => statSize(full(path)),
    list: (folder) =>
      new Promise((resolve, reject) =>
        sftp.readdir(full(folder), (err, entries) =>
          !err ? resolve(entries.map((e) => e.filename)) : missing(err) ? resolve([]) : reject(err)
        )
      ),
    async remove(folder, files) {
      for (const f of files)
        for (const name of [f, `${f}.part`])
          await call((done) => sftp.unlink(full(joinPath(folder, name)), done)).catch((err) => {
            if (!missing(err)) throw err;
          });
      // Stays if something else is in it.
      await call((done) => sftp.rmdir(full(folder), done)).catch(() => {});
    },
    close: async () => void client.end()
  };
}
