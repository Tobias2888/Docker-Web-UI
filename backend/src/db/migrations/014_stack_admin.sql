-- Stack admins: a grant level above `manage`, and an account role that has it on every stack.
ALTER TABLE stack_permissions DROP CONSTRAINT IF EXISTS stack_permissions_level_check;
ALTER TABLE stack_permissions ADD CONSTRAINT stack_permissions_level_check
  CHECK (level IN ('view', 'deploy', 'manage', 'admin'));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'global_maintainer', 'global_operator', 'global_auditor', 'stack_member'));
