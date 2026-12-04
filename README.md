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
# edit .env and set APP_SECRET, POSTGRES_PASSWORD and STACKS_DIR
mkdir -p "$(grep ^STACKS_DIR= .env | cut -d= -f2)"
docker compose up -d
```

**Stack folder (`STACKS_DIR`).** Each stack lives in its own folder, `$STACKS_DIR/<stack>`, with its
`docker-compose.yml` and `.env`. The folder is mounted into the app at the *same* path, so relative paths
in a stack (e.g. `./n8n:/workflows`) resolve to `$STACKS_DIR/<stack>/n8n` on the host, where the Docker
engine looks for them. Put files a stack needs (configs, seed data, workflow exports) into its folder; the
stack page shows the exact path. With Docker Desktop the folder must be in a shared location (your home
folder is shared by default). Bind mounts still require the stack to be marked *trusted*.

Open `http://<host>:3000` and complete the first-run wizard (creates the admin user).

> **Mounting the Docker socket** gives the container the same privileges as the host user running your Docker daemon. Run only on hosts you control.

## Activity log

**Activity** (admins) records who did what: sign-ins (including failed attempts and why they failed),
sign-outs, every change to stacks, containers, images, volumes, networks, registries, users, tokens and
webhooks, deploys with their outcome and duration, container terminal sessions, and every call made by
an AI agent. Entries show the person, API token or system actor (schedule, webhook) and the IP address.
Filter by person, kind of action, time range, text, or failures only. Each managed stack's Overview shows
the activity for that stack. Entries older than `AUDIT_RETENTION_DAYS` (default 365, `0` keeps them
forever) are deleted daily.

## AI agents (MCP)

AI agents can use Docker Web UI through the [Model Context Protocol](https://modelcontextprotocol.io) at
`http://<host>:3000/mcp` (Streamable HTTP). Create a token under **Admin → Agents**; the dialog shows
ready-to-copy setup for Claude Code and other clients, e.g.

```bash
claude mcp add --transport http docker-web-ui http://<host>:3000/mcp --header "Authorization: Bearer <token>"
```

| Access | Tools |
|---|---|
| Read-only | `list_stacks`, `get_stack`, `get_deploy_output`, `list_containers`, `get_container`, `container_logs`, `list_images`, `list_volumes`, `list_networks`, `system_info` |
| Read & operate | additionally `container_action` (start/stop/restart) and `stack_action` (deploy, pull & deploy, down; start/stop/restart for external stacks) |

By design there are no tools to delete anything, open a shell or edit compose files. Environment variable
*values* are never returned (only their names), and log output is passed through secret masking. A token
never has more rights than its creator currently has, and it cannot stop Docker Web UI's own container.
Every call is recorded in Activity under the token's name.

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

Both packages use ESLint and Prettier (config in `.prettierrc.json` at the repo root):

```bash
npm run lint           # ESLint (no `any`, no empty catch blocks, react-hooks rules)
npm run format         # rewrite files with Prettier
npm run format:check   # verify formatting (for CI)
```