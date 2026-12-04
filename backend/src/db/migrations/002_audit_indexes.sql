-- Filters of the activity page: by person, by target, by kind of action.
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_label, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_log(resource, resource_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action text_pattern_ops);
