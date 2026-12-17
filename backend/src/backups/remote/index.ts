/** Files at a storage location, encrypted on the way if it has a password for that. */
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { decryptor, encryptor } from './age';
import { openFtp } from './ftp';
import { openRclone } from './rclone';
import { openS3 } from './s3';
import { openSftp } from './sftp';
import type { RemoteStore, TargetConfig, TargetKind, TargetSecrets } from './types';
import { openWebdav } from './webdav';

export * from './types';

export interface Target {
  kind: TargetKind;
  config: TargetConfig;
  secrets: TargetSecrets;
  /** Called when the secrets changed while it was used, e.g. rclone renewed a sign-in: they are to be saved. */
  onChange?: (secrets: TargetSecrets) => Promise<void> | void;
}

const ENCRYPTED = '.age';

const OPEN: Record<TargetKind, (target: Target) => Promise<RemoteStore>> = {
  sftp: (t) => openSftp(t.config, t.secrets),
  webdav: (t) => openWebdav(t.config, t.secrets),
  s3: (t) => openS3(t.config, t.secrets),
  ftp: (t) => openFtp(t.config, t.secrets),
  rclone: (t) => openRclone(t.config, t.secrets, t.onChange)
};

export async function withStore<T>(target: Target, work: (store: RemoteStore) => Promise<T>): Promise<T> {
  const store = await OPEN[target.kind](target);
  try {
    return await work(store);
  } finally {
    await store.close().catch((err: unknown) => console.error('[offsite] closing', err));
  }
}

/** What a file is called at the location. */
export const remoteName = (target: Target, file: string) => (target.secrets.encryption ? file + ENCRYPTED : file);

/** Uploads a file and checks that all of it arrived. `path`: with the name `remoteName` gave it. */
export async function upload(
  target: Target,
  store: RemoteStore,
  path: string,
  body: Readable,
  size: number
): Promise<void> {
  let data = body;
  let expected = size;
  if (target.secrets.encryption) {
    const encrypted = await encryptor(target.secrets.encryption, size);
    // Errors of either reach whoever reads the result.
    data = pipeline(body, encrypted.stream, () => {});
    expected = encrypted.size;
  }
  try {
    await store.put(path, data, expected);
  } finally {
    body.destroy();
  }
  const arrived = await store.size(path);
  if (arrived !== expected) throw new Error(`only ${arrived ?? 0} of ${expected} bytes of ${path} arrived`);
}

/** A file from the location, decrypted if its name says that it is encrypted. */
export async function download(target: Target, store: RemoteStore, path: string): Promise<Readable> {
  if (!path.endsWith(ENCRYPTED)) return store.get(path);
  if (!target.secrets.encryption) throw new Error('the copy is encrypted, but the location has no password for it');
  return pipeline(await store.get(path), decryptor(target.secrets.encryption), () => {});
}

/** Writes a small file, reads it back and deletes it again: everything a backup and a restore need. */
export async function testTarget(target: Target): Promise<void> {
  await withStore(target, async (store) => {
    const folder = `dwui-test-${crypto.randomBytes(4).toString('hex')}`;
    const file = remoteName(target, 'test.txt');
    const content = Buffer.from(`Docker Web UI test ${folder}`);
    try {
      await upload(target, store, `${folder}/${file}`, Readable.from([content]), content.length);
      const back: Buffer[] = [];
      for await (const c of (await download(target, store, `${folder}/${file}`)) as AsyncIterable<Buffer>) back.push(c);
      if (!Buffer.concat(back).equals(content)) throw new Error('the test file came back changed');
    } finally {
      await store.remove(folder, [file]).catch(() => {});
    }
  });
}
