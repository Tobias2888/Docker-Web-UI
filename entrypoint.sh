#!/bin/sh
set -eu

APP_USER="${APP_USER:-dwui}"

if [ "$(id -u)" = "0" ]; then
  sock="${DOCKER_SOCKET:-/var/run/docker.sock}"
  if [ -S "$sock" ]; then
    # Grant the runtime user access to the (bind-mounted) Docker socket.
    # The socket keeps the owning group from the host; chmod only as a
    # fallback so read-write mounts work even with a root-owned socket.
    gid=$(stat -c %g "$sock" 2>/dev/null || echo 0)
    if [ "$gid" != "0" ]; then
      addgroup -g "$gid" dockerhost >/dev/null 2>&1 || true
      addgroup "$APP_USER" dockerhost >/dev/null 2>&1 || true
      chmod g+rw "$sock" 2>/dev/null || true
    else
      chmod 666 "$sock" 2>/dev/null || true
    fi
  fi
  exec su-exec "$APP_USER" "$@"
fi

exec "$@"