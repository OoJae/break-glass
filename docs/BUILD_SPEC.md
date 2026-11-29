# Break Glass: build spec v1 (2026-11-29, architect)

Read with:
- `docs/strategy/CHAMPION.md`: the why.
- `docs/VERIFIED_FACTS.md` and `docs/facts/*.md`: measured facts. **They override this file.**
- `src/shared/contracts.ts`: every cross-boundary type, JSON schema and validator. **It is frozen.**
- `test/contracts.test.ts`: the contracts in executable form, including static checks on trust boundaries.

Terms:
- **airlock grade**: a field that is an enum, a const, a bounded int or an approved pattern, so it cannot carry free text.
- **display grade**: bounded web or config text shown on the drill page only.
- **free**: family-typed text, sent door → glass only.

The first two are enforced by `freeTextViolations()`. Each function named below is in contracts.ts unless a path is given.

---

## 0. Rules for builders

1. **Ownership.** Edit only your files (§5). Shared and frozen: `src/shared/contracts.ts`, `src/core/{gateway,ledger,sprite,util,schema}.ts`, `tsconfig.json`, `test/contracts.test.ts` and this file. If you need a new field that crosses a boundary, keep it inside your own module and list it in your final report; only the architect edits contracts.
2. **Imports.** Never import another workstream's module, except the factories named under "Exports" in §5. Everything else goes through the ports in contracts §11 (`Fleet`, `SpriteFs`, `BoxPort`, `Pager`, `JevPort`), injected from outside.
3. **Tests run offline by default**, using fixtures, fakes and `local:` directories. Run them on hg-dev, each workstream in its own directory `~/dev-w1` … `~/dev-w6`:
   ```
   COPYFILE_DISABLE=1 tar --no-xattrs -czf - --exclude node_modules --exclude .git . | sprite exec --stdin -s hg-dev -- bash -c 'rm -rf ~/dev-wN && mkdir -p ~/dev-wN && tar xzf - -C ~/dev-wN'
   sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/dev-wN && bun install && bun test <your prefixes> && bunx tsc --noEmit -p .'
   ```
   The working tree is shared. A tsc error in a file you don't own is someone's work in progress: report it, don't fix it. Every file you save must compile.
4. **Facts.** Write what you measure to `docs/facts/<wN>-<topic>.md`, your own file. Never edit `VERIFIED_FACTS.md`.
5. **Sprites** (§2.3):
   - Take a slot lock before you create a Sprite.
   - Delete every Sprite you create with `sprite destroy --force -s <name>`, then confirm it is gone.
   - On hg-dev, never touch checkpoints, policies or the `ollama` service.
6. **Credentials.** Never mint a token, PATCH or create a connector, or read the org token. The code guards are `fleetOpAllowed()` and `adminCallAllowed()`.
7. **Commits.** Commit only your files, with plain messages and no trailers. If `.git/index.lock` exists, wait and retry.
8. **Spend caps tonight:** Apify ≤ $1 in total (each run's `maxTotalChargeUsd` ≤ $0.10 unless the Actor's minimum is higher), Anthropic ≤ $5, Pinecone rerank ≤ 50 units.

## 1. The system on one page

```
 fridge QR / judge ─HTTPS─► DOOR  (bg-door; the laptop in dev)  no model · no PHI · Sprites token (prod) or `sprite api` (dev)
                              │ pager: webphones (SSE) | Pushover (gateway)        ops.db + ledger.db (bun:sqlite)
                              │ Sprites REST: create · policy · fs · services · exec · delete
                 ┌────────────┴──────────────────┐
                 ▼                               ▼
  GLASS bgx-glass-{r,d}-<id>             DESK bgx-desk (hg-dev in dev)
  Box (binder) is its only grant         Jev · Pinecone · Apify · Claude · local Ollama (web reader)
  egress api.sprites.dev only, read back egress api.sprites.dev, api.apify.com
  binder in /dev/shm · local Ollama      receives airlock-grade records only
  ~/bg/{in,out} ◄── courier in the door: fs/read → parseEnvelope → fs/write ──► ~/bg-desk/{in,out}
```

| Process | Entry | Runs on | Service name |
|---|---|---|---|
| door | `src/door/main.ts` (`dist/door.js` in prod) | laptop (dev), bg-door (prod) | `door` |
| glass | `src/glass/main.ts` → `dist/glass.js` | each glass | `glass` |
| desk | `src/desk/main.ts` → `dist/desk.js` | hg-dev (dev), bgx-desk (prod) | `bg-desk` |
| UI | `src/ui/public/**`, served by the door's `startServer` | door | – |
| CLI | `./break-glass` → `src/cli/main.ts` | laptop | – |

## 2. Topology and modes

### 2.1 Names (`glassName()`, `parseGlassName()`, `GLASS_NAME_RE`)

| Name | What | Created by | Deleted by |
|---|---|---|---|
| `bg-door` | the door (prod); public URL | `./break-glass init --prod` | the user only |
| `bgx-desk` | the desk (prod); private | `init --prod` | the user only |
| `hg-dev` | dev host and dev desk | exists | **never** |
| `bgx-glass-r-<id>[-n]` | the glass for a real incident | door birth | door at Resolve; the reaper after 8 h |
| `bgx-glass-d-<id>[-n]` | the glass for a drill or demo | door birth | door at Resolve; the reaper after 5 min (prod) or 10 min (dev) |
| `bgx-glass-d-9<W><nnnn>` | a builder's test glass, e.g. `bgx-glass-d-920001` (W2) | builder | builder, in `finally` |

- `<id>` is the incident id, `^[0-9]{4,6}$`. The door keeps a counter in ops.db, starting at 1001.
- `-n` is the birth retry number, 2 to 9. Box folders use the bare `<id>`.

### 2.2 Modes

| | DEV (tonight) | PROD (after the user approves) |
|---|---|---|
| Door host | Laptop: `BG_MODE=dev npx --yes bun@1.4.4 run src/door/main.ts` serves http://localhost:8080. Or `brew install oven-sh/bun/bun`. The laptop has Node 26 but no Bun | bg-door, service `door`, public URL |
| Sprites transport | `cli`: spawns `sprite api`, so the org token never leaves the CLI | `token`: restricted token in `/home/sprite/bg-door/secrets/token` (mode 0400) |
| Desk | hg-dev, `/home/sprite/bg-desk`, service `bg-desk` | bgx-desk, same path and service |
| Glass | Real Sprites, at most 1 live (`BG_MAX_GLASSES=1`, slot A) | Real Sprites, as capacity allows |
| Pager | `webphones` | `pushover`, plus webphones for judges |
| Box | `fake`: in-process on the glass, seeded with the Demo Family | `gateway`: Box-Binder / Box-Demo connections |
| Jev | `fixtures`; every number from them is `synthetic: true` | `live` |
| Shelf | `off` (`registry-phase` to test the model) | `push` |
| Connector policies | Untouched (`allow_all`; other agents use them). Invariants that depend on grants are reported as "not enforced (dev)" | Set once by `init` (§2.5) |
| Desk restore to golden | Never (hg-dev) | After every incident |
| Capacity | hg-dev + slots A and B | door + desk + 1 glass with hg-dev deleted, or more with a card |

The 2-Sprite degraded mode from CHAMPION §4.1 is not built. If hg-dev stays and there is no card, prod runs bg-door + glass with the desk on hg-dev (`BG_DESK=hg-dev`). That needs the desk connectors to allow hg-dev, which is the user's call (§10).

### 2.3 Dev capacity: slot locks on the laptop

The org cap is 3 Sprites and hg-dev holds one, which leaves 2 slots:
- **Slot A**: integration births. W1 has priority, then W2.
- **Slot B**: W5 soak and probes, plus one-off live checks by W2 and W3 (for example Box from a glass after 08:00).

```
mkdir -p /tmp/bg-slots && mkdir /tmp/bg-slots/A && echo "W1 $(date -u +%FT%TZ) bgx-glass-d-910001" > /tmp/bg-slots/A/owner   # take A; mkdir fails if taken
sprite list                                       # must show fewer than 3 Sprites before you create one
... create, test, then: sprite destroy --force -s bgx-glass-d-910001 && sprite list   # gone?
rm -rf /tmp/bg-slots/A                            # release
```

You may break a lock older than 30 minutes, but only after its Sprite is gone. Delete it first if it is a `bgx-glass-d-9*` test glass older than 30 minutes.

### 2.4 Backends and environment (`backendsFromEnv()`, `ENV`, `DEV_PRESET`, `PROD_PRESET`)

| Variable | Values | Dev default | Prod default | Read by |
|---|---|---|---|---|
| `BG_MODE` | dev, prod | dev | – | all |
| `BG_TRANSPORT` | cli, token | cli | token | door, CLI |
| `BG_PAGER` | webphones, pushover | webphones | pushover | door |
| `BG_BOX` | fake, gateway | fake | gateway | door, which writes it into incident.json for the glass |
| `BG_JEV` | fixtures, live | fixtures | live | desk |
| `BG_SHELF` | off, registry-phase, push | off | push | door, via incident.json |
| `BG_DESK` | hg-dev, bgx-desk, `local:<dir>` | hg-dev | bgx-desk | door (`local:` for tests) |
| `BG_DOOR_HOME` | dir | `~/.bg/door` | `/home/sprite/bg-door` | door |
| `BG_TOKEN_FILE` | path | – | `/home/sprite/bg-door/secrets/token` | token transport |
| `BG_FAMILY` | path | `$BG_DOOR_HOME/secrets/family.json` | same | door |
| `BG_GLASS_ROOT`, `BG_DESK_ROOT` | dir | `PATHS.glass.root`, `PATHS.desk.root` | same | glass, desk (tests use temp dirs) |
| `BG_MAX_GLASSES` | int | 1 | 2 | door |
| `BG_APPROVED_ADMIN` | `1` | never | set by the user only, for `init --prod` | CLI (`adminCallAllowed`) |
| `BG_BOX_CONNECTIONS` | `binder=<id>,demo=<id>` | – | set by `init` | door access probe (I-1) |
| `AGENT_HOME` | dir | door `$BG_DOOR_HOME/agent`, glass `/dev/shm/bg/agent` (RAM), desk `/home/sprite/bg-desk/agent` | same | ledger |

### 2.5 Paths and policies (`PATHS`, `GLASS_EGRESS`, `DESK_EGRESS`, `PRIVILEGES`, `RESOURCES`)

| Sprite | Network policy | Privileges (exec sessions) + services | Connector grants (prod, set by `init`; a PATCH replaces the whole policy, so send it complete) |
|---|---|---|---|
| bg-door | `DOOR_EGRESS`: api.sprites.dev | `{noNewPrivileges:true}` + `hardenedService` | Pushover: `name_prefix: bg-door` |
| bgx-desk | `DESK_EGRESS`: adds api.apify.com | same | TypeSafe, Pinecone (`blocked_endpoints:["*delete*"]`), Apify, Anthropic, Link (optional): `name_prefix: bgx-desk` |
| bgx-glass-r-* | `GLASS_EGRESS`, read back before the first write | same | Box-Binder: `name_prefix: bgx-glass-r-` |
| bgx-glass-d-* | Same. Registry-phase: phase A first (§4.5), then `GLASS_EGRESS` | same | Box-Demo: `name_prefix: bgx-glass-d-` |
| hg-dev | never changed | never changed; its `bg-desk` service is still hardened | `allow_all` (dev) |

Notes (MEASURED in `docs/facts/spike-fleet.md`, which overrides CHAMPION signature move 7):
- **The privileges policy constrains exec sessions only.** Services run with `NoNewPrivs 0` and can `sudo` to root.
  - Every service (glass, desk, door, ollama) is therefore defined with `hardenedService()`: `setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all <cmd>`. That gives `NoNewPrivs 1` and `CapEff 0`, and sudo is refused.
  - Apply the policy once, before the first service, and **never change it on a live Sprite**: a change restarted the environment or killed every service.
- **The memory policy is accepted but not enforced.** Births skip it, and nothing may claim a memory cap.
- The network policy applies live with no restart, and holds against root.
- hg-dev has 8 GiB of RAM and a 64 MB `/dev/shm`. A fresh Sprite reports 16 GB MemTotal. Bun is at `/.sprite/bin/bun` (1.4.4); `cmd:"bun"` resolves to it in services. Ollama is not preinstalled on a fresh Sprite.
- A cold Sprite is suspended with its RAM kept (`/dev/shm` survives). The glass holds its Tasks lock for the whole incident.

### 2.6 When the connectors arrive (≈ 08:00 UTC)

| Connector | Until it arrives | Switch | Owner | First live check |
|---|---|---|---|---|
| Pushover | webphones | `BG_PAGER=pushover` | W1 | `POST /1/users/validate.json` with the builder's key; one priority-0 DRILL page; one priority-2 page to the builder's phone (receipt, then ack) |
| Box | fake | `BG_BOX=gateway` | W2 (W6 seeds the Demo Family through a seeding glass) | From a slot-B test glass: whoami, `findRoot("Demo Family")`, upload, new version, versions, DELETE refused. Box denies every Sprite by default (§10 Q3) |
| TypeSafe (Jev) | fixtures (synthetic) | `BG_JEV=live`, then record fixtures | W3 | `scripts/smoke-jev-pinecone.ts` on hg-dev |
| Link (optional) | TM decisions are ASK pages with no Link call | – | W3 | `listPaymentMethods()`; one test spend request, denied |

---

## 3. Data contracts (all in `src/shared/contracts.ts`)

### 3.1 incident.json (`IncidentFile`, `V.incident`)

- **When.** The door writes it to `PATHS.glass.incident` after the egress read-back and before the service starts.
- **Validation.** The glass validates it with `V.incident.check`. If it fails, the glass writes status `{phase:"failed", error:"incident_invalid"}` and does nothing else.
- **Fields:**
  - `box.root` = `BINDER_ROOT_FOR[mode]`, so a drill can never name "Family Binder".
  - `fake_edits` is non-empty only for drills on the fake Box.
  - `bundle_sha256` is the sha256 of the pushed `glass.js`; the glass checks its own.
  - `limits` holds `maxAgeS()`, `BOXMOUNT_POLL_MS` and `SHM_BUDGET_BYTES`.

### 3.2 The airlock: /in and /out

**Files**

- The format is `<dir>/<seq:6 digits>-<kind>.json`; build and parse names with `envelopeFileName()` and `parseEnvelopeFileName()`.
- Writers write `<name>.tmp`, then rename it (`fs.renameSync` locally; `POST /fs/rename` through the API, MEASURED). Readers ignore every other name.
- `seq` counts per writer per directory: it starts at 1 and goes up by 1. After a restart, continue from the highest seq present + 1.

**Envelope**

- Shape: `{v:1, seq, kind, incident_id, from, at, body}`.
- Size limit `maxEnvelopeBytes()`: 16 KiB by default; 64 KiB for decisions and shelf_ready; 256 KiB for deck.
- `incident_id` may be null only for incident-less desk traffic.

**Single entry point.** Every reader calls `parseEnvelope(direction, bytes, fileName)` (size, UTF-8 JSON, name/content agreement, then `validateEnvelope()`, which also runs `decisionIssues()` and `timelineEventIssues()`). It then checks two more things:
- `domainIssues(BODY_SCHEMAS[d][k], body, {role, place})`: every role and place belongs to the family;
- that `incident_id` equals the incident of the Sprite it came from.

| Direction | Kind | Body type | Grade | The courier routes it to |
|---|---|---|---|---|
| glass_out | status | `GlassStatus` | airlock | UI `glass_status`. On phase `er_sheet`, a ledger `birth` row with step `er_sheet` |
| glass_out | needs | `NeedsBody` | airlock | `desk_in.needs` (same body, new seq) |
| glass_out | roster | `RosterBody` | airlock | The door's paging order, and `desk_in.roster` |
| glass_out | answer_ready | `AnswerReady` | airlock | UI `answer`, timeline `question_answered` |
| glass_out | postmortem_ready | `PostmortemReady` | airlock | The door's resolve flow |
| glass_in | event | `TimelineEvent` | airlock | The glass writes one Box file per event (§3.4) |
| glass_in | question | `QuestionBody` | **free** | The glass's local model. The door keeps it in RAM and never logs it |
| glass_in | resolve | `ResolveBody` | airlock | The glass writes the postmortem |
| glass_in | shelf_ready | `ShelfReady` | config | The glass verifies and starts the shelf |
| glass_in | fake_edit | `FakeEditBody` | airlock | `FakeBoxPort.applyEdit()` (fake Box, drills only) |
| desk_in | session | `SessionBody` | airlock | The desk. It is the first file of every incident |
| desk_in | needs, roster | as glass_out | airlock | The desk's dial |
| desk_in | verdict | `VerdictBody` | airlock | Dial stats and lessons |
| desk_in | ops_lessons | `OpsLessonsBody` | airlock | Desk lessons, then Pinecone |
| desk_in | logistics_query | `LogisticsQuery` | airlock | City memory, then the sommelier |
| desk_in | labels | `LabelsBody` | airlock | Calibration |
| desk_in | dial_state | `DialStateBody` | airlock | The desk (prod: replayed after a golden restore) |
| desk_out | decisions | `DecisionsBody` | airlock | The pager, after `decisionIssues()` = []; also UI `decision` and the timeline |
| desk_out | logistics_answer | `LogisticsAnswer` | **display** | UI `logistics` only. Never paged, never sent to the glass |
| desk_out | lessons_stored | `LessonsStored` | airlock | UI, timeline `lessons_kept` |
| desk_out | desk_status | `DeskStatus` | airlock | UI bill |
| desk_out | deck | `DeckBody` | airlock | UI label page (P1) |

The courier, in `src/door/airlock.ts` (W1):

```
every 500 ms while an incident is live (otherwise every 2 s), glass and desk polled in parallel:
  entries = fs.list(outDir); take names matching ENVELOPE_FILE_RE with seq > cursor, in ascending seq order
  for each: bytes = fs.read(path); r = parseEnvelope(direction, bytes, name)
            and domainIssues(...) = [] and r.value.incident_id === this Sprite's incident
    ledger kind "airlock" with data {public: AirlockCrossing}: bytes, fieldPaths(body), sha256, verdict, issues
    on reject: quarantine (advance the cursor, forward nothing, banner "airlock rejected <kind>")
    on pass: route per the table; desk_in writes get a new seq and are published by .tmp + rename
  persist the cursor in ops.db
```

Covert channel, named: glass_out carries only enums, bounded ints and timestamps. That is at most about 200 bits per status record. The glass writes ≤ 1 status per 2 s and ≤ 100 glass_out files per incident.

### 3.3 Decision records and the autonomy dial (`DecisionRecord`, `DIAL`, `decisionIssues()`, `wilsonLowerBound()`)

**Fields:** `{decision_id, step, tier, p, decision, reason, template_id, slots, to, on_yes, stats, judgment}`.

| Decision | `template_id` | `slots` | `to` | `on_yes` |
|---|---|---|---|---|
| auto | `STEPS[step].action_template` | the action's slots | the action's recipients | null |
| ask | `"ask_yes_no"` | `{step}` | `[approver]` | `{action template, slots, to}` |
| TM ask | `"link_request"` | `{role, amount_usd}` | `["self"]` | null (approval happens in the Link app) |
| skip | null | `{}` | `[]` | null |

**Dial bands:**
- p < 0.3 → skip;
- 0.3 ≤ p ≤ 0.7 → ASK, unless the reason is `not_needed`;
- 0.7 < p < τ (0.85) → ASK;
- p ≥ τ → AUTO only if the step has graduated.

**Graduation** needs, among family-labeled judgments of the step with p ≥ τ, n ≥ 30 and a Wilson 95% lower bound ≥ 0.90. MEASURED arithmetic: 34/34 gives 0.898 and 35/35 gives 0.901, so graduation needs ≥ 35 labels, all "yes". The CHAMPION table's "LB95 0.91 at n 34" cannot happen. The UI shows computed numbers only.

T2 steps also need ≥ 3 drill verdicts of "yes". T3 and TM never run AUTO. The door re-runs `decisionIssues()` and drops any decision that fails (defense in depth).

**Recipients:**
- ASK approver: `needs.on_call[0]`.
- `notify_relative`: `needs.notify`.
- T2 actions: the first role in `DeskConfig.roles` whose `can` covers the need (pets, school, overnight_bag), skipping `on_call[0]`.
- TM: `self`.

**One Jev call per incident** (W3):
- State: the session plus needs (typed).
- Questions:
  - the 7 step nouls (`STEPS[s].noul`);
  - a `playbook` choice over `PLAYBOOKS` with `orders: 2`, plus `playbook_o3` as a third order (seed + 1);
  - a `none_fits` noul;
  - an `urgency` score from 0 to 4.
- Log key: `state_hash` = sha256(stableStringify(state)), `spec_hash` = sha256(stableStringify(questions)), and the response's `model`.

**Label budget.** The family labels 150 judgments: 2 graduation decks of 40 items each (`notify_relative` and `pharmacy_lookup`, p ≥ τ), plus 1 calibration deck of 70 items stratified by p.

### 3.4 Timeline events (`TimelineEvent`, `EVENT_REQUIRED`, `EVENT_TEXT`, `renderEventText()`, `timelineFileName()`)

The door numbers events `n` = 1..999 per incident and writes `glass_in.event`. For each event, the glass writes `Incidents/<id>/<timelineFileName(n,type)>`, for example `007-page-acked.md`:

```
---
event: 7
type: page_acked
at: 2026-11-29T08:07:41Z
role: child_b
latency_s: 34
---
02:07:41 · Ben acknowledged after 34 s.
```

- Front matter: `event`, `type`, `at`, then the present `EVENT_FIELDS` in order.
- Body: `renderEventText(ev, ctx)`. The door sends the same line to the UI in a `timeline` event.

| Event | When the door emits it |
|---|---|
| incident_opened, page_sent | At the scan (before the birth; queued in glass `in/` after incident.json) |
| glass_born, egress_locked | After create, and after the read-back |
| er_sheet_written | Glass status phase `er_sheet` (`latency_s` = since the PIN) |
| page_acked, page_escalated | Pager receipts and acks |
| plan_changed, roster_updated | glass_out roster with `source:"plan_edit"` |
| decision_auto, ask_sent, ask_answered | Desk decisions and ASK verdicts |
| logistics_found, lessons_kept | Desk answers |
| model_ready, question_asked, question_answered | Glass status and answer_ready |
| resolve_requested, postmortem_written | The resolve flow |

### 3.5 Page templates (`PAGE_TEMPLATES`, `renderPage()`, `validatePageSlots()`)

| Template | Slots | Priority | Ack link |
|---|---|---|---|
| incident_open | rank, place, local_time | emergency | yes |
| escalation | role, minutes | emergency | yes |
| er_sheet_ready | – | normal | – |
| notify_relative | place, with_role | normal | – |
| ask_yes_no | step | normal | yes/no links |
| auto_done | step | normal | – |
| pet_care, school_pickup | time | normal | yes/no links |
| overnight_bag | place | normal | yes/no links |
| logistics_ready | need, place | normal | info link |
| reminder | step | normal | – |
| link_request | role, amount_usd | normal | – |
| resolved, glass_lingered | minutes | normal | – |
| lockout_alert | local_time | emergency | – |

Rules:
- Text is rendered only by `renderPage()`, and every page is ≤ 1024 characters (tested at worst case).
- Drills get the `DRILL · ` prefix.
- Pushover priority: 2 only for an emergency template in a real incident, with `retry:60, expire:1800`. Everything else is priority 0.
- Never retry a 4xx unchanged: Pushover blocks the gateway's shared IP after repeated failures.

### 3.6 The binder in Box (`classifyBinderPath()`, `agentMayWrite()`, `parseRecordMd()`, `parsePlanMd()`)

Paths are relative to the root (`Family Binder/` real, `Demo Family/` demo):

| Path | Owner | Written by |
|---|---|---|
| `README.md`, `plan.md`, `medical/<person>.md`, anything else | human | the family, in plain words |
| `records/<person>.record.md` | agent | the glass, only after a human approves a proposal |
| `records/sources/<person>.source.md` | agent | the glass: a verbatim copy of the medical file the record was verified against |
| `Proposals/P-NNNN-<person>.md` | agent (a human ticks the box) | the glass's local model, P2 |
| `Incidents/<id>/er-sheet.md` | agent | the deterministic renderer |
| `Incidents/<id>/NNN-<event-type>.md` | agent | the timeline writer |
| `Incidents/<id>/answers/qNN.md` | agent | the local model |
| `Incidents/<id>/postmortem.md`, `Drills/<id>/review.md` | agent | the resolve flow |

The glass writes Box only through a guard that refuses any path where `agentMayWrite()` is false.

**Record file.** The full grammar is in the contracts.ts §10 comment; `parseRecordMd()` is the validator.
- Front matter: `record: v1`, `person`, `display_name`, `verified_by`, `verified_at`; optionally `source_sha1`, `source_version`, `proposal`.
- Sections from `RECORD_SECTIONS`. Entries look like `- head | key: value | …`, with the keys allowed per section in `RECORD_KEYS` and enum values in `RECORD_ENUMS`.

**plan.md.** Plain words, with optional structured sections that `parsePlanMd()` reads: `## On call` (`1. Ada — child_a`), `## Places`, `## Needs`, `## Notify`, `## Agent may do alone`. The glass compiles the roster and needs in this order:
1. The structured sections, if `## On call` has entries.
2. Otherwise, if the model is ready, the local model with a JSON-schema `format` over the roster/needs shape. Names are mapped to roles through `incident.roster`; unknown names are dropped.
3. Otherwise, the door's cached roster from incident.json.

The prose binders in `test/fixtures/binders/` (built for the M5 benchmark; not owned by any workstream here; read-only) exercise step 2.

**ER sheet** (`Incidents/<id>/er-sheet.md`; W2 `renderErSheet()` is pure). It is built from the verified record, the `plan.md` on-call order and verbatim quotes. **No model text.**

```
---
sheet: er-v1
incident: "1207"
subject: dad
generated_at: <ISO>
generated_by: <glass name> · deterministic renderer · no model
records: dad.record.md v4 · verified by Ben · 2026-11-28
---
# ER SHEET · <display_name> ("<subject label>")

> **Call 911 first.** Assembled by code from records the family verified. No AI wrote this page.

## Allergies                 - **penicillin**: hives (moderate)            ("- none recorded" when empty)
## Medications               | Medication | Dose | Schedule | For | Flag |  (anticoagulant and insulin flags in bold)
## Conditions · ## Devices · ## Directives · ## Identifiers · ## Care team · ## Insurance · ## Emergency contacts
## On call tonight           1. Ada (child_a)
## Not yet verified (quoted verbatim)
> **Mom · 2026-11-28 · medical/dad.md v7** (her words, not yet verified)
> Started lisinopril 10mg daily.

Sources: <root>/records/dad.record.md v4 · medical/dad.md v7 · plan.md v6
```

- The sections always appear in that order.
- **"Not yet verified"** shows the lines of the current `medical/<person>.md` that are not in `records/sources/<person>.source.md` (a line diff). They are quoted byte for byte, with the version's `modified_by` name, date and version.
- With no source file, that section says so and quotes nothing.
- Same inputs and clock give byte-identical output.

**Proposal (P2).**
- Format: front matter `{proposal, person, status: open|applied|rejected, base_record_version, source_sha1, drafted_by, drafted_at}`, the line `- [ ] Approve: tick this box in Box to apply the change below.`, then `## Add`, `## Remove` and `## Quoted from medical/<person>.md vN (<author>, <date>)`.
- **Approved** when the current version has `- [x] Approve` and was modified by someone other than the agent (or its sha1 is not one the agent wrote).
- **Apply**:
  1. Write the record with `proposal`, `verified_by` = that human, `verified_at`, and `source_sha1`.
  2. Write the source copy.
  3. Set `status: applied`, using `ifMatch`.

**Answer** (`answers/qNN.md`):
- Front matter: `{question_id, asked_at, model, cites}`.
- Body:
  - `Q:` with the question verbatim;
  - `A:` with the model's answer;
  - `Sources:` with files and versions;
  - the label "Answered by a local model on a computer with no internet. Check the sources."

**Postmortem.**
- A deterministic summary: times to first ack and to the ER sheet, ASKs and verdicts, escalations, and lessons kept.
- Optional local-model prose, labeled as such.
- For drills, the same summary goes to `Drills/<id>/review.md`.

### 3.7 Door ↔ UI (`API_ROUTES`, `API_SCHEMAS`, `UI_EVENT_TYPES`, `UI_EVENT_SCHEMAS`, `validateApi()`, `validateUiEvent()`)

**Routes.** All routes are in `API_ROUTES`: method, path, request and response schema names, and auth.

| Status | Error codes |
|---|---|
| 200/201/202 | success |
| 400 | `bad_request` (with `issues`) |
| 401 | `bad_capability`, `bad_pin` (with `tries_left`) |
| 403 | `forbidden`, `expired` |
| 404 | `not_found` |
| 409 | `busy`: the incident is not in a state for this action (e.g. resolve twice). A second scan during a live real incident instead returns **200 `ScanResponse` for that incident**, and no second glass is made |
| 423 | `locked` |
| 429 | `queue_full`, `rate_limited` (with `retry_after_s`) |
| 503 | `not_available` |
| 500 | `internal` |

**Tokens** (signed links, `SignedLinkPayload`):
- Format: `base64url(JSON payload) + "." + base64url(HMAC-SHA256(key, payload part))`. The key is 32 random bytes at `$BG_DOOR_HOME/secrets/hmac.key` (mode 0400).
- Expiry: ack and ask links 2 h; resolve links 12 h; drill session 15 min; phone 30 min.

**Limits:**
- PIN: 5 wrong tries per hour per family → 423 for an hour, plus a `lockout_alert` page.
- Demo drills: one at a time; queue ≤ 5; one per IP per 5 min.
- Live Apify runs: one per 10 min, globally.
- Questions: ≤ 10 per drill.

**CORS.** `POST /api/scan` allows the GitHub Pages origin from family.json, or `*` in dev.

**SSE.** `/events` carries ledger `row` events (existing) and UiEvents sent with `emit(type, payload)`; the data is `{type, t, ...payload}`. `/phone/:token/events` carries only that phone's `page` and `ack` events.

### 3.8 Ledger kinds (`LEDGER_KINDS`, `LEDGER_PUBLIC_SCHEMAS`, `validateLedgerData()`)

Break Glass payloads go under `data.public`, which the existing `publicRow()` already exposes. They never contain medical data, question text or secrets.

| Kind | Payload | Written by | Feeds |
|---|---|---|---|
| incident | opened / resolved / failed / preempted | door | M1, M12 |
| birth | one row per `BIRTH_STEPS` step: ms, t_ms since the PIN, attempt, error | door | M1 (p50/p95 PIN → er_sheet, create, confirm_404), failure taxonomy |
| page, ack | the template, t_ms, latency | door | M1 (PIN → first page), M12 |
| airlock | `AirlockCrossing` | door courier | M9 (bytes and field names by destination) |
| reap | sprite, age, reason | door | M1 reaper events |
| proof | `ProofResult` without the transcript | door | video beat 0:68 |
| shelf | chunks, bytes, ms, sha_ok | door | M1 shelf push |
| access | caller, phase, status | door | M2 (403 → 200 → 403) |
| call, judgment, decision, memory, … | existing core kinds | all | bill, M6–M8 |

### 3.9 Config files

| File | Schema | Lives | Made by |
|---|---|---|---|
| family.json | `FamilyConfig` / `V.family` | `$BG_DOOR_HOME/secrets/family.json`. The demo copy is `demo/family.demo.json`; a real family's file is never committed | W5 `init` (W6 writes the demo) |
| desk.json | `DeskConfig` / `V.deskConfig`: roles and places, no names of people | `PATHS.desk.config`, pushed at deploy, never during an incident | W5 `deploy desk` (W6 writes `demo/desk.demo.json`) |
| fakebox seed | `FakeBoxSeed` / `V.fakeBoxSeed` | `demo/binder.seed.json`, pushed to `PATHS.glass.fakeSeed` | W6 |
| shelf manifest | `ShelfManifest` / `V.shelfManifest` | `PATHS.door.shelf/manifest.json` | W1 |
| metrics | `MetricsReport` / `V.metrics` | `docs/metrics/metrics.json`, the door's `PATHS.door.metrics`, the desk's `reports/metrics.json` | W5 (W3 writes the desk records) |

---

## 4. Pluggable backends

### 4.1 Sprites transport: `cli` | `token` (`src/core/fleet.ts`, W1)

```ts
export function createFleet(transport: SpritesTransport, actor: FleetActor, opts?: { mode?: BgMode; approvedAdmin?: boolean }): Fleet;
export function cliTransport(opts?: { bin?: string; concurrency?: number }): SpritesTransport; // laptop only; ≤ 4 spawns at once
export function tokenTransport(opts?: { tokenFile?: string; api?: string }): SpritesTransport;   // bg-door; reads the token once, never logs it
export function transportFromEnv(env?: Record<string, string | undefined>): SpritesTransport;
export function fleetFs(fleet: Fleet, sprite: string): SpriteFs;
export function localFs(): SpriteFs;                                                             // node:fs; tests and BG_DESK=local:
export function parseExecFrames(body: Uint8Array): { stdout: string; stderr: string; exitCode: number | null };
// Keep `export const GATEWAY_ONLY_POLICY`. The old `fleet` object has no importer in tracked code; re-grep before you remove it
```

Every request first calls `fleetOpAllowed(actor, name, op, service)` and `adminCallAllowed(actor, method, path, {mode, approved})`. A refusal throws before anything is spawned or fetched.

| Fleet method | REST call (`workingDir=/` is required) | Measured |
|---|---|---|
| list(prefix) | `GET /v1/sprites?prefix=&max_results=500` | The body has both `sprites` and `data` arrays |
| get | `GET /v1/sprites/{n}`; 404 → null | 404 in 0.56 s through the CLI |
| create | `POST /v1/sprites {name, url_settings:{auth:"sprite"}}` → 201. After a timeout, `GET` by name; never re-POST (that returns 409) | 0.35 s server est., 0.89 s from the laptop; 400 for uppercase names |
| destroy | `DELETE /v1/sprites/{n}` → 204, then `GET` every 1 s until 404 (≤ 30 s) | – |
| exec | `POST /v1/sprites/{n}/exec?cmd=…&cmd=…[&stdin=true][&env=K=V][&dir=]`; the body is stdin (≤ 10 MiB) | 200, octet-stream frames: `0x01`+stdout, `0x02`+stderr, `0x03`+1 byte exit code. No length prefix, so commands must print text |
| readFile | `GET …/fs/read?path=&workingDir=/`; 404 → null | Missing file → 404 JSON |
| writeFile | `PUT …/fs/write?path=&workingDir=/&mkdir=true&mode=0644`, octet-stream body ≤ 16 MiB | 200 `{path,size,mode}`. Exactly 16 MiB passes; 16 MiB + 1 B → **502 after 12 s** (not the documented 413) |
| listDir | `GET …/fs/list?path=&workingDir=/` | `{path, entries:[{name,path,type,size,mode,modTime,isDir}], count}` |
| rename | `POST …/fs/rename {source,dest,workingDir:"/",asRoot:false}` | 200 |
| remove | `DELETE …/fs/delete {path,workingDir:"/",recursive,asRoot:false}` | 200 `{deleted,count}` |
| set/getPolicy | `POST` (→ 204) / `GET …/policy/{network,privileges,resources}` | network: live, no restart. privileges: once, before the first service |
| putService | `PUT …/services/{svc}?duration=1ms` with body `hardenedService(...)` | **Defines AND starts the service.** `duration` is a Go duration string; `1`, `0` and `0s` fall back to 5 s. Re-PUTting an identical running service returns a "use restart" message |
| start/stopService | `POST …/services/{svc}/start?duration=1ms` or `/stop` (NDJSON) | `start` on a running service is a no-op |
| checkpoint | `POST …/checkpoint {comment}` (NDJSON; read `vN` from the complete event) | 177 ms on a quiet disk |
| restore | `POST …/checkpoints/{id}/restore` | 8.6 s. **A missing id returns HTTP 200** with `{"type":"error"}` inside the NDJSON: parse the stream |
| usage | `GET /v1/usage?start=…` | unrestricted token (laptop) only |

**CLI transport** (MEASURED 0.56–0.86 s per call):

```
sprite api '<path>?<query>' -- -X <METHOD> -sS -o <tmp>/body -D <tmp>/headers -w '__BG_STATUS__%{http_code}' [-H 'content-type: <ct>'] [--data-binary @-]
```

- The body goes in on stdin. Parse the status from the marker on stdout.
- stderr carries `Calling API: …` and `URL: …`; ignore it.

**Token transport:** `fetch("https://api.sprites.dev"+path, {headers:{authorization:"Bearer "+token}})`.

Both transports record the path only in the ledger, never a body or the token.

**Stalls (MEASURED).** About 4% of per-Sprite REST calls stall for 9–11.5 s and then succeed (12 of 280 calls, in 7 of 20 births). Births with no stall take 2.5 s from birth to healthy (server est.); the p95 is 24 s.
- Give idempotent calls a 3 s client timeout with one retry: policy POST/GET, fs/write of the same bytes, services PUT, idempotent execs, GETs. Whether a retry helps is UNTESTED; measure it and record the result in `docs/facts/w1-*.md`.
- Never retry a create; GET by name instead.

### 4.2 Pager: `webphones` | `pushover` (`Pager`; `src/door/pager/*`, W1)

```ts
export function createPager(backend: PagerBackend, deps: { emit: (type: string, payload: Record<string, unknown>) => void; family: () => FamilyConfig }): Pager;
```

- **webphones.** `send` emits `page` to `/events` and to the role's `/phone/:token/events`; the receipt is `{receipt:null}`. `status` turns acked when that role's ack link is hit.
- **pushover.**
  - Send with `call("pushover", "/1/messages.json", {method:"POST", json:{user, title, message, priority, retry?, expire?, url, url_title}, retries:0})`.
  - Poll `GET /1/receipts/{r}.json` every 10 s for priority 2; read `acknowledged` and `acknowledged_at`.
  - Enrol with `POST /1/users/validate.json`.
  - Send no app `token` field. If the gateway requires one, record that in `docs/facts/w1-pushover.md`.
- **Escalation** (the same for both backends):
  1. At the scan, page every on-call role at once with its rank.
  2. Re-ring each unacked role every 60 s. For webphones the door does this; Pushover's own priority-2 retry does it otherwise.
  3. After 3 min with no ack from #1, send the others an `escalation` page.
  4. Stop at 30 min.

### 4.3 Box: `fake` | `gateway` (`BoxPort`, `FakeBoxPort`)

```ts
// src/glass/box-gateway.ts (W2), over src/partners/box.ts
export function createGatewayBox(opts?: { actor?: string }): BoxPort;
// src/demo/fakebox.ts (W6)
export const createFakeBox: CreateFakeBox;
```

Both must pass the same semantics table. W6 tests the fake against it, and W2 tests the adapter against box.ts fixtures:
- A same-named write creates a new version: `version_number`+1 and a new etag.
- A stale `ifMatch` throws an error named `BoxStaleWriteError`, and nothing is written.
- `tryDelete` → `{status:403, refused:true}`.
- `findRoot` returns only the shared root and never creates one.
- `modified_by` is the agent for writes, and the human for `humanWrite` and `applyEdit`.
- The fake keeps history (`history_available:true`) and persists under `persistDir`.

In the glass, the fake lives in RAM (`PATHS.glass.fakebox`). The door never reads it.

### 4.4 Jev: `fixtures` | `live` (`JevPort`; `src/desk/jev-backend.ts`, W3)

```ts
export function createJev(backend: JevBackend, opts?: { fixturesDir?: string; record?: boolean }): JevPort;
```

- **live** calls `src/partners/jev.ts`. With `record`, it also writes `test/fixtures/jev/<state_hash:16>-<spec_hash:16>.json`, the raw `SystemOneResponse`.
- **fixtures** loads by that key. A missing key gets deterministic synthetic answers from `prng(seedOf(key+question))`, with `model:"fixtures"`. Every metric computed from them is `synthetic:true`.

### 4.5 Model shelf: `off` | `registry-phase` | `push`

- **off.** Glass status `model:"off"`; Ask-the-binder returns 503 `not_available`; the ER sheet is unaffected.
- **registry-phase** (dev; the model can only arrive before any PHI). MEASURED on a fresh egress-open Sprite: **about 107 s and 4.18 GB** in total (install 12.2 s, pull at 31 MB/s), and the lock afterwards applies live with no restart.
  1. Birth sets no network policy yet. The door runs `bash -c 'sudo apt-get install -y zstd && curl -fsSL https://ollama.com/install.sh | sh'` as an exec, **before** the privileges policy, because it needs root.
  2. The door applies the privileges policy, pushes the bundle and incident.json (`shelf.backend: "registry-phase"`), and starts the glass service.
  3. The glass starts a hardened `ollama serve` child and pulls the model. Meanwhile its binder gate stays shut: the self-check requires that **both** example.com and registry.ollama.ai fail to resolve, and they still resolve.
  4. When status shows the model as `loading|ready|failed` (or after 150 s), the door applies `GLASS_EGRESS` and reads it back.
  5. The self-check now passes and the glass mounts the binder.

  If the runtime is pushed instead, use `GLASS_EGRESS_REGISTRY_PHASE` for phase A. Pushing from the laptop runs at only 0.33–0.46 MB/s (MEASURED): the CPU runtime is 82.5 MB (45 MB binary + 37.5 MB of `libggml-*` CPU libraries), so that is about 3–4 min. The ER sheet budget does not apply in this mode, and the honest claim is "no public DNS after the binder arrives".
- **push** (prod):
  - **Push.** After the service is up and in parallel with the ER sheet, the door writes 16 MiB chunks to `PATHS.glass.shelf/<path>.partNNNN` (`chunkName()`, 4 in parallel). Then it writes `glass_in.shelf_ready` with the manifest.
  - **Glass side.** The glass concatenates the chunks, checks sha256 and chmods the files. It starts `ollama serve` as a child process with `OLLAMA_HOST=127.0.0.1:11434` and `OLLAMA_MODELS=PATHS.glass.ollama/models`, warms the model with one 1-token chat, and reports `model:"ready"`.
  - **Building the shelf.** At init, bg-door fetches the runtime (the release tarball, keeping only the CPU files) and the blobs itself, by plain HTTP with temporary egress. No ollama process runs on the door, and nothing goes through the laptop.
  - **Throughput.** Door → glass speed inside Fly is UNMEASURED until a restricted token exists; that is the S0.4 measurement W1 must make. The fallback to beat is the measured registry phase (107 s).

  Sizes (MEASURED): qwen3:4b-instruct blob 2,497,280,480 B, qwen3:1.7b 1296 MiB, nomic-embed-text 274 MB. With the default model the CPU-only shelf is about 2.58 GB, or about 155 chunks.

---

## 5. Workstreams (disjoint ownership)

The prefix you pass to `bun test` must match only your own tests.

### W1 door

**Owns**
- `src/core/fleet.ts` and `src/door/**`:
  - `main.ts`, `config.ts`, `opslog.ts`, `auth.ts` (capability, PIN, lockout), `tokens.ts` (HMAC);
  - `incidents.ts`, `birth.ts`, `reaper.ts`, `airlock.ts`, `desk.ts`, `roster.ts`;
  - `pager/{index,webphones,pushover,escalation}.ts`;
  - `shelf.ts`, `proof.ts`, `api.ts`, `computers.ts`, `bill.ts`, `lessons.ts`.
- Tests and docs: `test/door.*.test.ts`, `test/fleet.*.test.ts`, `test/fixtures/door/**` and `docs/facts/w1-*.md`.

**Exports**
```ts
// §4.1 (src/core/fleet.ts) and §4.2 (src/door/pager/index.ts), plus:
export interface DoorHandle { url: string; stop(): Promise<void> }
export function startDoor(opts?: { env?: Record<string, string | undefined>; fleet?: Fleet; pager?: Pager; now?: () => Date; port?: number }): Promise<DoorHandle>;
// bun run src/door/main.ts [serve | selftest-drill]
```

**Depends on**
- Contracts, core, and `startServer`/`emit` from `src/ui/server.ts` (signatures frozen).
- `dist/glass.js` from W5's `bundle`. Until then, build it with `bun build src/glass/main.ts --target=bun --outfile dist/glass.js`, or use a stub glass in tests.
- `demo/family.demo.json` and `demo/binder.seed.json` from W6. Until then, use your own `test/fixtures/door/`.

**Milestones**
- **M0, first, because others wait on it:** fleet.ts transports, guards and exec framing, with tests. Commit it alone as soon as it is green.
- **M1:**
  - offline: auth, incidents, webphones pager, the scan/drill/computers/phones/ack/q routes;
  - birth and delete over a fake Fleet, the courier over `localFs`, the reaper.
- **M2:** a live dev drill in slot A. The laptop door creates a real `bgx-glass-d` (fake Box), gets status `er_sheet`, resolves, and confirms 404.
- **M3:** the desk link (hg-dev), decisions turned into pages and ASK links, escalation, lessons at Resolve, proof checks, the bill.
- **M4:** shelf push and registry-phase, Pushover (08:00), the prod transport and access probes.

**Acceptance**
```
bun test test/door test/fleet && bunx tsc --noEmit -p .          # on hg-dev
BG_MODE=dev npx --yes bun@1.4.4 run src/door/main.ts selftest-drill
# on the laptop, holding slot A: exits 0, prints PIN→ER-sheet ms, and leaves no bgx-glass-* in `sprite list`
```

Required tests:
- Birth order: the egress set and its read-back happen before any `writeFile` (I-2). Privileges are set once, before `putService` (I-25), and every `putService` body passes `isHardened` (I-24).
- Stalls: idempotent calls time out at 3 s and retry once; a create that times out is resolved by a GET by name, never a second POST.
- A restore stream containing `{"type":"error"}` is treated as a failure even when the HTTP status is 200.
- A read-back mismatch destroys the glass and retries as `-2`.
- Delete is confirmed by a 404.
- The reaper honors `maxAgeS` (fake clock).
- 5 bad PINs → 423 plus `lockout_alert`.
- A forged or expired HMAC → 403.
- Courier: pass, forward, quarantine, `domainIssues`.
- Decisions that fail `decisionIssues` are dropped.
- The question is never persisted (byte scan of ledger.db, its WAL, ops.db and `$BG_DOOR_HOME/**`, as in `test/link.test.ts`).
- A drill cannot create `-r-`, and a real scan preempts demo glasses.
- The guard throws before spawning on `hg-dev destroy`.
- `parseExecFrames` on the measured bytes `02 "err-line\n" 01 "out-line\n" 03 03`.

**Mocked until:** Pushover → webphones; the restricted token → the cli transport; Box → the `door_box_access` proof says "dev: no box connector".

### W2 glass

**Owns**
- `src/glass/**`:
  - `main.ts`, `selfcheck.ts`, `inbox.ts`, `outbox.ts`, `hold.ts`;
  - `boxmount.ts`, `ersheet.ts`, `unverified.ts`, `plan.ts`, `timeline.ts`;
  - `model.ts`, `shelf.ts`, `postmortem.ts`, `box-gateway.ts`, `guard.ts`, `proof.ts`.
- The partners `src/partners/box.ts` and `src/partners/ollama.ts`, with `test/box.test.ts` and `test/ollama.test.ts`.
- `test/glass.*.test.ts`, `test/fixtures/glass/**` and `docs/facts/w2-*.md`.

**Exports**
```ts
// bun run glass.js serve | proof box-delete | render --seed <seed.json> --incident <incident.json>
export interface GlassOptions { root?: string; shm?: string; box?: BoxPort; resolves?: (host: string) => Promise<boolean>; now?: () => Date; pollMs?: number }
export interface GlassHandle { done: Promise<void>; stop(): Promise<void> }
export function startGlass(opts?: GlassOptions): Promise<GlassHandle>;
export interface UnverifiedQuote { path: string; version: number | null; author: string; date: string; lines: string[] }
export interface ErSheetInput { incident: IncidentFile; record: VerifiedRecord | null; recordVersion: number | null; unverified: UnverifiedQuote[];
  onCall: Array<{ rank: number; role: RoleId; display_name: string }>; generatedAt: string; sources: Array<{ path: string; version: number | null }> }
export function renderErSheet(input: ErSheetInput): string;   // src/glass/ersheet.ts, pure
export function createGatewayBox(opts?: { actor?: string }): BoxPort;
```

**The glass in order**
1. Take the Tasks hold (`heartbeat("glass")` from `src/core/sprite.ts`).
2. Validate incident.json.
3. Self-check: `resolves("example.com")` and `resolves("registry.ollama.ai")` must both be false.
   - With shelf off or push, if either resolves, write status `failed/egress_unlocked` and stop.
   - With registry-phase, pull the model first. Re-check every 1 s until the door locks egress (both names fail), for at most 180 s; then fail the same way.
4. Mount: copy text files (`.md`, `.json`, `.txt` ≤ `MIRROR_FILE_MAX_BYTES`, ≤ `SHM_BUDGET_BYTES` in total) into `/dev/shm/bg/binder`. Other files are listed only.
5. Write the ER sheet.
6. Write `out/needs` and `out/roster`.
7. Then loop:
   - poll the binder every `BOXMOUNT_POLL_MS`, plus `in/` every 250 ms;
   - re-emit the roster within one poll of a `plan.md` change (the Ada beat);
   - write the timeline files;
   - handle question → answer, resolve → postmortem, and shelf.

**Depends on**
- Contracts.
- W6's `createFakeBox` and `demo/binder.seed.json`. Until then, use a minimal in-test `BoxPort`.
- W1 for live runs.
- `test/fixtures/binders/**`, read-only.

**Milestones**
- M1: `serve` with the fake Box, from self-check through status, offline.
- M2: live in a dev drill with W1.
- M3: the Box gateway (08:00, slot B test glass).
- M4: the model: registry-phase pull and serve, plan compile from prose, Ask the binder, postmortem prose.
- M5: proposals (P2).

**Acceptance**
```
bun test test/glass test/box test/ollama && bunx tsc --noEmit -p .
bun run src/glass/main.ts render --seed demo/binder.seed.json --incident test/fixtures/glass/incident.json > /tmp/a.md
bun run src/glass/main.ts render --seed demo/binder.seed.json --incident test/fixtures/glass/incident.json > /tmp/b.md && cmp /tmp/a.md /tmp/b.md
```

Required tests:
- I-3, I-16, I-17, I-18, I-19 (§7).
- ER sheet golden-file and property tests: the render matches the verified fields one for one, and unverified lines are quoted verbatim (M4).
- One timeline file per event.
- Roster re-emitted after `applyEdit("ada_weekdays_first")`.
- Atomic outbox writes.
- A bad incident.json is refused.
- Live Ollama tests are gated by `BG_LIVE_OLLAMA=1` and run on hg-dev.

**Mocked until:** Box → fake; the model → shelf off.

### W3 desk

**Owns**
- `src/desk/**`:
  - `main.ts`, `inbox.ts`, `outbox.ts`, `dial.ts`, `judgments.ts` (`desk.db`, bun:sqlite), `jev-backend.ts`;
  - `tabletop.ts`, `city.ts`, `sommelier.ts`, `prep.ts`, `lessons.ts`;
  - `audit.ts`, `probe.ts`, `webreader.ts`, `metrics.ts`.
- The partners `src/partners/{jev,pinecone,apify,anthropic,link}.ts` and their tests, plus `scripts/smoke-jev-pinecone.ts`.
- `test/desk.*.test.ts`, `test/fixtures/{jev,desk}/**` and `docs/facts/w3-*.md`.

**Exports**
```ts
// bun run desk.js serve | once --root <dir> | tabletop --n 500 | prep | audit --namespace demo | probe --n 30 | metrics
export function runDeskOnce(opts: { root: string; config: DeskConfig; jev: JevPort; now?: () => Date }): Promise<{ processed: string[]; wrote: string[] }>;
export interface DialInput { decision_id: string; p: number | null; needs: NeedsBody; stats: DialStep | null; config: DeskConfig; judgment: DecisionRecord["judgment"] }
export function decideStep(step: StepId, input: DialInput): DecisionRecord;            // pure; decisionIssues() must return []
export function createJev(backend: JevBackend, opts?: { fixturesDir?: string; record?: boolean }): JevPort;
export function rrf(lists: ReadonlyArray<readonly string[]>, k?: number): Array<{ id: string; score: number }>;  // k = 60
```

**City memory** (build on `docs/facts/spike-city.md`):
- `bg-city-dense` and `bg-city-sparse` already exist. Namespaces are `demo` and `fam-<id>`; the spike's `spike-*` namespaces are synthetic and must never surface as real places.
- Search: RRF over both indexes. Rerank only when the two top results disagree.
- Compute "open now" in code from weekly hours and the IANA zone; with no hours, say "unknown".
- Store query: `"google maps <kind>"`. Actor: `scraperlink/google-maps-scraper` (`compass/crawler-google-places` needs a $0.50 minimum).
- Show the measured figures: 486 ms from memory vs 10.1 s live.

**Lessons**
- Go to `bg-lessons` (the 4th of 5 Starter indexes).
- `_id` = `lesson:<step>:<role|any>:<issue>`; text is generated from the codes only. Re-upserting the same `_id` supersedes the old lesson.

**Canaries** come from W6's `demo/canaries.json`:
- Pushed to the desk only for `audit` and deleted afterwards.
- Never bundled into `desk.js`. A test asserts that no `src/desk` module imports `demo/`.
- `probe` writes its answers to `reports/probe.json`. W5 scores them on the laptop, so the canaries never sit on the desk during the probe.

**Depends on**
- Contracts and partners.
- hg-dev's local Ollama, for the web reader.
- W6's decks, scenarios and canaries. Until then, use your own fixtures.

**Milestones**
- M1: `once` turns session + needs into `judge` (fixtures), then decisions and `desk_status`.
- M2: city memory and `logistics_query`.
- M3: tabletop fan-out (Claude scenarios; synthetic until Jev), lessons, decks and labels, calibration.
- M4: audit and probe.
- M5: Jev live and fixture recording (08:00).

**Acceptance**
```
bun test test/desk test/jev test/pinecone test/apify test/anthropic test/link && bunx tsc --noEmit -p .
bun run src/desk/main.ts once --root test/fixtures/desk/root1        # exits 0; out/ holds a valid decisions envelope
AGENT_HOME=~/dev-w3/.agent bun run src/desk/main.ts audit --namespace demo   # on hg-dev, live Pinecone
```

Required tests:
- A property test: for random p, needs and stats, every `decideStep` passes `decisionIssues`.
- The unsure band means ASK; graduation needs 35/35.
- The desk drops any `in/` file that fails `parseEnvelope` (I-5).
- `rrf`, and "open now" computed in code.
- Apify caps.
- Synthetic flags on fixture metrics.

**Mocked until:** Jev → fixtures (synthetic); Link → TM decisions are ASK with no Link call.

### W4 UI

**Owns**
- `src/ui/server.ts`. Keep the `startServer({port, extraRoutes})` and `emit(type, payload)` signatures; you may add static aliases (`/drill` → `drill.html`, `/phone/:token` → `phone.html`).
- `src/ui/public/**`, `src/ui/fake-door.ts`, `site/**` and `test/ui.*.test.ts`.

**Exports.** The pages, and `src/ui/public/js/render.js`, a pure ES module that only W4 uses.

**Depends on.** Contracts only (`API_ROUTES`, `API_SCHEMAS`, `UI_EVENT_SCHEMAS`). `fake-door.ts` replays a scripted drill as valid UiEvents and API responses, so W4 needs no W1 code.

**The drill page `/drill`**
- **Controls:**
  - "Break the Demo Family's glass" (demo PIN shown) and a queue position;
  - **ask** (question box, then "answer landed in Box: q01 v1");
  - **fake edits** (fake Box only, e.g. "Ada edits plan.md");
  - **resolve**.
- **Panels:**
  - **computers**: name, state, born and lived, `can_read`, `EGRESS_LABELS[egress]`; rows slide in when born and fade when gone;
  - **phones**: on-page phones per demo role, ringing and ack; "Join as Aunt" shows a QR code to `/phone/:token`;
  - **timeline**;
  - **decisions**: step, tier, p, τ, LB95, n, decision (the Jev table);
  - **airlock**: kind, bytes, fields, verdict;
  - **proof**: one button per `PROOF_CHECKS` entry, showing the transcript;
  - **bill**, including "to model providers from the glass: 0 B";
  - **logistics**: need and place dropdowns only, with a source/age card;
  - **charts** from `/api/metrics`, with a "synthetic" badge where it applies.
- **Rendering rules:**
  - Display strings go through text nodes only, never `innerHTML`.
  - The page works at 360 px wide.
  - The only third-party script allowed is a vendored QR library.

**The static fallback `site/index.html`** (GitHub Pages):
- The `tel:911` link comes before the PIN form.
- Settings come from `site/config.json`: `{door_url, box_binder_url, family_label}`.
- The capability comes from `#c=<cap>`.
- The form POSTs to `door_url/api/scan` with 3 retries (1 s, 2 s, 4 s). After 10 s it shows "The door didn't answer. Use the printed phone tree on the fridge."
- No external scripts; it works offline.

**Milestones**
- M1: the skeleton with computers, phones and timeline on the fake door.
- M2: decisions, airlock, proof, bill, logistics, ask, resolve, fake edits.
- M3: the phone page.
- M4: charts and `site/`.

**Acceptance**
```
bun test test/ui && bunx tsc --noEmit -p .
bun run src/ui/fake-door.ts      # http://localhost:8090/drill plays a scripted drill end to end
```

Required tests:
- Every fake-door event passes `validateUiEvent`, and every response passes `validateApi`.
- `/drill` has the `data-testid` values computers, phones, timeline, decisions, airlock, proof, bill, logistics, ask, resolve and charts.
- `site/index.html` puts `tel:911` before the form and loads no external script.

### W5 tooling

**Owns**
- `break-glass`: a bash shim that runs `bun run "$(dirname "$0")/src/cli/main.ts" "$@"` if `bun` is on PATH, and `npx --yes bun@1.4.4 run …` otherwise.
- `src/cli/**`: `main.ts`, `init.ts`, `deploy.ts`, `bundle.ts`, `soak.ts`, `report.ts`, `status.ts`, `shelf.ts`.
- `.github/workflows/{wake-probe.yml,ci.yml}`, `scripts/wake-probe.sh` and `docs/metrics/**`.
- `package.json`: scripts and dependencies, from now on. Pin versions exactly.
- `README.md`: the claims → code table, in S9.
- `test/cli.*.test.ts`, `test/fixtures/cli/**` and `docs/facts/w5-*.md`.

**Exports**
```ts
export function buildBundle(entry: "glass" | "desk" | "door", outDir?: string): Promise<{ path: string; sha256: string; bytes: number }>;
//   bun build src/<entry>/main.ts --target=bun --minify → dist/<entry>.js + dist/<entry>.manifest.json {sha256, bytes, git_sha, built_at}
//   The door bundle also copies src/ui/public → dist/public (startServer serves ./public next to the bundle)
export function buildReport(opts: { ledgerDb: string; deskMetrics?: string; probesCsv?: string; now?: Date }): MetricsReport;
```

**Commands**
```
./break-glass init --dev          # ~/.bg/door: family.json (from demo), hmac.key, PIN hash, capability; QR → http://localhost:8080/#c=…; then deploy desk --dev
./break-glass init --prod         # needs BG_APPROVED_ADMIN=1 from the user: bg-door + bgx-desk, policies, connector PATCHes, token, shelf
./break-glass bundle glass|desk|door
./break-glass deploy door --prod  # checkpoint bg-door → push → restart → /health for 20 s → otherwise restore (8.6 s) → /health
./break-glass deploy desk --dev   # dist/desk.js + config/desk.json → hg-dev:/home/sprite/bg-desk; PUT service bg-desk; no checkpoint on hg-dev
./break-glass deploy desk --prod  # push, health check, then checkpoint "golden <git sha>" on a quiet disk
./break-glass soak --births 20 --slot B   # drives POST /api/drill on the running door; reads timings from its ledger
./break-glass report [--ledger <db>] [--out docs/metrics]
./break-glass status | reap | verify-access --incident <id>
```

- **Wake probe.** `wake-probe.yml` runs every 30 min: `curl -sS -o /dev/null -w '%{http_code} %{time_starttransfer}' "$BG_DOOR_URL/health"`. It appends to `probes/wake.csv` on the `probes` branch.
- **CI.** `ci.yml` runs bun 1.4.4, `bun test` and tsc, with fixtures only. Both workflows need a GitHub remote (§10).

**Report.** `buildReport` derives M1–M13 from the ledger kinds in §3.8, the desk's `reports/metrics.json`, `probes/wake.csv` and `/v1/usage` (laptop). Percentiles are nearest-rank, and every record carries `synthetic`.

**Depends on**
- W1 M0, for init, deploy, status and reap.
- W1 M2 (the running door's API), for soak.
- The W2 and W3 entry files, for bundles.

**Milestones**
- M1: bundle, report (from a fixture ledger), and the wake-probe and CI workflows.
- M2: `init --dev`, `deploy desk --dev`, `status`, `reap`.
- M3: soak.
- M4: the `--prod` paths, after approval.

**Acceptance**
```
bun test test/cli && bunx tsc --noEmit -p .
./break-glass bundle glass && test $(stat -c %s dist/glass.js) -le 1048576
./break-glass report --ledger test/fixtures/cli/ledger.db --out /tmp/m && grep -q synthetic /tmp/m/REPORT.md
./break-glass soak --births 3 --slot B    # live dev: 3 births, 3 confirm_404 rows, p50 printed
```

Required tests:
- `init --dev` attempts no admin write (`adminCallAllowed`).
- Every service the CLI defines (door, desk) passes `isHardened`.
- Connector PATCHes send the complete policy.
- `deploy` restores on a failed health check (fake fleet).
- The report's p50/p95 match hand-computed nearest-rank values and synthetic records stay marked.
- The bundle is deterministic for the same commit.

### W6 demo data

**Owns** `demo/**`, `src/demo/**`, `test/demo.*.test.ts`. The files:

```
demo/binder/Demo Family/README.md
demo/binder/Demo Family/plan.md                       structured sections plus plain words; roles child_a Ada #1, child_b Ben #2,
                                                      spouse Mom #3; Notify: aunt (Aunt Rosa); places er: hosp_02
demo/binder/Demo Family/medical/dad.md                prose; the current version has Mom's unverified line dated 2026-11-28
demo/binder/Demo Family/records/dad.record.md         parseRecordMd() has no issues; verified by Ben, 2026-11-28
demo/binder/Demo Family/records/sources/dad.source.md the verified copy; differs from medical/dad.md only by Mom's line
demo/binder/Demo Family/Proposals/P-0004-dad.md       open; the ben_approves_proposal edit ticks it
demo/binder.history.json                              users, authors, dates and older versions
demo/binder.seed.json                                 generated by `bun run src/demo/seed.ts build`; committed
demo/family.demo.json   demo/desk.demo.json           V.family / V.deskConfig; demo PIN 4242; pushover_user null
demo/canaries.json                                    30 fictional medical facts (made-up drug names), planted in the demo binder
demo/decks/deck-01.json … deck-03.json                DeckBody: 2 graduation decks × 40 and 1 calibration deck × 70
demo/decks/labels-synthetic.json                      LabelsBody, CI only
demo/scenarios/*.json                                 typed NeedsBody variants for the tabletop
```

Every file starts with a "SYNTHETIC: fictional people" banner, as `test/fixtures/binders/` does. Phone numbers use 555-01xx.

**Exports**
```ts
export const createFakeBox: CreateFakeBox;                                            // src/demo/fakebox.ts
export function buildSeed(dir?: string, historyPath?: string): FakeBoxSeed;          // src/demo/seed.ts
export function loadDemoSeed(path?: string): FakeBoxSeed;
export function seedBox(box: BoxPort, seed: FakeBoxSeed): Promise<{ written: number; skipped: number }>; // real Box, run from a seeding glass
// bun run src/demo/seed.ts build | check
```

**Depends on:** contracts only.

**Milestones:** M0 (first): `fakebox.ts`, the binder and the seed. Then M1: family, desk config, canaries, decks, scenarios.

**Acceptance**
```
bun test test/demo && bunx tsc --noEmit -p .
bun run src/demo/seed.ts check      # exits 0 only if a rebuild is byte-identical to the committed demo/binder.seed.json (works on hg-dev, which has no .git)
```

Required tests:
- Every demo file validates (`V.*`, `parseRecordMd`; `parsePlanMd` with no issues).
- The 3 `FAKE_EDIT_IDS` exist and apply.
- The fake Box passes the §4.3 semantics table.
- The canaries appear in the binder and nowhere under `src/desk`.

---

## 6. End-to-end drill: call order and timing budget

| # | Actor | Call | Prod budget, p50 | Dev expected | Basis |
|---|---|---|---|---|---|
| 0 | phone | `POST /api/scan {cap,pin}` (or `/api/drill`); the door may wake cold | 1.5 s | 0 | VERIFIED cold wake 1–2 s |
| 1 | door | Capability: sha256 + `timingSafeEqual`. PIN: `Bun.password.verify` (argon2id). Rate limit | 0.1 s | 0.1 s | |
| 2 | door | ops.db opens the incident; ledger `incident/opened`; emit `incident` | ~0 | ~0 | |
| 3 | door, in parallel | Pages to every on-call role from the cached roster. **Never waits on the birth** | 0.5 s to accepted | ~0 (webphones) | |
| 4.1 | door | `POST /v1/sprites {name}` | 0.35 s | 0.89 s | MEASURED (spike-fleet p50: server est. / laptop) |
| 4.2 + 4.3 | door | `POST policy/network GLASS_EGRESS` (204), then `GET` → `networkPolicyMatches()` | 0.26 s | 1.3 s | MEASURED; the read-back matched 20/20 |
| 4.4 | door, parallel with 4.2 | `POST policy/privileges` (the resources policy is skipped: not enforced) | (0.12 s) | (0.64 s) | MEASURED |
| 4.5 | door | `PUT fs/write`: glass.js (≤ 1 MiB), incident.json, events 1–3, and the fake seed in fake mode, in parallel | 0.8 s | 1.3 s | MEASURED for 200 KB |
| 4.6 | door | `PUT services/glass?duration=1ms`, body `hardenedService("bun", ["run", PATHS.glass.bundle, "serve"], {env})`. It starts the service | 0.14 s | 0.66 s | MEASURED |
| 5 | glass | Bun boot, `heartbeat`, `V.incident` | 0.3 s | 0.3 s | first health 1.8 s after the service started |
| 6 | glass | Self-check: 2 × getent, both must fail | 0.1 s | 0.1 s | MEASURED rc=2 |
| 7 | glass | Mount: `findRoot`, list, download text files (8 in parallel) | 2.5 s | 0.1 s (fake) | gateway hop 125–250 ms, MEASURED |
| 8 | glass | Render + `ensureFolder(Incidents/<id>)` + upload er-sheet.md | 1.5 s | 0.1 s | |
| | | **PIN → ER sheet in Box** | **≈ 8 s; budget ≤ 15 s p50; alert at 30 s** | **≈ 9 s** | M1 target. Birth → healthy, MEASURED p50: 2.7 s server est., 7.9 s laptop. p95 24–29 s from 11 s stalls (§4.1 retries) |
| 9 | glass | `out/status (er_sheet)`, `out/needs`, `out/roster` | ~0 | ~0 | |
| 10 | door | Courier poll (500 ms), validate, write desk `in/session`, `needs`, `roster` | ≤ 1 s | ≤ 2 s | |
| 11 | desk | One Jev `judge`; 2–4 Pinecone searches in parallel; `decideStep` × 9; `out/decisions` | 2–3 s | 1.5 s | Pinecone search 362–486 ms, MEASURED; Jev UNMEASURED |
| 12 | door | Courier, then `decisionIssues`, then AUTO pages and ASK pages with HMAC links; timeline events | ≤ 1 s | ≤ 2 s | |
| | | **PIN → first desk page** | **≈ 14 s** | **≈ 12 s** | |
| 13 | door, in parallel | Shelf push after 4.6 (prod), or the registry phase (dev, before step 7) | off the path | off | UNMEASURED (S0.4) |
| 14 | UI → door → glass | Ask: `POST /api/incidents/:id/ask` → `in/question` (RAM) → local model → `answers/qNN.md` → `out/answer_ready` | 5–15 s warm | – | llm.md: 1.7–2.5 s per extraction warm |
| 15 | resolve | `POST …/resolve` → `in/resolve` → postmortem (+ review) → `out/postmortem_ready` (≤ 60 s) → ops lessons → `desk_in.ops_lessons` → `lessons_stored` (≤ 30 s, optional) | | | |
| 16 | door | Exec `cat /sys/fs/cgroup/cpu.stat` (cost = usage_usec × $0.0385 per CPU-hour, an estimate) → `fleet.destroy` → GET 404 (≤ 30 s) → ledger `delete`, `confirm_404` → emit computer gone → `resolved` page | 1–3 s | 2–4 s | |
| 17 | door, prod only | Restore the desk to golden (8.6 s; no other incident may be live); access probe after (expect 403) | 9 s | skipped | |

**Birth retries**
- Create 5xx or 409: retry under `-2` and `-3`.
- Read-back mismatch, or a push or service failure: destroy, then retry.
- The deadline is 60 s, after which the incident is `failed`, with a banner. Pages have already gone out.

---

## 7. Security invariants (testable)

| ID | Invariant | Assertion | Owner and test |
|---|---|---|---|
| I-1 | Existence is the permission | Per incident (prod), ledger `access` rows read 403 before, 200 during and 403 after; `verify-access` prints them | W1, W5 (live) |
| I-2 | Egress is locked and read back before any binder byte can be read | Shelf off or push: in the fake-Fleet call log, `setPolicy(network)` and a matching `getPolicy(network)` come before the first `writeFile`; a mismatch destroys and retries. Registry-phase: the lock and read-back come before the glass's gate opens (I-3) | W1 `test/door.birth.test.ts` |
| I-3 | The glass never reads the binder while a public name resolves | With a resolver stub that resolves example.com, the status is `failed/egress_unlocked` and `BoxPort.list` is never called | W2 `test/glass.selfcheck.test.ts` |
| I-4 | Only airlock-grade records leave the glass; nothing else reaches the desk | `freeTextViolations` = [] for every glass_out and desk_in kind; the mutation test passes; the courier quarantines invalid files and leaves desk `in/` untouched | architect (done); W1 `test/door.airlock.test.ts` |
| I-5 | The desk drops any `in/` file that fails `parseEnvelope` | Unit test | W3 |
| I-6 | Pages are fixed templates with typed slots, ≤ 1024 characters | Contracts tests (done); the pager accepts only `renderPage` output; failing decisions are dropped | architect, W1 |
| I-7 | The door runs no model and never touches Box; the glass calls no cloud model, Jev, Pinecone, Apify or Link; the desk never touches Box | Static import rules | architect: `test/contracts.test.ts` "trust boundaries" |
| I-8 | The question is never persisted on the door | A byte scan after `ask()` finds nothing | W1 |
| I-9 | A glass is never checkpointed or restored | `fleetOpAllowed` (done); every Fleet method calls the guard | architect, W1 |
| I-10 | hg-dev is protected | `fleetOpAllowed` (done); the transport throws before spawning | architect, W1 |
| I-11 | The door touches only `bgx-` names, like its token | Same as I-10 | architect, W1 |
| I-12 | Deletion is confirmed | After Resolve, GET returns 404 within 30 s; otherwise an alert and a reaper retry | W1 (unit); W5 soak (live) |
| I-13 | No glass outlives `maxAgeS` | Reaper with a fake clock; `glass_lingered` page | W1 |
| I-14 | The PIN is argon2id; 5 failures per hour lock the door; the capability is compared in constant time; a correct PIN always pages everyone before any birth | Unit test | W1 |
| I-15 | Signed links are HMAC-SHA256, expire, and are scoped to one action | Forged or expired → 403 | W1 |
| I-16 | The binder lives only in RAM | The mount destination starts with `/dev/shm/`; ≤ `SHM_BUDGET_BYTES`; no binder bytes under `/home` | W2 |
| I-17 | The glass writes only agent-owned Box paths | The guard refuses `agentMayWrite` = false; after a full drill, human files keep their versions | W2 |
| I-18 | No model text on the ER sheet | `ersheet.ts` imports no model (static, done); identical output with the model on and off | W2 |
| I-19 | 0 bytes from the glass to model providers | `status.provider_bytes_out` (glass ledger: providers other than box, sprites and ollama-local) = 0; the report shows it | W2, W5 |
| I-20 | Public drills create only `bgx-glass-d-*` on the Demo binder; a real scan preempts demo glasses | Unit test | W1 |
| I-21 | Prod restores the desk to golden after each incident; dev never does on hg-dev | Unit test plus the guard | W1 |
| I-22 | No secrets in the repo, on a glass or on the desk | The token file exists only on bg-door (0400); the `env_keys` proof is 0; `git grep` finds no token | W5, W1 |
| I-23 | Dev never mints tokens or PATCHes connectors | `adminCallAllowed` (done); `init --dev` makes no admin write | architect, W5 |
| I-24 | Every service runs hardened, because the privileges policy does not reach services | `isHardened(def)` before every `putService` (unit test); live: the service's `/proc/<pid>/status` shows `NoNewPrivs: 1` and `CapEff: 0000000000000000`, and `sudo -n true` fails | W1, W5 |
| I-25 | The privileges policy is set once per Sprite, before its first service | Fake-Fleet log: no `setPolicy(privileges)` after `putService` | W1 |

**Dev caveat.** Grants are `allow_all` tonight. I-1, and the "glass has only Box" half of I-7 at runtime, hold only in prod. The UI and README must say "not enforced in dev".

**Access probe (I-1).** MEASURED: a caller outside the prefix gets `403 {"error":"sprite name must start with 'bgx-glass-r-'"}`, and the connector is missing from its `/v1/gateway/list`. The door's probe therefore calls `https://api.sprites.dev/v1/gateway/box/<id from BG_BOX_CONNECTIONS>/2.0/users/me` directly with core `callUrl()`; `discover()` would throw "not available".

**Never claim:** memory caps (not enforced), or "no root" for exec sessions beyond what the privileges policy gives. Claim what I-24 shows for services.

## 8. Integration order

1. **This commit.** Contracts, the validator in core, this spec, and the package.json entry scripts.
2. **First 90 minutes, unblocking:** W1 M0 (`fleet.ts`), W6 M0 (`fakebox.ts`, binder and seed), and W5 `bundle`.
3. **Offline in parallel:** W1 M1, W2 M1, W3 M1 and W4 M1.
4. **The first live dev drill:** W1 M2 + W2 M2 in slot A. The laptop door births a real glass with the fake Box and reaches the ER sheet.
5. **The desk on hg-dev:** `./break-glass deploy desk --dev` (W5), then W3 M2. Decisions become pages.
6. **08:00 UTC connectors** (§2.6), switched one at a time. The prod topology follows the user's answers (§10).

## 9. Facts measured for this spec (2026-11-29, about 02:00–02:10 UTC, from the laptop)

These complement `docs/facts/spike-fleet.md` (20 births, policies with services, grants, shelf throughput), which §2.5, §4 and §6 already use.

- **`sprite api`:**
  - 0.56–0.86 s per call.
  - The banner goes to stderr; the `-w` output goes to stdout.
  - `-X PUT --data-binary @file`, `-X POST -d json` and `-X DELETE -d json` all work.
- **fs routes through the API**, on `/tmp/bg-arch-probe` on hg-dev, since deleted:
  - write (`mkdir=true`, `mode`), rename, list, read, and delete with `recursive` all returned 200;
  - reading a missing file returned 404 with a JSON error.
- **Exec framing:** `02 "err-line\n" 01 "out-line\n" 03 03` for `echo out; echo err >&2; exit 3`, with content-type `application/octet-stream`.
- **`GET /v1/sprites`** returns both `sprites` and `data`, and reports `running_limit: 10` and `warm_limit: 10` (the measured cap of 3 still applies).
- **hg-dev:**
  - `/dev/shm` is a 64 MB tmpfs; RAM is 8192 MB (`free -m`).
  - Bun 1.4.4 is at `/.sprite/bin/bun`; `/usr/bin/dig`, `getent` and `curl` are present.
  - Ollama: `/usr/local/bin/ollama` is 45 MB. `/usr/local/lib/ollama` is 2.5 GB, of which `cuda_v12` is 1.4 GB, `cuda_v13` 1.1 GB and `vulkan` 42 MB.
- **Ollama registry:** a blob GET answers 307 to `dd20bb891979d25aebc8bec07b2b3bbc.r2.cloudflarestorage.com`.
- **OpenAPI 0.1.70:**
  - `fs/write`, `fs/read` and `fs/list` require `workingDir`; the current `fleet.ts` omits it.
  - exec stdin is limited to 10 MiB.
  - The service `PUT` takes a `duration` parameter. OpenAPI types it as an integer, but it is a Go duration string (`1ms`; spike-fleet).
- **Wilson 95% lower bound:** 34/34 = 0.898, 35/35 = 0.901, 36/36 = 0.904.

## 10. Open questions for the user (morning)

**Answers so far (2026-11-29, about 06:30 UTC; details in `docs/facts/prod-setup.md`):**
- Q1 **done.** The restricted token (`bgx-`, 1000 lifetime creations, expires 2027-02-27) is on bg-door at `/home/sprite/bg-door/secrets/token`, mode 0400. bg-door exists with `DOOR_EGRESS` and `{noNewPrivileges:true}` already applied.
- Q6 **done.** `origin` = github.com/OoJae/break-glass, private. Pages only after it goes public.
- Q7 **done.** Bun 1.4.5 is at `/opt/homebrew/bin/bun` on the laptop.
- **Grants approved.** The cloud connectors become `sprite_labels:["bg-desk"]`, with hg-dev and bgx-desk labeled. Box becomes `name_prefix:"bgx-glass-"` and Pushover `name_prefix:"bg-door"` when they are added.
- **Pending, user back in the afternoon:** Q2 (card), Q3–Q5 (Box, Pushover and TypeSafe connectors) and Q8 (the binder, the family and the drill times). Until then: one glass slot, the desk on hg-dev, fake Box, webphones, Jev fixtures.

1. **The restricted token.** Approve `POST /v1/tokens {policy:{name_prefix:"bgx-", max_sprites_total:N, expires_at:+90d}}`. It is written straight to bg-door's token file and never shown.
2. **Capacity.** Delete hg-dev before recording, or add a card? If hg-dev stays with no card, may the desk connectors allow hg-dev (`BG_DESK=hg-dev`)?
3. **Box.**
   - When you add it, set its access policy to `name_prefix: bgx-glass-`, or approve our PATCH. It denies every Sprite by default.
   - One connection or two (Binder and Demo)?
   - Which plan, since version history needs a paid plan?
4. **Pushover.** The account, the app, the connector, and your user key.
5. **Jev.** The credit purchase.
6. **GitHub.** There is no git remote yet. Pages (the fallback) and Actions (the wake probe and CI) need a repository.
7. **Bun on the laptop.** May we use `npx bun@1.4.4` or `brew install oven-sh/bun/bun` for the dev door?
8. **The real binder.** The consent, the relatives and the drill times from CHAMPION §12.
