-- Container usage over time, for the long ranges of the usage charts: one row per container and minute for the last
-- day, and one per hour for USAGE_RETENTION_DAYS. A series is known by name, not container id, so its history
-- survives a recreate. `project` is the compose project, '' for containers outside one.
CREATE TABLE IF NOT EXISTS usage_series (
  id serial PRIMARY KEY,
  environment_id bigint NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  project text NOT NULL DEFAULT '',
  name text NOT NULL,
  UNIQUE (environment_id, project, name)
);

-- `samples`: readings the row is made of. CPU is in % of one core, memory in bytes, rates in bytes per second.
-- `net_max` and `blk_max` are the peaks of both directions together.
CREATE TABLE IF NOT EXISTS usage_minutes (
  time timestamptz NOT NULL,
  series_id integer NOT NULL REFERENCES usage_series(id) ON DELETE CASCADE,
  samples integer NOT NULL CHECK (samples > 0),
  cpu_avg real NOT NULL,
  cpu_max real NOT NULL,
  mem_avg real NOT NULL,
  mem_max real NOT NULL,
  net_in real NOT NULL,
  net_out real NOT NULL,
  net_max real NOT NULL,
  blk_read real NOT NULL,
  blk_write real NOT NULL,
  blk_max real NOT NULL,
  PRIMARY KEY (series_id, time)
);

CREATE TABLE IF NOT EXISTS usage_hours (
  LIKE usage_minutes INCLUDING ALL,
  FOREIGN KEY (series_id) REFERENCES usage_series(id) ON DELETE CASCADE
);
