-- Whether AI agents (MCP) may read and change the stack's .env values; an admin turns it on per stack.
ALTER TABLE stacks ADD COLUMN IF NOT EXISTS mcp_env_access boolean NOT NULL DEFAULT false;
