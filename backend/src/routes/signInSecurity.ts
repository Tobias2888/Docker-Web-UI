import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON
} from '@simplewebauthn/server';
import { auditUser } from '../audit';
import { requireActiveUser } from '../auth/guard';
import { assertCookieCanBeStored } from '../auth/session';
import { assertNotDisabled, completeLogin, confirmPassword, loginFailed, newRecoveryCodes } from '../auth/signIn';
import { config } from '../config';
import * as sessionsRepo from '../db/repos/sessions';
import * as twoFactor from '../db/repos/twoFactor';
import * as usersRepo from '../db/repos/users';
import { encryptSecret } from '../lib/crypto';
import { badRequest, conflict, invalidInput, notFound, tooMany, unauthorized } from '../lib/errors';
import { idParam } from '../lib/params';
import { newTotpSecret, totpStep, totpUri } from '../lib/totp';
import { TtlStore } from '../lib/ttlStore';

const APP_NAME = 'Docker Web UI';
const MAX_PASSKEYS = 20;

const passwordSchema = z.object({ password: z.string().min(1).max(200) });
const nameSchema = z.string().trim().min(1).max(60);
/** The browser's answer; its parts are checked by the WebAuthn library. */
const credentialSchema = z
  .object({ id: z.string().min(1).max(2000), response: z.object({}).passthrough() })
  .passthrough();

const pendingTotp = new TtlStore<string>(15 * 60_000);
/** Open passkey challenges by user. */
const registrations = new TtlStore<string>(5 * 60_000);
/** Open sign-in challenges: whoever answers one is not known yet. */
const loginChallenges = new TtlStore<true>(5 * 60_000);

/**
 * The page's origin, and the host name passkeys made on it belong to. Both come from the browser's Origin header
 * (checked against Host by the CSRF plugin), so this also works behind a proxy. Trusting it is safe: the browser
 * signs the origin it really is on, and offers a passkey only on the host name it was made for.
 */
function relyingParty(req: FastifyRequest): { origin: string; rpId: string } {
  let url: URL;
  try {
    url = new URL(req.headers.origin ?? '');
  } catch {
    throw badRequest('Passkeys need a browser');
  }
  const host = url.hostname;
  if (url.protocol !== 'https:' && host !== 'localhost' && !host.endsWith('.localhost'))
    throw badRequest('Passkeys only work when Docker Web UI is opened over HTTPS');
  if (/^[\d.]+$/.test(host) || host.startsWith('['))
    throw badRequest('Passkeys need a domain name: open Docker Web UI by its name instead of its IP address');
  return { origin: url.origin, rpId: host };
}

const publicPasskey = (p: twoFactor.Passkey) => ({
  id: p.id,
  name: p.name,
  host: p.rp_id,
  createdAt: p.created_at,
  lastUsedAt: p.last_used_at
});

/** Two-factor sign-in and passkeys: users manage their own, and sign in with a passkey instead of a password. */
export default async function signInSecurityRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/auth/security', async (req) => {
    const u = requireActiveUser(req);
    const user = await usersRepo.findById(u.id);
    return {
      twoFactor: u.two_factor,
      recoveryCodesLeft: user?.recovery_codes.length ?? 0,
      passkeys: (await twoFactor.listPasskeys(u.id)).map(publicPasskey)
    };
  });

  // ---- authenticator app ----
  /** Starts the setup. Nothing changes until a code proves that the app has the secret. */
  app.post('/api/auth/totp/setup', async (req) => {
    const u = requireActiveUser(req);
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid input', parsed.error);
    await confirmPassword(req, u.id, parsed.data.password);
    if (u.two_factor) throw conflict('2FA is already on');
    const secret = newTotpSecret();
    pendingTotp.set(String(u.id), secret);
    return { secret, uri: totpUri(secret, u.email, APP_NAME) };
  });

  app.post('/api/auth/totp/enable', async (req) => {
    const u = requireActiveUser(req);
    const code = z
      .object({ code: z.string().max(20) })
      .parse(req.body)
      .code.replace(/\s/g, '');
    if (u.two_factor) throw conflict('2FA is already on');
    const secret = pendingTotp.get(String(u.id));
    if (!secret) throw badRequest('The setup took too long, start again');
    const step = totpStep(secret, code);
    if (step === null)
      throw badRequest('That code is not right. Check that the clocks of your phone and this server are correct.');
    pendingTotp.delete(String(u.id));
    const { codes, hashes } = newRecoveryCodes();
    await twoFactor.enableTotp(u.id, encryptSecret(secret, config.appSecret), step, hashes);
    await auditUser(req, u, { action: 'auth.two_factor.enable' });
    return { recoveryCodes: codes };
  });

  app.post('/api/auth/totp/disable', async (req) => {
    const u = requireActiveUser(req);
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid input', parsed.error);
    await confirmPassword(req, u.id, parsed.data.password);
    await twoFactor.disableTotp(u.id);
    await auditUser(req, u, { action: 'auth.two_factor.disable' });
    return { ok: true };
  });

  /** New recovery codes; the old ones stop working. */
  app.post('/api/auth/totp/recovery-codes', async (req) => {
    const u = requireActiveUser(req);
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid input', parsed.error);
    await confirmPassword(req, u.id, parsed.data.password);
    if (!u.two_factor) throw conflict('2FA is off');
    const { codes, hashes } = newRecoveryCodes();
    await twoFactor.setRecoveryCodes(u.id, hashes);
    await auditUser(req, u, { action: 'auth.recovery_codes.renew' });
    return { recoveryCodes: codes };
  });

  // ---- passkeys ----
  app.post('/api/auth/passkeys/options', async (req) => {
    const u = requireActiveUser(req);
    const { rpId } = relyingParty(req);
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid input', parsed.error);
    await confirmPassword(req, u.id, parsed.data.password);
    const existing = await twoFactor.listPasskeys(u.id);
    if (existing.length >= MAX_PASSKEYS) throw conflict(`You already have ${MAX_PASSKEYS} passkeys; delete one first`);
    const options = await generateRegistrationOptions({
      rpName: APP_NAME,
      rpID: rpId,
      userID: new TextEncoder().encode(`dwui-user-${u.id}`),
      userName: u.email,
      userDisplayName: u.name,
      attestationType: 'none',
      excludeCredentials: existing
        .filter((p) => p.rp_id === rpId)
        .map((p) => ({ id: p.credential_id, transports: p.transports as AuthenticatorTransportFuture[] })),
      // Stored on the device with the account, and unlocked by fingerprint, face or PIN: the passkey alone signs in.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
    });
    registrations.set(String(u.id), options.challenge);
    return options;
  });

  app.post('/api/auth/passkeys', async (req) => {
    const u = requireActiveUser(req);
    const { origin, rpId } = relyingParty(req);
    const parsed = z.object({ name: nameSchema, credential: credentialSchema }).safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid passkey', parsed.error);
    const challenge = registrations.take(String(u.id));
    if (!challenge) throw badRequest('Adding the passkey took too long, start again');
    const result = await verifyRegistrationResponse({
      response: parsed.data.credential as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      requireUserVerification: true
    }).catch((err: unknown) => {
      req.log.warn({ err }, 'passkey registration failed');
      return null;
    });
    if (!result?.verified) throw badRequest('The passkey could not be verified');
    const { credential } = result.registrationInfo;
    const passkey = await twoFactor.addPasskey({
      user_id: u.id,
      name: parsed.data.name,
      credential_id: credential.id,
      public_key: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
      rp_id: rpId
    });
    if (!passkey) throw conflict('This passkey was already added');
    await auditUser(req, u, { action: 'auth.passkey.create', detail: { passkey: passkey.name } });
    return { passkey: publicPasskey(passkey) };
  });

  app.patch('/api/auth/passkeys/:id', async (req) => {
    const u = requireActiveUser(req);
    const { id } = idParam.parse(req.params);
    const parsed = z.object({ name: nameSchema }).safeParse(req.body);
    if (!parsed.success) throw invalidInput('Invalid name', parsed.error);
    const passkey = await twoFactor.renamePasskey(u.id, id, parsed.data.name);
    if (!passkey) throw notFound('Passkey not found');
    await auditUser(req, u, { action: 'auth.passkey.rename', detail: { passkey: passkey.name } });
    return { passkey: publicPasskey(passkey) };
  });

  app.delete('/api/auth/passkeys/:id', async (req) => {
    const u = requireActiveUser(req);
    const { id } = idParam.parse(req.params);
    const passkey = await twoFactor.deletePasskey(u.id, id);
    if (!passkey) throw notFound('Passkey not found');
    await auditUser(req, u, { action: 'auth.passkey.delete', detail: { passkey: passkey.name } });
    return { ok: true };
  });

  // ---- signing in with a passkey ----
  app.post('/api/auth/login/passkey/options', async (req) => {
    assertCookieCanBeStored(req);
    const { rpId } = relyingParty(req);
    const options = await generateAuthenticationOptions({ rpID: rpId, userVerification: 'required' });
    loginChallenges.set(options.challenge, true);
    return options;
  });

  app.post('/api/auth/login/passkey', async (req, reply) => {
    assertCookieCanBeStored(req);
    const { origin, rpId } = relyingParty(req);
    if (await sessionsRepo.isLocked(`ip:${req.ip}`)) {
      await loginFailed(req, null, 'address temporarily locked');
      throw tooMany('Too many attempts, try later');
    }
    const parsed = credentialSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Invalid passkey');
    const passkey = await twoFactor.findPasskey(parsed.data.id);
    const user = passkey && passkey.rp_id === rpId ? await usersRepo.findById(passkey.user_id) : null;
    const result =
      passkey && user
        ? await verifyAuthenticationResponse({
            response: parsed.data as unknown as AuthenticationResponseJSON,
            expectedChallenge: (challenge) => loginChallenges.take(challenge) === true,
            expectedOrigin: origin,
            expectedRPID: rpId,
            requireUserVerification: true,
            credential: {
              id: passkey.credential_id,
              publicKey: new Uint8Array(passkey.public_key),
              counter: passkey.counter
            }
          }).catch((err: unknown) => {
            req.log.warn({ err }, 'passkey sign-in failed');
            return null;
          })
        : null;
    if (!passkey || !user || !result?.verified) {
      await loginFailed(req, user?.email ?? null, passkey ? 'passkey not verified' : 'unknown passkey', user?.id);
      await sessionsRepo.recordLoginAttempt(`ip:${req.ip}`, 60, 15, 20);
      throw unauthorized(
        passkey
          ? 'The passkey could not be verified, try again'
          : 'This passkey is not known here. It may have been deleted; sign in with your password instead.'
      );
    }
    await assertNotDisabled(req, user);
    await twoFactor.markPasskeyUsed(passkey.id, result.authenticationInfo.newCounter);
    return completeLogin(req, reply, user, 'passkey');
  });
}
