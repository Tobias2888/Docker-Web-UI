import { PassThrough, pipeline, Transform } from 'node:stream';
import { Client, FTPError } from 'basic-ftp';
import { describeNetError } from './http';
import { joinPath, parentOf, type RemoteStore, type TargetConfig, type TargetSecrets } from './types';

/**
 * 550: no such file or folder (or no access to it: FTP does not tell them apart). Some servers answer 450, which
 * others use for a file that is busy.
 */
const missing = (err: unknown) =>
  err instanceof FTPError &&
  (err.code === 550 || (err.code === 450 && /not found|no such|not exist/i.test(err.message)));

export async function openFtp(cfg: TargetConfig, secrets: TargetSecrets): Promise<RemoteStore> {
  const client = new Client(60_000);
  let home: string;
  try {
    await client.access({
      host: cfg.host,
      port: cfg.port || 21,
      user: cfg.username,
      password: secrets.password,
      secure: !!cfg.tls,
      secureOptions: { rejectUnauthorized: !cfg.insecureTls }
    });
    home = await client.pwd();
  } catch (err) {
    client.close();
    // What the server itself said is clear enough.
    throw err instanceof FTPError ? err : new Error(describeNetError(err as NodeJS.ErrnoException));
  }
  const full = (p: string) => {
    const path = joinPath(cfg.folder ?? '', p);
    return path.startsWith('/') ? path : joinPath(home, path);
  };
  return {
    async put(path, body) {
      const target = full(path);
      await client.ensureDir(parentOf(target));
      await client.uploadFrom(body, target);
    },
    async get(path) {
      const data = new PassThrough();
      const done = client.downloadTo(data, full(path));
      // Ends once the server has confirmed the download: no other command may be sent before that.
      const out = new Transform({
        transform: (chunk, _enc, next) => next(null, chunk),
        flush: (next) => void done.then(() => next(), next)
      });
      done.catch((err: Error) => out.destroy(err));
      return pipeline(data, out, () => {});
    },
    size: (path) =>
      client.size(full(path)).catch((err: unknown) => {
        if (missing(err)) return null;
        throw err;
      }),
    list: (folder) =>
      client.list(full(folder)).then(
        (entries) => entries.map((e) => e.name),
        (err: unknown) => {
          if (missing(err)) return [];
          throw err;
        }
      ),
    async remove(folder, files) {
      for (const f of files)
        await client.remove(full(joinPath(folder, f))).catch((err: unknown) => {
          if (!missing(err)) throw err;
        });
      // Stays if something else is in it.
      await client.send(`RMD ${full(folder)}`, true);
    },
    close: async () => client.close()
  };
}
