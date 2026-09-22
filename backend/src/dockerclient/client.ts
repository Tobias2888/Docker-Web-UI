import Docker from 'dockerode';
import { config } from '../config';
import { listRegistries } from '../db/repos/registries';
import { decryptSecret } from '../lib/crypto';

export const docker: Docker = new Docker({ socketPath: config.dockerSocket });

export async function registryAuthFor(imageRef: string): Promise<{ username?: string; password?: string; serveraddress?: string } | null> {
  const registries = await listRegistries();
  const enabled = registries.filter((r) => r.enabled && r.token_enc);
  if (enabled.length === 0) return null;
  const host = hostOfImage(imageRef);
  for (const r of enabled) {
    if (hostOfServer(r.server_url) === host) {
      let password = '';
      try {
        password = r.token_enc ? decryptSecret(r.token_enc, config.appSecret) : '';
      } catch {
        password = '';
      }
      return { username: r.username ?? '', password, serveraddress: hostOfServer(r.server_url) };
    }
  }
  return null;
}

export function hostOfImage(imageRef: string): string {
  const first = imageRef.split('/')[0];
  if (first.includes('.') || first.includes(':') || first === 'localhost') return first;
  return 'docker.io';
}

function hostOfServer(url: string): string {
  let s = url.trim().toLowerCase().replace(/\/$/, '');
  if (s.includes('://')) {
    try {
      return new URL(s).host;
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    }
  }
  return s;
}