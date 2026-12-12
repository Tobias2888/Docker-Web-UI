import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { api } from './api';
import type { PublicUser } from './types';

export interface Passkey {
  id: number;
  name: string;
  /** The host name it was made on, the only one it works on. */
  host: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Why passkeys cannot be used on this page, or null if they can. */
export function passkeysUnavailable(): string | null {
  const host = window.location.hostname;
  if (!window.isSecureContext) return 'Passkeys only work when Docker Web UI is opened over HTTPS.';
  if (/^[\d.]+$/.test(host) || host.startsWith('['))
    return 'Passkeys need a domain name: open Docker Web UI by its name instead of its IP address.';
  if (!browserSupportsWebAuthn()) return 'This browser does not support passkeys.';
  return null;
}

/** The browser's own errors are written for developers. */
async function ask<T>(prompt: () => Promise<T>): Promise<T> {
  try {
    return await prompt();
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') throw new Error('Cancelled, or it took too long.');
    if (name === 'InvalidStateError') throw new Error('This device already has a passkey for your account.');
    throw err;
  }
}

export async function addPasskey(name: string, password: string): Promise<void> {
  const optionsJSON = await api.post<Parameters<typeof startRegistration>[0]['optionsJSON']>(
    '/api/auth/passkeys/options',
    { password }
  );
  const credential = await ask(() => startRegistration({ optionsJSON }));
  await api.post('/api/auth/passkeys', { name, credential });
}

export async function signInWithPasskey(): Promise<PublicUser> {
  const optionsJSON = await api.post<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
    '/api/auth/login/passkey/options',
    {}
  );
  const credential = await ask(() => startAuthentication({ optionsJSON }));
  return (await api.post<{ user: PublicUser }>('/api/auth/login/passkey', credential)).user;
}
