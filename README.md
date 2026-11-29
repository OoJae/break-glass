# Break Glass

An emergency agent for one family, built on Fly.io Sprites for Hacksgiving 2026.

Scanning the card on the fridge and typing the family PIN pages everyone on call, then creates one computer for this
incident, named `bgx-glass-<r|d>-<id>`. The Box connector is granted only to names that start with `bgx-glass-`
(`docs/BUILD_SPEC.md` §2.7), so only a computer named `bgx-glass-…` can open the family's binder, and one exists only
during an incident. When the emergency is resolved, the glass is deleted, and no computer can open the binder again
until the next incident.

**Try it live:** https://bg-door-b642d.sprites.app/drill — type the demo PIN **4242**. The family is made up (the Demo
Family); the real Box, TypeSafe's Jev and Pinecone answer, and a real Sprite is created for your demo and deleted when
you tap Resolve (or after 10 minutes). One demo runs at a time, at most 12 an hour, so you may be asked to wait. The
phones are on the page, so nobody's phone rings.

Status: the filmed run is incident 2252 on Setup A (16 of 16 required checks, [`docs/facts/setup-a-rehearsal.md`](docs/facts/setup-a-rehearsal.md)):
the door on the Sprite `bg-door` and the desk on `bgx-desk`. Box is live on free Box plans for the Demo Family (made-up
people); TypeSafe answers the desk's Jev calls; Pushover reaches two phones from `bg-door`, though the film and the
public demo use on-page phones. Setup B, the laptop door, is for development.

## The three computers

| Computer | What it does | What it cannot do |
|---|---|---|
| **door** | Checks the PIN, pages the family, creates and deletes glasses, and carries typed records between glass and desk | It runs no model, and Box refuses it (403) |
| **glass** (one per incident) | Copies the binder into RAM, writes the ER sheet with code, and can answer questions with a local model | Its egress is `api.sprites.dev` only, set from outside and read back before the binder arrives |
| **desk** | Knows the city and the family's lessons: logistics, the autonomy dial, memory in Pinecone | Box refuses it (403). The cloud connectors answer only Sprites labeled `bg-desk` |

Only typed records cross between glass and desk: enums, bounded numbers and ids (`src/shared/contracts.ts`,
`src/shared/airlock-io.ts`).

## Setups

| | Setup A | Setup B |
|---|---|---|
| Door | `bg-door`, with a token that can only touch `bgx-` names | the laptop, through `sprite api` |
| Desk | `bgx-desk` | `hg-dev` |
| Pages | Pushover (granted to `bg-door` only) or on-page phones | on-page phones |
| Box | the real Box connector, on free Box plans | the fake Box, in the glass's RAM, in the runs so far |

**Caveats in both setups.**
- Box is one connection granted to `bgx-glass-`, so a demo glass can call Box too. A demo glass could reach the
  family's binder if the Box agent account were invited to it. So while the public demo is open, the agent account is
  an Editor on Demo Family only (BUILD_SPEC §2.7, §7).
- On the free Box plans, Box shows who saved a file last and a version badge that stops at V2. It keeps no version
  history, so nothing here shows or claims a version number.
- The org owner can exec into any Sprite. A door that was taken over could also use its token to create a
  `bgx-glass-` Sprite and exec into it, and **no page would go out**: the door pages only from its scan code, before
  its own birth step. Box admits that Sprite by its name. The reaper deletes it only when its name is not a valid
  glass name or its id is in that door's own range, and then after 30 minutes (sooner if the name reuses one of the
  door's closed incidents); a test-range id (`9[1-7]nnnn`) or another door's range is never reaped
  ([`src/door/reaper.ts`](src/door/reaper.ts)). Nothing alerts the family to such a Sprite.

**Setup B caveats.**
- The desk shares `hg-dev`, the development Sprite. It has unrestricted egress, and it is never restored.
- `hg-dev` also holds the builders' working copies, which include synthetic test fixtures. Before the desk's disclosure
  probe runs, they are removed (`~/dev-*/demo` and `~/dev-*/test/fixtures/binders`).
- The laptop door is not a Sprite, so it cannot make the door's own Box call. Its access row reads "laptop: not a Sprite".

## Claims → code

Each claim links to the code that makes it true, the test that checks it, and what was measured on the platform.
`docs/facts/` holds the measurements; `docs/metrics/metrics.json` will hold the numbers from the filmed run.

| Claim | Code | Test | Measurement |
|---|---|---|---|
| Only a computer named `bgx-glass-…` can open the binder; the desk (and the door, in Setup A) is refused (I-1) | [`src/door/access.ts`](src/door/access.ts), `FIXED_COMMANDS.box_access` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/proof.access.test.ts`](test/proof.access.test.ts); the access beats of [`scripts/beats.ts`](scripts/beats.ts) | Live Setup A with the real Box ([`docs/facts/setup-a-rehearsal.md`](docs/facts/setup-a-rehearsal.md)), two runs: the desk and the door got 403 "sprite name must start with 'bgx-glass-'" before the glass, the glass got 200 "Break Glass Agent" during, and the desk and the door got 403 again after Resolve. Grants as applied: [`docs/facts/prod-setup.md`](docs/facts/prod-setup.md). Pending: `m2.access_windows` from the filmed run |
| The glass's egress is `api.sprites.dev` only, set and read back before any binder byte is written (I-2) | [`src/door/birth.ts`](src/door/birth.ts) | [`test/door.birth.test.ts`](test/door.birth.test.ts): "create → egress set → read-back → writes…", "a read-back mismatch destroys the glass…" | [`docs/facts/spike-fleet.md`](docs/facts/spike-fleet.md): the read-back matched exactly, 20 of 20 births. Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): `dns_example` and `dns_registry` answered REFUSED inside the glass |
| The glass reads nothing from Box while a public name still resolves (I-3) | [`src/glass/selfcheck.ts`](src/glass/selfcheck.ts) | [`test/glass.serve.test.ts`](test/glass.serve.test.ts): "I-3: the binder gate" | [`docs/facts/w2-glass.md`](docs/facts/w2-glass.md): on a test glass with egress still open, `failed/egress_unlocked` and 0 Box reads |
| The binder and all family text on the glass stay in RAM (I-16) | `PATHS.glass` in [`src/shared/contracts.ts`](src/shared/contracts.ts), [`src/glass/boxmount.ts`](src/glass/boxmount.ts) | [`test/glass.serve.test.ts`](test/glass.serve.test.ts): "I-16: the binder lives in RAM, include-list only" | [`docs/facts/w2-glass.md`](docs/facts/w2-glass.md): the live check on a test glass |
| Only typed records cross between glass and desk, and the door checks each one (I-4) | [`src/shared/airlock-io.ts`](src/shared/airlock-io.ts), [`src/door/courier.ts`](src/door/courier.ts) | [`test/contracts.test.ts`](test/contracts.test.ts): "mutation: free text in any string leaf … is rejected"; [`test/door.courier.test.ts`](test/door.courier.test.ts): quarantine | Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): 6,950 bytes in 18 files left the glass over the first two runs (`m9.glass_out_bytes`), and the door rejected six desk records that named incidents it was not running. Pending: `m9.glass_out_bytes` and `m9.airlock_rejects` from the filmed run |
| Everyone on call is paged before the glass is born (I-14) | [`src/door/api.ts`](src/door/api.ts) | [`test/door.api.test.ts`](test/door.api.test.ts): "a good scan … pages every on-call role before the birth starts"; the `pages_first` beat | Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): all 3 pages went out 2.6 s before the glass was born. Pending: `m1.pin_to_first_page_s` from the filmed run |
| The door's token can only touch `bgx-` names (I-11) | the token transport in [`src/core/fleet.ts`](src/core/fleet.ts); `fleetOpAllowed` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/fleet.core.test.ts`](test/fleet.core.test.ts): "the guards refuse before any request" | [`docs/facts/prod-setup.md`](docs/facts/prod-setup.md): the token gets 403 "sprite name must start with 'bgx-'" on hg-dev and on bg-door itself |
| The cloud connectors answer only Sprites labeled `bg-desk`, so no glass can call a cloud model (I-7) | `FIXED_COMMANDS.gateway_list` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/contracts.test.ts`](test/contracts.test.ts): the `gateway_list` script cases | [`docs/facts/prod-setup.md`](docs/facts/prod-setup.md) (policies applied); [`docs/facts/arch-contract-sync.md`](docs/facts/arch-contract-sync.md): 4 connectors on hg-dev, none on bg-door. Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): `gateway_list` inside the glass listed no connectors |
| The glass's environment has no variable named like a key, token, secret or password (I-22) | `FIXED_COMMANDS.env_keys` and `PROOFS.env_keys` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/proof.checks.test.ts`](test/proof.checks.test.ts): "empty output never passes: no count is not a count of zero" | Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): `env_keys` counted 0 inside the glass |
| Services run under setpriv: NoNewPrivs 1, CapEff 0; no privileges policy is set on a glass (I-24, I-25) | `hardenedService` in [`src/shared/contracts.ts`](src/shared/contracts.ts), [`src/door/birth.ts`](src/door/birth.ts) | [`test/contracts.test.ts`](test/contracts.test.ts): "services always run hardened…"; [`test/door.birth.test.ts`](test/door.birth.test.ts): "no privileges POST on a glass" | [`docs/facts/spike-fleet.md`](docs/facts/spike-fleet.md): a plain service can `sudo` to root, a setpriv one cannot; [`docs/facts/w1-token-ops.md`](docs/facts/w1-token-ops.md): the first privileges POST restarts a fresh Sprite |
| A deleted glass is confirmed gone by a 404 (I-12) | [`src/door/resolve.ts`](src/door/resolve.ts), [`src/door/reaper.ts`](src/door/reaper.ts) | [`test/door.runtime.test.ts`](test/door.runtime.test.ts): "…resolve deletes the glass after the postmortem"; [`test/door.reaper.test.ts`](test/door.reaper.test.ts): "deletes what the plan lists, confirms the 404…" | [`docs/facts/spike-fleet.md`](docs/facts/spike-fleet.md): every delete of 20 confirmed (204, then GET 404); live Setup A ([`docs/facts/setup-a-rehearsal.md`](docs/facts/setup-a-rehearsal.md)): the glass read 404 after Resolve in all five runs, 2.1–2.3 s after Resolve with the fake Box; live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)) too. Pending: `m1.confirmed_404` from the filmed run |
| The desk answers a city question from memory, with no live run | [`src/desk/city.ts`](src/desk/city.ts) | [`test/desk.city.test.ts`](test/desk.city.test.ts): "city memory lookup" | [`docs/facts/spike-city.md`](docs/facts/spike-city.md): 486 ms p50 from memory (n = 20), 10.1 s for one live Apify run. Live Setup A ([`docs/facts/setup-a-rehearsal.md`](docs/facts/setup-a-rehearsal.md)): the bgx-desk answered from memory in 1.3–1.9 s. On hg-dev (Setup B) the desk's own records give 2.8 s p50 from memory (p95 32.3 s, n 29) and 6.1 s p50 for a live run (n 4) ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)) |
| Every filmed beat fires in one run, or the checker fails | [`scripts/beats.ts`](scripts/beats.ts) | [`test/beats.checker.test.ts`](test/beats.checker.test.ts) | Live Setup A, the filmed setup ([`docs/facts/setup-a-rehearsal.md`](docs/facts/setup-a-rehearsal.md)): 13 of 13 required beats in each of three runs with the fake Box, and 16 of 16 in each of two runs with the real Box (the access window is required with Box). The ER sheet came 2.2–3.4 s after the PIN with the fake Box and 7.8–10.0 s with the real Box (budget 15 s). Setup B, the laptop door, is for development: its live runs ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md), [`docs/facts/integ-setup-b.md`](docs/facts/integ-setup-b.md)) passed 4 to 12 of 12, with the ER sheet at 7.8–25.4 s and the plan edit at 4.2–43.5 s (budget 7 s), slowed by the laptop's `sprite api` calls. W4's fake door passes every beat (synthetic) |
| Every number in the video comes from `docs/metrics/metrics.json` | [`scripts/captions.ts`](scripts/captions.ts) | [`test/beats.captions.test.ts`](test/beats.captions.test.ts) | [`docs/submission/captions.md`](docs/submission/captions.md): a draft from the laptop door's ledger (11 live Setup B births) and the hg-dev desk's own records, until the filmed run; its report is [`docs/submission/metrics-setup-b-draft.json`](docs/submission/metrics-setup-b-draft.json). Every p50 is nearest rank, so no caption calls one a median |

## Design properties (tested, not measured)

These hold by construction. Each links to the code and the test that checks it; there is no platform number behind
them.

| Property | Code | Test |
|---|---|---|
| The ER sheet is put together by code; no model text reaches it (I-18) | [`src/glass/ersheet.ts`](src/glass/ersheet.ts) | [`test/glass.ersheet.test.ts`](test/glass.ersheet.test.ts): the golden sheet byte for byte, and "I-18: the model's state never reaches the sheet" |
| A glass can send only a capped number of records, so a flood cannot hide anything (I-28) | `GLASS_OUT_CAPS` in [`src/door/courier.ts`](src/door/courier.ts) | [`test/door.courier.test.ts`](test/door.courier.test.ts): "I-28: per-kind caps…" |
| Links are signed (HMAC-SHA256), each for one action and one id, and only a POST changes state (I-15, I-33) | [`src/door/tokens.ts`](src/door/tokens.ts), [`src/door/api.ts`](src/door/api.ts) | [`test/door.auth.test.ts`](test/door.auth.test.ts); [`test/door.api.test.ts`](test/door.api.test.ts): "links (I-15, I-33)" |
| The family's question is never written down on the door (I-8) | [`src/door/api.ts`](src/door/api.ts) | [`test/door.api.test.ts`](test/door.api.test.ts): a byte scan of ledger.db, its WAL, ops.db and the door's home |
| A family's incident (its summary, pages, timeline, decisions and access rows) never reaches a public stream or route, and neither does the door's own Box probe of it (I-27). **Not yet true of Pushover:** until the pager scopes its ledger rows, each Pushover call the door makes for a family's incident (one per page, and for a real emergency one per receipt poll every 10 s) is a public ledger row on `/events`, `/api/ledger`, `/api/totals` and `/api/bill`. It names no person, but shows that pages went out, how many, and when each person's polling stopped | `audienceFor` in [`src/shared/contracts.ts`](src/shared/contracts.ts), [`src/ui/server.ts`](src/ui/server.ts), [`src/door/access.ts`](src/door/access.ts) | [`test/door.api.test.ts`](test/door.api.test.ts): "a drill never reaches a public route or stream…"; [`test/proof.scope.test.ts`](test/proof.scope.test.ts): "the door's own Box probe writes only {family} ledger rows (I-27, SEC-01)" |
| A step runs alone only if the family allows it, and only when plan.md already answers it (plan facts) or the step has graduated (n ≥ 30, Wilson LB95 ≥ 0.90) | [`src/desk/dial.ts`](src/desk/dial.ts) | [`test/desk.dial.test.ts`](test/desk.dial.test.ts): "pharmacy and parking: plan_fact AUTO when allowed, ASK when not…"; "graduation needs 35/35 (34/34 fails); 68/70 passes…"; "not in the effective allow_auto … ASK". The decisions table shows the computed k/n and bound |

## Layout

- `src/door/`, `src/glass/`, `src/desk/`: the three programs. `src/ui/`: the `/drill` page and its server. `src/cli/`: `./break-glass`.
- `src/shared/`: the contracts every boundary is checked against.
- `scripts/beats.ts`: the beat checker. `scripts/captions.ts`: the caption generator.
- `docs/BUILD_SPEC.md`: the build spec. `docs/facts/`: what we measured on the platform. `docs/submission/`: the shot
  list, the runbook, the captions and the submission text.

## Run the checks

```
bun test
bunx tsc --noEmit -p .
```

The beat checker drives one demo through the door's public API and event stream. It fails unless every beat the video
shows fires in that run, and it writes a timings JSON. Against the fake door:

```
bun run src/ui/fake-door.ts --port 8090 --setup B --auto off &
bun run scripts/beats.ts --door http://localhost:8090 --setup B
```

The captions are generated from the metrics report, never typed:

```
./break-glass report
bun run scripts/captions.ts --setup B --box fake --shelf off
```
