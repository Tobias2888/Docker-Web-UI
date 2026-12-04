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

## Safe-compose policy

Every manifest is checked on its parsed YAML before each deploy (`backend/src/safecompose/policy.ts`). It
blocks `privileged`, `cap_add`, `device_requests`, host bind mounts (including `/var/run/docker.sock`), host
`network_mode`, host `pid`/`ipc`/`uts` modes, file paths outside the project, and images from registries that
were not added; it also requires memory and CPU limits. Stacks marked **trusted** (an admin-only flag) skip
these checks. Deploys never build images unless the stack has **allow_build** set.

## Secrets & sessions

- Passwords are hashed with scrypt, API tokens with SHA-256.
- Webhook and registry secrets, which must be readable to verify or log in, are AES-256-GCM encrypted with
  `APP_SECRET` and never logged.
- Sessions are stored in the database and revocable; cookies are httpOnly, SameSite=Strict and Secure in
  production, with absolute and idle expiry.
- Logins are throttled and accounts lock after repeated failures (per IP and per account).
- API requests are rate-limited per client IP (`RATE_LIMIT_PER_MINUTE`, default 300).
- Mutating requests whose `Origin` header does not match the host are rejected (CSRF).
- Incoming webhooks verify HMAC signatures or tokens.

## Activity log

**Activity** (admins) records who did what: sign-ins (including failed attempts and why), sign-outs, every
change to stacks, containers, images, volumes, networks, registries, users, tokens and webhooks, deploys with
their outcome and duration, terminal sessions, and every call made by an AI agent. Each entry shows the
person, API token or system actor (schedule, webhook) and the IP address.

Filter by person, kind of action, time range, text, or failures only; each managed stack's Overview shows its
own activity. Entries older than `AUDIT_RETENTION_DAYS` (default 365, `0` keeps them forever) are deleted daily.
