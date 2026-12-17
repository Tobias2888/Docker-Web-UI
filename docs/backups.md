# Backups

Each stack's volumes and folders are backed up on its own **Backups** tab, see [Stacks](stacks.md#backups). This page is
about the rest, under **Admin → Backups**.

## Docker Web UI itself

A backup of Docker Web UI holds its database: stacks with their compose files and `.env`, versions, users, tokens,
servers, registries, webhooks, settings and the activity log. Left out are sign-ins and the history of the usage charts.

They are taken every night at 3:30 (changeable), by hand, before Docker Web UI is updated from the UI, and before another
one is restored. They are kept in `/data/backups/app`.

**Keep a copy of your `.env`.** Passwords, keys and the stacks' `.env` files are encrypted with `APP_SECRET`, also in the
backup. Without it they are lost.

**Restore** replaces everything Docker Web UI knows; containers and their volumes are not touched. It then restarts, which
needs a restart policy such as the `unless-stopped` of the provided `docker-compose.yml`. A backup can be restored by the
same or a newer version of Docker Web UI.

## Off-site copies

Add a storage location and every new backup, of Docker Web UI and of the stacks, is also copied there:

| Type | For example |
|---|---|
| SFTP | any server with SSH, a NAS, Hetzner Storage Box |
| WebDAV | Nextcloud or ownCloud (its address is enough, e.g. `https://cloud.example.com`; with two-factor sign-in, an [app password](https://docs.nextcloud.com/server/latest/user_manual/en/session_management.html#managing-devices)), a NAS |
| S3 | Amazon, Backblaze B2, Cloudflare R2, Wasabi, MinIO |
| FTP | older NAS devices; with *FTPS* the connection is encrypted |
| Cloud drive | Google Drive, OneDrive, Dropbox, Box, Proton Drive, and any other cloud [rclone](https://rclone.org) knows |

### Managing backups

**Manage backups** (Admin → Backups, under *Off-site copies*) shows every backup, of Docker Web UI and of all stacks,
and where it is: on this server and at each storage location. Tap a place to copy the backup there, from wherever
it is, or to delete it there. A backup is never deleted from the last place that has it; **Delete everywhere** does
that on purpose.

- **Copy … here** next to a place copies everything it lacks; **Sync everything** does that for every place. Stacks
  whose backups are kept from off-site copies are left out.
- Copies from one storage location to another go through this server and are deleted here afterwards, so they need
  room in the backup folder for a moment.
- **Check storages** looks at what each location really holds and corrects the list: copies that were deleted there
  by hand, and backups found there that this installation does not know (those can only be deleted).

### Cloud drives

These go through [rclone](https://rclone.org), which is part of the image. You don't need to register anything with
Google, Microsoft, Dropbox or Box: the sign-in uses rclone's own registration.

1. Pick the cloud as the type and click **Sign in with …**. A tab with the provider's page opens; allow access there.
2. The provider then sends your browser to an address on `127.0.0.1` that does not load. That is expected: rclone
   waits for it on the server, not on your computer. Copy the whole address from the address bar, paste it into the
   form and click **Finish**, then **Test & save**.

A sign-in lasts until you withdraw it in the account of the provider; renewed tokens are saved by themselves.

- **Google Drive**: Google asks to allow access to all your Drive files. Docker Web UI only uses the folder you enter,
  but Google can only limit an app to the files it made itself, and those would be hidden again after switching to
  your own app registration. rclone's registration is shared by all rclone users and Google limits it more and more. If copies fail with "rate
  limit" errors, [create your own](https://rclone.org/drive/#making-your-own-client-id), enter it under **Use your own
  app registration** and sign in again.
- **Proton Drive** takes your email, password and, with two-factor sign-in, a current code. The code is needed only
  for the first sign-in; the session is kept after that. Proton offers no official access for other apps yet: rclone's
  works, but may stop working when Proton changes something. You are notified when copies fail.
- **Other cloud**: set it up on your computer with `rclone config`, then paste what `rclone config show NAME` prints.

For a Windows share (SMB), mount it on the server and put the backup folder on it, see [Stacks](stacks.md#backups).

- A location is saved only if a small file could be written, read and deleted there.
- Copies are made in the background. If a location cannot be reached, they are tried again for about a day; after that
  they count as failed and the `backup.copy_failed` [notification](API.md) is sent. **Test & retry** starts them again.
- Deleting a backup, also by the rules for how many are kept, deletes its copies. Removing a location leaves what is there.
- If an archive is missing in the backup folder here, restoring downloads it.
- A stack's backup settings can exclude it from being copied.

**Encryption** happens before anything leaves the server. Write the password down: it is needed to restore the copies on
a new server. The files are in the [age](https://age-encryption.org) format and can be opened without Docker Web UI:

```bash
age -d shop_db.tar.gz.age > shop_db.tar.gz   # asks for the password
```

## Moving to a new server, or starting over

1. Install Docker Web UI with the **old `APP_SECRET`** in its `.env`, and create any admin user in the setup.
2. Under **Admin → Backups**, either **Upload a backup**, or add the storage location (with its encryption password) and
   use **Find backups off-site**.
3. **Restore** it. Sign in with a user from the backup: your stacks are there again.
4. Deploy each stack, then restore its newest backup under **Backups**. The archives are downloaded from the storage
   location.
