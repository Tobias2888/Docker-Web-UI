-- Cloud drives through rclone as storage locations.
ALTER TABLE backup_targets DROP CONSTRAINT IF EXISTS backup_targets_kind_check;
ALTER TABLE backup_targets ADD CONSTRAINT backup_targets_kind_check
  CHECK (kind IN ('sftp', 'webdav', 's3', 'ftp', 'rclone'));
