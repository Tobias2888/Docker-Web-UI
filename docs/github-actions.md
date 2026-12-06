# GitHub Actions — deploy via the external API

1. Create a stack in the UI (**Stacks → Create stack**) and upload a compose manifest.
2. Create an API token (**Admin → Tokens**) bound to that stack with scopes
   `manifest,deploy,status`. Copy the shown token into a GitHub secret (e.g. `DWUI_TOKEN`).
3. Add a secret for the app URL (e.g. `DWUI_URL`).

## Menu-driven workflow

```yaml
name: Deploy stack

on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Push manifest
        run: |
          cat docker-compose.yml > manifest.yml
          python - <<'PY'
          import json, os
          body = {
            "yaml": open("manifest.yml").read(),
            "env": os.getenv("DWUI_ENV", ""),
          }
          open("/tmp/body.json", "w").write(json.dumps(body))
          PY
          curl -fsS -X PUT \
            -H "Authorization: Bearer ${{ secrets.DWUI_TOKEN }}" \
            -H "Content-Type: application/json" \
            --data @/tmp/body.json \
            "${{ secrets.DWUI_URL }}/api/v1/stacks/myapp/manifest"

      - name: Trigger deploy
        run: |
          curl -fsS -X POST \
            -H "Authorization: Bearer ${{ secrets.DWUI_TOKEN }}" \
            "${{ secrets.DWUI_URL }}/api/v1/stacks/myapp/deploy"
```

## GitHub webhook (push → redeploy)

1. **Settings → Webhooks → Create webhook → GitHub**, select the stack.
2. Optionally set `config` to `{"branch": "main"}`. Leave the secret empty to have one generated, and copy it:
   it is shown once.
3. In the GitHub repository settings, add the webhook:

   ```
   URL:      https://ui.example.com/api/v1/webhooks/github
   Content type: application/json
   Secret:   (the same secret)
   Events:   Push, Releases  (or just Push)
   ```

Any push to that repository now redeploys the stack. For tagged releases, enable
`injectTagFromRelease` and reference `${IMAGE_TAG}` in your compose manifest so the image
pinned to the release tag is pulled.