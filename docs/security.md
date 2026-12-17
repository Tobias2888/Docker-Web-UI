# Security & roles

## Roles & permissions

| Capability | admin | global_operator | global_auditor | stack_member |
|---|---|---|---|---|
| Stacks | all | all | all (view) | granted only |
| Create / delete stacks | ✅ | — | — | — |
| Edit manifests / env | ✅ | ✅ | — | granted `manage` |
| Deploy / down | ✅ | ✅ | — | granted `deploy` or `manage` |
| Containers / images / volumes / networks | ✅ | ✅ | view | own stacks only (view) |
| System usage (whole host) | ✅ | ✅ | view | — |
| Terminal / exec | ✅ | — | — | — |
| AI-agent (MCP) tokens for themselves | ✅ | ✅ | read-only | ✅ (own stacks) |
| Registries, webhooks, users, API tokens, activity log | ✅ | — | — | — |

Per-stack grant levels: `view` (status, logs, health), `deploy` (also deploy and down), `manage` (also edit
the compose file and `.env`).

AI agents see `.env` values only of stacks where an admin [turned that on](mcp.md#env-values).

## Safe-compose policy

Every compose file of a stack that is not trusted is checked (`backend/src/safecompose/policy.ts`) when it is saved and
again before each deploy, then on the file as `docker compose config` resolves it, with all variables, merges and
included files in place. Each stack's **Settings** list the requirements and which ones its file meets:

- no extra privileges: `privileged`, `cap_add`, `security_opt`, devices, GPUs, root group, other runtimes, `cgroup_parent`,
  privileged hooks, `provider`
- no namespace of the host or of other containers: network, PID, IPC, UTS, user, cgroup
- named volumes only: no host folders (also not through a volume's `driver_opts`; nfs, cifs and tmpfs are fine), no Docker
  socket, no other volume drivers
- `env_file`, `extends`, `include`, build contexts, secrets and configs stay inside the stack folder
- images from a well-known public registry (Docker Hub, `ghcr.io`, `quay.io`, `gcr.io`, `registry.gitlab.com`,
  `public.ecr.aws`), or one an admin added under **Registries**, with a login or without (e.g. `docker.n8n.io`)
- published ports between 1024 and 65535
- a memory and a CPU limit for every service
- no image builds, unless the stack has **allow_build** set

Stacks marked **trusted** (an admin-only flag) skip these checks, except for the files of secrets and configs. Compose runs
without Docker Web UI's own environment, so compose files cannot read settings such as `APP_SECRET`.

Registries apply to the whole app: everyone who may edit a stack can deploy any image the saved logins can read. Use
read-only tokens that cover only what is needed.

## Secrets & sessions

- Passwords are hashed with scrypt, API tokens with SHA-256.
- Webhook and registry secrets, which must be readable to verify or log in, are AES-256-GCM encrypted with
  `APP_SECRET` and never logged.
- Sessions are stored in the database and revocable; cookies are httpOnly, SameSite=Strict and Secure in
  production, with absolute and idle expiry.
- Your **profile** lists the devices you are signed in on. Signing one out also ends its open terminals and live views.
- Logins are throttled and accounts lock after repeated failures (per IP and per account).
- API requests are rate-limited per client IP (`RATE_LIMIT_PER_MINUTE`, default 300).
- Mutating requests whose `Origin` header does not match the host are rejected (CSRF).
- Incoming webhooks verify HMAC signatures or tokens.

## Two-factor authentication (2FA) and passkeys

Every user sets these up for themselves: click your name at the bottom of the menu to open your **profile**. Changes
ask for the current password.

- **Authenticator app (TOTP)**: signing in with the password also asks for a six-digit code. Each code works once, and
  five wrong ones lock the second step for 15 minutes. Ten single-use recovery codes are shown at setup. The secret is
  encrypted with `APP_SECRET`, so after changing that only recovery codes work until it is set up again.
- **Passkeys**: sign in with a fingerprint, face, PIN or security key instead of the password and code. They can be
  named, renamed and deleted. Browsers only allow them over HTTPS (or on `localhost`) and on a domain name, not an IP
  address, and a passkey works only on the host name it was added on. A passkey does not replace the password, which
  keeps working: turn on 2FA as well to protect that.

An admin can reset both for a user who is locked out, under **Admin → Users → Edit**. If the only admin is locked out:

```bash
docker compose exec db psql -U dwui -d dwui -c \
  "UPDATE users SET totp_secret_enc = NULL, totp_last_step = NULL, recovery_codes = '{}' WHERE email = 'you@example.com'"
```

## Activity log

**Activity** (admins) records who did what: sign-ins (including failed attempts and why), sign-outs, every
change to stacks, containers, images, volumes, networks, registries, users, tokens and webhooks, deploys with
their outcome and duration, terminal sessions, and every call made by an AI agent. Each entry shows the
person, API token or system actor (schedule, webhook) and the IP address.

Filter by person, kind of action, time range, text, or failures only; each managed stack's Overview shows its
own activity. Entries older than `AUDIT_RETENTION_DAYS` (default 365, `0` keeps them forever) are deleted daily.
