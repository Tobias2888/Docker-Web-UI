# Development

## Architecture

| Layer    | Stack |
|----------|-------|
| Backend  | Node 22 + TypeScript + Fastify + dockerode + `docker compose` CLI |
| Frontend | React + Vite + Tailwind CSS v4 + Recharts + xterm.js |
| DB       | PostgreSQL 17 |
| Runtime  | Alpine (non-root `dwui` user), docker CLI + compose plugin |

## Running locally

The repository's `docker-compose.yml` uses the published image. To run your local changes in Docker instead,
build it from the repository:

```bash
docker compose up -d --build
```

Or run backend and frontend directly:

```bash
# Backend (needs a Postgres; e.g. docker run -e POSTGRES_PASSWORD=dwui -d postgres:17)
cd backend && npm install && npm run typecheck && npm run selfcheck
DATABASE_URL=postgres://dwui:dwui@localhost:5432/dwui \
APP_SECRET=<32-hex> DATA_DIR=/tmp/dwui-data \
DOCKER_SOCKET=/var/run/docker.sock npm run dev

# Frontend (http://localhost:5173, proxies /api to :3000)
cd frontend && npm install && npm run dev
```

## Tests

```bash
cd backend
npm run test:unit          # fast, no Docker needed
npm run test:integration   # needs a Docker daemon; starts its own Postgres and test containers
```

## Linting & formatting

Both packages use ESLint and Prettier (config in `.prettierrc.json` at the repo root):

```bash
npm run lint           # ESLint (no `any`, no empty catch blocks, react-hooks rules)
npm run format         # rewrite files with Prettier
npm run format:check   # verify formatting (for CI)
```

## Container image

`.github/workflows/docker-image.yml` builds the image for amd64 and arm64 when a release tag `vX.Y.Z` is pushed
and publishes it to `ghcr.io/<owner>/<repo>` as `X.Y.Z`, `X.Y`, `X` and `latest` (a pre-release such as
`v1.3.0-rc.1` gets only its own tag). Pull requests only build it. A merge into `main` alone publishes nothing.
