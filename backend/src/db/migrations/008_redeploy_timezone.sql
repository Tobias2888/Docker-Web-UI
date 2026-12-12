-- The time zone a stack's auto-redeploy schedule is meant in. NULL: the server's own, as for all schedules so far.
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS auto_redeploy_timezone text;
