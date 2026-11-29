# Verified platform facts (measured on Sprite `hg-dev`, org o-o-jae, 2026-11-29)

Measured, not taken from docs. Build agents: trust this file over research reports.

## Sprite
- Sprite env version 0.0.5. Ubuntu, runs as `sprite` with passwordless sudo, no systemd (use `sprite-env services`).
- URL: https://hg-dev-b642d.sprites.app (auth: sprite = private by default).
- Toolchain preinstalled: bun, node, python3, go, deno, claude, gh, java, elixir, cargo.
- Local Ollama 0.40.19 installed as Sprite service `ollama` (127.0.0.1:11434), CPU only.
  Models: qwen3:4b (2.5 GB), nomic-embed-text (274 MB). The first qwen3:4b call took 32 s including model load.
  `think:false` did NOT suppress thinking text, so strip `<think>` or use a non-thinking prompt or model.
- Memory as seen by Ollama: 15.6 GiB total, 12.9 GiB available. 8 vCPU. 99 GB disk.

## Checkpoints
- `sprite-env checkpoints create --comment ...`: **177 ms** on a quiet disk, **38.9 s** while a large download was writing.
- `sprite restore -s hg-dev v4` (local CLI) until exec responds again: **8.6 s**. Restore auto-creates a
  "pre-restore" checkpoint (it became v5). Services (Ollama) came back automatically. Files reverted (marker check).
- **`/.sprite/checkpoints/` is an EMPTY tmpfs. Past checkpoints are NOT mounted read-only**, even after a restart,
  and on-demand paths (`/.sprite/checkpoints/v3`) do not exist. The REST API has no "read a file from a checkpoint" endpoint.
  => Any design that "reads past selves from /.sprite/checkpoints" must use a workaround.
- Re-tested on a FRESH Sprite (`hg-probe`, env 0.0.5): still empty after a checkpoint AND after a cold boot
  (status went cold → woken by exec). The docs (docs.fly.io/sprites/concepts/checkpoints.md) claim
  "The last five checkpoints are mounted read-only at /.sprite/checkpoints/". **Not true on env 0.0.5 as of 2026-11-29.**
- Golden checkpoint: **v4** = "golden: ollama 0.40.19 + qwen3:4b + nomic-embed-text".

## Connector gateway (from inside the Sprite, no keys on the box)
Connection IDs (org o-o-jae), all `access_policy: allow_all`:
| provider  | id                       | status |
|-----------|--------------------------|--------|
| anthropic | V9HAat9BknmilMzSnvtzPA   | OK. claude-haiku-5-5 replied. `/v1/models` lists claude-fable-5-2 and others. Send header `anthropic-version: 2023-06-01`. |
| apify     | y99oJRq6MNTBCXYLB8Y-Ow   | Connected. `/v2/users/me` returns "endpoint is not supported by the Apify connector". |
| ollama    | PGRDw5NZTheIjIyxktuR5g   | Connected but **unfunded**: /api/chat returns "Add usage credits or subscribe". /api/tags works. |
| pinecone  | x4_359s-8i77-AU6UNubeA   | OK. `GET /indexes` returns `{"indexes":[]}`. |
| typesafe  | (not added yet)          | user is buying min credits |
| box       | (not added yet)          | user to OAuth |
| link      | (not added yet)          | user to OAuth; purchases need human tap in Link app |
- Base: `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>`; discovery `GET https://api.sprites.dev/v1/gateway/list`
  returns `{available:[...], connections:[{id, provider, gateway_base_url, usage_snippet, access_policy,...}]}`.

## Sprites REST API (OpenAPI 0.1.70 at https://api.sprites.dev/openapi.json)
- Connector admin: `PATCH /v1/oauth/connections/{id}` (update access policy), `POST /v1/oauth/connections/api_key` (create),
  `GET /v1/oauth/connections/{id}/usage` (day/week/month spend with per-model attribution; unrestricted token; cached 60 s).
- Usage: `GET /v1/usage?start=&end=&interval=&group_by=sprite` (CPU + reserved memory), `GET /v1/usage/{sprite}`.
- Policies: network, resources and privileges via `GET|POST|DELETE /v1/sprites/{name}/policy/{network|resources|privileges}`.
- FS: list, read, write (PUT), copy, rename, chmod, chown, delete. Exec: `POST /v1/sprites/{name}/exec`.
- Checkpoints: list, get, create (`POST /v1/sprites/{name}/checkpoint`), restore. No fork/clone. No checkpoint file read.
- Local in-Sprite API: `sprite-env curl /v1/tasks` returns `{"tasks":[]}` (keep-awake tasks).

## Local dev loop
- Sync code: `COPYFILE_DISABLE=1 tar --no-xattrs czf - . | sprite exec --stdin -s hg-dev -- bash -c 'mkdir -p ~/app && tar xzf - -C ~/app'`
- Run: `sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/app && bun run ...'`

## Admin API (via local `sprite api <path>` = unrestricted org token on the dev Mac — never put it on a Sprite)
- Connector access policy (PATCH /v1/oauth/connections/{id}): `{access_policy:{allow_all?, name_prefix?, sprite_labels?[], allowed_endpoints?[], blocked_endpoints?[]}}`.
  Labels required = ALL listed. Endpoint lists support trailing `*`. Blocks are checked before allows. Lists apply per connector, not per Sprite.
- Labels are set at creation: `sprite create --label X --label Y name` (CreateSpriteRequest in the API has only name + url_settings).
- Privileges policy: `{profile: minimal|standard|privileged, noNewPrivileges, devices[]}`. Resources: `{memory:{limit_mb, autoscale}}`.
- /v1/usage needs `start=<ISO8601>`, otherwise it returns invalid_time_range.

## Submission form (Google Form) fields
Required: name, email, agent name, "what does your agent do" (1–2 sentences), connectors used, code link, demo link,
link to the social post (X/Bluesky/LinkedIn/Reddit) tagging @flydotio. Optional: Fly account email if different, and "anything else for judges".
Due 11:59 PM Pacific, Sun Nov 29 (= Mon 08:59 WAT). Winners announced Tue Dec 1.

## Fleet spikes (2026-11-29, Sprite `hg-spike`, destroyed afterwards)
- `sprite create` takes **0.76 s**. Create to first successful exec: **1.46 s**.
- **Egress lock** `POST /v1/sprites/{name}/policy/network` `{"rules":[{"domain":"api.sprites.dev","action":"allow"},{"domain":"*","action":"deny"}]}`:
  - Applies live, with no restart.
  - `getent hosts example.com` fails (rc=2) and `curl https://example.com` gets rc=6 (could not resolve).
  - `curl https://1.1.1.1` gets rc=7 (raw IP dropped).
  - The connector gateway still works (`/v1/gateway/list`, Anthropic `/v1/models`). `/.sprite/policy/network.json` is not present in the Sprite.
- **Privileges policy** `POST .../policy/privileges` `{"profile":"minimal","noNewPrivileges":true}`:
  - Applies live to new exec sessions: `NoNewPrivs: 1`, CapEff drops from 0xa82435fb to 0x4fb.
  - `sudo` fails with "no new privileges flag is set". Home dir is still writable.
- `GET /v1/tokens` exists, although it is not in OpenAPI 0.1.70. It lists tokens with `policy` and `privileges`, e.g. `sprite.full_access`.
- Minting a restricted token (`POST /v1/tokens`) was **blocked by the local permission classifier** (credential creation). The user must approve it, or create a prefix-restricted token in the Sprites dashboard.
