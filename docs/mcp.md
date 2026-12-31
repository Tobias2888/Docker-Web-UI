# AI agents (MCP)

AI agents can use Docker Web UI through the [Model Context Protocol](https://modelcontextprotocol.io) at
`http://<host>:3000/mcp` (Streamable HTTP). Every user can create tokens for themselves under **AI agents**
in the sidebar; the dialog shows ready-to-copy setup for Claude Code and other clients, e.g.

```bash
claude mcp add --transport http docker-web-ui http://<host>:3000/mcp --header "Authorization: Bearer <token>"
```

| Access | Tools |
|---|---|
| Read-only | `list_environments`, `list_stacks`, `get_stack`, `get_env` (only where [allowed](#env-values)), `get_deploy_output`, `list_containers`, `get_container`, `container_logs`, `list_images`, `list_volumes`, `list_networks`, `system_info`; admins also `preview_import` |
| Read & operate | additionally `container_action` (start/stop/restart), `stack_action` (deploy, pull & deploy, down; start/stop/restart for external stacks), `update_compose` (replace a managed stack's compose file), `update_env` (replace its `.env`, only where [allowed](#env-values)); admins also `import_stack` (turn an external stack, e.g. from Portainer, into a managed one, optionally deploying it) |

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
| admin, global_maintainer, global_operator | see the whole host; with an operate token, act on every stack and container |
| global_auditor | see the whole host, without compose files and variable names; read-only tokens only |
| stack_member | see only granted stacks and their containers, images, volumes and networks; with an operate token, deploy or take down stacks where they have `deploy` or `manage`, and where they have `manage` or `admin` also see and edit compose files and start, stop or restart single containers. No external stacks, no imports |

If the creator is disabled or deleted, their tokens stop working. Users see and manage their own tokens;
admins see and can manage everyone's.

Revoking a token cuts the agent off immediately. A revoked token stays in the list, where you can **restore** it (the
agent's existing configuration works again) or **delete** it for good. If a token may have leaked, delete it: its
creator can restore a token that is only revoked, even if an admin revoked it.

## .env values

By default agents see only the names of a stack's `.env` variables. An admin or stack admin can change that for each stack: turn on
**Let AI agents (MCP) view and edit the .env variables** in the stack's **Settings & access**. Then, for that stack:

- `get_env` returns the `.env` with its values, also to read-only tokens.
- `update_env` replaces the `.env`; it needs an operate token and takes effect with the next deploy.

Both work only for tokens whose creator can manage the stack, as in the web UI. The values can be passwords and keys,
and the agent's AI provider gets to see them, so turn it on only where that is fine. The activity log records each call,
but not the values. Agents cannot change this setting themselves.

## Limits

- There are no tools to delete anything, open a shell or change a stack's settings (*trusted*, *allow build*, access to `.env` values).
- Compose files written by `update_compose` and `import_stack` must pass the stack's [safe-compose policy](security.md#safe-compose-policy), exactly as in the web UI. An import that needs *trusted* or *allow build* has to be done in the web UI.
- `import_stack` keeps the `.env` the preview found; agents see only its variable names; access to the values is off for a new stack.
- Environment variable *values* are returned only by `get_env`, all other tools show only their names. Log output is passed through secret masking.
- No token can stop Docker Web UI's own container.
- Every call is recorded in the [activity log](security.md#activity-log) under the token's name.
