# External API (v1)

Tokens are created by an admin in **Admin → Tokens** and are **stack-scoped**, with
repeatable scopes: `manifest`, `deploy`, `down`, `status`, `logs` (`*` is not a valid
scope — send the full list you need).

When creating a token through `POST /api/admin/tokens` for a stack on [another server](environments.md), pass
`"environment": "<slug>"`; v1 URLs then address that stack and stay the same.

Authenticate with `Authorization: Bearer <token>`. Tokens are hashed at rest and can be
revoked instantly.

The response shape for v1 errors is `{"error": {"code": "...", "message": "..."}}`.

## Endpoints

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/api/v1/stacks` | `status` | Current stack info + `has_manifest` |
| PUT | `/api/v1/stacks/{name}/manifest` | `manifest` | Body `{ "yaml": "...", "env": "..." }` — safe-compose policy enforced |
| POST | `/api/v1/stacks/{name}/deploy` | `deploy` | Returns `{ ok, jobId, status }` |
| POST | `/api/v1/stacks/{name}/down` | `down` | Stops the stack |
| GET | `/api/v1/stacks/{name}/status` | `status` | Status + recent jobs |
| GET | `/api/v1/stacks/{name}/logs` | `logs` | Plain-text stream; `?follow=1&service=web&tail=500` |
| GET | `/api/v1/stacks/{name}/jobs` | `status` | Recent deploy jobs |
| GET | `/api/v1/stacks/{name}/jobs/{id}` | `status` | Single job incl. full output |

Example:

```bash
TOKEN=d5f417ab1f0d...   # stack "blog", scopes deploy+status

curl -H "Authorization: Bearer $TOKEN" http://host:3000/api/v1/stacks
curl -X POST -H "Authorization: Bearer $TOKEN" http://host:3000/api/v1/stacks/blog/deploy
```

## Inbound webhooks

Created under **Webhooks → Create webhook**. If you leave the secret (GitHub, generic) or token (Docker Hub)
empty, one is generated and shown **once**.

| Kind | URL | Auth |
|---|---|---|
| GitHub | `POST /api/v1/webhooks/github` | `X-Hub-Signature-256: sha256=…`: HMAC-SHA256 of the raw body with the hook secret (content type `application/json`) |
| Docker Hub | `POST /api/v1/webhooks/dockerhub?token=<token>` | the hook token (at least 16 characters) in the URL; a hook without a token never triggers |
| Generic | `POST /api/v1/webhooks/deploy/{server}/{stack}` (or `/deploy/{stack}` for the local server) | header `X-Stack-Token: <secret>` (or `?token=<secret>`) |

Tokens passed in the URL are masked in the server log.

**GitHub** config (`config` field, JSON), all optional:

```json
{ "branch": "main", "events": ["push", "release"], "injectTagFromRelease": true, "env": { "FOO": "bar" } }
```

- The secret identifies the hook: give each repository its own.
- `push` (on `branch`, if set) redeploys the stack; `release` also sets `IMAGE_TAG` to the release tag.

**Docker Hub** config:

```json
{ "repo": "org/myapp", "injectImageTag": true }
```

A push redeploys only if the payload's repository matches `repo`; its tag becomes `IMAGE_TAG`.

Injected tags must be valid image tags (letters, digits, `_`, `.`, `-`, at most 128 characters), otherwise the
request is rejected with 400 and nothing is deployed.

**Responses:** GitHub and Docker Hub get `200` with `handled` (matching hooks), `deployed` (deploys started) and
per-hook `results`, including why a deploy did not start (e.g. one is already running). The generic hook answers
`200 {"ok": true, "jobId": …}` when a deploy started, `409` with the reason when it did not, and `401` for a
wrong token or an unknown stack alike.

## Outbound notifications

Created under **Webhooks → Create webhook → Outbound**, subscribed to events or `*`:

`deploy.started`, `deploy.succeeded`, `deploy.failed`, `deploy.skipped` (scheduled deploy while one was running),
`backup.failed`, `backup.copy_failed`, `container.unhealthy`, `container.crashed`, `test`.

Channels: `discord`, `slack`, `telegram`, `ntfy` and `generic`. Discord messages cannot ping (`@everyone`, roles)
and values in Slack messages are escaped.

**Generic** deliveries are JSON `{ "event", "timestamp", "data", "message" }`. With a signing secret they carry

```
X-Webhook-Timestamp: <unix seconds>
X-Webhook-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Verify the HMAC over the exact bytes received and reject old timestamps (e.g. older than 5 minutes) to stop
replays.

**Delivery:** each delivery is logged under Webhooks → Deliveries. Failures are retried `retry` times with
exponential backoff (honouring `Retry-After` on 429). Client errors other than 408/429 are not retried, and
redirects are not followed. Link-local targets (e.g. cloud metadata at `169.254.169.254`) are always refused.
LAN targets such as an ntfy server on `192.168.x.x` are allowed; set `WEBHOOK_BLOCK_PRIVATE=true` to allow only
public addresses.