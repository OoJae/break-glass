# Break Glass: build spec v2.1 (2026-11-29, v2 at about 07:30 UTC; v2.1 contract sync at about 09:45 UTC, architect)

v2 folds in the engineer's and judges' critiques, the three spikes (fleet, models, city) and the prod setup the user
approved at 06:15 UTC. **§9 "Decisions from spikes" lists every design change and the measurement behind it.**

v2.1 is the sync between the builders' pass 1 and pass 2. It is additive: every new field is optional, so v2 payloads
still validate. The changes are D32–D43 in §9; the requests not taken are listed under them.

Read with:
- `docs/strategy/CHAMPION.md`: the why (private, not in git).
- Measured facts, newest first; a newer file wins where they disagree:
  1. `docs/facts/prod-setup.md` (06:20–06:35 UTC): bg-door, the restricted token, grants by label, Bun on the laptop.
  2. `docs/facts/spike-fleet.md`, `docs/facts/model-bench.md`, `docs/facts/spike-city.md`.
  3. `docs/facts/{llm,world,jev-pinecone}.md`, then `docs/VERIFIED_FACTS.md`.

  Stale lines in VERIFIED_FACTS: hg-dev memory is **8 GiB** (not 15.6); connector policies are **not** `allow_all`
  (§2.7); the glass model is **qwen3:4b-instruct**; minting the token is **done**.
- `src/shared/contracts.ts` (v2, **frozen**; about 4,300 lines, so search it by section number) and `src/shared/airlock-io.ts`.
- `test/contracts.test.ts` and `test/airlock-io.test.ts`: the contracts in executable form.

Terms:
- **airlock grade**: an enum, a const, a bounded int or an approved pattern, so it cannot carry free text.
- **display grade**: bounded web or config text, shown only on a UI. Make any string display grade with `displayText()`.
- **free**: family-typed text (the Ask-the-binder question), sent door → glass only and kept in RAM.
- **Modes** (`MODE_RULES`): `real` (an emergency, family binder), `drill` (a family drill, family binder), `demo` (public, Demo Family).
- **Setups** (§2.3): **A** = bg-door + bgx-desk + glass (needs the card). **B** = laptop door + hg-dev desk + glass.

---

## 0. Rules for builders

1. **Ownership.** Edit only your files (§5).
   - Shared and frozen: `src/shared/**`, `src/core/{gateway,ledger,sprite,util,schema}.ts`, `tsconfig.json`, `tsconfig/*.json`, `test/contracts.test.ts`, `test/airlock-io.test.ts` and this file.
   - A field that crosses a boundary and is missing: keep it in your module, list it in your report; only the architect edits contracts.
2. **Imports.** Never import another workstream's module except the factories under "Exports" in §5. Everything else goes through the ports in contracts §11 (`Fleet`, `SpriteFs`, `BoxPort`, `Pager`, `JevPort`), injected from outside. Every airlock file goes through `src/shared/airlock-io.ts`; a static test fails if `src/door|glass|desk` builds envelope names itself.
   - A factory's own types come with it: W1 may import `DoorPager`, `PagerDeps` and `PagerEvent` from `src/door/pager/index.ts` with `createPager` (§4.2).
3. **Tests** run offline by default (fixtures, fakes, `memFs()`, temp dirs). Run them on hg-dev, each workstream in `~/dev-wN`, against your own tsconfig, so a half-written file elsewhere cannot fail you:
   ```
   COPYFILE_DISABLE=1 tar --no-xattrs -czf - --exclude node_modules --exclude .git . | sprite exec --stdin -s hg-dev -- bash -c 'rm -rf ~/dev-wN && mkdir -p ~/dev-wN && tar xzf - -C ~/dev-wN'
   sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-wN && bun install && bun test <your prefixes> test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/wN.json'
   ```
   The laptop has Bun 1.4.5 (`/opt/homebrew/bin/bun`), so quick local runs work too. hg-dev has 8 GiB and other agents on it: run **one Ollama-heavy job at a time** (`mkdir /tmp/bg-ollama.lock` on hg-dev; remove it after), and never restart its `ollama` service.
4. **Facts.** Write what you measure to `docs/facts/<wN>-<topic>.md`, your own file.
5. **Sprites** (§2.4):
   - Until the card is added there is ONE glass slot for the whole org (hg-dev + bg-door hold two of three).
   - From the laptop, take `mkdir /tmp/bg-slots/A` and check that `sprite list` shows at most 2 Sprites before you create one.
   - Test glasses are `bgx-glass-d-9W<nnnn>` (W = your workstream number, 1–7). Delete each with `sprite destroy --force -s <name>` and confirm it is gone.
   - Never delete hg-dev or bg-door.
   - On hg-dev, never touch checkpoints, policies or the `ollama` service.
   - On bg-door, never POST the privileges policy (it is set; a change restarts or kills services). Its network policy changes only through W5's `shelf build`, with read-back.
   - Never POST the privileges policy on a glass either (I-25, D32). The guard refuses it once `setPolicy` passes `ctx.policy`.
6. **Credentials.**
   - Never mint a token, PATCH or create a connector, or read the org token.
   - Never print, copy or log `/home/sprite/bg-door/secrets/token`.
   - The code guards are `fleetOpAllowed()`, `execAllowed()` and `adminCallAllowed()`.
7. **Commits.** Commit only your files, with plain messages and no trailers. If `.git/index.lock` exists, wait and retry. `origin` is a private GitHub repo; push only your own commits.
8. **Spend caps today:**
   - Apify ≤ $1 in total: each run's `maxTotalChargeUsd` ≤ $0.10 unless the Actor's minimum is higher (then skip that Actor). W3's geo-scoped prep run is included.
   - Anthropic ≤ $5.
   - Pinecone rerank ≤ 50 units.
   - The restricted token allows 1000 lifetime creations (1 used): soak ≤ 60 births.

## 1. The system on one page

```
 fridge QR / judge ─HTTPS─► DOOR  bg-door (Setup A) | the laptop (Setup B)    no model · no PHI · bun:sqlite ops.db + ledger.db
                              │ pager (W6): Pushover via the gateway (bg-door only) | on-page phones (SSE)
                              │ Sprites REST: restricted bgx- token (A) | `sprite api` (B); fleetOpAllowed() + FIXED_COMMANDS only
                 ┌────────────┴───────────────────────────┐
                 ▼                                        ▼
  GLASS bgx-glass-{r,d}-<id>                      DESK bgx-desk (A) | hg-dev (B)
  Box (when added) is its only grant:             label bg-desk → Anthropic, Pinecone, Apify, Ollama, TypeSafe
   cloud connectors need the bg-desk label        egress api.sprites.dev + api.apify.com (A); unrestricted on hg-dev (B)
  egress api.sprites.dev only, read back          receives airlock-grade records only; never touches Box
  /dev/shm/bg: binder, in/, out/, fake Box        local Ollama = schema-only web reader
  local Ollama on 127.0.0.1 (shelf)
       /dev/shm/bg/{in,out} ◄── courier in the door (airlock-io: list → read → parseEnvelope → write) ──► bg-desk/{in,out}
```

| Process | Entry | Runs on | Service |
|---|---|---|---|
| door | `src/door/main.ts` → `dist/door.js` | bg-door (A), laptop (B) | `door` (http_port 8080) |
| glass | `src/glass/main.ts` → `dist/glass.js` | each glass | `glass` |
| desk | `src/desk/main.ts` → `dist/desk.js` | bgx-desk (A), hg-dev (B) | `bg-desk` |
| UI | `src/ui/public/**`, served by the door's `startServer` | door | – |
| CLI | `./break-glass` → `src/cli/main.ts` | laptop | – |
| beat checker | `scripts/beats.ts` | laptop | – |

## 2. Topology, setups and capacity

### 2.1 Names and ids (`glassName()`, `parseGlassName()`, `nextIncidentId()`)

| Name | What | Created by | Deleted by |
|---|---|---|---|
| `bg-door` | the door (Setup A); `https://bg-door-b642d.sprites.app`, still `auth: sprite` until deploy | exists (06:23 UTC) | the user only |
| `bgx-desk` | the desk (Setup A), created with `--label bg-desk` | W5 `init --prod`, after the card | the user only |
| `hg-dev` | dev host; the Setup B desk (carries label `bg-desk`) | exists | **never** |
| `bgx-glass-r-<id>[-n]` | the glass of a `real` or `drill` incident (family binder) | door birth | door at Resolve; reaper after max age |
| `bgx-glass-d-<id>[-n]` | the glass of a `demo` (Demo Family) | door birth | door at Resolve; reaper after max age |
| `bgx-glass-d-9W<nnnn>` | a builder's test glass (W1–W7) | builder | builder, in `finally` |

- **Incident ids** never repeat, even when ops.db is new or restored. `nextIncidentId(last, now, kind)` takes `max(last + 1, a time floor)`:

  | Door | Floor | Range |
  |---|---|---|
  | prod (bg-door) | `1001 + minutes since 2026-11-29T00:00Z` | 1001–799999 |
  | dev (laptop) | `800000 + (minutes mod 99000)` | 800000–898999 |

  Test ids (`9[1-7]nnnn`) never collide with either.
- `-n` is the birth retry, 2–9. Box folders use the bare `<id>`. Names are lowercase; uppercase gets 400 (MEASURED).

### 2.2 Modes (`MODE_RULES`; `incidentIssues()` checks incident.json against them)

| | real | drill | demo |
|---|---|---|---|
| Started by | `POST /api/scan` (fridge card) | `POST /api/scan {drill:true}` | `POST /api/demo` (demo PIN on the page) |
| Glass prefix · binder | `-r-` · Family Binder | `-r-` · Family Binder | `-d-` · Demo Family |
| Page prefix · emergency priority | none · Pushover 2 (`retry 60, expire 1800`) | `DRILL · ` · 0, re-rung by the door | `DRILL · ` · 0, re-rung by the door |
| Max age (default / cap) | 8 h / 8 h | 60 min / 2 h | 10 min / 60 min (`BG_DEMO_MAX_AGE_S`; use 1800 while filming) |
| Shelf allowed | off, push | off, push | off, registry-phase, push |
| Desk namespace (verdicts, lessons) | `fam-<id>` | `fam-<id>` | `demo` (judges' taps never graduate the family's steps) |
| UI audience | `incident:<id>` (token only) | `incident:<id>` (token only) | `public` |
| Fake edits · `Drills/<id>/review.md` | no · no | no · yes | yes (fake Box only) · yes |

### 2.3 Setups

| | **Setup A (target)** | **Setup B (now, and the fallback)** |
|---|---|---|
| Door | bg-door, service `door`, `tokenTransport` (door-side calls 0.14–0.31 s, MEASURED) | laptop, `BG_MODE=dev bun run src/door/main.ts serve`, `cliTransport` (0.56–0.89 s per call) |
| Desk | bgx-desk (`--label bg-desk`, `DESK_EGRESS`) | hg-dev, `/home/sprite/bg-desk`, service `bg-desk` |
| Glass | one at a time (two with the card) | one at a time |
| Pager | Pushover (granted to `name_prefix bg-door`) + on-page phones | on-page phones only (the laptop is not a Sprite, so it cannot reach the gateway) |
| Door's own Box probe | 403 from the gateway | the row reads "laptop: not a Sprite" (status 0) |
| Public URL | `bg-door-b642d.sprites.app/drill` | none; for the kitchen shot the QR points at `http://<laptop LAN ip>:8080` (a Pages page cannot POST to plain http) |
| Needs | the card (a 4th Sprite) | nothing more |

**Why A needs bgx-desk (MEASURED, 06:26 UTC):** the restricted token gets `403 "sprite name must start with 'bgx-'"` on
hg-dev, so a door on bg-door can never read or write hg-dev's desk directories. `backendsFromEnv()` therefore throws on
`BG_TRANSPORT=token` with `BG_DESK=hg-dev`.

**Setup A-minus** (bg-door, no desk) is available now. It shows the Fly, Box and Pushover beats, but no Jev, Pinecone or Apify.

**No-card contingency (W5 `relay`, P1, build only if there is no card by 16:00 UTC):**
- The bg-door door uses a desk mailbox on its own disk (`BG_DESK=local:/home/sprite/bg-door/desk`).
- `./break-glass relay` on the laptop mirrors that mailbox to and from hg-dev's desk tree through `sprite api`, re-validating every file with `parseEnvelope`.
- Each record costs 2–3 s of extra lag, and the laptop must stay on during filming.

### 2.4 Capacity and slots

- **Now:** hg-dev + bg-door + **one glass**.
  - `BG_MAX_GLASSES=1`. Demos run one at a time; others get 429 `queue_full` with a queue position.
  - A real or drill scan preempts this door's demo glass, and a real scan also preempts this door's drill glass (D37: a drill is practice, and with one slot a real emergency during a drill would otherwise get no glass). A door never preempts another door's glass. DELETE frees the slot at once (MEASURED 3/3), and delete → create takes about 0.6 s door-side.
- Every door checks `fleet.list("bgx-glass-")` before a create. A glass that is not its own counts as busy, so laptop builders and bg-door coordinate through the API, not through `/tmp`.
- **With a card:** add bgx-desk and keep hg-dev. Allow 2 glasses (`BG_MAX_GLASSES=2`), so a demo can run beside a real scan.
- **Reaper:**
  - It deletes the glasses of its own incidents past `limits.max_age_s`.
  - It deletes strays only when older than 30 minutes, with a `reap` ledger row and a banner. A stray is any `bgx-glass-*` name that is not a valid glass, or a valid name **in this door's own id range** with no incident in its ops.db: `incidentIdKind(id)` is `dev` for a laptop door and `prod` for bg-door (D37). bg-door and a laptop door both list every glass, so without the range rule each would reap the other's 8-hour real glass after 30 minutes. A valid name whose age it cannot tell is never deleted.
  - It never touches `TEST_INCIDENT_RE` ids (`incidentIdKind` → `test`).
  - It runs at every wake, and every 60 s while any glass exists.

### 2.5 Backends and environment (`backendsFromEnv()`, `ENV`, `DEV_PRESET`, `PROD_PRESET`)

| Variable | Values | Setup B default | Setup A default | Read by |
|---|---|---|---|---|
| `BG_MODE` | dev, prod | dev | prod | all |
| `BG_TRANSPORT` | cli, token | cli | token | door, CLI |
| `BG_PAGER` | webphones, pushover | webphones | pushover | door |
| `BG_BOX` | fake, gateway | fake | gateway | door (written into incident.json) |
| `BG_JEV` | fixtures, live | fixtures | live | desk |
| `BG_SHELF` | off, registry-phase, push | off | push | door (per mode, `MODE_RULES.shelves`) |
| `BG_DESK` | hg-dev, bgx-desk, `local:<dir>` | hg-dev | bgx-desk | door |
| `BG_LINK` | off, live | off | off | desk (TM template), door (re-check) |
| `BG_DOOR_HOME` | dir | `~/.bg/door` | `/home/sprite/bg-door` | door |
| `BG_DOOR_URL` | URL | `http://<LAN ip>:8080` | `https://bg-door-b642d.sprites.app` | door (links), W5 probes |
| `BG_TOKEN_FILE` | path | – | `/home/sprite/bg-door/secrets/token` | token transport |
| `BG_FAMILY` | path, optional | unset or a test family | `$BG_DOOR_HOME/secrets/family.json` | door. Unset: `/api/scan` returns 503 `not_available` |
| `BG_DEMO_FAMILY` | path | `demo/family.demo.json` | `$BG_DOOR_HOME/secrets/family.demo.json` | door |
| `BG_DEMO_MAX_AGE_S` | 120–3600 | 600 | 600 (1800 while filming) | door |
| `BG_MAX_GLASSES` | int | 1 | 1 (2 with the card) | door |
| `BG_BOX_CONNECTIONS` | `binder=<id>,demo=<id>` | – | set by `init` once Box exists | door (incident.json, probes) |
| `BG_APPROVED_ADMIN` | `1` | never | set by the user only | CLI (`adminCallAllowed`) |
| `BG_GLASS_ROOT`, `BG_DESK_ROOT` | dir | `PATHS.*` | same | glass, desk (tests use temp dirs) |
| `AGENT_HOME` | dir | door `$BG_DOOR_HOME/agent`, glass `/dev/shm/bg/agent`, desk `/home/sprite/bg-desk/agent` | same | ledger |

### 2.6 Paths and policies (`PATHS`, `FS_ROOTS`, `GLASS_EGRESS`, `DESK_EGRESS`, `PRIVILEGES`)

| Sprite | Network policy | Privileges (exec sessions) + services | fs ops allowed under |
|---|---|---|---|
| bg-door | `DOOR_EGRESS` (set, read back 06:23) | `{noNewPrivileges:true}` (set; **never again**) + `hardenedService` | `/home/sprite/bg-door` (CLI only) |
| bgx-desk | `DESK_EGRESS` | once, first (at `init --prod`), then wait ≥ 60 s before any desk write or service PUT; + `hardenedService` | `/home/sprite/bg-desk` |
| bgx-glass-* | `GLASS_EGRESS`, read back before the first write | **never** (I-25, D32); `hardenedService`, and exec only `FIXED_COMMANDS` | `/home/sprite/bg`, `/dev/shm/bg` |
| hg-dev | never changed | never changed; its `bg-desk` service is still hardened | `/home/sprite/bg-desk` |

Glass layout: code and weights are on disk (`/home/sprite/bg/{app,shelf,ollama}`). **Everything that can hold family
text is in RAM** (`/dev/shm/bg/{in,out,binder,agent,fakebox,seed}`). That covers incident.json, the question, the fake
Box and its seed.

MEASURED, and what follows from it:
- **The privileges policy constrains exec sessions only.**
  - Services run with `NoNewPrivs 0` and can `sudo` to root, so every service is defined with `hardenedService()` (setpriv: `NoNewPrivs 1`, `CapEff 0`).
  - A change on a live Sprite restarted the environment (wiping `/dev/shm`) or killed services.
  - **Even the first POST restarts a fresh Sprite** (`docs/facts/w1-token-ops.md` §4): the cgroup reset 0.66 s after it and `/dev/shm` was wiped 0.7–5 s after it. For tens of seconds afterwards, `fs/write` and a newly started service did not see the same `/dev/shm`; the round trip worked again at about 40 s. With no policy, `fs/write` and a hardened service share `/dev/shm` both ways.
  - So glasses never get it (incident.json would not reach the glass service), bg-door keeps the one it got at 06:23, and bgx-desk gets it first, then waits ≥ 60 s.
- **The memory policy is accepted but not enforced.** Births skip it, nothing sets it, and nothing claims a memory cap.
- **The network policy applies live** with no restart and holds against root.
- **fs API and /dev/shm.**
  - `fs/write` through the API lands in the container's `/dev/shm`, as `sprite:sprite` (dirs 0755, files at the requested mode), and `fs/delete` removes it.
  - `/dev/shm` is a 64 MiB tmpfs, so the binder budget is 32 MiB.
- **A cold Sprite is suspended with RAM intact.** The glass holds its Tasks lock for the whole incident and expires itself at max age (I-31).
- **A fresh Sprite** reports 16 GB MemTotal and has Bun 1.4.4 at `/.sprite/bin/bun` (`cmd:"bun"` resolves to it). Ollama is not preinstalled.

### 2.7 Connectors and grants (as applied; `docs/facts/prod-setup.md`)

| Connector | Access policy | State | Who can call it |
|---|---|---|---|
| anthropic, pinecone, apify, ollama | `{"sprite_labels":["bg-desk"]}` | applied 06:35 | hg-dev and bgx-desk only. bg-door and every glass: 403 `sprite is missing required labels: bg-desk`, and absent from their `/v1/gateway/list` |
| typesafe (Jev) | `{"sprite_labels":["bg-desk"]}` | when the user adds it | the desk |
| box | `{"name_prefix":"bgx-glass-"}` | when the user adds it | glasses only (both `-r-` and `-d-`). Today the probe reads 404 `no box connection configured for this organization` |
| pushover | `{"name_prefix":"bg-door"}` | when the user adds it | bg-door only |
| link | – | optional | the desk (`BG_LINK=live`) |

Consequences:
- **I-7 now holds at the gateway in both setups:** a glass carries no label, so every cloud connector refuses it.
- **I-1 (403 → 200 → 403)** becomes live the moment Box is added. It needs no PATCH by an agent.
- **One Box connection** with `bgx-glass-` serves demo glasses too. So, until there are two connections (§11 Q2), the Box agent account must be invited to **Demo Family only** whenever the public demo is open. A demo glass in registry-phase is allowed only with the fake Box or a separate demo connection.
- **Labels change with no restart** (MEASURED on bg-door). bgx-desk must be created with `--label bg-desk`, or labeled with `sprite config update --label bg-desk -s bgx-desk` before its first desk call.

### 2.8 Timeline (UTC, Sun 29 Nov → Mon 30 Nov) and cutoffs

| When | What |
|---|---|
| 07:30 | Contracts v2 (this commit). Builders start. |
| 07:30–09:00 | W1 M0 `fleet.ts`; W6 M0 fake Box + binder + seed; W5 bundle; W1 M0.5 token-ops and push-throughput measurement from bg-door (§4.5) |
| 09:00–13:00 | Offline M1 for everyone; first Setup B integration (W7 beat checker against the laptop door) |
| user returns (afternoon) | §11: card, Box, Pushover, TypeSafe, binder consent. Setup A integration starts as each arrives |
| **16:00** | **Cutoff.** A connector not added by then ships mocked and labeled. No card → film Setup B, or build the relay |
| **18:00** | **Feature freeze.** Only fixes that W7's beat checker demands |
| 18:00–21:00 | Rehearsal drill, then the filmed drill(s) |
| 21:00–00:30 | Video edit, 30 s vertical cut, README claims table, metrics report, submission text |
| **≤ 02:00 Mon** | **Submit**, about 6 h before the 07:59 UTC deadline. The user posts on social and submits the form |

---

## 3. Data contracts (all in `src/shared/contracts.ts`)

### 3.1 incident.json (`IncidentFile`, `V.incident`, `incidentIssues()`)

- **When.** The door writes `PATHS.glass.incident` (`/dev/shm/bg/in/incident.json`) after the egress read-back and before the service starts.
- **Validation.** The door and the glass both run `V.incident.check` and `incidentIssues()`. On any issue the glass writes status `{phase:"failed", error:"incident_invalid"}` and does nothing else.
- **Fields:**
  - `box`: `{backend, root, connection_id}`. The root comes from `MODE_RULES[mode].root`. `connection_id` is required with the gateway Box: the glass calls `https://api.sprites.dev/v1/gateway/box/<id>/…` directly, never `discover()`.
  - `roster`: entries carry `rank` (null = notify only) and `box_user_id`, so the glass can say who edited plan.md.
  - `allow_auto`: the family's list. The glass writes `needs.allow_auto` = this ∩ plan.md's structured "Agent may do alone", or this alone if plan.md has no such section. A model never sets it.
  - `shelf.embed_model`: null (retrieval is not used, which saves 274 MB).
  - `limits.max_age_s`: `maxAgeS(mode, BG_DEMO_MAX_AGE_S)`.
  - `fake_edits`: only for a demo on the fake Box.
  - `bundle_sha256`: the glass checks it against its own bundle.

### 3.2 The airlock: /in and /out (`src/shared/airlock-io.ts`)

**Files**
- Names are `<dir>/<epoch:12>-<seq:6>-<kind>.json` (`envelopeFileName()`). The envelope's `epoch` and `seq` must agree with its name.
- **Writer** (`createOutbox`):
  - It validates the envelope, allocates the next seq, writes `<name>.tmp`, renames it, and only then starts the next file.
  - So a listing is always a gapless prefix, even with concurrent callers (tested with jittery latency).
  - A writer restarted with the same epoch continues after its highest seq.
- **Epoch** (`newEpoch()`): time-ordered. After a restart, a redeploy or a golden restore the new files sort after the old ones, so a reader's cursor `(epoch, seq)` never strands them. This fixes v1's "out/ numbering restarts low" bug.
- **Reader** (`createInbox`):
  - It takes names after its cursor in `(epoch, seq)` order and stops at a missing seq inside an epoch.
  - It skips a gap only after `gapTimeoutMs` (10 s), and reports it.
  - It returns each file's bytes, sha256 and `parseEnvelope()` result. Readers never delete; the door persists `cursor()` in ops.db.
- **Filesystems:**
  - `nodeFs()` is the local disk: the glass's own `/dev/shm/bg`, the desk's own tree, tests. W1's `localFs()` re-exports it.
  - `fleetFs()` (W1) is a directory on another Sprite.
  - `memFs()` is for tests.
- **Pruning:** a writer prunes its own outbox of files older than 24 h (`pruneOutbox`).
- **One door per desk:** the door holds `PATHS.desk.lease` (`{door, epoch, until}`, renewed every 30 s, 90 s validity). A second door that finds a live lease refuses to start its courier, with a banner.

**Envelope:** `{v:1, epoch, seq, kind, incident_id, from, at, body}`.
- Size limit: 16 KiB, except 64 KiB for decisions and shelf_ready, and 256 KiB for decks.
- `incident_id` is null only for incident-less desk traffic: logistics queries, labels, dial_state, decks, desk_status, lessons.
- **A glass with no incident id writes nothing.** Every glass_out kind needs `incident_id`, so a glass whose incident.json is missing or not JSON stays silent, and the door's 60 s birth deadline (§6) fails the incident. There is no `waiting_incident` phase (D35). An incident.json that parses but fails its checks still gets `failed/incident_invalid`.

**Namespaces on incident-less desk records (D39).** The desk keeps stats, lessons and labels per namespace (`demo`, `fam-<id>`).
- `dial_state.namespace`: the desk always sets it. A `desk_in.dial_state` replay without it is logged and not applied.
- `logistics_query` has no namespace field on purpose. With an incident it is the session's; with `incident_id` null it comes from the public drill page and is always `demo`.
- `lessons_stored` carries the `incident_id` of the `ops_lessons` it answers.
- **Decks:** `DeckBody.namespace` (absent: `demo`) and `DeckBody.p_source` (`jev` | `synthetic`; absent: `synthetic`), read with `deckScope()`.
  - Decks reach the desk two ways: the desk builds them (the Jev tabletop batch, `p_source: jev`), or W5 `deploy desk` copies W6's demo decks to `PATHS.desk.decks/<deck_id>.json` (`V.deck`).
  - The desk registers every deck at start and publishes it as `desk_out.deck`, so the door can serve it blind.
  - Labels count only for items of a registered deck, in the deck's namespace. **Graduation counts only `p_source: jev` decks**; synthetic-p labels still exercise the label flow.

**Single entry point:** `parseEnvelope(direction, bytes, fileName)` checks the size, UTF-8 JSON, name/content agreement and `validateEnvelope()` (shape only). The courier then checks:
- `domainIssues(BODY_SCHEMAS[d][k], body, {role, place})`: every role and place is the family's;
- that `incident_id` equals the incident of the Sprite it came from;
- **decisions, one by one, with `splitDecisions(body, {allowAuto, link, domains})`**: good decisions are forwarded, and each bad one is dropped and logged on its own. v1 quarantined the whole envelope, so one foreseeable value (a TM recipient `"self"`, an unexpected Jev model id) would have cost every page.

| Direction | Kind | Body | Grade | The courier routes it to |
|---|---|---|---|---|
| glass_out | status | `GlassStatus` | airlock | UI `glass_status`; phase `er_sheet`: ledger `birth/er_sheet`, `er_sheet_ready` page with `{sheet_url}` = `https://app.box.com/file/<box.er_sheet_file_id>`, access probe "during"; phase `expired`: resolve flow |
| glass_out | needs | `NeedsBody` | airlock | `desk_in.needs` (same body, new seq) |
| glass_out | roster | `RosterBody` | airlock | §3.6 roster rules, then `desk_in.roster` |
| glass_out | answer_ready | `AnswerReady` | airlock | UI `answer` (version, box_file_id), timeline `question_answered` |
| glass_out | postmortem_ready | `PostmortemReady` | airlock | the resolve flow; UI `postmortem` and `IncidentView.postmortem`; ledger `incident/resolved` (`box_writes_outside_window`) |
| glass_in | event | `TimelineEvent` | airlock | one Box file per event (§3.4) |
| glass_in | question | `QuestionBody` | **free** | the local model. In `/dev/shm`. The door keeps it in RAM and never logs it |
| glass_in | resolve | `ResolveBody` | airlock | postmortem |
| glass_in | shelf_ready | `ShelfReady` | config | verify and start the shelf |
| glass_in | fake_edit | `FakeEditBody` | airlock | `FakeBoxPort.applyEdit()` (demo + fake Box) |
| desk_in | session | `SessionBody` | airlock | the desk; the first file of every incident |
| desk_in | needs, roster | as glass_out | airlock | the dial |
| desk_in | verdict | `VerdictBody` | airlock | dial stats and lessons |
| desk_in | ops_lessons | `OpsLessonsBody` | airlock | lessons, then Pinecone |
| desk_in | logistics_query | `LogisticsQuery` | airlock | city memory, then the sommelier |
| desk_in | labels | `LabelsBody` | airlock | calibration and graduation |
| desk_in | dial_state | `DialStateBody` | airlock | the desk, replayed after a restore |
| desk_out | decisions | `DecisionsBody` | airlock | `splitDecisions` → pager; UI `decision`; timeline |
| desk_out | logistics_answer | `LogisticsAnswer` | **display** | UI `logistics` and `GET /api/info/:token` only. Never paged, never sent to the glass |
| desk_out | lessons_stored | `LessonsStored` | airlock | UI `lessons` and `IncidentView.lessons`, timeline `lessons_kept` |
| desk_out | desk_status | `DeskStatus` | airlock | UI bill |
| desk_out | deck | `DeckBody` | airlock | ops.db; served blind by `GET /api/decks/:id` (no p, no `p_source`) |
| desk_out | dial_state | `DialStateBody` | airlock | ops.db, so it can be replayed after a restore |

**The courier** (`src/door/courier.ts`, W1):
```
glass: every 500 ms while its incident is live
desk:  every 500 ms while any incident is live, and for 60 s after any desk_in write; otherwise not at all (bgx-desk can sleep)
  { items, gaps } = inbox.poll()
  for each item: ledger "airlock" {bytes, fieldPaths(body), sha256, verdict, issues: sanitizeIssues(...)}
    reject → quarantine (cursor advances, nothing forwarded, banner "airlock rejected <kind>")
    pass   → caps check → route per the table (desk_in writes go through the door's desk outbox)
  gaps → ledger airlock rows with verdict "reject", banner
  persist inbox.cursor() in ops.db
```

**Covert channel, named.**
- Its contents: glass_out carries only enums, bounded ints, timestamps and Box file ids (≤ 20 digits). That is roughly 260 bits per status.
- **The courier enforces** `GLASS_OUT_CAPS` per kind per incident (status 60, needs 8, roster 16, answer_ready 10, postmortem_ready 2: 96 in all) and at most one status per `STATUS_MIN_INTERVAL_MS` (2 s). A file over the cap is quarantined.
- Because the caps are per kind, a status flood cannot starve `postmortem_ready`.

### 3.3 Decisions and the autonomy dial (`DecisionRecord`, `DIAL`, `decisionIssues()`, `splitDecisions()`)

**Fields:** `{decision_id, step, tier, p, decision, reason, template_id, slots, to, on_yes, stats{n,k,lb95,tau,drill_n,drill_k}, judgment, query_id, lesson_ids}`.

**Decision ids** are `d-<incident>-NNN` (D36). The desk numbers 001–899. 900–999 (`DOOR_DECISION_SEQ_MIN`) belong to the door, for the yes/no pages it makes itself (`roster_confirm`). `decisionIssues()` refuses a desk decision in the door's range, so `splitDecisions` drops it alone and a verdict token's `d` always names one thing.

| Decision | `template_id` | `slots` | `to` | `on_yes` |
|---|---|---|---|---|
| auto (graduated) | `STEPS[step].action_template` | the action's | the action's recipients | null |
| auto (plan_fact: pharmacy_lookup, parking_info) | `logistics_ready` | `{need, place}` | the asker or `on_call[0]` | null; `query_id` set |
| ask | `ask_yes_no` | `{step}` | `[on_call[0]]` | `{action template, slots, to}` |
| TM ask | `link_request` (Link live) or `money_ask` (Link off) | `{role, amount_usd}` | `[DeskConfig.owner]` | null |
| skip | null | `{}` | `[]` | null |

**What Jev decides, and what code decides.** v1 asked Jev questions that plan.md already answers, which left p stuck at 0 or 1 and no unsure band.
- Code decides `pharmacy_lookup` and `parking_info` from plan facts (`noul: null`, reason `plan_fact`, AUTO only if the step is in the effective `allow_auto`).
- Code also decides `school_pickup` on weekends, and whenever plan.md says `none`: `not_needed`.
- **Jev keeps the genuinely uncertain calls:**
  - `notify_relative_tonight` (wake the aunt at 02:07?);
  - `overnight_stay_likely`;
  - `pet_care_needed`;
  - `school_pickup_needed` (weekdays);
  - `hotel_needed`;
  - the playbook (orders 2 + a third order), `none_fits`, `urgency` 0–4;
  - and, separately, the relevance of Actor output.

**Dial bands:**
- p < 0.3 → skip.
- 0.3 ≤ p ≤ 0.7 → ASK, unless the reason is `not_needed`.
- 0.7 < p < τ (0.85) → ASK.
- p ≥ τ → AUTO only if the step has graduated.
- A T2 step also needs ≥ 3 drill verdicts of yes (`stats.drill_k`). T3 and TM never run AUTO.
- The door re-runs `splitDecisions` with the family's `allow_auto` ∩ `needs.allow_auto` and the Link state.

**Graduation:**
- Among family-labeled judgments of the step with p ≥ τ: n ≥ 30 and a Wilson 95% lower bound ≥ 0.90.
- A label counts only for an item of a deck the desk registered, in that deck's namespace, and only if the deck's `p_source` is `jev` (§3.2, D39). W6's placeholder decks never graduate a step.
- 34/34 → 0.898 fails and 35/35 → 0.901 passes; one "no" in 40 fails (39/40 → 0.871); 68/70 → 0.902 passes.
- **Label budget (150):** one 70-item graduation deck for `notify_relative`, plus 80 calibration items across the other Jev questions, stratified by p.
- The decisions table shows computed numbers only, including an honest "not graduated: k/n, LB" row.

**Recipients:**
- ASK approver: `needs.on_call[0]`, the CURRENT #1 (it changes with a plan edit, §3.6).
- `notify_relative`: `needs.notify`, plus a lesson-added backup.
- T2 actions: the first role in `DeskConfig.roles` whose `can` covers the need, skipping `on_call[0]`.
- TM: `DeskConfig.owner`.

**Lessons that change behaviour (the Pinecone loop):**
- Before deciding, the desk retrieves lessons for tonight's roles and steps (namespace of the session) and applies their fix codes. Example: a kept `lesson:notify_relative:aunt:no_ack` with fix `add_backup` adds the aunt's backup to `to` at T+0.
- The decision cites the lesson in `lesson_ids`, and the table shows it.

**One Jev call per incident:**
- State: `jevStateOf(session, needs)`, the exact `JevState`; deck items carry the same object.
- Log key: `state_hash` = sha256(stableStringify(state)), `spec_hash` = sha256(stableStringify(questions)), and the response's `model` (any `jev-…` id; the live string is unmeasured).

### 3.4 Timeline events (`TimelineEvent`, `EVENT_REQUIRED`, `EVENT_TEXT`, `renderEventText()`, `timelineFileName()`)

Unchanged from v1. The door numbers events 1..999 per incident and writes `glass_in.event`. The glass writes
`Incidents/<id>/NNN-<type>.md`: front matter (`event`, `type`, `at`, then the present `EVENT_FIELDS`), and the body
`renderEventText(ev, ctx)`. `{mode_label}` is "Emergency", "Drill" or "Demo drill".

| Event | When the door emits it |
|---|---|
| incident_opened, page_sent | at the scan (before the birth; queued in glass `in/` after incident.json) |
| glass_born, egress_locked | after create, and after the read-back |
| er_sheet_written | glass status phase `er_sheet` (`latency_s` = since the PIN) |
| page_acked, page_escalated | pager receipts, acks and re-rings |
| plan_changed, roster_updated | roster `plan_edit` (or an accepted `model_proposal`) |
| decision_auto, ask_sent, ask_answered | desk decisions and verdicts |
| logistics_found, lessons_kept | desk answers |
| model_ready, question_asked, question_answered | glass status and answer_ready |
| resolve_requested, postmortem_written | the resolve flow |

### 3.5 Page templates (`PAGE_TEMPLATES`, `renderPage()`, `renderPageCopy()`)

| Template | Slots | Priority | Links |
|---|---|---|---|
| incident_open | rank, place, local_time | emergency | ack, incident |
| escalation | role, minutes | emergency | ack |
| er_sheet_ready | – | normal | sheet (`app.box.com/file/<id>`; fake Box: the incident view) |
| on_call_changed | rank, place | emergency | ack. Sent to the NEW #1 after a plan edit |
| roster_confirm | role, order | normal | yes/no. A model-compiled order needs the editor's yes |
| notify_relative | place, with_role | normal | – |
| ask_yes_no | step | normal | yes/no |
| auto_done | step | normal | – |
| pet_care, school_pickup | time | normal | yes/no |
| overnight_bag | place | normal | yes/no |
| logistics_ready | need, place | normal | info (`/i/:token` → that `query_id`) |
| reminder | step | normal | – |
| link_request | role, amount_usd | normal | – (Link live only) |
| money_ask | role, amount_usd | normal | – (Link off: "nothing was requested or paid") |
| resolved, glass_lingered | minutes | normal | – |
| lockout_alert | local_time | emergency | – (a system page: `p-sys-NNN`, no incident) |

Rules:
- **Sending.** `renderPage(id, slots, ctx)` requires `ctx.urls` and throws on any missing link it uses. Every page is ≤ 1024 characters (tested at worst case).
- **The UI copy.** `renderPageCopy()` replaces every link with `[link]`. `PageView.text` rejects `://`, so **no stream ever carries a signed link** (I-26).
  - On-page phones ack with the demo token: `POST /api/incidents/:id/ack`.
  - Joined phones ack with their phone token: `POST /phone/:token/ack`.
  - Only Pushover messages carry real links.
- **Priorities.**
  - Pushover priority 2 (`retry:60, expire:1800`, receipts polled every 10 s): only emergency templates in a **real** incident.
  - Everything else is priority 0. Pushover never repeats priority 0, so the door re-sends an unacked drill/demo page every 60 s, at most 5 times.
  - Cap: 60 pages per incident (`PUSHOVER`).
- Never retry a 4xx unchanged: Pushover blocks the gateway's shared IP after repeated failures.

### 3.6 The binder in Box (`classifyBinderPath()`, `agentMayWrite()`, `binderPathMounted()`, `parseRecordMd()`, `parsePlanMd()`)

| Path | Owner | Written by | Mounted |
|---|---|---|---|
| `README.md`, `plan.md`, `medical/<person>.md` | human | the family, in plain words | yes |
| `records/<person>.record.md`, `records/sources/<person>.source.md` | agent | the glass, only after a human approves a proposal | yes |
| `Proposals/P-NNNN-<person>.md` | agent (a human ticks the box) | the glass's local model (P2) | yes |
| `Incidents/<id>/**`, `Drills/<id>/review.md` | agent | the renderer, timeline writer, model, resolve flow | **no** |
| anything else | human | the family | no |

- **Mounting.** boxmount copies only `binderPathMounted()` files: text ≤ 1 MiB each, ≤ 32 MiB in all, into `/dev/shm/bg/binder`. It re-polls them every 5 s. Past incidents grow by about 37 files each and are never mounted.
- **The write guard.** The glass writes Box only through a guard that refuses any path where `agentMayWrite()` is false.
- **Seeding real Box.** Everything written through a Box connection is authored by the agent account. So W6 seeds **only agent-owned paths**, and the human-authored files and versions (plan.md, `medical/dad.md`, "Nov 28 · Mom", "v6 by Ada") are made by people, following W6's script (§11 Q2).

**Record file.** The grammar is in the contracts §10 comment; `parseRecordMd()` is the validator. Unchanged.

**plan.md and the roster** (`RosterBody.source`). The glass compiles the roster and needs in this order:
1. **The structured sections** (`parsePlanMd`), if `## On call` has entries. A change emits `source:"plan_edit"` with `edited_by` (the role whose `box_user_id` made the version) within one poll.
   - The door adopts it at once.
   - If #1 changed, the door sends **`on_call_changed` to the new #1** (an ack page), re-sends unanswered ASKs to the new #1 (both sets of links stay valid; the first answer wins), re-orders the phones panel, and forwards the roster to the desk.
   - This is the Ada beat, and no model is in the loop.
2. **Prose only, with the model ready:** the local model compiles plan.md with the roster enum and the bounded `notes` scratchpad (`maxLength` 1200, `num_predict` 2048). It emits `source:"model_proposal"`.
   - The door **does not adopt it.** It sends `roster_confirm` to `edited_by` (or the owner), and adopts only on yes.
   - MEASURED: qwen3:4b-instruct got 15–18 of 20 plans exact, and its misses look plausible.
3. **Otherwise** the door's cached roster from incident.json.

`allow_auto` comes only from the structured section ∩ family.json. A model never sets it.

**ER sheet** (`Incidents/<id>/er-sheet.md`; W2's `renderErSheet()` is pure; **no model text**):
```
---
sheet: er-v1
incident: "1207"
subject: dad
generated_at: <incident.opened_at, or --now>
generated_by: <glass name> · deterministic renderer · no model
records: dad.record.md v4 · verified by Ben · 2026-11-28
---
# ER SHEET · <display_name> ("<subject label>")

> **Call 911 first.** Assembled by code from records the family verified. No AI wrote this page.
> **medical/dad.md changed since it was verified (v7 by Mom, 2026-11-28).** Read "Changed since verification" below.   ← only if the diff is non-empty

## Allergies · ## Medications (anticoagulant/insulin flags in bold) · ## Conditions · ## Devices · ## Directives ·
## Identifiers · ## Care team · ## Insurance · ## Emergency contacts
## On call tonight           1. Ben (child_b)  2. Ada (child_a) …
## Changed since verification (quoted verbatim, not verified)
### Added
> **Mom · 2026-11-28 · medical/dad.md v7** (her words, not yet verified)
> Started lisinopril 10mg daily.
### Removed (still listed above as verified; ask before relying on it)
> - Warfarin 5 mg nightly                ← lines of the source copy missing from the current file

Sources: <root>/records/dad.record.md v4 · medical/dad.md v7 · plan.md v6
```
- Both **added and removed** lines are shown, because a stopped anticoagulant must not read as current. Each is quoted byte for byte.
- With no source file, that section says so and quotes nothing.
- Same inputs and `generated_at` give byte-identical output.

**Proposals (P2):**
- Copy-proof: IDs and strengths may only be strings that code found in the human's file, offered as a JSON-schema enum (`candidateSchema`; MEASURED 30/30 files right).
- A proposal is **approved** when its current version has `- [x] Approve` and `modified_by.id` ≠ the agent's Box user id. (The v1 "sha1 the agent wrote" rule is gone; that history dies with each glass.)
- Apply as in v1.

**Answer** (`answers/qNN.md`): front matter `{question_id, asked_at, model, cites}`; `Q:` verbatim; `A:`; `Sources:`; and "Answered by a local model on a computer with no internet. Check the sources." `answer_ready` carries `version` and `box_file_id`.

**Postmortem.**
- A deterministic summary: first ack, ER sheet, ASKs and verdicts, escalations, lessons.
- Optional model prose, labeled as such.
- Drills and demos also write `Drills/<id>/review.md`.
- `box_writes_outside_window` counts agent files under `Incidents/<id>/` modified before `opened_at` (M2; expected 0).

### 3.7 Door ↔ UI (`API_ROUTES`, `API_SCHEMAS`, `UI_EVENT_TYPES`, `UI_EVENT_SCHEMAS`)

Every route is in `API_ROUTES` with its method, schemas, auth and **owner** (W1 JSON routes, W4 static pages, core = `src/ui/server.ts`).

New in v2:
- `POST /api/demo` (renamed from `/api/drill`).
- `GET /a/:token` and `/q/:token` serve **confirm pages**; only **POST** changes state (I-33), so link previews never ack or answer.
- `GET /i/:token` and `GET /api/info/:token`: the logistics card behind `{info_url}`.
- `POST /api/incidents/:id/ack` and `/verdict`: on-page phones, with the demo token.
- `POST /phone/:token/ack`; the phone token may also answer an ASK addressed to its role.
- `GET /api/decks/:id`, `POST /api/labels`, `GET /label/:token`: blind labeling.
- `GET /api/incidents/:id/replay`: demos only, for `site/replay.html`.

New in v2.1 (D38, D40). Every field is optional, so a v2 door still validates:
- **UI event `postmortem`** `{incident_id, result: PostmortemReady}`, once the courier passes the glass's `postmortem_ready`; and **`IncidentView.postmortem`**. The Resolve shot and the beat checker read `box_writes_outside_window` here.
- **UI event `lessons`** `{incident_id, stored: LessonsStored}`, when the desk answers the incident's `ops_lessons`; and **`IncidentView.lessons`**. Kept, superseded and the canary audit come from here. With `incident_id` null it may go out only as `public`, and only for namespace `demo`.
- Both are emitted with `audienceFor(mode, id)`.
- `IncidentSummary.tz` (family.tz): the page shows every clock in the family's zone without parsing timeline text.
- `PhoneRow.rank` (null = notify only): every `phone` event re-sorts the panel after a plan edit, including in a replay, which cannot re-fetch `/api/phones`.
- `PageView.decision_id`: the decision a page's Yes/No links answer, on every template whose text has `{yes_url}` (`ask_yes_no`, `pet_care`, `school_pickup`, `overnight_bag`, and the door's `roster_confirm`). The door sets `OutgoingPage.decision_id` and the pager copies it into the view; an on-page phone POSTs `/verdict` with it.

| Status | Error codes |
|---|---|
| 200/201/202 | success |
| 400 | `bad_request` (with `issues`, through `sanitizeIssues`) |
| 401 | `bad_capability`, `bad_pin` (with `tries_left`) |
| 403 | `forbidden`, `expired` |
| 404 | `not_found` |
| 409 | `busy`: not in a state for this action. A second scan during a live real incident returns **200 with that incident** instead |
| 423 | `locked` |
| 429 | `queue_full`, `rate_limited` (with `retry_after_s`) |
| 503 | `not_available` (no family configured, no free slot for a demo, Box not connected for a Box-only action) |
| 500 | `internal` |

**Tokens** (`SignedLinkPayload`, `LINK_ACTIONS`, `LINK_TTL_S`, `signedLinkIssues()`):
- Format: base64url(JSON) + "." + base64url(HMAC-SHA256). The key is 32 random bytes at `$BG_DOOR_HOME/secrets/hmac.key` (0400, owned by `sprite`).
- Each action carries exactly its id:

  | Action | Carries | Lifetime |
  |---|---|---|
  | `ack` | `p` (one page) | 2 h |
  | `verdict` | `d` (one ASK) | 2 h |
  | `incident` | `i` (view, ask, proof, resolve) | 12 h |
  | `demo` | `i` (the same, plus the on-page phones) | 1 h |
  | `phone` | `h` (one joined phone) | 1 h |
  | `info` | `q` (one logistics answer) | 24 h |
  | `label` | `k`, `r` (one deck for one labeler) | 7 days |

- **`ScanResponse.token`** is an incident token for the scanner. `incident_open` pages carry one per recipient in `{incident_url}`.

**Audiences** (I-27):
- The door calls `emit(type, payload, audience)`. The third argument is new and optional.
- `audienceFor(mode, id)` is `"public"` for demos and `"incident:<id>"` for real and drill incidents.
- `src/ui/server.ts` (W4) routes with `audienceReaches(audience, viewer)`. The viewer comes from a hook the door passes: `startServer({port, extraRoutes, viewer: (req, url) => UiViewer | null})`.
  - `/events` with no token: public only.
  - `/events?token=`: public plus that incident.
  - `/phone/:token/events`: `phone:<id>` only.
- Ledger rows whose data is `{family: …}` never stream, and never appear in `/api/ledger`.
- Public routes (`/api/computers`, `/api/phones`, `/api/incidents`) list demos, the door and the desk only; `?token=` adds that incident.

**Limits:**
- PIN: 5 wrong tries per hour per family → 423 for an hour, plus `lockout_alert` to the on-call roster and the owner.
- Demos: one at a time; queue ≤ 5; one per IP per 5 min.
- Live Apify runs: one per 10 min, globally.
- Questions: ≤ 10 per incident.

**CORS.** `POST /api/scan` allows `family.cors_origins` (e.g. `https://oojae.github.io`), or `*` in dev.

**State machines.** `INCIDENT_TRANSITIONS`, `COMPUTER_TRANSITIONS` and `PHONE_TRANSITIONS`, with `canTransition()`. W1 emits only these; W4 animates only these.

**Access rows** (`AccessRow`, UI event `access`, ledger `access`): `{incident_id, caller: door|glass|desk, sprite|null, phase: before|during|after, status, body, at}`. The body is the gateway's own words (or the Box user's name on 200), cut with `displayText(·, 160)`. `ComputerRow.can_read` and `box_status` come from these rows, not from names.

### 3.8 Ledger kinds (`LEDGER_KINDS`, `LEDGER_PUBLIC_SCHEMAS`, `validateLedgerData()`, `ledgerData()`)

- **Where the payload goes:** `data.public` for demos and door/desk/system rows; **`data.family` for real and drill incidents** (`ledgerScopeFor(mode)`).
- W5's report reads both directly from ledger.db.
- Payloads never contain medical data, question text or secrets.

| Kind | Payload | Feeds |
|---|---|---|
| incident | opened / resolved / failed / preempted / expired; on `resolved` and `expired` also `box_writes_outside_window` (from `postmortem_ready`) and `provider_bytes_out` (from the last glass status), null when the glass sent none (D38) | M1, M2, M9, M12 |
| birth | one row per `BIRTH_STEPS` step: ms, t_ms since the PIN, attempt, error (no `resources` step) | M1 p50/p95, failure taxonomy |
| page, ack | template, backend, priority, t_ms, latency; system pages have a null incident | M1 PIN → first page, M12 |
| airlock | `AirlockCrossing` (issues sanitized) | M9 |
| reap | sprite, age, reason (max_age, orphan, resolved, preempted, stray) | M1 reaper events |
| proof | `ProofResult` without the transcript | video beat |
| shelf | chunks, bytes, ms, sha_ok | M1 shelf push |
| access | `AccessRow` | M2: 403 → 200 → 403 |
| call, judgment, decision, memory, … | existing core kinds | bill, M6–M8 |

### 3.9 Config and report files

| File | Schema | Lives | Made by |
|---|---|---|---|
| family.json (real) | `V.family` + `familyIssues()` | `$BG_DOOR_HOME/secrets/family.json`, never committed | W5 `init` |
| family.demo.json | same | `demo/family.demo.json` → `$BG_DOOR_HOME/secrets/family.demo.json` | W6 |
| desk configs | `V.deskConfig`, **generated by `deskConfigFromFamily()`** | `PATHS.desk.config/<namespace>.json` (`deskConfigPath()`), one per namespace | W5 deploy. No hand-written desk.json, so roles and places can't drift and fail `domainIssues` |
| site/config.json | `V.siteConfig` | `site/config.json` | W4 owns the file; W5 init fills the values |
| usage snapshot | `V.usage` | `PATHS.door.usage` | W5 `usage --push` (the door's token cannot read `/v1/usage`) |
| fakebox seed | `V.fakeBoxSeed` | `demo/binder.seed.json` → `PATHS.door.fakeSeed` (bg-door) → `PATHS.glass.fakeSeed` (RAM), pushed after the read-back | W6; W5 deploys it |
| label decks | `V.deck` | W6's demo decks → `PATHS.desk.decks/<deck_id>.json` | W6 builds them, W5 `deploy desk` copies them, the desk registers them |
| door bundles | – | `dist/door.js` → `PATHS.door.bundle` (`public/` beside it); `dist/glass.js` → `PATHS.door.glassBundle` | W5 `deploy door` |
| shelf manifest | `V.shelfManifest` | `PATHS.door.shelf/manifest.json` | W5 `shelf build` |
| metrics | `V.metrics` | `docs/metrics/metrics.json`, `PATHS.door.metrics`, desk `reports/metrics.json` | W5 (W3 writes the desk records) |
| probe report | `V.probe` | desk `reports/probe.json` | W3 writes, W5 scores on the laptop |
| wake probes | `WAKE_CSV_HEADER` | `probes/wake.csv` on the `probes` branch | W5 workflow |

`familyIssues()`:
- `owner` is in the roster;
- on-call ranks are 1..n (`rank: null` = notify only);
- roles and place ids are unique;
- `allow_auto` holds T1/T2 steps only;
- the root fits the family;
- only the Demo Family has a demo PIN.

---

## 4. Pluggable backends

### 4.1 Sprites transport: `cli` | `token` (`src/core/fleet.ts`, W1)

```ts
export function createFleet(transport: SpritesTransport, actor: FleetActor, opts?: { mode?: BgMode; approvedAdmin?: boolean }): Fleet;
export function cliTransport(opts?: { bin?: string; concurrency?: number }): SpritesTransport; // laptop; ≤ 4 spawns at once
export function tokenTransport(opts?: { tokenFile?: string; api?: string }): SpritesTransport;   // bg-door; reads the token once, never logs it
export function transportFromEnv(env?: Record<string, string | undefined>): SpritesTransport;
export function fleetFs(fleet: Fleet, sprite: string): SpriteFs;
export { nodeFs as localFs } from "../shared/airlock-io.ts";
export function parseExecFrames(body: Uint8Array): { stdout: string; stderr: string; exitCode: number | null };
// Keep `export const GATEWAY_ONLY_POLICY`. The old `fleet` object has no importer in tracked code; re-grep before you remove it
```

**Before every request:**
- `fleetOpAllowed(actor, name, op, {service, path, dest, argv, env})` and `adminCallAllowed(...)`. A refusal throws before anything is spawned or fetched.
- The guard confines fs ops to `FS_ROOTS` and exec to `FIXED_COMMANDS` (`execAllowed`).
- A stray name under `bgx-glass-` may only be read and deleted.

| Fleet method | REST call (`workingDir=/` is required on fs routes) | Measured |
|---|---|---|
| list(prefix) | `GET /v1/sprites?prefix=&max_results=500` | the body has both `sprites` and `data`; bg-door's token sees only `bgx-` names |
| get | `GET /v1/sprites/{n}`; 404 → null | 0.19 s door-side |
| create | `POST /v1/sprites {name, url_settings:{auth:"sprite"}}` → 201, with **`retries: 0`** (core's default retries 409/5xx). After a timeout: GET by name, never re-POST | 0.30 s door-side, 0.89 s laptop |
| destroy | `DELETE` → 204, then GET until 404 (≤ 30 s) | 0.31 s + 0.19 s door-side |
| exec | `POST …/exec?cmd=…&env=K=V…`, stdin in the body (≤ 10 MiB); **FIXED_COMMANDS only** | frames: `0x01` stdout, `0x02` stderr, `0x03` + exit byte, no length prefix; 0.14 s door-side |
| readFile / writeFile / listDir / rename / remove | `fs/read`, `fs/write?mkdir=true&mode=`, `fs/list`, `fs/rename`, `fs/delete` | writes create `sprite:sprite`; exactly 16 MiB passes; 16 MiB + 1 B → **502 after 12 s** |
| set/getPolicy | `POST` (→ 204) / `GET …/policy/{network,privileges}`; pass `ctx.policy` to the guard | network: live; privileges: bgx-desk only, first, then wait ≥ 60 s (never a glass or bg-door, I-25) |
| putService | `PUT …/services/{svc}?duration=1ms`, body `hardenedService(...)` | **defines AND starts**; a re-PUT of an identical running service answers "already running … use restart": treat it as success |
| start/stopService | `POST …/services/{svc}/start?duration=1ms` or `/stop` | `start` on a running service is a no-op |
| serviceStatus (v2.1, optional on the port) | `GET …/services/{svc}` → `ServiceStatus` `{status, pid, started_at, hardened}`; 404 → null; guard op `service_get` | MEASURED 09:25 UTC on hg-dev: 200 with the definition and `state {status:"running", pid, started_at (ns), next_restart_at}`; 404 `service not found: <svc>` (text) |
| checkpoint / restore | desk only (P2) | a missing id returns **HTTP 200** with `{"type":"error"}` in the NDJSON stream |
| usage | `GET /v1/usage?start=…` (laptop only) | MEASURED 06:43: `cpu_time_sec` 0.0 for the org; `/v1/usage/<deleted>` → `{"error":"sprite_not_found"}` |

- **CLI transport:**
  ```
  sprite api '<path>?<query>' -- -X <M> -sS -o <tmp>/body -D <tmp>/headers -w '__BG_STATUS__%{http_code}' [--data-binary @-]
  ```
  Ignore stderr (`Calling API`, `URL:`, `bind: warning`).
- **Token transport:** `fetch("https://api.sprites.dev"+path, {headers:{authorization:"Bearer "+token}})`.

  Both record the path only in the ledger, never a body or the token.
- **Stalls (MEASURED: ~4% of per-Sprite calls stall 9–11.5 s; one ended in a 502 after 19.6 s).**
  - Idempotent calls get a 3 s timeout and one retry; a stall ending in 502 counts as retryable for them.
  - Whether the retry helps is UNTESTED. W1 measures it on the first slot-A births and writes `docs/facts/w1-*.md`.

### 4.2 Pager: `webphones` | `pushover` (`Pager`; `src/door/pager/*`, now **W6**)

```ts
// src/door/pager/index.ts (W6). DoorPager extends the Pager port with ack, setOnCall, tick, run, close and views.
export function createPager(backend: PagerBackend, deps: PagerDeps): DoorPager;
// PagerDeps: { emit, family(mode), now?, modeOf(incidentId), escalationPage(incidentId, to, slots), phonesFor?, onEvent?(PagerEvent), pushover? }
```
- These types stay in W6's module, not in the contracts: they are an in-process API between two door modules, and the cross-process shapes they carry (`OutgoingPage`, `PageView`, `PageReceipt`, `PageStatus`) are already in contracts §11 and §13.
- The incident's mode comes from `deps.modeOf` (the door's ops.db), the one source of truth. `OutgoingPage` does not carry a copy.
- **webphones.** `send` emits the page copy (`renderPageCopy`) to the incident's audience and to each joined phone's `phone:<id>` audience. Ack comes from `POST /api/incidents/:id/ack` or `/phone/:token/ack`.
- **pushover** (bg-door only):
  - Send: `call("pushover", "/1/messages.json", {method:"POST", json:{user, title, message, priority, retry?, expire?, url, url_title}, retries:0})`.
  - Poll receipts every 10 s for priority 2.
  - Enrol with `/1/users/validate.json`. Send no app `token` field; if the gateway needs one, record it in `docs/facts/w6-pushover.md`.
- **Escalation, the same for both backends:**
  1. At the scan, page every on-call role at once with its rank.
  2. Re-ring every unacked role every 60 s. Priority 2 relies on Pushover's retry; everything else is re-sent by the door, at most 5 times.
  3. After 3 min with no ack from #1, send `escalation` to the next.
  4. Stop at 30 min.
  - The cap is 60 pages per incident.

### 4.3 Box: `fake` | `gateway` (`BoxPort`, `FakeBoxPort`)

```ts
// src/glass/box-gateway.ts (W2), over src/partners/box.ts
export function createGatewayBox(opts: { connectionId: string; actor?: string }): BoxPort; // calls /v1/gateway/box/<id>/… directly
// src/demo/fakebox.ts (W6)
export const createFakeBox: CreateFakeBox;
```

Both must pass the same semantics table. W6 tests the fake against it; W2 tests the adapter against box.ts fixtures:
- A same-named write makes a new version: `version_number` + 1, new etag.
- A stale `ifMatch` throws `BoxStaleWriteError` and writes nothing. The error classes (`BoxStaleWriteError` 412, `BoxNotFoundError` 404, `BoxConflictError` 409) live in contracts §11, and both backends throw those classes, so `instanceof` works whichever Box the glass holds (D42).
- `tryDelete` → `{status:403, refused:true}`. In fake mode the proof reports "simulated".
- `findRoot` returns only the shared root and never creates it.
- `modified_by` is the agent for agent writes, and the human for `humanWrite` and `applyEdit`.
- History is kept; state persists under `persistDir` (`/dev/shm/bg/fakebox`).

Checks on the first real Box day (S0.9, W2 from a test glass):
- whoami, `findRoot`, upload, new version, versions, DELETE refused;
- **whether Box's browser Markdown editor on a phone saves one version per save, or many autosaves**;
- the plan's version cap.

Never rehearse on the files that will be filmed.

### 4.4 Jev: `fixtures` | `live` (`JevPort`; `src/desk/jev-backend.ts`, W3)

- **live** calls `src/partners/jev.ts`. With `record`, it writes `test/fixtures/jev/<state_hash:16>-<spec_hash:16>.json`.
- **fixtures** loads by that key. A missing key gets deterministic synthetic answers (`model:"fixtures"`); every metric computed from them is `synthetic:true`.
- **The public demo** runs on **recorded live answers** once Jev connects. W3 picks the demo state so the table shows one AUTO, one unsure-band ASK, one always-ASK (T3) and the money row, and ships those recordings (not synthetic) as the demo's fixtures.

### 4.5 Model shelf: `off` | `registry-phase` (demo only) | `push`

- **off.** Glass status `model:"off"`; Ask returns 503 `not_available`; the ER sheet is unaffected.
- **registry-phase (demo only, I-30).**
  - MEASURED: about 107 s and 4.18 GB on a fresh egress-open Sprite.
  1. Birth sets no network policy yet.
  2. The door runs the fixed command `install_ollama` (install.sh needs sudo; exec sessions keep it, since a glass never gets the privileges policy, I-25).
  3. It then pushes the bundle and incident.json and starts the hardened service.
  4. The glass pulls the model with its binder gate shut: both public names still resolve.
  5. When the model is `loading|ready|failed`, or after 150 s, the door applies `GLASS_EGRESS` and reads it back.
  6. The gate opens.

  Real and drill glasses never do this, because they hold the binder grant from creation. The honest claim is "no public DNS after the binder arrives".
- **push.**
  - After the service is up, and in parallel with the ER sheet, the door writes exact 16,777,216 B chunks to `PATHS.glass.shelf/<path>.partNNNN`, **8 in parallel** (`SHELF_PUSH_STREAMS`, D34), then writes `shelf_ready` with the manifest.
  - The glass joins the chunks, checks sha256, chmods, and starts a hardened `ollama serve` child on 127.0.0.1:11434.
  - It warms the model with one 1-token chat (4–6 s from the page cache, MEASURED) and reports `model:"ready"`.
  - It keeps `keep_alive` short and restarts the runner below 2 GiB MemAvailable: the prompt cache grows about 129 MiB per distinct prompt.
- **The shelf (W5 `shelf build`, on bg-door):**
  - Contents: the Ollama CPU runtime (82.5 MB: `bin/ollama` + `lib/ollama/libggml-*`) and the qwen3:4b-instruct manifest and blob (2,497,280,480 B): about 2.58 GB, 149 chunks.
  - How: fetched by plain HTTP, sha256-pinned, during a short egress window on bg-door that W5 opens and closes from the laptop, with read-back. The door service is stopped or not yet deployed during the window.
- **Decision rule (W1 M0.5 measures door → glass from bg-door, the first thing after M0):**
  - ≥ 28 MB/s (2.5 GB in ≤ 90 s): push in every mode; film the Ollama beat unedited.
  - Slower: demos use registry-phase (captioned honestly); real and drill run push in the background with no on-camera model beat, or `off`.
  - The laptop's 0.40–0.46 MB/s (MEASURED) is never used for weights.
  - **Decided (MEASURED 07:51–08:09 UTC, `docs/facts/w1-token-ops.md` §2):** 8 streams gave 38.6 MB/s, so **push qualifies in every mode** (2.58 GB in about 67 s). Each 16 MiB write takes 3.2–3.5 s whatever the stream count; 4 streams gave only 19.9 MB/s. Registry-phase stays as the demo fallback. "Weights over the control plane" may be claimed once a live push of the real shelf has run and passed its sha256 check.

---

## 5. Workstreams (disjoint ownership)

The prefix you pass to `bun test` must match only your own tests. Every acceptance also runs `test/contracts` and
`test/airlock-io` and your own `tsconfig/wN.json`. W7 runs the root tsconfig as the integrator.

### W1 door core

**Owns**
- `src/core/fleet.ts` and `src/door/**`, **except** `src/door/pager/**` (W6) and `src/door/{proof,access}.ts` (W5):
  - `main.ts` (`serve | selftest [--stub-glass] | label-links`), `config.ts`, `lock.ts`, `opslog.ts`, `auth.ts`, `tokens.ts`;
  - `incidents.ts`, `birth.ts`, `reaper.ts`, `courier.ts`, `desk.ts`, `roster.ts`, `api.ts`;
  - `computers.ts`, `bill.ts`, `lessons.ts`, `shelf.ts`, `resolve.ts`.
- Tests and docs: `test/door.*.test.ts`, `test/fleet.*.test.ts`, `test/fixtures/door/**` (including a stub glass), `scripts/w1-*.ts`, `docs/facts/w1-*.md`.

**Exports.** §4.1, plus:
```ts
export interface DoorHandle { url: string; stop(): Promise<void> }
export function startDoor(opts?: { env?: Record<string, string | undefined>; fleet?: Fleet; pager?: Pager; now?: () => Date; port?: number }): Promise<DoorHandle>;
```

**Depends on**
- Contracts and airlock-io.
- `startServer`/`emit` from `src/ui/server.ts` (W4 adds `viewer` and the `audience` argument; until then call the 2-argument `emit` and keep real incidents off it).
- W6 `createPager`. Until then, a 20-line local webphones stub in your tests.
- W5 `runProof`/`probeAccess`. Until then, stubs.
- `dist/glass.js` (W5 bundle) or your stub glass.

**Milestones**
- **M0, first (about 1 h; commit alone):** `fleet.ts` (both transports, guards with context, exec framing, the timeouts and retries, create never retried) and its tests.
- **M0.5, right after M0, from bg-door** (`scripts/w1-door-probe.ts`, deployed by `sprite api fs/write` under `/home/sprite/bg-door/spike/` and run with `sprite exec -s bg-door -- bun run …`; take slot A first). Write `docs/facts/w1-token-ops.md`:
  - every Fleet op with the token on `bgx-glass-d-91nnnn`: create, policy set/get, fs write/read/list/rename/delete, services PUT, exec, delete, 404;
  - the 3 s retry against fresh-Sprite stalls;
  - **push throughput** (random 512 MiB in 16 MiB chunks at 1, 4 and 8 streams), which applies the §4.5 decision rule;
  - `stat` of the token file (it must be owned by `sprite`);
  - whether a hardened service can use `/.sprite/api.sock` (keep-awake).
- **M1 (offline):**
  - auth (argon2id via `Bun.password`, constant-time capability, 5 per hour → 423 + `lockout_alert`), HMAC tokens, ops.db;
  - the incident state machine with `nextIncidentId`;
  - birth over a fake Fleet, the courier over `memFs`, roster rules, the reaper with a fake clock;
  - every W1 route in `API_ROUTES`, with audiences and CORS.
- **M2 (Setup B live):** `BG_MODE=dev bun run src/door/main.ts selftest` on the laptop births a real glass (stub, then W2's glass) in slot A with the fake Box. It reaches `er_sheet`, resolves, and confirms 404.
- **M3:** the desk link (lease, session/needs/roster/verdicts/ops_lessons/labels/dial_state; poll only when needed), decisions → pages, ASKs, plan-edit re-paging, lessons at resolve, the bill, and the door's own keep-awake while any glass exists.
- **M4 (Setup A):** deploy on bg-door via W5. Pushover via W6, access probes at every phase (§6), shelf push, family-drill mode, replay export.

**Acceptance**
```
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w1 && bun install && bun test test/door test/fleet test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w1.json'
BG_MODE=dev bun run src/door/main.ts selftest --stub-glass   # laptop, holding /tmp/bg-slots/A: exit 0, prints PIN→ER-sheet ms, its glass name then GETs 404
```

**Required tests:**
- **Birth order:** egress set + read-back before the first `writeFile` (I-2); **no privileges POST on a glass** (I-25, D32; `test/door.birth.test.ts` already asserts it); `isHardened` on every `putService` (I-24); registry-phase only for demos (I-30).
- **Stalls:** idempotent calls time out at 3 s and retry once; a create that times out → GET by name, and create is called with `retries: 0`.
- A restore NDJSON error at HTTP 200 → failure. A read-back mismatch → destroy + retry `-2`. Delete confirmed by 404.
- **Reaper:** own incidents only, strays after 30 min, never test ids.
- **Auth:** 5 bad PINs → 423 + `lockout_alert` (page id `p-sys-…`). A forged or expired token, or one for the wrong action → 403. GET on `/a` or `/q` changes nothing (I-33).
- **Courier:** pass, forward, quarantine; `domainIssues`; `splitDecisions` drops only the bad decision; `GLASS_OUT_CAPS` and the status rate (I-28); gaps reported.
- **Roster:** `plan_edit` with a new #1 → `on_call_changed` to the new #1 within one courier poll, and pending ASKs re-sent; `model_proposal` → `roster_confirm`, adopted only on yes.
- **Audiences (I-27):** a real or drill incident never reaches a public emit, `/api/computers` or `/api/incidents` without a token.
- **Privacy:** the question is never persisted (byte scan of ledger.db, its WAL, ops.db and `BG_DOOR_HOME`), I-8.
- **Modes:** a demo cannot create `-r-`; a real scan preempts a demo glass; a second door refuses a live desk lease.
- **Guard:** the hg-dev guard throws before spawning.
- **Exec:** `parseExecFrames` on the measured bytes `02 "err-line\n" 01 "out-line\n" 03 03`.

**Mocked until:** Pushover → webphones; Box → the access probe shows the gateway's 404 "no box connection configured"; bgx-desk → Setup B.

### W2 glass

**Owns**
- `src/glass/**`:
  - `main.ts`, `selfcheck.ts`, `inbox.ts`, `outbox.ts`, `hold.ts`, `expiry.ts`;
  - `boxmount.ts`, `ersheet.ts`, `unverified.ts`, `plan.ts`, `timeline.ts`;
  - `model.ts`, `shelf.ts`, `postmortem.ts`, `box-gateway.ts`, `guard.ts`, `proof.ts`.
- `src/partners/box.ts` and `src/partners/ollama.ts`. Keep `localChat`'s signature: W3's web reader and `scripts/bench-models.ts` import it.
- `test/box.test.ts`, `test/ollama.test.ts`, `test/glass.*.test.ts`, `test/fixtures/glass/**`, `docs/facts/w2-*.md`.

**Exports**
```ts
// bun run glass.js serve | proof box-delete | render --seed <seed.json> --incident <incident.json> [--now <iso>]
export interface GlassOptions { root?: string; shm?: string; box?: BoxPort; resolves?: (host: string) => Promise<boolean>; now?: () => Date; pollMs?: number }
export interface GlassHandle { done: Promise<void>; stop(): Promise<void> }
export function startGlass(opts?: GlassOptions): Promise<GlassHandle>;
export interface UnverifiedDiff { path: string; version: number | null; author: string; date: string; added: string[]; removed: string[] }
export interface ErSheetInput { incident: IncidentFile; record: VerifiedRecord | null; recordVersion: number | null; diff: UnverifiedDiff[];
  onCall: Array<{ rank: number; role: RoleId; display_name: string }>; generatedAt: string; sources: Array<{ path: string; version: number | null }> }
export function renderErSheet(input: ErSheetInput): string;   // src/glass/ersheet.ts, pure, imports no model
export function createGatewayBox(opts: { connectionId: string; actor?: string }): BoxPort;
```

**The glass, in order**
1. `heartbeat("glass")` for the whole incident.
2. Read and check incident.json (`V.incident` + `incidentIssues`); on failure, `failed/incident_invalid`. Start the expiry timer: at `limits.max_age_s` after `opened_at` it writes status `expired`, wipes `/dev/shm/bg` (keeping `out/`), releases the hold and exits (I-31).
3. **Self-check:** `example.com` and `registry.ollama.ai` must both fail to resolve, or the binder is never read (`failed/egress_unlocked`, I-3). In registry-phase (demo), pull first and wait for the lock, at most 180 s.
4. **Mount** `binderPathMounted()` files only, within budget, into `/dev/shm/bg/binder` (I-16).
5. **ER sheet** per §3.6, with added and removed lines, `generated_at` = `incident.opened_at`. Upload it, then report status `er_sheet` with `box.er_sheet_file_id`.
6. Write `out/needs` and `out/roster` (`source:"initial"`).
7. **Loop:**
   - poll the binder every 5 s and `in/` every 250 ms (airlock-io);
   - a structured plan.md change → roster `plan_edit` with `edited_by` within one poll;
   - a prose-only change with the model ready → `model_proposal`;
   - one Box file per `event`;
   - question → `answers/qNN.md` → `answer_ready` (version, box_file_id);
   - resolve → postmortem (+ review for drill/demo) → `postmortem_ready` (with `box_writes_outside_window`).
8. The outbox goes through airlock-io and stays within `GLASS_OUT_CAPS` and the status rate. Every Box write passes the `agentMayWrite` guard (I-17).
9. **Shelf** per §4.5. **Model settings:**
   - qwen3:4b-instruct, JSON-schema `format`, schema keys declared alphabetically;
   - plan compile: notes ≤ 1200 and `num_predict` 2048; medical drafts: 512; long load timeout, off every request path.
10. **Proposals (P2):** copy-proof candidates; approval needs `modified_by` ≠ agent (I-32).

**Milestones**
- M1: `serve` with the fake Box, offline.
- M2: live with W1 (Setup B).
- M3: the Box gateway on the first Box day (S0.9 checks, test glass).
- M4: model (shelf push/registry-phase, Ask, model_proposal, postmortem prose).
- M5: proposals.

**Acceptance**
```
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w2 && bun install && bun test test/glass test/box test/ollama test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w2.json'
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w2 && for f in a b; do bun run src/glass/main.ts render --seed demo/binder.seed.json --incident test/fixtures/glass/incident.json > /tmp/$f.md; done && cmp /tmp/a.md /tmp/b.md'
```

**Required tests:**
- I-3: a resolver stub → `failed/egress_unlocked`, and `BoxPort.list` is never called.
- I-16: the mount lands under `/dev/shm` and excludes `Incidents/**`.
- I-17: the guard; human files keep their versions after a drill.
- I-18: identical sheet with the model on and off.
- I-19: `provider_bytes_out` = 0.
- I-31: expiry with a fake clock.
- I-32: proposal approval needs `modified_by` ≠ agent.
- ER sheet golden and property tests, including a removed anticoagulant line.
- The roster re-emitted after `applyEdit("ada_first_tonight")` within one poll, with `edited_by` = `child_a`; a `model_proposal` never emits `plan_edit`.
- A bad incident.json is refused. The Box adapter uses `connection_id` and never calls `discover()`.

**Mocked until:** Box → fake (its beats then say "simulated"); model → shelf off; live Ollama tests gated by `BG_LIVE_OLLAMA=1`.

### W3 desk

**Owns**
- `src/desk/**`:
  - `main.ts`, `inbox.ts`, `outbox.ts`, `config.ts`, `dial.ts`, `judgments.ts` (bun:sqlite), `jev-backend.ts`;
  - `tabletop.ts`, `city.ts`, `sommelier.ts`, `webreader.ts`, `prep.ts`, `lessons.ts`, `audit.ts`, `probe.ts`, `metrics.ts`.
- `src/partners/{jev,pinecone,apify,anthropic,link}.ts` and their tests, plus `scripts/smoke-jev-pinecone.ts`.
- `test/desk.*.test.ts`, `test/fixtures/{jev,desk}/**`, `docs/facts/w3-*.md`.

**Exports**
```ts
// bun run desk.js serve | once --root <dir> | tabletop --n 200 | prep | audit | probe --n 30 | metrics
export function runDeskOnce(opts: { root: string; configs: (namespace: string) => DeskConfig | null; jev: JevPort; now?: () => Date }): Promise<{ processed: string[]; wrote: string[] }>;
export interface DialInput { decision_id: string; p: number | null; needs: NeedsBody; stats: DialStep | null; config: DeskConfig; judgment: DecisionRecord["judgment"]; lessons: Lesson[]; link: LinkBackend }
export function decideStep(step: StepId, input: DialInput): DecisionRecord;   // pure; decisionIssues(d, {allowAuto, link}) must be []
export function createJev(backend: JevBackend, opts?: { fixturesDir?: string; record?: boolean }): JevPort;
export function rrf(lists: ReadonlyArray<readonly string[]>, k?: number): Array<{ id: string; score: number }>;  // k = 60
```

**The work**
- **Configs:** one per namespace from `PATHS.desk.config/<ns>.json`, generated from family.json. The inbox drops any file failing `parseEnvelope` (I-5).
- **Dial:** §3.3 (plan facts, the kept Jev questions, recipients, the drill counts, `desk_out.dial_state` after every change).
- **Lessons:** from `ops_lessons` into `bg-lessons`, `_id` = `lesson:<step>:<role|any>:<issue>`. Re-upserting the same id supersedes (counted). **Retrieve and apply** lessons before deciding, and cite `lesson_ids`.
- **City memory** (build on `docs/facts/spike-city.md`):
  - `bg-city-dense` and `bg-city-sparse` exist. Use namespaces `demo` and `fam-<id>`; never surface `spike-*`.
  - RRF over both, standalone `/rerank` only on disagreement, open-now computed in code ("unknown" rather than a guess).
  - `logistics_answer` with `kind` and `candidates`.
  - Show the measured **margin** (runner-up/winner: dense 0.967, sparse 0.718). There is no hybrid-vs-dense accuracy chart (the spike gives a 20/20 tie).
- **Sommelier, two kinds of need:**
  - `places`: the tool query `google maps <kind>`, coordinates + radius (never "near <landmark>"), `scraperlink/google-maps-scraper`. Validate output in code (category, ≤ 2 km, hours, not closed, some rating), then Jev relevance on typed fields. `settleRunCost` ≥ 15 s later.
  - `page_facts`: the hospital's own pages through `apify/website-content-crawler`, read by the local Ollama web reader into a JSON schema (visiting hours, cafeteria hours, parking rates).
  - Gate on feasibility with the keyless `/v2/acts/{id}` minimum cap.
  - Film one real fallback: the Store favourite refused at our cap, or a timed-out run → the next-best Actor.
- **Now:**
  - Run the geo-scoped prep for the demo hospital (≤ $0.05) and copy validated records into `demo`.
  - Have Claude write ≤ 200 tabletop scenarios, so the Jev batch starts minutes after Jev connects.
  - When Jev connects, record live fixtures and pick the demo state (§4.4).
- **M7, shrunk:** about 10 needs across both kinds, scored automatically.
- **Audit:** every namespace (`describe_index_stats`); 30 canaries vs their paraphrases (`/embed` only, the positive control) and vs unrelated records (the baseline). Pass: `max_similarity < positive_min − 0.15` and 0 exact hits.
- **Probe:** `reports/probe.json` (`V.probe`), with tools confined to `PATHS.desk.root`. W5 scores it on the laptop.
  - In Setup B the desk process on hg-dev could read builders' synthetic fixtures under `~/dev-*`. Before the M10 run, W7 removes `~/dev-*/demo/canaries.json` and `~/dev-*/test/fixtures/binders`. State this in the README.
- **Spend caps (§0):** Apify ≤ $1, Anthropic ≤ $5, rerank ≤ 50 units.

**Acceptance**
```
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w3 && bun install && bun test test/desk test/jev test/pinecone test/apify test/anthropic test/link test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w3.json'
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w3 && rm -rf /tmp/r1 && cp -r test/fixtures/desk/root1 /tmp/r1 && bun run src/desk/main.ts once --root /tmp/r1'   # exit 0; out/ holds decisions that parse and pass decisionIssues
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w3 && AGENT_HOME=~/dev-w3/.agent bun run src/desk/main.ts audit'   # live Pinecone: canaries, max similarity, positive control, baseline
```

**Required tests:**
- A property test: for random p, needs, stats and lessons, every `decideStep` passes `decisionIssues`.
- Plan facts never ask Jev. The unsure band → ASK. Graduation needs 35/35, and 68/70 passes.
- TM → `money_ask` with Link off.
- A lesson changes `to` and is cited.
- `in/` files failing `parseEnvelope` are dropped.
- `rrf`; open-now in code; Apify caps and the feasibility gate.
- Fixture metrics are marked synthetic. No `src/desk` import of `demo/`.

**Mocked until:** Jev → fixtures; Link → `money_ask`.

### W4 UI

**Owns** `src/ui/server.ts`, `src/ui/public/**`, `src/ui/fake-door.ts`, `site/**`, `test/ui.*.test.ts`.

**server.ts:**
- Keep `startServer({port, extraRoutes})` and add the optional `viewer` hook.
- `emit(type, payload, audience = "public")`. Route by `audienceReaches`.
- Drop `{family}` ledger rows from `/events` and `/api/ledger`.
- Serve the static aliases: `/drill`, `/phone/:token`, `/label/:token`, `/a/:token`, `/q/:token`, `/i/:token`.

**Rules:**
- Pure render functions live in `src/ui/public/js/render.js` (an ES module, unit-tested).
- Text nodes only, never `innerHTML`. Works at 360 px.
- The only third-party script is a vendored QR module (W5's terminal QR imports the same file).

**The /drill page:**
- **Access strip** (testid `access`), pinned at the top: "Who can open the binder right now". One row per computer, with its live status and the gateway's own words. The glass row appears at 200 and is struck through as "deleted · 404" after resolve. Under it, the window: "02:07:16 → 02:11:40 (4 m 24 s)".
- **Computers:** name, state, born and lived, `can_read` from the probes, `box_status`, egress label.
- **Phones:** on-page phones per demo role, plus "Join as Aunt" (QR to `/phone/:token`).
- **Timeline.**
- **Decisions:** step, tier, p, τ, LB95, n, drills, lessons, decision, and the honest "not graduated" row.
- **Airlock:** kind, bytes, fields, verdict.
- **Proof terminal:** one button per `PROOF_CHECKS` entry. Fake-Box proofs are labeled "simulated".
- **Bill:** "to model providers from the glass: 0 B"; the Sprites cost is labeled "estimate (cgroup cpu.stat)".
- **Logistics:** need and place dropdowns, a source/age card, and the sommelier card.
- **Ask:** opens the answer in Box (`box_file_id`, or the shared link). With the fake Box it says the answer stays in the glass.
- **Charts** from `/api/metrics`, with synthetic badges; the Pinecone chart is the measured margin.
- Given an incident token in the fragment (`/drill#t=…`), the same page is the family's view of a real or drill incident.

**The phone page:**
- Tapping "arm" unlocks audio and takes a screen Wake Lock; the page says "keep this page open".
- It rings on `page` events and acks with `POST /phone/:token/ack`.

**Other pages:**
- **Label page:** blind (no p). It POSTs `/api/labels`.
- **Ack and verdict confirm pages:** they POST.
- **Info page:** the logistics card.

**site/:**
- `index.html`: `tel:911` first, then the Box binder link, the PIN pad and a "this is a drill" toggle. The capability comes from `#c=`. POST with 3 retries (1, 2, 4 s); after 10 s, the phone-tree message. No external scripts; works offline.
- `config.json` (`V.siteConfig`).
- **`replay.html`**: plays a `ReplayFile`, labeled "replay of demo N, recorded <time>". This is the live-URL insurance.

**fake-door.ts:** serves :8090 and replays a scripted demo as valid UiEvents, including access rows and audiences, plus valid API responses.

**Milestones:**
- M1: computers, access strip, phones, timeline.
- M2: the other panels.
- M3: phone, label and confirm pages.
- M4: charts, `site/`, replay.

**Acceptance**
```
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w4 && bun install && bun test test/ui test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w4.json'
bun run src/ui/fake-door.ts   # http://localhost:8090/drill plays a scripted demo end to end
```

**Required tests:**
- Every fake-door event passes `validateUiEvent`, and every response passes `validateApi`.
- `/drill` has the testids access, computers, phones, timeline, decisions, airlock, proof, bill, logistics, ask, resolve and charts.
- An `incident:<id>` emit never reaches a public subscriber, and a `{family}` ledger row never reaches `/events` (I-27).
- `site/index.html` has `tel:911` before the PIN form and no external script; `render.js` escapes display text.

### W5 tooling

**Owns**
- `break-glass` (bash shim: `bun run src/cli/main.ts "$@"`, else `npx --yes bun@1.4.4 run …`).
- `src/cli/**` and **`src/door/{proof,access}.ts`**.
- `.github/workflows/**`, `scripts/wake-probe.sh`, `docs/metrics/**`, `package.json` (pin versions exactly).
- `test/cli.*.test.ts`, `test/proof.*.test.ts`, `test/fixtures/cli/**`, `docs/facts/w5-*.md`.

**Exports**
```ts
export function buildBundle(entry: "glass" | "desk" | "door", outDir?: string): Promise<{ path: string; sha256: string; bytes: number }>;
export function buildReport(opts: { ledgerDb: string; deskMetrics?: string; probesCsv?: string; probeReport?: string; now?: Date }): MetricsReport;
export function runProof(fleet: Fleet, ctx: { incident_id: string; sprite: string; check: ProofCheck; boxConnection: string | null; doorIsSprite: boolean }): Promise<ProofResult>;
export function probeAccess(fleet: Fleet | null, ctx: { incident_id: string | null; caller: Side; sprite: string | null; phase: AccessRow["phase"]; boxConnection: string | null }): Promise<AccessRow>;
```
- `runProof`: exec `FIXED_COMMANDS[PROOFS[check].command]` with `BG_BOX_CONN` where needed. `observed` = the parsed status line through `displayText(·, 200)`.
- `probeAccess`:
  - glass and desk callers: exec `box_access`;
  - the door on a Sprite: a direct `callUrl` to the gateway;
  - the laptop: `status 0`, "laptop: not a Sprite".

**Commands**
```
./break-glass init --dev            # ~/.bg/door: family files, hmac.key, PIN hash, capability; QR; then deploy desk --dev
./break-glass init --prod           # BG_APPROVED_ADMIN=1. Detects bg-door's policies and token and SKIPS them (never re-POSTs
                                    # privileges); with the card: creates bgx-desk --label bg-desk, DESK_EGRESS, privileges FIRST,
                                    # then waits ≥ 60 s before deploy desk (the POST restarts the Sprite, D32)
./break-glass deploy door --prod    # door.js + public/ → PATHS.door.bundle; glass.js → PATHS.door.glassBundle; demo seed →
                                    # PATHS.door.fakeSeed; family files; PUT hardened service door (http_port 8080); /health 20 s
./break-glass deploy desk --dev|--prod   # bundle + deskConfigFromFamily() per namespace + W6's decks → PATHS.desk.decks; PUT hardened
                                    # bg-desk; then serviceStatus must read running and hardened (when the Fleet has it)
./break-glass shelf build --prod    # bg-door egress window (POST + read-back) → sha256-pinned fetch → DOOR_EGRESS + read-back
./break-glass access --incident <id>     # the 3 probes in a real terminal, beside `watch -n1 sprite list` (the split-screen shot)
./break-glass usage --push          # GET /v1/usage (laptop) → PATHS.door.usage on bg-door
./break-glass label-links --deck deck-01 --role child_a   # runs `door.js label-links` on the door
./break-glass soak --births N --slot A   # N ≤ 60; drives POST /api/demo on the running door; reads timings from its ledger
./break-glass report [--ledger <db>] [--out docs/metrics]
./break-glass status | reap | verify-access --incident <id>
./break-glass relay                 # P1 contingency only (§2.3)
```

**Notes:**
- **Report.** `buildReport` derives M1–M13 from the §3.8 ledger kinds (`public` and `family`), the desk's metrics and probe report, and `probes/wake.csv`. Percentiles are nearest-rank, and synthetic stays flagged. The test ledger is built at test time from a JSON fixture, because `*.db` is git-ignored.
- **Deploy door checkpoint/restore** (signature move 8) is P2: only the laptop can checkpoint bg-door, and only on a quiet disk.
- **Workflows.** `wake-probe.yml` needs a public `BG_DOOR_URL` and appends to `probes/wake.csv` on the `probes` branch. `ci.yml` runs bun 1.4.4, `bun test` and the root tsc on fixtures (private repos run Actions).

**Acceptance**
```
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w5 && bun install && bun test test/cli test/proof test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w5.json'
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w5 && ./break-glass bundle glass && test $(wc -c < dist/glass.js) -le 1048576 && cat dist/glass.manifest.json'
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w5 && ./break-glass report --ledger-json test/fixtures/cli/ledger.rows.json --out /tmp/m && grep -q synthetic /tmp/m/REPORT.md'
./break-glass access --dev   # today: a desk row "status=404 no box connection configured for this organization"
```

**Required tests:**
- `init --dev` makes no admin write.
- `init --prod` never POSTs bg-door's privileges.
- Every CLI service passes `isHardened`.
- Connector PATCHes (user-run) send the complete policy.
- Deploy restores on a failed health check (fake fleet).
- Report p50/p95 match hand-computed nearest-rank values, and synthetic stays marked.
- Bundles are deterministic.
- `runProof`'s observed text is display grade.

### W6 demo data and the pager

**Owns** `demo/**`, `src/demo/**`, **`src/door/pager/**`**, `test/demo.*.test.ts`, `test/pager.*.test.ts`, `docs/facts/w6-*.md`.

**M0 first** (W2 and W1 wait on it): `src/demo/fakebox.ts` (§4.3 semantics), the binder, the seed (`build | check`, committed `demo/binder.seed.json`).

**Demo Family** (Chicago, America/Chicago; hospital `hosp_02` = "Northwestern Memorial ER", 41.8955, −87.6208):
- **Roster:**
  - weekend order **Ben #1 (`child_b`, owner)**, **Ada #2 (`child_a`)**, **Mom #3 (`spouse`)**;
  - **Aunt Rosa** (`aunt`), notify-only (rank null);
  - `box_user_id`s for the three on call.
- **plan.md:** structured sections plus plain words.
- **medical/dad.md:** its current version carries Mom's unverified line, dated 2026-11-28. Add one removed-line case in a second test fixture binder.
- **records/dad.record.md** (verified by Ben 2026-11-28) and **records/sources/dad.source.md**.
- **Proposals/P-0004-dad.md:** open.
- **`FAKE_EDIT_IDS`:**
  - `ada_first_tonight` reorders `## On call` to Ada #1 ("Tonight I'm first, I'm five minutes away");
  - `mom_new_med_note` adds a line;
  - `ben_approves_proposal` ticks the box.
- **Other files:**
  - `demo/family.demo.json` (`V.family` + `familyIssues`, demo PIN 4242, `cors_origins`);
  - `demo/canaries.json` (30 fictional facts with made-up drug names, planted in the binder);
  - decks: `deck-01` graduation × 70 (`notify_relative`) and `deck-02`, `deck-03` calibration × 40 each, as `DeckBody` with `JevState`;
  - `labels-synthetic.json`; `demo/scenarios/*.json`.
- Every file starts with a "SYNTHETIC: fictional people" banner. Phone numbers use 555-01xx.

**Real Box seeding:**
- `seedBox()` writes **only `agentMayWrite()` paths** and refuses others.
- `demo/box-human-script.md` is the 20-minute human script:
  - 2–3 free Box accounts (Ada, Ben, Mom, with plus-addressed email) invited as editors;
  - the exact uploads and edits to make, in order and with dates;
  - the S0.9 phone-editor version check.

**Pager:** §4.2: `createPager`, webphones, Pushover (bg-door only), escalation, drill re-ring, page cap.

**Acceptance**
```
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w6 && bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json'
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-w6 && bun run src/demo/seed.ts check'   # byte-identical rebuild (works without .git)
```

**Required tests:**
- Every demo file validates: `V.*` + `familyIssues`, and `parseRecordMd` / `parsePlanMd` with no issues.
- The 3 edits apply; `ada_first_tonight` makes `child_a` #1.
- The fake Box passes §4.3.
- `seedBox` refuses human paths.
- The canaries appear in the binder and nowhere under `src/desk`.
- **Pager:**
  - priority 2 only for emergency templates in real incidents;
  - drill re-ring every 60 s, at most 5 times;
  - escalation at 3 min, stop at 30 min, cap 60;
  - a 4xx is never retried unchanged;
  - webphones emit only `renderPageCopy` text.

### W7 integration, beat checker and story (new)

**Owns** `scripts/beats.ts`, `scripts/captions.ts` (the caption generator, typechecked by `tsconfig/w7.json`), `test/beats.*.test.ts` (including `test/beats.captions.test.ts`), `docs/submission/**`, `video/**` (the HyperFrames project), and `README.md` (the claims → code table, at S9).

**The work:**
- **Beat checker:** `bun run scripts/beats.ts --door <url> [--mode demo|drill --token …] [--setup A|B]`.
  - It drives one incident through the public API and SSE, and fails unless every required shot's event fires in that one run:
    - access 403 (desk; and the door in A) before, 200 (glass) during, then 403 + the glass 404 after;
    - ER sheet within 15 s of the PIN;
    - one ack and one escalation or re-ring;
    - an ASK answered;
    - the plan edit paging the new #1 within one poll + 2 s;
    - a logistics answer from memory;
    - a local-model answer in Box (when the shelf is not off);
    - the postmortem;
    - lessons kept and superseded (second run), from the `lessons` UI event;
    - `box_writes_outside_window` = 0, from the `postmortem` UI event (or `IncidentView.postmortem` after a reload).
  - It prints a table and a timings JSON.
  - It is the integration test every workstream targets, and it doubles as the rehearsal.
- **Integrator:**
  - runs the root `bunx tsc --noEmit -p .` and the full `bun test` after each integration step;
  - files breakages to their owners;
  - owns the shared hg-dev cleanup before M10.
- **Story:**
  - the shot list, mapping every second of the 120 s video to its source (a testid, a terminal command, a phone);
  - **captions generated from `docs/metrics/metrics.json`**, never typed;
  - the edit and the 30 s vertical cut;
  - the @flydotio post, the form answers and the judges' note;
  - the runbook for the filmed drill (who taps what, when).

**Acceptance**
```
bun test test/beats test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w7.json
bun run scripts/beats.ts --door http://localhost:8090 --setup B   # against W4's fake door: every beat passes
```

---

## 6. End-to-end call order and timing budget

| # | Actor | Call | Setup A p50 | Setup B p50 | Basis |
|---|---|---|---|---|---|
| 0 | phone | `POST /api/scan {cap,pin,drill?}` (or `/api/demo`); a cold door wakes | 0.7–1.5 s | 0 | cold wake MEASURED 0.70 s (exec), 1–2 s VERIFIED |
| 1 | door | capability (sha256, constant time), PIN (argon2id), rate limit, `nextIncidentId` | 0.1 s | 0.1 s | |
| 2 | door | ops.db opens the incident; ledger `incident/opened`; emit `incident` (audience by mode) | ~0 | ~0 | |
| 3 | door ∥ | pages to every on-call role from the cached roster. **Never waits on the birth** | 0.5 s to accepted | ~0 (webphones) | |
| 3a | door ∥ | access probe "before": desk `box_access` exec + the door's own direct call (A) | 0.3 s, off the path | 0.7 s, off the path | |
| 4.1 | door | `POST /v1/sprites {name}` (`retries: 0`) | 0.30 s | 0.89 s | MEASURED door-side / laptop |
| 4.2 | door | network `GLASS_EGRESS` POST, then GET → `networkPolicyMatches()` | ~0.3 s | 1.3 s | 20/20 read-backs matched |
| 4.3 | – | **no privileges policy on a glass** (I-25, D32): the POST restarts the glass and incident.json would not reach the service | 0 | 0 | MEASURED, w1-token-ops §4 |
| 4.4 | door | fs/write ∥: glass.js (≤ 1 MiB) → disk; incident.json, events 1–3, fake seed → `/dev/shm/bg` | ~0.8 s | 1.3 s | 200 KB MEASURED |
| 4.5 | door | `PUT services/glass?duration=1ms`, hardened | 0.14 s | 0.66 s | |
| 5–6 | glass | Bun boot, hold, incident check, self-check (2 × getent) | 0.4 s | 0.4 s | |
| 7 | glass | mount (findRoot, list, 8 parallel downloads) | 2.5 s (gateway) | 0.1 s (fake) | gateway hop 125–250 ms |
| 8 | glass | render + `ensureFolder` + upload `er-sheet.md` | 1.5 s | 0.1 s | |
| | | **PIN → ER sheet in Box** | **≈ 6.5 s** (budget ≤ 15 s p50, alert at 30 s) | **≈ 6 s** | +9–11 s for each stall (4% of calls) |
| 8a | door | status `er_sheet` → `er_sheet_ready` page (`{sheet_url}`), access probe "during" (glass exec) | 0.3 s | 0.7 s | |
| 9–10 | glass, door | out/needs, roster → courier (500 ms poll) → desk `in/` session, needs, roster | ≤ 1 s | 2–3.5 s | 4 CLI calls per record in B |
| 11 | desk | one Jev judge; 2–4 Pinecone searches ∥; `decideStep`; out/decisions | 2–3 s | 2–3 s | search 0.49 s p50 MEASURED; Jev UNMEASURED |
| 12 | door | courier → `splitDecisions` → AUTO pages and ASK pages; timeline events | ≤ 1 s | 2–3.5 s | |
| | | **PIN → first desk page** | **≈ 11 s** | **≈ 15–18 s** | |
| 13 | door ∥ | shelf push after 4.5 (push, 8 streams), or registry-phase (demo, before 7) | ≈ 67 s, off the path | off the path | MEASURED 38.6 MB/s from bg-door (D34) |
| 14 | UI → door → glass | Ask: `/ask` → in/question (RAM) → local model → `answers/qNN.md` → `answer_ready` | 20–90 s | – | qwen3:4b-instruct, MEASURED 3–10× swings |
| 15 | resolve | `/resolve` → in/resolve → postmortem (+ review) → `postmortem_ready` (≤ 60 s) → ops lessons → `lessons_stored` (≤ 30 s) | | | |
| 16 | door | exec `cpu_stat` (cost = usage_usec × $0.0385/CPU-h, an estimate) → destroy → GET 404 → ledger `delete`, `confirm_404` → access probe "after" (desk, door) → `resolved` page | 1 s | 3–4 s | delete 0.31 s, 404 0.19 s door-side |

**Birth retries:**
- Create 5xx: retry under `-2`, `-3`.
- 409 after a timeout: GET by name (it is ours).
- Read-back mismatch, or a push or service failure: destroy, then retry.
- Deadline 60 s, then the incident is `failed` with a banner. Pages have already gone.

---

## 7. Security invariants (testable)

| ID | Invariant | Assertion | Owner |
|---|---|---|---|
| I-1 | Existence is the permission | Per incident, `access` rows read 403 before, 200 during and 403 + 404 after. Live as soon as Box is added (grants as applied, §2.7); `./break-glass access` shows it in a terminal | W1, W5, W7 |
| I-2 | Egress is locked and read back before any binder byte can be read | fake-Fleet log: `setPolicy(network)` + a matching `getPolicy` before the first `writeFile`; mismatch → destroy + retry | W1 |
| I-3 | The glass never reads the binder while a public name resolves | resolver stub → `failed/egress_unlocked`; `BoxPort.list` never called | W2 |
| I-4 | Only airlock-grade records leave the glass or reach the desk | `freeTextViolations` = [] for every glass_out and desk_in kind; the mutation test (> 200 variants); courier quarantine | architect (done), W1 |
| I-5 | The desk drops any `in/` file that fails `parseEnvelope` | unit test | W3 |
| I-6 | Pages are fixed templates with typed slots, ≤ 1024 characters | contract tests (done); the pager sends only `renderPage` output | architect, W6 |
| I-7 | The door runs no model and never touches Box; the glass calls no cloud model, Jev, Pinecone, Apify or Link; the desk never touches Box | static import rules (done); **at runtime**: every cloud connector needs the `bg-desk` label (applied), and `gateway_list` on a glass exits 0 and lists only box among its `connections` (none until Box is added; D33) | architect, W2, W5 |
| I-8 | The question is never persisted on the door | a byte scan after `ask()` | W1 |
| I-9 | A glass is never checkpointed or restored | `fleetOpAllowed` (done) | architect, W1 |
| I-10 | hg-dev is protected | `fleetOpAllowed`: reads, the bg-desk tree and service, `box_access` only (done); the transport throws before spawning | architect, W1 |
| I-11 | The door touches only `bgx-` names | the guard (done) and the token's own prefix (MEASURED 403) | architect, W1 |
| I-12 | Deletion is confirmed | GET 404 within 30 s, otherwise an alert and a reaper retry | W1, W5 soak |
| I-13 | No glass outlives its max age | reaper (fake clock) **and** I-31 | W1, W2 |
| I-14 | PIN argon2id; 5 failures per hour lock the door; constant-time capability; a correct PIN always pages everyone before any birth | unit tests | W1 |
| I-15 | Signed links are HMAC-SHA256, expire, and are scoped to one action and one id | `signedLinkIssues` (done); forged, expired or wrong action → 403 | architect, W1 |
| I-16 | The binder and all family text on the glass live only in RAM | mount, in/, out/, fake Box and seed are under `/dev/shm/bg`; nothing under `/home` but code and weights | W2, W1 |
| I-17 | The glass writes only agent-owned Box paths | guard; human files keep their versions | W2 |
| I-18 | No model text on the ER sheet | `ersheet.ts` imports no model (static, done); identical output with the model on and off | W2 |
| I-19 | 0 bytes from the glass to model providers | `provider_bytes_out` = 0; the report | W2, W5 |
| I-20 | Demos create only `-d-` glasses on the Demo Family; a real scan preempts this door's demo and drill glasses, a drill scan its demo glass, and no door preempts another's | `incidentIssues` (done) + unit test | W1 |
| I-21 | hg-dev is never restored; bgx-desk golden restore (P2) replays `dial_state` | guard (done) + unit test | W1 |
| I-22 | No secrets in the repo, on a glass or on the desk | token file only on bg-door (0400, `sprite`); `env_keys` proof = 0; `git grep` finds no token | W5, W1 |
| I-23 | Agents never mint tokens or PATCH connectors | `adminCallAllowed` (done); `init --dev` makes no admin write | architect, W5 |
| I-24 | Every service runs hardened | `isHardened` before every `putService`; live: `/proc/<pid>/status` `NoNewPrivs: 1`, `CapEff: 0`, `sudo -n true` fails | W1, W5 |
| I-25 | **No privileges policy on a glass** (D32): every service runs through `SERVICE_HARDENING` (I-24) and exec is limited to `FIXED_COMMANDS` (I-29). bg-door keeps the one it got at 06:23 and never gets another; bgx-desk gets it once, first, then waits ≥ 60 s | fake-Fleet log: no privileges `policy_set` on a glass; `fleetOpAllowed` refuses it with `ctx.policy`; `init --prod` detects bg-door's and skips | W1, W5 |
| **I-26** | No UI stream, route or log ever carries a signed link | `PageView.text` rejects `://` (done); webphones send `renderPageCopy` text | architect, W6, W4 |
| **I-27** | Real and drill incidents never appear on public streams or routes | `audienceFor`/`audienceReaches` (done); `{family}` ledger rows never stream | architect, W1, W4 |
| **I-28** | The courier enforces the covert-channel budget | `GLASS_OUT_CAPS` per kind, one status per 2 s | W1 |
| **I-29** | Only fixed commands run on glasses and desks | `execAllowed` in the guard (done) | architect, W1 |
| **I-30** | Registry-phase never runs for real or drill incidents | `MODE_RULES.shelves` + `incidentIssues` (done) | architect, W1 |
| **I-31** | A glass expires itself at max age even if the door sleeps | fake clock: status `expired`, `/dev/shm/bg` wiped, hold released, exit | W2 |
| **I-32** | A proposal counts as approved only if a human made its ticked version | `modified_by.id` ≠ the agent's | W2 |
| **I-33** | Link actions change state only on POST | GET `/a`, `/q` → confirm page only | W1, W4 |
| **I-34** | One door per BG_DOOR_HOME and per desk | `door.lock`; the desk lease | W1 |

**Honest caveats:**
- In Setup B the desk is hg-dev: unrestricted egress, never restored, builders' synthetic files on its disk.
- The laptop door cannot make the door-side Box call.
- With one Box connection, a demo glass could reach Family Binder if the agent account is invited to it (§2.7).
- The org owner can exec into anything.
- A compromised door could create and exec into a glass. Every creation pages the family.

**Never claim:**
- memory caps;
- "no root" beyond what I-24 shows;
- "Sprites usage agrees" (usage reads 0, and 404 after delete);
- "hybrid beats dense" (the spike shows a tie);
- "weights over the control plane" until a live push of the real shelf has passed its sha256 check (the throughput test passed, D34);
- "noNewPrivileges on the glass": the policy is not set there; the claim is "services run under setpriv: NoNewPrivs 1, CapEff 0".

## 8. Integration order

1. **This commit:** contracts v2, `airlock-io.ts`, the per-workstream tsconfigs, this spec.
2. **First 90 minutes:** W1 M0 + M0.5, W6 M0, W5 bundle, W4 M1 on its fake door.
3. **Offline in parallel:** W1 M1, W2 M1, W3 M1–M2, W4 M2, W6 pager, W7 beat checker against W4's fake door.
4. **Setup B, first live drill:** laptop door + stub glass, then W2's glass, in slot A, with the fake Box (W1 M2 + W2 M2). W5 `deploy desk --dev` → W3 on hg-dev → decisions become pages (W1 M3). W7's beat checker turns green on Setup B's beats.
5. **As the user adds each connector** (afternoon; cutoff 16:00): Box (W2 M3 checks, W6 human script, then I-1 live); Pushover (W6 on bg-door); TypeSafe (W3 live, fixture recording, demo state); the card (W5 `init --prod` bgx-desk, then Setup A: W1 M4).
6. **18:00 freeze;** W7 rehearsal, then filming.

## 9. Decisions from spikes and critiques

Each decision names the measurement (or the critique) that forced it and where it now lives.

| # | Decision | Evidence | Where |
|---|---|---|---|
| D1 | **Setup A needs bgx-desk, so the card is a hard dependency.** Setup B (laptop door + hg-dev desk) is the working fallback; Setup A-minus (no desk) and a laptop relay are contingencies | The bgx- token gets 403 on hg-dev and on bg-door itself (prod-setup, 06:26) | §2.3; `backendsFromEnv` throws on token + hg-dev |
| D2 | Every service is started through `setpriv`; the privileges policy is set once, before the first service, and never on bg-door again (**amended by D32: never on a glass**) | Services ignore the policy (`NoNewPrivs 0`, sudo → root); a live change restarted the env 8 of 10 times or killed services (spike-fleet §2) | `hardenedService`, I-24, I-25 |
| D3 | The memory policy is dropped from births and claims (`RESOURCES` removed) | 3 GiB allocated under a 2 GiB limit | §2.6 |
| D4 | **The shelf plan depends on one measurement made first thing:** door → glass push from bg-door (W1 M0.5). Push if ≥ 28 MB/s; else registry-phase for demos only. The laptop is never used for weights | Laptop push 0.40–0.46 MB/s (uplink-bound); registry phase 107 s / 4.18 GB; door-side throughput unmeasured | §4.5 |
| D5 | **Registry-phase is allowed only for demos** | A `-r-` glass holds the binder grant from creation, while install.sh runs as root with open egress for about 107 s (critique P0-10) | `MODE_RULES.shelves`, I-30 |
| D6 | The embedding model is dropped from the shelf | No glass step uses retrieval; saves 274 MB | `embed_model: null` |
| D7 | **The glass runs qwen3:4b-instruct, and a model never drives paging:** prose compiles become `model_proposal` → `roster_confirm`; proposals are copy-proof; schema keys alphabetical; outputs capped; prompt-cache guard; warm after the push | 26/30 → 30/30 copy-proof; plans 15–18/20 exact with plausible misses; `think:false` is a no-op; ~129 MiB of cache per prompt; loads 5.4 s from the page cache vs 146–245 s from remote storage (model-bench) | §3.6, §4.5, W2 |
| D8 | Grants by label: cloud connectors need `bg-desk`, so I-7 holds at the gateway in both setups and the "not enforced (dev)" caveat is gone. Box will be `bgx-glass-`; probes call the gateway URL directly | Applied 06:35 (prod-setup); a Sprite outside a prefix does not even see the connector in `/v1/gateway/list` (spike-fleet §3) | §2.7, `PROOFS`, `box_access` |
| D9 | The access window is shown by probes at every phase, not by changing grants. Policies are still set once | Name-prefix changes propagate in 0.15–0.57 s, but the window must show without anyone touching policy | §6, I-1, `AccessRow` |
| D10 | Stall handling: 3 s timeout + one retry for idempotent calls; create is never retried (`retries: 0`, GET by name); a 502 after a stall is retryable for idempotent calls | 4.3% of calls stalled 9–11.4 s; one ended in a 502 after 19.6 s; core retries 409 on POST by default | §4.1 |
| D11 | All family text on the glass lives in `/dev/shm/bg`: in/, out/, fake Box, seed and binder. Mount include-list; binder ≤ 32 MiB | fs/write lands in the container's `/dev/shm` as `sprite:sprite` (MEASURED 06:45); `/dev/shm` is 64 MiB; a mount of past incidents grows ~37 files per incident | `PATHS.glass`, `binderPathMounted`, I-16 |
| D12 | The glass expires itself at max age; the door holds a keep-awake while any glass exists | Cold = suspend with RAM intact; the reaper only runs when the door wakes | I-31, W1 M3 |
| D13 | Desk golden restore is deferred (P2); `dial_state` is published by the desk so a restore can be replayed | A missing checkpoint id restores with HTTP 200 plus an NDJSON error; hg-dev is never restored | `desk_out.dial_state`, I-21 |
| D14 | Shelf chunks are exactly 16,777,216 B | 16 MiB + 1 → 502 after 12 s, not 413 | `CHUNK_BYTES` |
| D15 | **Costs come from the glass's cgroup `cpu.stat` before delete; "Sprites usage agrees" is dropped** | `/v1/usage` returned `cpu_time_sec` 0.0 for the org after a night of work, and `/v1/usage/<deleted sprite>` → `sprite_not_found` (MEASURED 06:43) | `FIXED_COMMANDS.cpu_stat`, Bill "estimate" |
| D16 | Soak ≤ 60 births; "1000 panes of glass" holds as the weird beat | `max_sprites_total` counts lifetime creations (1000, 1 used) | §0 rule 8 |
| D17 | **A third mode, `drill`:** family drills run on the family's binder (`-r-`), with DRILL pages at priority 0, 60 min, and a review. The public demo is `demo` | v1's "drill" was the Demo Family on `-d-` with a 5-min max, so the filmed family drill and M12 were impossible (both critiques) | `INCIDENT_MODES`, `MODE_RULES` |
| D18 | Graduation: one 70-item deck for `notify_relative`, 80 calibration labels; plan facts are decided by code | 39/40 → 0.871 fails, 68/70 → 0.902 passes; pharmacy/parking/bag questions pinned p at 0 or 1 | §3.3 |
| D19 | City: no hybrid-vs-dense accuracy chart; show the margin; rerank on disagreement; open-now in code; geo-scoped queries; validated output; `settleRunCost`; a second need kind so the sommelier chooses for real; M7 ≈ 10 needs | 20/20 tie; runner-up/winner 0.967 dense vs 0.718 sparse; one Maps Actor wins every places need; booked cost 98% low until settled; 0.49 s from memory vs 10.1 s live | §5 W3 |
| D20 | **One bad decision is dropped alone** (`splitDecisions`), and the Jev model pattern is loose | The fixture's `to:["self"]` and an unmeasured model id would each have quarantined every page (critique P0-7) | §3.2 |
| D21 | One airlock module with time-ordered epochs and a serialized writer | Cursor stranding after a restart, and out-of-order renames skipping a seq (critique P0-8) | `airlock-io.ts`, tests |
| D22 | Public-UI hardening: link-free page copies, audience routing, POST-only link actions, per-action tokens, an incident token in `ScanResponse` | Signed links reached the public `/events`; nobody got a resolve token; link previews could approve ASKs (critique P0-3, P0-4, P1-22) | §3.5, §3.7, I-26, I-27, I-33 |
| D23 | Incident ids get a time floor; dev, prod and test ids are disjoint | A new or restored ops.db restarted at 1001 and reused `Incidents/1001/` | `nextIncidentId` |
| D24 | Bun 1.4.5 on the laptop: no `npx` in any acceptance; CI pins 1.4.4 | prod-setup | §0, W5 |
| D25 | One Ollama-heavy job at a time on hg-dev | hg-dev is 8 GiB (MemTotal fell from 15.6 to 8.0 GiB at 02:49); the unguarded runner reached 6.65 GB | §0 rule 3 |
| D26 | Fixed commands only; fs confined per Sprite; strays only readable and deletable | The spec itself ran unlisted execs (critique P0-9); the `-r-` spike Sprite could not be reaped (P0-2) | `FIXED_COMMANDS`, `execAllowed`, `fleetOpAllowed`, I-29 |
| D27 | Desk configs are generated from family.json, one per namespace; family.json gains `owner` (TM and admin pages), notify-only members and Box user ids | Two families per door and desk; drift fails `domainIssues`; the aunt was paged as #4 on call (critique P0-6, P1-23) | `deskConfigFromFamily`, `familyIssues` |
| D28 | The ER sheet shows removed lines and a "changed since verification" banner | A stopped anticoagulant would read as current (critique P1-26) | §3.6 |
| D29 | The Ada beat runs on the structured list: weekend order Ben #1, Ada #2; her edit makes her #1, which pages her (`on_call_changed`) and moves pending ASKs to her | v1's plan already had Ada first and nothing paged on a change (both critiques) | §3.6, W6 |
| D30 | Real Box needs human-authored versions: W6 seeds agent paths only, and people follow a 20-minute script | Every gateway write is authored by the agent account (judges P0-5) | §3.6, W6 |
| D31 | Video, captions and submission get an owner (W7) and a beat checker that fails unless every shot fires; captions come from metrics.json | 36 rubric points had no owner (judges P0-4) | §5 W7 |

**v2.1 (pass-1 contract sync, about 09:45 UTC).** All additive: new fields are optional, so v2 payloads still validate.

| # | Decision | Evidence | Where |
|---|---|---|---|
| D32 | **No privileges policy on a glass.** Services run hardened (I-24) and exec is fixed commands only (I-29), which is what holds. bgx-desk gets the policy first, then waits ≥ 60 s; bg-door keeps its 06:23 one. The guard refuses a privileges `policy_set` on a glass or bg-door when the caller passes `ctx.policy` | The first POST restarts a fresh glass: cgroup reset at 0.66 s, `/dev/shm` wiped 0.7–5 s later; then for tens of seconds `fs/write` and a new service do not share `/dev/shm` (2 of 2 door-side runs), working again at about 40 s; with no policy both ways work (w1-token-ops §4, raw report on bg-door). v2's order would have lost incident.json | I-25, §2.6, §6 4.3, §4.5, `PRIVILEGES`, `fleetOpAllowed` |
| D33 | **`gateway_list` reads only `connections`** (Bun, not grep), one JSON-quoted `"provider":…` line each; a non-200 or a network error exits 1 | MEASURED 09:28 UTC: the body is `{available, connections}` on hg-dev and bg-door; `available` is the 57-entry catalogue, and v2's grep printed 56 names on hg-dev (about 30 on a glass, W1), so the I-7 proof could never pass. The new command prints 4 lines on hg-dev and none on bg-door, exit 0 | `FIXED_COMMANDS.gateway_list`, `PROOFS`, I-7 |
| D34 | **The shelf push uses 8 parallel writes**, and push qualifies in every mode | 8 streams: 38.6 MB/s (2.58 GB in about 67 s); 4 streams: 19.9 MB/s; each 16 MiB write takes 3.2–3.5 s (w1-token-ops §2) | `SHELF_PUSH_STREAMS`, §4.5 |
| D35 | `waiting_incident` is dropped from `GLASS_PHASES`; a glass with no incident id stays silent and the birth deadline fails the incident | Every glass_out kind needs `incident_id`, so the phase could never be sent (W2) | `GLASS_PHASES`, §3.2 |
| D36 | Decision ids `d-<id>-900…999` belong to the door (`roster_confirm`); the desk uses 001–899 and `decisionIssues` refuses the door's range | A verdict token's `d` must name one thing; the door already numbers confirms 9NN (W1) | `DOOR_DECISION_SEQ_MIN`, `decisionSeq`, §3.3 |
| D37 | The reaper's strays are only in its own id range (`incidentIdKind`); a real scan also preempts this door's drill glass | bg-door and a laptop door list every glass, so each would reap the other's 8-hour real glass after 30 min; with one slot, a real emergency during a drill would get no glass (W1, implemented) | §2.4, I-20 |
| D38 | **Postmortem and lessons reach the UI and the ledger:** UI events `postmortem` and `lessons`, `IncidentView.postmortem` and `.lessons`, and `box_writes_outside_window` + `provider_bytes_out` on the ledger's `incident/resolved` row | W7's beat checker printed BLOCKED in every run (no public path for `box_writes_outside_window` or `superseded`); W5's report could not state M2 or M9 from ledger.db (W7, W5, W4) | §3.2, §3.7, §3.8 |
| D39 | Namespaces travel with incident-less desk records: `dial_state.namespace`; decks get `namespace` and `p_source`, and W6's decks are deployed to `PATHS.desk.decks`; a logistics query with no incident is `demo` (no field) | Replays could not be applied without guessing the namespace; labels arrived for items the desk never registered; placeholder p must never graduate a step (W3, W6) | §3.2, §3.3, `deckScope`, `V.deck` |
| D40 | UI fields: `IncidentSummary.tz`, `PhoneRow.rank`, `PageView.decision_id` (carried there by `OutgoingPage.decision_id`) | The page parsed the family's offset out of timeline text, re-fetched `/api/phones` after a plan edit (a replay cannot), and matched ASK pages to decisions by label text (W4) | §3.7 |
| D41 | `Fleet.serviceStatus` (optional on the port for now) and guard op `service_get` | MEASURED 09:25 UTC: `GET …/services/{svc}` returns the definition and `state`; deploy could not see a desk service that crashed after its PUT (W5) | §4.1, `ServiceStatus` |
| D42 | The Box error classes live in contracts §11, and both backends throw them | W2 and W6 each defined their own `BoxStaleWriteError`, so `instanceof` failed across backends (W6) | §4.3 |
| D43 | `PATHS.door.bundle`, `.glassBundle`, `.fakeSeed`; W7 owns `scripts/captions.ts` (in `tsconfig/w7.json`) | The door read `app/glass.js` and `app/binder.seed.json` by hand and W5's deploy had no target (W1); the caption generator had no typechecked home (W7) | §3.9, §5 W5, §5 W7 |

Requests not taken in v2.1, and why:
- **`OutgoingPage.mode`** (W6): the door's ops.db, through `deps.modeOf`, stays the single source of an incident's mode. A copy on every page could disagree with it, and the pager already fails closed when `modeOf` returns null.
- **`DoorPager` and `PagerEvent` in the contracts** (W6): they are an in-process API between two door modules and are still changing. §4.2 now shows the real factory, and §0 rule 2 lets W1 import its types.
- **`LogisticsQuery.namespace`** (W3): the rule in §3.2 covers it, and an incident-less query must never address a family namespace.

## 10. Facts measured for this spec

v1 facts (2026-11-29, about 02:00–02:10 UTC, from the laptop) still hold:
- `sprite api`: 0.56–0.86 s per call; the banner goes to stderr.
- fs routes work through the API.
- Exec framing: `02 "err-line\n" 01 "out-line\n" 03 03`.
- `GET /v1/sprites` returns `sprites` and `data`.
- hg-dev: `/dev/shm` 64 MB, 8192 MB RAM, Bun 1.4.4; Ollama at `/usr/local/lib/ollama` is 2.5 GB (CUDA 2.5 GB of it).
- Ollama blob GETs 307 to R2.
- fs routes need `workingDir`.
- Wilson bounds as in §3.3.

New in v2 (06:35–06:50 UTC):
- **fs API into /dev/shm:**
  - `PUT /v1/sprites/hg-dev/fs/write?path=/dev/shm/<probe>/in/x.txt&workingDir=/&mkdir=true&mode=0644` → 200;
  - `exec cat` read it back; `stat` showed `sprite:sprite`, dirs 755, file 644;
  - `fs/delete {recursive:true}` → 200 `{"deleted":[…],"count":1}`, and the directory was gone.
- **The Box access probe**, exactly as encoded in `FIXED_COMMANDS.box_access` and run on hg-dev with `BG_BOX_CONN` set: `status=404` + `{"error":"no box connection configured for this organization"}`. The same command prints the gateway's 403 words or the Box user's name once Box exists.
- **`binder_mount`** and **`cpu_stat`** run as encoded (hg-dev: `usage_usec 54945457735`).
- **`/v1/usage?start=2026-11-28T00:00:00Z`:**
  - the org reads `cpu_time_sec 0.0`, every storage byte-second 0.0, `last_recorded_at 06:24:40Z`;
  - `group_by=sprite` returns `[]`;
  - `/v1/usage/hg-dev` is all zeros;
  - `/v1/usage/bgx-glass-r-spike1` and `/v1/usage/bgx-glass-d-990001` (deleted) → `{"error":"sprite_not_found"}`;
  - `interval=day` → 400 `invalid_interval` (use `1d`).
- **`sprite list` at 06:35:** `bg-door`, `hg-dev`. The spike glass is gone.

New in v2.1 (09:25–09:30 UTC, read-only calls; `docs/facts/arch-contract-sync.md`):
- **`GET /v1/sprites/hg-dev/services/bg-desk`** → 200: the definition (`cmd`, `args`, `env`, `dir`, `needs` null) plus `state {name, status:"running", pid:2693, started_at:"…08:00:48.693355575Z", next_restart_at:"0001-01-01T00:00:00Z"}`. A missing service → 404 with the text `service not found: <svc>`. The list route returns an array of the same objects.
- **`/v1/gateway/list`** has the keys `available` (57 entries) and `connections`: 4 on hg-dev, an empty list on bg-door. v2's `gateway_list` printed 56 lines on hg-dev. The v2.1 command printed `anthropic`, `apify`, `ollama`, `pinecone` on hg-dev and nothing on bg-door, both exit 0.

## 11. Open questions for the user (afternoon; cutoff 16:00 UTC unless noted)

Done this morning (prod-setup.md): the restricted token on bg-door, the private GitHub repo, Bun on the laptop, and grants by label for the cloud connectors.

1. **The card (blocks Setup A).** Add Pay As You Go so bgx-desk can exist next to hg-dev and bg-door; the expected cost through judging is $3–10. Without it we film Setup B: no Pushover pages from the door, and no public URL.
2. **Box.**
   - Connect it through OAuth as a **separate "Break Glass" Box account** that collaborates only on the binder folder(s). Otherwise every write is authored by you, and the default scope exposes your whole Box.
   - Preferably two connections, Box-Binder (`bgx-glass-r-`) and Box-Demo (`bgx-glass-d-`), each with its own agent account. With one connection (`bgx-glass-`), the agent account may see only Demo Family while the public demo is open.
   - A paid plan (Personal Pro or a Business trial) for version history.
   - 2–3 free accounts for Ada, Ben and Mom (plus-addressed email) to run W6's 20-minute script.
3. **Pushover.** The account, the app and the connector (`name_prefix bg-door`), plus your user key and any relative's.
4. **TypeSafe.** The minimum credits and the connector (`sprite_labels ["bg-desk"]`).
5. **The real binder.** Consent, who is on call, and two 15-minute family drills (mode `drill`) before 20:00 UTC. If not, the video uses the Demo Family only, and the captions say `bgx-glass-d-…` and "can read: Demo Family".
6. **Filming.** The 5-second kitchen QR shot, faces, and which account posts to @flydotio.
7. **Before submitting.** Make the repo public (Pages and the code link need it). Do you want history rewritten to your GitHub noreply address first? Commit metadata carries your personal email.
8. **Optional.** Link (a "hotel for Aunt" request; drills deny it) and Ollama Cloud ($5).

**Claims to change in CHAMPION** (W7 applies them to the script and README):
- **Fly beats:**
  - "memory caps" (signature move 7) → drop.
  - "noNewPrivileges" → "services run under setpriv: NoNewPrivs 1, CapEff 0".
  - "bg-door · asleep · bgx-desk · asleep" → in Setup B the desk is hg-dev and never sleeps.
  - "Access window … Box version history agrees. Sprites usage agrees" → keep Box, drop Sprites usage; lifetime and cost come from the glass's cpu.stat.
  - "8 vCPU, 15.6 GiB" → "8 vCPU, 16 GB on a fresh glass".
- **Partner beats:**
  - "LB95 0.91 at n 34" → computed numbers only (68/70 → 0.902, or "not graduated").
  - "0.36 s vs about 41 s" → "0.49 s from memory vs 10.1 s live".
  - The hybrid-vs-dense chart → the margin chart.
  - "Weights arrived over the Sprites control plane" → only if S0.4 passes; otherwise "no public DNS after the binder arrives".
- **Data and stack:**
  - "St. Mary's" → "Northwestern Memorial" (the Demo Family is in Chicago).
  - "DuckDB" and "stdlib Python" → bun:sqlite and Bun.
  - Box `name_prefix: bgx-glass-r-` → as applied, unless two connections exist.
