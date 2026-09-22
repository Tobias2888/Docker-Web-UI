# External API (v1)

Tokens are created by an admin in **Admin → Tokens** and are **stack-scoped**, with
repeatable scopes: `manifest`, `deploy`, `down`, `status`, `logs` (`*` is not a valid
scope — send the full list you need).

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

| Kind | URL | Auth |
|---|---|---|
| GitHub | `POST /api/v1/webhooks/github` | `X-Hub-Signature-256: sha256=...` (HMAC-SHA256 of raw body with the hook secret) |
| Docker Hub | `POST /api/v1/webhooks/dockerhub` | payload `token` / `push_data.token` matches the hook token; repo+image must match |
| Generic | `POST /api/v1/webhooks/deploy/{stack}` | `?token=<per-hook-token>` (shown once at creation) |

**GitHub** config example (`config` field, JSON):

```json
{ "repo": "org/myapp", "events": ["push", "release"], "injectTagFromRelease": true, "env": { "IMAGE_TAG": "" } }
```

- `push` triggers `docker compose up` on the stack (env overrides applied).
- `release` additionally injects `release.tag_name` into `IMAGE_TAG` env override.

**Docker Hub** config:

```json
{ "repo": "org", "image": "myapp", "token": "dh-webhook-token" }
```

The handler triggers a redeploy only when the push payload's repository/image match, and
uses the `push_data.tag` as the `IMAGE_TAG` env override.

## Outbound notifications

Created in **Settings → Webhooks → Create webhook**. Events include:

`deploy.completed`, `deploy.failed`, `deploy.skipped`, `container.crashed`,
`container.unhealthy`, `scheduled.redeploy`, `health.degraded`.

Channels: `discord`, `slack`, `telegram`, `ntfy`, and `generic` (signed with
`X-Dwu-Signature: HMAC-SHA256(secret, body)`). Delivery is retried with backoff and logged
in the audit log. Outbound URLs are SSRF-guarded (private/loopback/link-local targets are
rejected) and body size is capped.