# AI agents (MCP)

AI agents can use Docker Web UI through the [Model Context Protocol](https://modelcontextprotocol.io) at
`http://<host>:3000/mcp` (Streamable HTTP). Every user can create tokens for themselves under **AI agents**
in the sidebar; the dialog shows ready-to-copy setup for Claude Code and other clients, e.g.

```bash
claude mcp add --transport http docker-web-ui http://<host>:3000/mcp --header "Authorization: Bearer <token>"
```

| Access | Tools |
|---|---|
| Read-only | `list_environments`, `list_stacks`, `get_stack`, `get_deploy_output`, `list_containers`, `get_container`, `container_logs`, `list_images`, `list_volumes`, `list_networks`, `system_info`; admins also `preview_import` |
| Read & operate | additionally `container_action` (start/stop/restart), `stack_action` (deploy, pull & deploy, down; start/stop/restart for external stacks), `update_compose` (replace a managed stack's compose file); admins also `import_stack` (turn an external stack, e.g. from Portainer, into a managed one, optionally deploying it) |

## Several servers

If Docker Web UI manages [several servers](environments.md), every tool takes an optional `environment`, the
server's slug from `list_environments`, and acts on the local server without it.

- `list_stacks` lists managed stacks of every server, each with its `environment`.
- Stack tools find a stack by name on any server if exactly one stack of that name is visible. When several
  servers have one, the tool asks for `environment`.

## What an agent can reach

A token always acts with its creator's **current** role and stack grants, checked on every call, so it never
reaches more than its creator can in the web UI:

| Creator | Agent can |
|---|---|
| admin, global_operator | see the whole host; with an operate token, act on every stack and container |
| global_auditor | see the whole host; read-only tokens only |
| stack_member | see only granted stacks and their containers, images, volumes and networks; with an operate token, deploy or take down stacks where they have `deploy` or `manage`, and edit compose files where they have `manage`. No single-container actions, no external stacks, no imports |

If the creator is disabled or deleted, their tokens stop working. Users see and manage their own tokens;
admins see and can manage everyone's.

Revoking a token cuts the agent off immediately. A revoked token stays in the list, where you can **restore** it (the
agent's existing configuration works again) or **delete** it for good. If a token may have leaked, delete it: its
creator can restore a token that is only revoked, even if an admin revoked it.

## Limits

- There are no tools to delete anything, open a shell, change `.env` files or set a stack's *trusted* / *allow build* flags.
- Compose files written by `update_compose` and `import_stack` must pass the stack's [safe-compose policy](security.md#safe-compose-policy), exactly as in the web UI. An import that needs *trusted* or *allow build* has to be done in the web UI.
- `import_stack` keeps the `.env` the preview found; agents only ever see its variable names.
- Environment variable *values* are never returned (only their names), and log output is passed through secret masking.
- No token can stop Docker Web UI's own container.
- Every call is recorded in the [activity log](security.md#activity-log) under the token's name.
