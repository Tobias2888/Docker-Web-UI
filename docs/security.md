# Security & roles

## Roles & permissions

What a role sees or may do is enforced by the API; the web UI only leaves out what the API would refuse.

### Roles

| Capability | admin | global_maintainer | global_operator | global_auditor | stack_member |
|---|---|---|---|---|---|
| Level on every stack | `admin` | `admin` | `manage` | `view` | as granted |
| Create, import and delete stacks | ✅ | — | — | — | — |
| Turn on **Trusted** and **Allow build** | ✅ | — | — | — | — |
| Containers outside managed stacks: start, stop, limit, delete | ✅ | ✅ | ✅ | view | — |
| Containers outside managed stacks: terminal | ✅ | — | — | — | — |
| Images, volumes, networks | ✅ | ✅ | ✅ | view | own stacks only (view) |
| System usage (whole host) | ✅ | ✅ | ✅ | view | — |
| AI-agent (MCP) tokens for themselves | ✅ | ✅ | ✅ | read-only | ✅ (own stacks) |
| Users, servers, registries, webhooks, API tokens, storage locations, activity log | ✅ | — | — | — | — |

### Levels on a stack

| Capability | `view` | `deploy` | `manage` | `admin` |
|---|---|---|---|---|
| Status, logs, health, usage, list of backups | ✅ | ✅ | ✅ | ✅ |
| Deploy, down, roll back, back up now | — | ✅ | ✅ | ✅ |
| Compose file and `.env` | — | — | ✅ | ✅ |
| Start, stop, restart, pause and kill its containers | — | — | ✅ | ✅ |
| Bandwidth limits of the stack and its containers | — | — | ✅ | ✅ |
| Restore, download and delete backups | — | — | ✅ | ✅ |
| Backup settings, automatic redeploys, `.env` access for AI agents | — | — | — | ✅ |
| Terminal in its containers, delete single containers | — | — | — | ✅ |
| Browse, export and import the volumes it created | — | — | — | ✅ |
| Give and take away access to the stack | — | — | — | ✅ |

An operator may also delete single containers and browse, export and import volumes, on the whole host.

Stack admins and maintainers can give access only to active `stack_member` accounts, and stack members cannot change
their own grant. Taking access away, or changing a role, also closes that user's open terminals and live logs of
containers. The container Docker Web UI runs in cannot be controlled through a grant, and only admins get a terminal in it.

> **Trusted stacks:** whoever has `manage` or `admin` on a stack marked **trusted** can edit its compose file without the
> checks below, and with that take over the server it runs on. Give those levels on a trusted stack only to people you
> would also make an admin.

AI agents see `.env` values only of stacks where an admin or stack admin [turned that on](mcp.md#env-values).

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
