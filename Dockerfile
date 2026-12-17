# syntax=docker/dockerfile:1

# The build stages run on the build machine's own platform ($BUILDPLATFORM), also when the image is for another
# one: what they make (the frontend bundle, the compiled backend, JavaScript-only node_modules) is the same on
# every platform. So npm never runs under CPU emulation, where it is slow and sometimes hangs.

# --- Frontend build ---
FROM --platform=$BUILDPLATFORM node:22-alpine AS frontend-build
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# --- Backend build ---
FROM --platform=$BUILDPLATFORM node:22-alpine AS backend-build
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci
COPY backend/tsconfig.json backend/tsconfig.build.json backend/.env.example ./
COPY backend/src ./src
RUN npm run build

# --- Backend runtime dependencies ---
# Without the build and test tools, and without install scripts: those only try to compile ssh2's optional
# native speed-ups, which need build tools this image does not have (ssh2 uses its JavaScript code instead).
FROM --platform=$BUILDPLATFORM node:22-alpine AS backend-deps
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# --- Runtime ---
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data

ARG COMPOSE_VERSION=2.32.4
RUN apk add --no-cache curl docker-cli su-exec \
    && mkdir -p /data /app/backend /app/frontend /usr/local/lib/docker/cli-plugins \
    && case "$(uname -m)" in \
         x86_64)  COMPOSE_ARCH=x86_64 ;; \
         aarch64) COMPOSE_ARCH=aarch64 ;; \
         *)       COMPOSE_ARCH=x86_64 ;; \
       esac \
    && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
       "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-${COMPOSE_ARCH}" \
    && chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

# rclone, for off-site copies to cloud drives (Google Drive, OneDrive, Dropbox, Proton Drive, …). Checked against the
# checksums of its release.
ARG RCLONE_VERSION=1.76.1
RUN case "$(uname -m)" in \
         aarch64) RCLONE_ARCH=arm64 ;; \
         *)       RCLONE_ARCH=amd64 ;; \
       esac \
    && RCLONE_ZIP="rclone-v${RCLONE_VERSION}-linux-${RCLONE_ARCH}.zip" \
    && cd /tmp \
    && curl -fsSLO "https://downloads.rclone.org/v${RCLONE_VERSION}/${RCLONE_ZIP}" \
    && curl -fsSL "https://downloads.rclone.org/v${RCLONE_VERSION}/SHA256SUMS" | grep " ${RCLONE_ZIP}\$" | sha256sum -c - \
    && unzip -qj "${RCLONE_ZIP}" '*/rclone' -d /usr/local/bin \
    && rm "${RCLONE_ZIP}" \
    && rclone version | head -1

# Runtime user + entrypoint: entrypoint runs as root to hand over the Docker
# socket, then drops privileges with su-exec. Override with `user:` (or the
# APP_USER env) to keep everything non-root if your host socket permits it.
RUN addgroup -S dwui && adduser -S -G dwui dwui \
    && chown -R dwui:dwui /data /app

WORKDIR /app/backend
COPY --from=backend-deps --chown=dwui:dwui /build/backend/node_modules ./node_modules
COPY --from=backend-build --chown=dwui:dwui /build/backend/dist ./dist
COPY --from=backend-build --chown=dwui:dwui /build/backend/package.json ./package.json
COPY --from=frontend-build --chown=dwui:dwui /build/frontend/dist /app/frontend/dist
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD curl -fsS http://127.0.0.1:3000/healthz || exit 1
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/server.js"]