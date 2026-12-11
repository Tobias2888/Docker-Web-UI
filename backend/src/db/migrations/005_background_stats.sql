-- Whether Docker Web UI reads an SSH server's container stats in the background, so its usage charts open with
-- history. The local server is always read (STATS_INTERVAL_SECONDS); remote ones only when switched on here.
ALTER TABLE environments ADD COLUMN IF NOT EXISTS background_stats boolean NOT NULL DEFAULT false;
