# Stacks

## Stack folder (`STACKS_DIR`)

Each stack lives in its own folder, `$STACKS_DIR/<stack>`, with its `docker-compose.yml` and `.env`. The
folder is mounted into the app at the *same* path, so relative paths in a stack (e.g. `./n8n:/workflows`)
resolve to `$STACKS_DIR/<stack>/n8n` on the host, where the Docker engine looks for them.

- Put files a stack needs (configs, seed data, workflow exports) into its folder; the stack page shows the exact path.
- With Docker Desktop the folder must be in a shared location (your home folder is shared by default).
- The app runs as an unprivileged user. On start it makes the folder writable for that user: it joins the
  folder's group and adds group write, or, for a root-owned folder, takes ownership of the folder itself
  (never of its contents). If that is not possible, creating or importing a stack fails with an error naming the folder.
- Bind mounts still require the stack to be marked *trusted* (see [safe-compose](security.md#safe-compose-policy)).

## Deploying

**Deploy** uses the images already on the host and pulls only missing ones; **Pull & redeploy** downloads the
newest version of every image first. **Down** stops and removes the stack's containers. Stacks can also be
redeployed on a schedule, by [webhooks](API.md) or from [CI](github-actions.md).

**Settings → Redeploy automatically** (admins) pulls and redeploys a stack every day, week or month at a time you
pick, or on a cron expression. Times are in your browser's time zone when you switch it on, and follow daylight
saving. Only containers whose image or settings changed are recreated, and a stack that is down is started. Tags like
`latest` move to newer versions this way; pinned ones like `postgres:17.2` do not.

Stacks started outside Docker Web UI appear under *Created outside this app* and can be started, stopped,
restarted and deleted, but not deployed or edited until you import them. Deleting one, or single containers of it, keeps
its named volumes, images and files on the host, so `docker compose up` brings it back.

## Importing stacks created elsewhere

Admins can turn such a stack (started with `docker compose` in a terminal, by Portainer, …) into a managed
stack with **Import**, on its card or its page. It keeps its name, so Docker Web UI takes over its existing
containers, volumes and networks.

The import dialog shows the compose file and `.env` to be imported, editable:

- **Original file**: read from the path in the containers' compose labels, either directly or out of the
  container that keeps it. Portainer stacks are read from Portainer's `/data` volume, together with their
  `stack.env`.
- **Generated**: if the file cannot be read, one is generated from the running containers (image, command,
  environment, ports, volumes, networks, limits, health check, restart policy, dependencies). Environment
  values go into the encrypted `.env`, and the compose file refers to them.

Warnings point out what needs attention: host paths (the stack must be *trusted*), relative paths (copy those
files into the stack's folder), `build:` sections and `env_file:` entries. With *Deploy now* the stack is
deployed right away, so containers whose configuration differs are recreated; otherwise they keep running as
they are until the next deploy. A stack imported from Portainer is still listed there: deleting it in
Portainer would remove its containers.

## Deleting

Admins delete a stack under **Settings & access → Delete stack**. This always removes its containers and
networks, and its compose file, environment, grants, webhooks and deploy history in Docker Web UI. By default
it also deletes:

- **its data**: named volumes and the stack folder (including files written to relative paths such as `./data`);
- **its images**: those its containers ran or its compose file names. An image another container (running or
  stopped) or another stack's compose file still uses is kept.

Untick either option in the dialog to keep it. Through the API, both are opt-in:
`DELETE /api/stacks/<name>?data=true&images=true`.
