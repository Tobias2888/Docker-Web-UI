# Docker Web UI — Implementation Plan

Self-hosted web UI to manage all Docker resources (containers, images, volumes, networks,
compose stacks, live logs, stats, interactive terminal) with full user auth, RBAC,
compose stack permissions, registry credentials, webhook automation, and an external API.

## Confirmed decisions

- **Database:** PostgreSQL 17 (own container; `DATABASE_URL` env also supports external Postgres).
- **Roles:** `admin` · `global_operator` · `global_auditor` · stack members with per-stack `view`/`deploy`/`manage` grants.
- **Stack users:** manage + edit YAML on *granted* stacks only; strictly stack-scoped; **cannot create/delete stacks**.
- **External integration:** token-scoped API + GitHub / Docker Hub / generic deploy webhooks which **redeploy existing saved manifests** (no git inside the app); GitHub Actions pushes new YAML via API; scheduled auto-redeploys; outgoing notifications.
- **Registries:** fully UI-managed (admin "Registries" page) — name, server URL (e.g. `ghcr.io`), username, token; encrypted at rest, masked, never returned; test-connection button; image-source allowlist enforced in the safe-compose policy. The Docker `config.json` file is written internally by the app only (invisible plumbing, never hand-edited).
- **Terminal (exec):** admin-only.

## Architecture

```
Browser (React SPA, same-origin, served by Fastify)
   |  REST + SSE + WS (logs/stats/events/terminal)
Fastify backend (Node 22 + TS, dockerode)
   |-> Postgres 17 (users, sessions, grants, tokens, registries, webhooks, audit)
   |-> docker compose CLI (validated YAML, safe-compose policy)
              |-> /var/run/docker.sock -> Docker Engine
Reverse proxy / TLS -> app (Secure cookies, trust-proxy)
```

## Role & permission matrix

| Capability                          | admin | global_operator | global_auditor | stack member |
|-------------------------------------|-------|-----------------|----------------|--------------|
| Global containers/images/volumes/networks | manage | manage | read-only | none |
| Create/adopt stacks                 | yes   | no              | no             | no           |
| All stacks                          | all   | deploy/down/manage | read-only | only granted |
| Users, grants, tokens, registries, webhooks | yes | no         | read-only audit | no |
| Trusted / allow-build flags         | yes   | no              | no             | no           |
| Terminal (exec)                     | yes   | configurable    | no             | no           |

Per-stack grant levels:
- `view` — status, logs, health
- `deploy` — also start/stop/redeploy-latest
- `manage` — also edit YAML and `.env`

## Registries (UI-managed, admin-only)

- Add/edit/delete `{name, server URL, username, token}` via the **Registries** page.
- AES-256-GCM encrypted at rest (key from `APP_SECRET`); masked, never returned to the UI.
- Written into the app container's Docker `config.json` automatically so deploy/pull/ops authenticate (GHCR fine-grained PAT `packages:read`, Docker Hub, Harbor, ...).
- Test-connection button; enable/disable toggle; "which stacks use this registry" view; audit trail.
- Safe-compose policy: image refs must be public or from an added (enabled) registry.

## Webhooks

### Incoming (HMAC/token verified, constant-time compare, body size-limited)

- `POST /api/v1/webhooks/github` — push/release events, branch filter, env injection (e.g. `IMAGE_TAG`), deploy mapped stack(s).
- `POST /api/v1/webhooks/dockerhub` — image push -> redeploy stacks mapped to that image.
- `POST /api/v1/webhooks/deploy/{stack}` — per-stack secret token (header/query), one-curl CI redeploy.
- Scheduled auto-redeploy — per-stack cron: pull -> if newer image, up -d -> change report via notifications.

### Outgoing (notifications, async, retried, delivery-logged, SSRF-guarded)

- Targets: Discord, Slack, Telegram, ntfy, generic HTTP(S) (HMAC-signed).
- Triggers: deploy started/succeeded/failed, container unhealthy/crashed, image update detected, audit events.
- Per-webhook: event list, payload template, headers, retry/timeout, enable toggle, test button.

## API surface

### UI (session cookie)

- `/api/auth/*` — setup (first admin), login, logout, me, change password
- `/api/stacks` — CRUD, grants, deploy/down, logs, status, YAML editor persistence
- `/api/containers|images|volumes|networks`
- `/api/registries`, `/api/webhooks/*`, `/api/audit`
- WS: `/api/events`, `/api/logs`, `/api/stats`, `/api/terminal`

### External v1 (Bearer token, stack-scoped, hashed at rest, revocable, expiring)

- `PUT  /api/v1/stacks/{name}/manifest` — validate + safe-policy + save
- `POST /api/v1/stacks/{name}/deploy|down` — 202 + job; `GET /api/v1/jobs/{id}` + `/logs`
- `GET  /api/v1/stacks/{name}/status|logs`
- `POST /api/v1/webhooks/*`
- Sample GitHub Actions workflow in `docs/`.

## DB schema (Postgres, ordered migrations on boot)

`users` · `sessions` · `login_attempts` · `stacks` (compose_yaml, env_encrypted, flags, webhook secrets) · `stack_permissions` (level) · `api_tokens` · `registries` (encrypted creds) · `inbound_webhooks` · `outbound_webhooks` · `webhook_deliveries` · `audit_log`

## Security (designed-in)

- Safe-compose policy on the **parsed AST** (Zod schema): blocks `privileged`, dangerous `cap_add`/`security_opt`/`devices`, host bind-mounts, `network_mode/pid/ipc host`, external build contexts, out-of-project `secrets`/`configs`, non-allowlisted image refs; per-stack CPU/mem limits; host-port ranges.
- `trusted` / `allow_build` stack flags: admin-only.
- Auth: argon2id, DB-backed revocable sessions (httpOnly + Secure + SameSite=Strict, idle/absolute expiry), login throttling + lockout, no user enumeration, generic errors.
- CSRF defense; strict CSP + helmet headers; server-side authZ on every route; resource ownership verified server-side (never trusts client IDs); Zod strip on all inputs.
- Secrets encrypted at rest; redacted from logs/UI/audit.
- SSRF guard on outgoing webhooks; HMAC on all incoming; rate + payload + WS caps.
- Runtime: non-root container, multi-stage slim image, pinned deps + `npm audit`/Dependabot, `NODE_ENV=production`, structured audit log.

## Frontend (React + Vite + TS + Tailwind, Recharts, xterm.js)

Login/Setup -> Dashboard (permission-filtered stack health) -> Stacks (YAML editor, live deploy with per-container health + combined/per-service logs, grants for admins) -> Registries (admin) -> Webhooks (admin) -> Admin (users, roles, grants, tokens, audit) -> Containers/Images/Volumes/Networks (admin/operator). Responsive: sidebar on desktop, collapsible bottom-nav/hamburger on mobile.

## Deployment

`docker-compose.yml`: `db` (postgres:17-alpine, named volume, healthcheck) + `app` (multi-stage build, mounts `/var/run/docker.sock` with docker-GID `group_add`, `DATA_DIR`, `DATABASE_URL`, `APP_SECRET`; non-root). Healthchecks wired; optional hardened read-only socket-proxy mode documented.

## Build order

1. Scaffold monorepo, Dockerfile, compose file, Postgres migrations runner
2. Auth + RBAC + audit groundwork (setup/login/sessions/throttling)
3. Safe-compose policy + validation (critical, with tests) + image allowlist
4. Stacks CRUD, grants, YAML editor
5. Job runner + live deploy/health/logs UI
6. Registries module + admin UI
7. External v1 API + API tokens + GitHub/Docker Hub/generic webhooks + scheduler + outgoing notifications + sample Actions workflow
8. Admin area (users/tokens/webhooks/registries/audit)
9. Terminal (admin) + stats; polish, responsive pass, README