import type { Readable } from 'node:stream';

export type TargetKind = 'sftp' | 'webdav' | 's3' | 'ftp' | 'rclone';

/** Settings of a storage location that are not secret. Which ones apply depends on its kind. */
export interface TargetConfig {
  /** sftp, ftp */
  host?: string;
  port?: number;
  /** sftp, ftp, webdav; the access key for s3. */
  username?: string;
  /** webdav: the folder's address; s3: the service's (empty: Amazon). */
  url?: string;
  /** s3 */
  region?: string;
  bucket?: string;
  /** Folder the backups go into. */
  folder?: string;
  /** sftp: SHA-256 fingerprint of the host key that was confirmed. */
  hostKey?: string;
  /** ftp: encrypt the connection (explicit TLS). */
  tls?: boolean;
  /** webdav, s3, ftp: accept a certificate nobody vouches for, as a NAS often has. */
  insecureTls?: boolean;
  /** rclone: the kind of cloud drive (rclone's name for it), or `other` for settings pasted as they are. */
  provider?: string;
  /** rclone: an own app registration with the provider, instead of rclone's. */
  clientId?: string;
}

export interface TargetSecrets {
  /** The secret key for s3. */
  password?: string;
  /** sftp: instead of, or along with, a password. */
  privateKey?: string;
  passphrase?: string;
  /** Copies are encrypted with it. */
  encryption?: string;
  /** rclone: the remote's settings (JSON), with the sign-in it got. */
  rclone?: string;
  /** rclone: of `clientId`. */
  clientSecret?: string;
}

/** A place files can be put. Paths are relative to the location's folder, with `/` between the parts. */
export interface RemoteStore {
  /** Writes a file of `size` bytes, with the folders it needs; replaces one that is there. */
  put(path: string, body: Readable, size: number): Promise<void>;
  get(path: string): Promise<Readable>;
  /** Null if there is no such file. */
  size(path: string): Promise<number | null>;
  /** Names in a folder; none if it does not exist. */
  list(folder: string): Promise<string[]>;
  /** Optional, where it is quicker than `list` folder by folder: every file below a folder, as paths from it. */
  tree?(folder: string): Promise<string[]>;
  /** Deletes these files and the folder they are in. What is gone already is no error. */
  remove(folder: string, files: string[]): Promise<void>;
  close(): Promise<void>;
}

/** The host key is not the confirmed one, or none was confirmed yet. */
export class HostKeyError extends Error {
  constructor(
    readonly fingerprint: string,
    readonly changed: boolean
  ) {
    super(
      changed
        ? 'the server identifies itself with another key than the one you confirmed'
        : 'the host key of the server is not confirmed yet'
    );
  }
}

/** `a//b/` → `a/b`; keeps a leading slash. */
export const trimPath = (p: string) => p.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
export const joinPath = (...parts: string[]) => trimPath(parts.filter(Boolean).join('/'));
export const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
