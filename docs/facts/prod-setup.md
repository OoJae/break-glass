# Prod setup done with the user's approval (2026-11-29, 06:20–06:30 UTC)

The user approved four actions at 06:15 UTC: the restricted token, the GitHub repo, Bun on the laptop, and connector
grants. This file records what exists now, so builders don't re-derive it. Nothing here is secret.

## bg-door (exists)

- Created 06:23 UTC with `POST /v1/sprites {"name":"bg-door"}` → 201. URL: `https://bg-door-b642d.sprites.app`.
  - URL auth is still `sprite` (private).
  - Make it public only when the door is deployed (`sprite url` / `url_settings.auth: public`).
- **Network policy:** `DOOR_EGRESS` (`api.sprites.dev` allow, `*` deny), set before the token arrived and read back
  exactly. Inside bg-door, `getent hosts example.com` returns rc 2, and `GET /v1/gateway/list` returns 200.
- **Privileges policy:** `{"noNewPrivileges":true}`, applied **before any service existed**. Per spike-fleet #3, never
  change it again on bg-door. `init --prod` must detect it and skip, not re-POST it.
- No services and no code on it yet.

## The restricted Sprites token (exists, on bg-door only)

- Path: `/home/sprite/bg-door/secrets/token`, mode 0400, 113 bytes.
  - It was minted with `POST /v1/tokens` (laptop `sprite api`) and piped straight into the file. It was never printed or logged.
  - **Never print it, copy it off bg-door, or put it in a repo, a ledger or an env dump.**
- Policy as the API returned it: `{"name_prefix":"bgx-","max_sprites_total":1000,"expires_at":"2027-02-27T06:24:26Z"}`.
  - Description: "Break Glass door (bg-door): bgx- Sprites only".
  - `max_sprites_total` caps **lifetime creations** (other tokens show a `sprites_created_count` counter), so soak tests count against it. 1 is used.
- Measured from bg-door with this token, 06:26 UTC, each a single call:

  | Call | Result | Time |
  |---|---|---|
  | `GET /v1/sprites` | 200, `[]`: it sees only `bgx-` Sprites | 0.19 s |
  | `GET /v1/sprites/hg-dev` | **403** `{"error":"access denied: sprite name must start with 'bgx-'"}` | 0.19 s |
  | `GET /v1/sprites/bg-door` | **403**, same body: the door cannot manage itself | 0.19 s |
  | `POST /v1/sprites {"name":"bgx-glass-d-990001"}` | 201 | **0.30 s** |
  | `POST .../exec?cmd=true` | 200 | 0.14 s |
  | `DELETE /v1/sprites/bgx-glass-d-990001` | 204 | 0.31 s |
  | `GET` after the delete | 404 `{"error":"sprite not found"}` | 0.19 s |

- **Door-side REST calls take 0.14–0.31 s**, against 0.56–0.89 s through `sprite api` from the laptop (BUILD_SPEC §9).
  Use these for the prod budget in §6.
- The door cannot deploy, restart or delete itself with this token, because `bg-door` does not start with `bgx-`.
  Door deploys come from the laptop CLI (`sprite api`). This is a feature: a compromised door cannot touch hg-dev or itself.
- Not tested, on purpose: creating or deleting a non-`bgx-` name with this token. The permission classifier refuses even
  a negative test that targets hg-dev. The 403 on reads above shows the prefix rule. W1's guard (`fleetOpAllowed`)
  enforces the same rule offline.

## GitHub

- `origin` = `https://github.com/OoJae/break-glass`, **public** since 2026-11-30 (the user's word). `main` was first
  pushed at 06:21 UTC on 2026-11-29.
- The history was rewritten to the user's GitHub no-reply address before the repo went public (the user approved it).
- GitHub Pages is on (2026-11-30 05:11 UTC, source "GitHub Actions", the user's OK): `.github/workflows/pages.yml`
  publishes the static fallback `site/` at https://oojae.github.io/break-glass/, and its first run succeeded. The
  laptop's network refuses every github.io host (pages.github.com too), so the page was not opened from here.

## Bun on the laptop

- `/opt/homebrew/bin/bun`, version **1.4.5**. hg-dev and fresh Sprites have 1.4.4 at `/.sprite/bin/bun`.
- Laptop tools (`./break-glass`, the dev door) run on bun directly, so the `npx bun@1.4.4` fallback isn't needed. Pin CI to
  1.4.4 to match the Sprites.

## Capacity right now

- 2 of the 3 trial slots are used (`hg-dev`, `bg-door`), leaving **one slot for a glass**.
- There is no card yet; the user adds it this afternoon. Until then, the desk is hg-dev (`BG_DESK=hg-dev`) and at most one glass is live.

## Connector grants (approved; being applied)

| Connector | Policy | Status |
|---|---|---|
| anthropic, pinecone, apify, ollama | `{"sprite_labels":["bg-desk"]}`; hg-dev carries the label, and `bgx-desk` must be created with `--label bg-desk` | **applied 06:35 UTC** (4 × PATCH 200). From hg-dev: all four 200, all four listed. From bg-door: all four **403 `{"error":"sprite is missing required labels: bg-desk"}`**, and `/v1/gateway/list` is `[]` |
| typesafe (`mLm0kki4JyJweTpp8Cqk6g`) | `{"sprite_labels":["bg-desk"]}` | The user added it at about 16:00 UTC, with policy `{}`. **Applied 16:01 UTC** (`connectors --patch typesafe`, PATCH 200, read back). `GET /v1/models` through the gateway: hg-dev 200 in 0.63 s (lists `jev-latest`, `jev-preview`, …); bg-door **403 `{"error":"sprite is missing required labels: bg-desk"}`** |
| box (`py22tdK3iItFaSJiZ3cPlw`) | `{"name_prefix":"bgx-glass-"}`: only glass Sprites (one connection for `-r-` and `-d-`) | OAuth connection added at 16:50 UTC, for the Demo Family's Box accounts (made-up people; the user chose the Demo Family), with policy `{}`. **Applied 16:51 UTC** (`connectors --patch box`, PATCH 200, read back). `GET /2.0/users/me` through the gateway: bg-door, bgx-desk and hg-dev all **403 `{"error":"sprite name must start with 'bgx-glass-'"}`** |
| pushover (`kR9oWlX9ihTwizjPrxFqxw`) | `{"name_prefix":"bg-door"}`: only the door | **Created 16:13 UTC** with this policy, through `POST /v1/oauth/connections/api_key` from the laptop: an application "Break Glass" on the user's Pushover account, at the user's request. `GET /1/apps/limits.json` through the gateway: bg-door 200 (limit 10,000, remaining 10,000); hg-dev **403 `{"error":"sprite name must start with 'bg-door'"}`**. The connector forwards only `POST /1/messages.json`, `POST /1/users/validate.json`, `GET /1/apps/limits.json` and `GET /1/receipts/:receipt.json`: **no receipt cancellation** |

- Pushover on the user's phones (16:31 UTC): one Pushover account, signed in on an iPhone (device `ben-iphone`) and an
  Android phone (device `ada-android`). `POST /1/users/validate.json` through the gateway from bg-door: status 1, devices
  `[ada-android, ben-iphone]`. One priority-0 message per device with Pushover's `device` parameter: both status 1, and
  **the user confirmed each phone showed only its own message**. So one account can page two people on two phones.
- An API-key connector created with an empty or missing policy **denies every Sprite** until a policy is set
  (`ApiKeyConnectionRequest.access_policy` in OpenAPI 0.1.70). TypeSafe's `{}` from 16:00 to 16:01 was deny-all.

- `sprite_labels` means the caller must carry **all** listed labels (AccessPolicy in OpenAPI 0.1.70).
- Labels are set with `sprite create --label` or `sprite config update --label <l> -s <name>`; `--clear-labels` replaces them.
- **Labeling a live Sprite restarts nothing.** Measured on bg-door: a background `sleep` survived, `/proc/uptime` kept
  counting, and a `/dev/shm` marker survived `sprite config update --label bg-door`. bg-door now carries `bg-door`, and
  hg-dev carries `bg-desk`.
- So a glass (no label) is refused by every cloud connector at the gateway, not just by our code (I-7 at runtime). A
  glass created by the door's token has no labels unless the door asks for them, and it never does.
