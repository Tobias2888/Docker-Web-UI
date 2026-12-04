# AI agents (MCP)

AI agents can use Docker Web UI through the [Model Context Protocol](https://modelcontextprotocol.io) at
`http://<host>:3000/mcp` (Streamable HTTP). Every user can create tokens for themselves under **AI agents**
in the sidebar; the dialog shows ready-to-copy setup for Claude Code and other clients, e.g.

```bash
claude mcp add --transport http docker-web-ui http://<host>:3000/mcp --header "Authorization: Bearer <token>"
```

| Access | Tools |
|---|---|
| Read-only | `list_stacks`, `get_stack`, `get_deploy_output`, `list_containers`, `get_container`, `container_logs`, `list_images`, `list_volumes`, `list_networks`, `system_info` |
| Read & operate | additionally `container_action` (start/stop/restart) and `stack_action` (deploy, pull & deploy, down; start/stop/restart for external stacks) |

## What an agent can reach

A token always acts with its creator's **current** role and stack grants, checked on every call, so it never
reaches more than its creator can in the web UI:

| Creator | Agent can |
|---|---|
| admin, global_operator | see the whole host; with an operate token, act on every stack and container |
| global_auditor | see the whole host; read-only tokens only |
| stack_member | see only granted stacks and their containers, images, volumes and networks; with an operate token, deploy or take down stacks where they have `deploy` or `manage`. No single-container actions, no external stacks |

If the creator is disabled or deleted, their tokens stop working. Users see and revoke their own tokens;
admins see and can revoke everyone's.

## Limits

- There are no tools to delete anything, open a shell or edit compose files.
- Environment variable *values* are never returned (only their names), and log output is passed through secret masking.
- No token can stop Docker Web UI's own container.
- Every call is recorded in the [activity log](security.md#activity-log) under the token's name.
