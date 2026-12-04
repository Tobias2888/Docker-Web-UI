# Docker Web UI

Self-hosted web UI and API to manage Docker stacks, containers, images, volumes and networks, delivered as its own Docker container.

- **Compose stacks**: validated manifests, env, scheduled auto-redeploy, live deploy output and logs
- **Containers, images, volumes, networks** with live logs, resource graphs and an admin terminal
- **Roles** (`admin`, `global_operator`, `global_auditor`, `stack_member`) with per-stack grants
- **Registries**, **webhooks** (GitHub, Docker Hub, notifications), an **external API** and **MCP for AI agents**
- Encrypted secrets, revocable sessions, login throttling and a full **activity log**

## Quick start

```bash
cp .env.example .env
# edit .env and set APP_SECRET, POSTGRES_PASSWORD and STACKS_DIR
mkdir -p "$(grep ^STACKS_DIR= .env | cut -d= -f2)"
docker compose up -d
```

Open `http://<host>:3000` and complete the first-run wizard, which creates the admin user.
`STACKS_DIR` is where each stack's files live; see [Stacks](docs/stacks.md).

> **Mounting the Docker socket** gives the container the same privileges as the host user running your
> Docker daemon. Run it only on hosts you control.

## Documentation

| | |
|---|---|
| [Stacks](docs/stacks.md) | Stack folder, deploying, importing, deleting |
| [Security & roles](docs/security.md) | Permission matrix, safe-compose policy, secrets, activity log |
| [AI agents (MCP)](docs/mcp.md) | Connecting Claude Code and other MCP clients |
| [External API & webhooks](docs/API.md) | v1 API, webhook payloads, notifications |
| [GitHub Actions](docs/github-actions.md) | Deploying from CI |
| [Development](docs/development.md) | Architecture, running locally, tests, linting |
| [PLAN.md](PLAN.md) | The original design and security spec |
