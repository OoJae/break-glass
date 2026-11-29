# Architect: facts measured for the v2.1 contract sync (2026-11-29, 09:25–09:30 UTC)

Measured by the architect from the laptop. Every call was read-only: no Sprite was created, no policy or service was
changed, and no token was read. Nothing here is synthetic.

## The service status route (for `Fleet.serviceStatus`, D41)

`sprite api` from the laptop, against hg-dev's existing `bg-desk` service:

| Call | Answer |
|---|---|
| `GET /v1/sprites/hg-dev/services` | 200, a JSON array, one object per service: `{name, cmd, args, env, dir, needs, state}` |
| `GET /v1/sprites/hg-dev/services/bg-desk` | 200, the same object for one service. `needs` came back `null` here and `[]` in the list |
| `GET /v1/sprites/hg-dev/services/no-such-svc` | 404, the plain text `service not found: no-such-svc` |

- `state` was `{name, status:"running", pid:2693, started_at:"2026-11-29T08:00:48.693355575Z", next_restart_at:"0001-01-01T00:00:00Z"}`.
- `started_at` has nanoseconds, so it does not match the contracts' `isoUtc` pattern (at most 3 fraction digits).
  `ServiceStatus.started_at` keeps the API's string.
- `next_restart_at` is Go's zero time when no restart is pending.
- `cmd` and `args` came back exactly as W5 PUT them (`setpriv --no-new-privs …`), so `isHardened()` can be checked on
  the definition the Sprite holds.
- Only `"running"` was observed. Other status words are unmeasured.

## The gateway list (for `FIXED_COMMANDS.gateway_list`, D33)

Run with `sprite exec --no-stdin -s <sprite> -- /.sprite/bin/bun -e <script>`:

| Sprite | Top-level keys | `available` | `connections` |
|---|---|---|---|
| hg-dev (label `bg-desk`) | `available`, `connections` | 57 entries, each with `provider` | a list of 4 |
| bg-door (label `bg-door`, no grants yet) | `available`, `connections` | 57 entries | an empty list |

- v2's command (`curl … | grep -o '"provider":"[a-z_-]*"' | sort -u`) printed **56 lines** on hg-dev, because it read
  the catalogue too.
- The v2.1 command (the exact script in `FIXED_COMMANDS.gateway_list`) printed:
  - hg-dev: `"provider":"anthropic"`, `"provider":"apify"`, `"provider":"ollama"`, `"provider":"pinecone"`, exit 0;
  - bg-door: nothing, exit 0.
- So a glass today should print nothing, and print `"provider":"box"` once the Box connector is added with
  `name_prefix bgx-glass-`. That has not been run on a glass yet (no slot was taken for this sync).
- `bun -e` accepts top-level `await` in Bun 1.4.5 (laptop) and 1.4.4 (hg-dev, bg-door).
- The script's error paths (a non-200, a body that is not JSON, `connections` that is not a list) were checked offline
  with `fetch` replaced; that test is in `test/contracts.test.ts`.

## How to reproduce

```
sprite api /v1/sprites/hg-dev/services/bg-desk
bun -e 'import { FIXED_COMMANDS as F } from "./src/shared/contracts.ts"; console.log(F.gateway_list.argv[2])' > /tmp/gw.js
sprite exec --no-stdin -s hg-dev -- /.sprite/bin/bun -e "$(cat /tmp/gw.js)"
```
