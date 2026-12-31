# Docker Web UI

Self-hosted web UI and API to manage Docker stacks, containers, images, volumes and networks, delivered as its own Docker container.

- **Compose stacks**: validated manifests, env, scheduled auto-redeploy, live deploy output and logs
- **Backups** of volumes on a schedule and before every update, and **rollback** to an earlier version
- **Off-site copies** of all backups over SFTP, WebDAV, S3 or FTP, or to Google Drive, OneDrive, Dropbox or Proton Drive, encrypted if you like, and backups of Docker Web UI itself
  - Cloud drives sign in through the app registration [rclone](https://rclone.org) shares with all its users, which may
    stop working: Google is retiring it for Google Drive, and the other providers could stop accepting it too. You can
    already use your own registration instead, see [Cloud drives](docs/backups.md#cloud-drives). Proton Drive has no
    official access for other apps yet; rclone's may break when Proton changes something.
- **Containers, images, volumes, networks** with live logs, resource graphs, an admin terminal and volume backups (export / restore as `.tar.gz`) and a volume file explorer (browse, edit, upload, download, rename and delete files)
- **Image update check**: shows which containers and stacks have newer images in their registries (checked every `UPDATE_CHECK_HOURS`, after each deploy of a stack, or on demand), with one-click Pull & redeploy
- **Roles** (`admin`, `global_maintainer`, `global_operator`, `global_auditor`, `stack_member`) with per-stack grants up to stack admin
- **Registries**, **webhooks** (GitHub, Docker Hub, notifications), an **external API** and **MCP for AI agents**
- Encrypted secrets, revocable sessions, login throttling and a full **activity log**

## Quick start

You need Docker with the Compose plugin. Nothing has to be cloned or built: the image is published at
`ghcr.io/tobias2888/docker-web-ui`, as `latest` and for every release by version (`1.2.3`, or `1.2` / `1` for the
newest of a series), if you would rather pin one.

1. Create a folder with the two files below: `docker-compose.yml` and `.env`.
2. In `.env`, set `APP_SECRET` (`openssl rand -hex 32`), `POSTGRES_PASSWORD` and `STACKS_DIR`.
3. Start it:

   ```bash
   mkdir -p "$(grep ^STACKS_DIR= .env | cut -d= -f2)"
   docker compose up -d
   ```

4. Open `http://<host>:3000` and complete the first-run wizard, which creates the admin user.
   Signing in over plain HTTP from another machine needs `COOKIE_SECURE=false` (see `.env`).

Update later from the UI as an admin (**Admin → Updates → Update Docker Web UI**), or on the host with
`docker compose pull && docker compose up -d`. The in-app update pulls the images of all running services in the
stack (the app and its database) and starts a short-lived helper container that runs `docker compose up -d --no-deps`
with your compose files for the services whose image changed; the others keep running. Its database is [backed up](docs/backups.md) first. The page reloads by itself once
the update is done.

<details>
<summary><code>docker-compose.yml</code></summary>

```yaml
services:
  db:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-dwui}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-dwui}
      POSTGRES_DB: ${POSTGRES_DB:-dwui}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U ${POSTGRES_USER:-dwui} -d ${POSTGRES_DB:-dwui}']
      interval: 10s
      timeout: 5s
      retries: 6
    networks:
      - dwui

  app:
    image: ghcr.io/tobias2888/docker-web-ui:latest
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      NODE_ENV: production
      PORT: 3000
      DATA_DIR: /data
      DOCKER_SOCKET: /var/run/docker.sock
      DATABASE_URL: postgres://${POSTGRES_USER:-dwui}:${POSTGRES_PASSWORD:-dwui}@db:5432/${POSTGRES_DB:-dwui}
      APP_SECRET: ${APP_SECRET:?Set APP_SECRET in your .env (e.g. openssl rand -hex 32)}
      SESSION_TTL_HOURS: ${SESSION_TTL_HOURS:-168}
      SESSION_IDLE_HOURS: ${SESSION_IDLE_HOURS:-72}
      TRUST_PROXY: ${TRUST_PROXY:-0}
      COOKIE_SECURE: ${COOKIE_SECURE:-true}
      PUBLIC_HOST: ${PUBLIC_HOST:-}
      AUDIT_RETENTION_DAYS: ${AUDIT_RETENTION_DAYS:-365}
      WEBHOOK_BLOCK_PRIVATE: ${WEBHOOK_BLOCK_PRIVATE:-false}
      RATE_LIMIT_PER_MINUTE: ${RATE_LIMIT_PER_MINUTE:-300}
      UPDATE_CHECK_HOURS: ${UPDATE_CHECK_HOURS:-6}
      STATS_INTERVAL_SECONDS: ${STATS_INTERVAL_SECONDS:-2}
      USAGE_RETENTION_DAYS: ${USAGE_RETENTION_DAYS:-30}
      STACKS_DIR: ${STACKS_DIR:?Set STACKS_DIR in your .env to an absolute host folder for stack files}
    ports:
      - '${PORT:-3000}:3000'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - appdata:/data
      # Same path inside and outside: relative mounts in stacks (./data) must resolve to a real host path.
      - ${STACKS_DIR}:${STACKS_DIR}
    healthcheck:
      test: ['CMD', 'wget', '-qO-', 'http://127.0.0.1:3000/healthz']
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
    networks:
      - dwui

volumes:
  pgdata:
  appdata:

networks:
  dwui:
```

</details>

<details>
<summary><code>.env</code></summary>

```bash
# Docker Web UI: settings for docker-compose.yml. Copy this file to .env next to it and fill in the
# three required values. Everything below "Optional" has a working default.

# --- Required ---------------------------------------------------------------------------------------

# Encrypts secrets at rest (registry and webhook credentials, stack .env files). Generate one with:
#   openssl rand -hex 32
# Keep it: changing it later makes the stored secrets unreadable.
APP_SECRET=replace-with-openssl-rand-hex-32

# Password of the bundled Postgres database.
POSTGRES_PASSWORD=change-me

# Absolute host folder for stack files (compose file, .env and files referenced as ./something).
# Mounted into the app at the same path. With Docker Desktop it must be inside a shared folder (your home is).
# Create it before the first start: mkdir -p /home/you/docker-web-ui/stacks
STACKS_DIR=/home/you/docker-web-ui/stacks

# --- Optional ---------------------------------------------------------------------------------------

# Host port the web UI is published on.
# PORT=3000

# Database name and user of the bundled Postgres.
# POSTGRES_USER=dwui
# POSTGRES_DB=dwui

# IP or hostname used for links to published container ports (default: the host in the address bar).
# PUBLIC_HOST=192.168.1.50

# Session cookies are only sent over HTTPS by default. Browsers make an exception for localhost; to sign in
# over plain HTTP from another machine, set this to false (only on a network you trust).
# COOKIE_SECURE=true

# Set to the number of reverse proxies in front of the app (e.g. 1 behind Traefik or nginx), so client IPs
# are read from X-Forwarded-For.
# TRUST_PROXY=0

# Sessions expire after this many hours, or after this many hours without activity.
# SESSION_TTL_HOURS=168
# SESSION_IDLE_HOURS=72

# Activity log entries older than this are deleted (0 = keep forever).
# AUDIT_RETENTION_DAYS=365

# Only send outgoing webhooks to public addresses (by default LAN targets like ntfy are allowed).
# WEBHOOK_BLOCK_PRIVATE=false

# Hours between checks for newer container images in their registries (0 = only when asked and after deploys).
# UPDATE_CHECK_HOURS=6

# Seconds between background readings of container CPU, memory and I/O, so the usage charts open with the last
# two minutes filled in (0 = only while a page shows them). Other servers are read in the background only if
# that is switched on for them under Servers.
# STATS_INTERVAL_SECONDS=2

# Days the usage charts go back, stored in the database: per minute for the last day, per hour before that
# (0 = store nothing, only the last two minutes are shown). Covers the servers that are read in the background.
# USAGE_RETENTION_DAYS=30

# API requests one client IP may make per minute.
# RATE_LIMIT_PER_MINUTE=300
```

</details>

`STACKS_DIR` is where each stack's files live; see [Stacks](docs/stacks.md).

> **Mounting the Docker socket** gives the container the same privileges as the host user running your
> Docker daemon. Run it only on hosts you control.

## Documentation

| | |
|---|---|
| [Stacks](docs/stacks.md) | Stack folder, deploying, importing, deleting |
| [Backups](docs/backups.md) | Off-site copies, backing up Docker Web UI, moving to a new server |
| [Servers](docs/environments.md) | Managing other Docker hosts over SSH |
| [Bandwidth limits](docs/bandwidth.md) | Capping a container's internet speed |
| [Security & roles](docs/security.md) | Permission matrix, safe-compose policy, secrets, activity log |
| [AI agents (MCP)](docs/mcp.md) | Connecting Claude Code and other MCP clients |
| [External API & webhooks](docs/API.md) | v1 API, webhook payloads, notifications |
| [GitHub Actions](docs/github-actions.md) | Deploying from CI |
| [Development](docs/development.md) | Architecture, running locally, tests, linting |
| [PLAN.md](PLAN.md) | The original design and security spec |
