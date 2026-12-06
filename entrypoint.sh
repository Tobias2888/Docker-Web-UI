#!/bin/sh
set -eu

APP_USER="${APP_USER:-dwui}"

# Name of the group with this gid, creating it as $2 if there is none. A gid can already exist under another
# name in the image (e.g. 1000 is "node"), in which case that group is used.
group_for_gid() {
  name=$(awk -F: -v g="$1" '$3 == g { print $1; exit }' /etc/group)
  if [ -z "$name" ]; then
    addgroup -g "$1" "$2" >/dev/null 2>&1 || true
    name="$2"
  fi
  echo "$name"
}

can_write() { su-exec "$APP_USER" test -w "$1"; }

if [ "$(id -u)" = "0" ]; then
  sock="${DOCKER_SOCKET:-/var/run/docker.sock}"
  if [ -S "$sock" ]; then
    # Grant the runtime user access to the (bind-mounted) Docker socket.
    # The socket keeps the owning group from the host; chmod only as a
    # fallback so read-write mounts work even with a root-owned socket.
    gid=$(stat -c %g "$sock" 2>/dev/null || echo 0)
    if [ "$gid" != "0" ]; then
      addgroup "$APP_USER" "$(group_for_gid "$gid" dockerhost)" >/dev/null 2>&1 || true
      chmod g+rw "$sock" 2>/dev/null || true
    else
      chmod 666 "$sock" 2>/dev/null || true
    fi
  fi

  # The stack folder is a host folder (usually created with mkdir by the host user), so the runtime user
  # cannot write to it by default. Join its group and make it group-writable; for a root-owned folder,
  # hand the folder itself (not its contents) to the runtime user.
  stacks="${STACKS_DIR:-}"
  if [ -n "$stacks" ]; then
    mkdir -p "$stacks" 2>/dev/null || true
    if [ -d "$stacks" ] && ! can_write "$stacks"; then
      sgid=$(stat -c %g "$stacks" 2>/dev/null || echo 0)
      if [ "$sgid" != "0" ]; then
        addgroup "$APP_USER" "$(group_for_gid "$sgid" stackhost)" >/dev/null 2>&1 || true
        chmod g+rwx "$stacks" 2>/dev/null || true
      fi
      can_write "$stacks" || chown "$APP_USER" "$stacks" 2>/dev/null || true
      can_write "$stacks" ||
        echo "[entrypoint] WARNING: $stacks is not writable for $APP_USER; stacks cannot be created or imported" >&2
    fi
  fi
  exec su-exec "$APP_USER" "$@"
fi

exec "$@"
