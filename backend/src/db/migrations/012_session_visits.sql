-- When a session was last taken up again after a break, e.g. a browser that was remembered coming back.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS visited_at timestamptz;
UPDATE sessions SET visited_at = last_seen_at WHERE visited_at IS NULL;
ALTER TABLE sessions ALTER COLUMN visited_at SET DEFAULT now();
ALTER TABLE sessions ALTER COLUMN visited_at SET NOT NULL;
