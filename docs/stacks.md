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

After every successful deploy or rollback, however it was started, the stack's images are looked up in their registries
again, so its update badge is current.

**Settings → Redeploy automatically** (admins and stack admins) pulls and redeploys a stack every day, week or month at a time you
pick, or on a cron expression. Times are in your browser's time zone when you switch it on, and follow daylight
saving. Only containers whose image or settings changed are recreated, and a stack that is down is started. Tags like
`latest` move to newer versions this way; pinned ones like `postgres:17.2` do not.

Stacks started outside Docker Web UI appear under *Created outside this app* and can be started, stopped,
restarted and deleted, but not deployed or edited until you import them. Deleting one, or single containers of it, keeps
its named volumes, images and files on the host, so `docker compose up` brings it back.

## Backups

The **Backups** tab of a stack lists its backups and lets admins and stack admins set a schedule. A backup holds every named volume the
stack created and the host folders in its stack folder that its containers mount (such as `./data`), one `.tar.gz` each. Backups are taken

- **on a schedule** (daily, weekly, monthly or a cron expression); those due at the same time run one after the other,
- **before every Pull & redeploy**, also when a schedule, a webhook or the API starts it. The new images are downloaded
  first, then the backup is taken, then the containers are replaced. If the backup fails, the update is not installed,
- **before a rollback or a restore**, so those can be undone,
- **by hand**, with *Back up now*. These are kept until you delete them; of the others the newest few are kept.

While the files are read, the containers using them are **paused**: frozen, not stopped. All files are then from the same
moment, as after a power cut, which databases recover from. Requests wait until it is over, which for large volumes can
take minutes. If Docker Web UI is stopped in between, it resumes the containers when it starts again.
Docker calls a paused container unhealthy until its next health check succeeds, so a backup only ends (and an update only
goes on) once the containers that have such a check passed it, at most 5 minutes later.

Folders elsewhere on the server (`/mnt/photos`) are listed in the settings and only backed up if a global admin or stack admin ticks them; any
volume or folder can be left out there.

**Not backed up:** system folders, `external` volumes, network shares mounted as volumes (NFS, CIFS) and volumes of other
drivers. The compose file and `.env` are in Docker Web UI's database, not in the archives.

**Restore** takes the stack down, puts its volumes and folders back exactly as they were (files added since are deleted)
and starts it again.

Backups are kept in `/data/backups` in the app's container, so in its `appdata` volume: on the same disk as everything
else. To keep them elsewhere, such as on a NAS, mount a folder there in `docker-compose.yml`. It must be writable for the
app's user:

```yaml
    volumes:
      - /mnt/nas/docker-backups:/data/backups
```

They are not encrypted there; [off-site copies](backups.md#off-site-copies) can be. Backups of stacks on other [servers](environments.md) are stored here as well.

## Rolling back

Every successful deploy is recorded as a version: the compose file, the `.env` and the exact images. **Backups → Versions
→ Roll back** puts one of the last ten back. The images of the previous version stay on the host for that (marked *for
rollback* under Images); older ones are downloaded again, which fails if the registry has deleted them.

The volumes stay as they are unless you tick *Also restore the volumes*. That is needed when an update changed the data
so that the old version cannot read it, e.g. a new major version of a database.

A rollback points the image's name on the host (`app:latest`) back at the old image. A plain **Deploy** therefore keeps
the old version, while **Pull & redeploy** installs the newest one again; so does an automatic redeploy, which the dialog
offers to switch off.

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

Untick either option in the dialog to keep it. Its backups are only deleted if you tick that too. Through the API, all
three are opt-in: `DELETE /api/stacks/<name>?data=true&images=true&backups=true`.
