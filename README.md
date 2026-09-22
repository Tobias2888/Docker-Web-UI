# Docker Web UI

Self-hosted web UI and API to manage Docker stacks, containers, images, volumes and networks — delivered as its own Docker container.

- Manage **compose stacks** (safe-compose validated manifests, env, auto-redeploy scheduling, live deploy output & logs)
- Containers / images / volumes / networks with live logs, resource graphs and an admin terminal
- **RBAC**: `admin`, `global_operator`, `global_auditor`, `stack_member` with per-stack grants (`view` / `deploy` / `manage`)
- **Registries** (UI-managed, AES-encrypted credentials) + image-source allowlist
- **Webhooks**: inbound GitHub (HMAC), Docker Hub, generic token URLs; outbound notifications (Discord/Slack/Telegram/ntfy/signed-generic) with SSRF guards and delivery history
- **External v1 API** with stack-scoped bearer tokens (`manifest`, `deploy`, `down`, `status`, `logs`)
- Postgres-backed with encrypted-at-rest secrets, scrypt password hashing, revocable sessions, login throttling, CSRF origin checks, and a full **audit log**

## Quick start

```bash
cp .env.example .env
# edit .env and set APP_SECRET + POSTGRES_PASSWORD
docker compose up -d
```

Open `http://<host>:3000` and complete the first-run wizard (creates the admin user).

> **Mounting the Docker socket** gives the container the same privileges as the host user running your Docker daemon. Run only on hosts you control.

## Architecture

| Layer    | Stack |
|----------|-------|
| Backend  | Node 22 + TypeScript + Fastify + dockerode + `docker compose` CLI |
| Frontend | React + Vite + Tailwind CSS v4 + Recharts + xterm.js |
| DB       | PostgreSQL 17 |
| Runtime  | Alpine (non-root `dwui` user), docker CLI + compose plugin |

## Security model

- **Safe-compose policy** (`backend/src/safecompose/policy.ts`): validated on parsed YAML AST before every deploy — blocks `privileged`, `cap_add`, `device_requests`, host bind mounts (and `/var/run/docker.sock`), host `network_mode`, `pid`/`ipc`/`uts` host modes, out-of-project file paths, unknown registries, and requires memory/CPU limits unless the stack is marked **trusted** (admin-only flag).
- **Deploys** run `--no-build` unless a stack opts into `allow_build`.
- **Secrets**: passwords (scrypt), API tokens (SHA-256) are **hashed**; webhook/registry secrets that must be readable at verify-time are **AES-256-GCM encrypted** with `APP_SECRET`, never logged.
- **Sessions**: revocable DB-backed, httpOnly + SameSite=Strict (+ Secure in production), with absolute and idle expiry.
- **Login throttling/lockout**, IP + account based.
- **CSRF**: mutating requests with an `Origin` header are rejected unless it matches the Host.
- **External webhook endpoints** verify HMAC signatures / tokens and reject unauthorized requests.

## Roles & permissions

| Capability | admin | global_operator | global_auditor | stack_member |
|---|---|---|---|---|
| Stacks (view/granted) | all | all | all (view) | granted only |
| Create/delete stacks | ✅ | ✅ | — | — |
| Edit manifests/env (manage) | ✅ | ✅ | — | granted `manage` |
| Deploy / down | ✅ | ✅ | — | granted `deploy`+ |
| Containers/images/volumes/networks | ✅ | ✅ | view | only own stacks (view) |
| Terminal / exec | ✅ | — | — | — |
| Registries / webhooks / admin (users, tokens, audit) | ✅ | — | — | — |

## Documentation

- `docs/API.md` — external v1 API, webhook payloads, notifications
- `docs/github-actions.md` — CI/CD examples
- `PLAN.md` — the original design & security spec

## Development

```bash
# Backend (needs a Postgres; e.g. docker run -e POSTGRES_PASSWORD=dwui -d postgres:17)
cd backend && npm install && npm run typecheck && npm run selfcheck
DATABASE_URL=postgres://dwui:dwui@localhost:5432/dwui \
APP_SECRET=<32-hex> DATA_DIR=/tmp/dwui-data \
DOCKER_SOCKET=/var/run/docker.sock npm run dev

# Frontend (http://localhost:5173, proxies /api to :3000)
cd frontend && npm install && npm run dev
```