# Servers (environments)

Docker Web UI can manage several Docker hosts from one place: one set of users, one activity log, one UI. The
server it runs on is always there (`local`). Others are added under **Servers** (admins) and reached over
**SSH**. Nothing has to be installed on them.

## Adding a server

1. **Servers → Add server**: name, short name (used in URLs, e.g. `home`), host, SSH port, user, the folder for
   stack files on that server (default `/home/<user>/docker-web-ui/stacks`) and its Docker socket.
2. Docker Web UI generates an ed25519 key, or uses a private key you paste (without passphrase).
3. **Test connection** shows the server's host key fingerprint. It works before the key is installed, because
   the host key is checked before login. Compare it with the server's own
   (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) and click **Trust this host key**. Docker Web UI never
   connects to a host whose key does not match the trusted one. If a server is reinstalled, test again and trust
   the new key.
4. Allow Docker Web UI's key on the server, in one of two ways:
   - **Install key**: enter the SSH user's password once. Docker Web UI logs in with it, only to the trusted
     host, adds its public key to `~/.ssh/authorized_keys`, and forgets the password. The password is not stored
     and never appears in logs or the activity log. The server must allow password login for this
     (`PasswordAuthentication`).
   - Or run the command shown yourself on the server:

     ```bash
     mkdir -p ~/.ssh && echo 'ssh-ed25519 AAAA… docker-web-ui' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
     ```

   From then on Docker Web UI connects with its key.

Requirements on the server:

- The SSH user can use Docker, e.g. is in the `docker` group. That gives root-equivalent access to that host,
  as for the local server.
- sshd allows forwarding Unix sockets: `AllowStreamLocalForwarding yes`, which is the default on most systems.
  Alpine and some hardened setups turn it off.
- The stacks folder is writable for the user. It is created on first deploy.

## Using it

Once there is a second server, a **Server** switcher appears in the sidebar. Every page (dashboard, stacks,
containers, images, volumes, networks, system) then shows the selected server. Links can open a server
directly with `?env=<slug>`.

- **Port links** (`8080→80 ↗`) open on the server the container runs on: an SSH server's host, or the
  *address for port links* set on the Servers page (e.g. a DNS name); for this server `PUBLIC_HOST` or the
  address the UI was opened with. Ports bound to `127.0.0.1` on another server are shown without a link,
  because only that server itself can reach them.
- **Stack names are per server**: two servers can both have a stack called `web`. A user's stack grants apply
  to that stack on that server only.
- **Stack files** live in the server's stacks folder, so relative paths in a compose file (`./data`) refer to
  that server's disk, exactly as for the local server.
- **Importing** works on every server; the original compose file is read out of a container that has it
  mounted, such as Portainer.
- **Not yet on SSH servers**: building images (`allow build`), and relative `env_file:` entries in compose files.

## How it works

Each server has one persistent SSH connection with keep-alive and automatic reconnect. It forwards the
server's Docker socket to a local socket inside Docker Web UI, which the Docker API client and the
`docker compose` CLI use like the local socket. Stack files are copied to the server over SFTP before each
deploy; compose runs inside Docker Web UI on a local copy, with the server's stack folder as project directory.

The connection status is shown in the switcher and on the Servers page. While a server is unreachable its
pages show an error and deploys to it fail. Everything else keeps working.

## API, webhooks and AI agents

- **Web API:** `/api/envs/<slug>/…` addresses a server, for example `/api/envs/home/stacks`. Plain `/api/…`
  keeps meaning the local server.
- **Generic deploy webhook:** `POST /api/v1/webhooks/deploy/<slug>/<stack>`. The old
  `/api/v1/webhooks/deploy/<stack>` means `local`. GitHub and Docker Hub hooks belong to a stack and need
  nothing extra.
- **API tokens and inbound webhooks:** when creating one through the API, pass `"environment": "<slug>"` for a
  stack on another server. Without it, the local server is meant.
- **MCP:** every tool takes an optional `environment`, and `list_environments` lists the servers. See
  [AI agents](mcp.md).

The connection code is one driver per kind of server (`backend/src/environments/`). Another way to reach
servers, such as an agent running on them, would be another driver.
