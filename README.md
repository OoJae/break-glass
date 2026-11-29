# Break Glass

An emergency agent for one family, built on Fly.io Sprites for Hacksgiving 2026.

Scanning the card on the fridge and typing the family PIN pages everyone on call, then creates one computer for this
incident, named `bgx-glass-<r|d>-<id>`. The Box connector is granted only to names that start with `bgx-glass-`
(`docs/BUILD_SPEC.md` §2.7), so only a computer named `bgx-glass-…` can open the family's binder, and one exists only
during an incident. When the emergency is resolved, the glass is deleted, and no computer can open the binder again
until the next incident.

Status: in progress (Sunday 29 November). Setup B, below, is the setup that works today. Box, Pushover and TypeSafe
are not connected yet. Every claim below that needs one of them says "pending" in its Measurement column.

## The three computers

| Computer | What it does | What it cannot do |
|---|---|---|
| **door** | Checks the PIN, pages the family, creates and deletes glasses, and carries typed records between glass and desk | It runs no model and never touches Box |
| **glass** (one per incident) | Copies the binder into RAM, writes the ER sheet with code, and can answer questions with a local model | Its egress is `api.sprites.dev` only, set from outside and read back before the binder arrives |
| **desk** | Knows the city and the family's lessons: logistics, the autonomy dial, memory in Pinecone | It never touches Box. The cloud connectors answer only Sprites labeled `bg-desk` |

Only typed records cross between glass and desk: enums, bounded numbers and ids (`src/shared/contracts.ts`,
`src/shared/airlock-io.ts`).

## Setups

| | Setup A | Setup B |
|---|---|---|
| Door | `bg-door`, with a token that can only touch `bgx-` names | the laptop, through `sprite api` |
| Desk | `bgx-desk` | `hg-dev` |
| Pages | Pushover (once it is added) and on-page phones | on-page phones |

**Caveats in both setups.**
- Box, once added, is one connection granted to `bgx-glass-`, so a demo glass can call Box too. A demo glass could
  reach the family's binder if the Box agent account were invited to it. So while the public demo is open, the agent
  account is invited to Demo Family only (BUILD_SPEC §2.7, §7).
- The org owner can exec into any Sprite. A door that was taken over could create a glass and exec into it, but every
  glass it creates pages the family.

**Setup B caveats.**
- The desk shares `hg-dev`, the development Sprite. It has unrestricted egress, it is never restored, and it never sleeps.
- `hg-dev` also holds the builders' working copies, which include synthetic test fixtures. Before the desk's disclosure
  probe runs, they are removed (`~/dev-*/demo` and `~/dev-*/test/fixtures/binders`).
- The laptop door is not a Sprite, so it cannot make the door's own Box call. Its access row reads "laptop: not a Sprite".

## Claims → code

Each claim links to the code that makes it true, the test that checks it, and what was measured on the platform.
`docs/facts/` holds the measurements; `docs/metrics/metrics.json` will hold the numbers from the filmed run.

| Claim | Code | Test | Measurement |
|---|---|---|---|
| Only a computer named `bgx-glass-…` can open the binder; the desk (and the door, in Setup A) is refused (I-1) | [`src/door/access.ts`](src/door/access.ts), `FIXED_COMMANDS.box_access` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/proof.access.test.ts`](test/proof.access.test.ts); the access beats of [`scripts/beats.ts`](scripts/beats.ts) | Grants as applied: [`docs/facts/prod-setup.md`](docs/facts/prod-setup.md). Pending: the live 403 → 200 → 403 window needs Box. Today the gateway answers 404 "no box connection configured" to every caller (BUILD_SPEC §10) |
| The glass's egress is `api.sprites.dev` only, set and read back before any binder byte is written (I-2) | [`src/door/birth.ts`](src/door/birth.ts) | [`test/door.birth.test.ts`](test/door.birth.test.ts): "create → egress set → read-back → writes…", "a read-back mismatch destroys the glass…" | [`docs/facts/spike-fleet.md`](docs/facts/spike-fleet.md): the read-back matched exactly, 20 of 20 births. Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): `dns_example` and `dns_registry` answered REFUSED inside the glass |
| The glass reads nothing from Box while a public name still resolves (I-3) | [`src/glass/selfcheck.ts`](src/glass/selfcheck.ts) | [`test/glass.serve.test.ts`](test/glass.serve.test.ts): "I-3: the binder gate" | [`docs/facts/w2-glass.md`](docs/facts/w2-glass.md): on a test glass with egress still open, `failed/egress_unlocked` and 0 Box reads |
| The binder and all family text on the glass stay in RAM (I-16) | `PATHS.glass` in [`src/shared/contracts.ts`](src/shared/contracts.ts), [`src/glass/boxmount.ts`](src/glass/boxmount.ts) | [`test/glass.serve.test.ts`](test/glass.serve.test.ts): "I-16: the binder lives in RAM, include-list only" | [`docs/facts/w2-glass.md`](docs/facts/w2-glass.md): the live check on a test glass |
| Only typed records cross between glass and desk, and the door checks each one (I-4) | [`src/shared/airlock-io.ts`](src/shared/airlock-io.ts), [`src/door/courier.ts`](src/door/courier.ts) | [`test/contracts.test.ts`](test/contracts.test.ts): "mutation: free text in any string leaf … is rejected"; [`test/door.courier.test.ts`](test/door.courier.test.ts): quarantine | Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): 6,950 bytes in 18 files left the glass over the first two runs (`m9.glass_out_bytes`), and the door rejected six desk records that named incidents it was not running. Pending: `m9.glass_out_bytes` and `m9.airlock_rejects` from the filmed run |
| Everyone on call is paged before the glass is born (I-14) | [`src/door/api.ts`](src/door/api.ts) | [`test/door.api.test.ts`](test/door.api.test.ts): "a good scan … pages every on-call role before the birth starts"; the `pages_first` beat | Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): all 3 pages went out 2.6 s before the glass was born. Pending: `m1.pin_to_first_page_s` from the filmed run |
| The door's token can only touch `bgx-` names (I-11) | the token transport in [`src/core/fleet.ts`](src/core/fleet.ts); `fleetOpAllowed` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/fleet.core.test.ts`](test/fleet.core.test.ts): "the guards refuse before any request" | [`docs/facts/prod-setup.md`](docs/facts/prod-setup.md): the token gets 403 "sprite name must start with 'bgx-'" on hg-dev and on bg-door itself |
| The cloud connectors answer only Sprites labeled `bg-desk`, so no glass can call a cloud model (I-7) | `FIXED_COMMANDS.gateway_list` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/contracts.test.ts`](test/contracts.test.ts): the `gateway_list` script cases | [`docs/facts/prod-setup.md`](docs/facts/prod-setup.md) (policies applied); [`docs/facts/arch-contract-sync.md`](docs/facts/arch-contract-sync.md): 4 connectors on hg-dev, none on bg-door. Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): `gateway_list` inside the glass listed no connectors |
| The glass's environment has no variable named like a key, token, secret or password (I-22) | `FIXED_COMMANDS.env_keys` and `PROOFS.env_keys` in [`src/shared/contracts.ts`](src/shared/contracts.ts) | [`test/proof.checks.test.ts`](test/proof.checks.test.ts): "empty output never passes: no count is not a count of zero" | Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): `env_keys` counted 0 inside the glass |
| Services run under setpriv: NoNewPrivs 1, CapEff 0; no privileges policy is set on a glass (I-24, I-25) | `hardenedService` in [`src/shared/contracts.ts`](src/shared/contracts.ts), [`src/door/birth.ts`](src/door/birth.ts) | [`test/contracts.test.ts`](test/contracts.test.ts): "services always run hardened…"; [`test/door.birth.test.ts`](test/door.birth.test.ts): "no privileges POST on a glass" | [`docs/facts/spike-fleet.md`](docs/facts/spike-fleet.md): a plain service can `sudo` to root, a setpriv one cannot; [`docs/facts/w1-token-ops.md`](docs/facts/w1-token-ops.md): the first privileges POST restarts a fresh Sprite |
| A deleted glass is confirmed gone by a 404 (I-12) | [`src/door/resolve.ts`](src/door/resolve.ts), [`src/door/reaper.ts`](src/door/reaper.ts) | [`test/door.runtime.test.ts`](test/door.runtime.test.ts): "…resolve deletes the glass after the postmortem"; [`test/door.reaper.test.ts`](test/door.reaper.test.ts): "deletes what the plan lists, confirms the 404…" | [`docs/facts/spike-fleet.md`](docs/facts/spike-fleet.md): every delete of 20 confirmed (204, then GET 404); live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): the glass read 404 after Resolve. Pending: `m1.confirmed_404` from the filmed run |
| The desk answers a city question from memory, with no live run | [`src/desk/city.ts`](src/desk/city.ts) | [`test/desk.city.test.ts`](test/desk.city.test.ts): "city memory lookup" | [`docs/facts/spike-city.md`](docs/facts/spike-city.md): 486 ms p50 from memory (n = 20), 10.1 s for one live Apify run. Live Setup B ([`docs/facts/w7-beats.md`](docs/facts/w7-beats.md)): the desk's `latency_ms` from memory was 647, 1,970, 14,791 and 18,336 in the four runs, so two were slower than that live run |
| Every filmed beat fires in one run, or the checker fails | [`scripts/beats.ts`](scripts/beats.ts) | [`test/beats.checker.test.ts`](test/beats.checker.test.ts) | [`docs/facts/w7-beats.md`](docs/facts/w7-beats.md): W4's fake door passes every beat in Setup B and A (synthetic). Live Setup B runs passed 10, 9, 11 and 11 of 12 in the morning; 10 and 12 of 12 in the integration check ([`docs/facts/integ-setup-b.md`](docs/facts/integ-setup-b.md)); after the fix round, 12 of 12, and 4 of 12 when every `sprite api` call stalled for a minute and the door failed the incident at 60 s. Where they got that far, the ER sheet took 7.8–21.6 s (budget 15 s) and the plan edit 4.2–43.5 s (budget 7 s), or was lost once; the slow ones waited on the laptop's `sprite api` calls |
| Every number in the video comes from `docs/metrics/metrics.json` | [`scripts/captions.ts`](scripts/captions.ts) | [`test/beats.captions.test.ts`](test/beats.captions.test.ts) | [`docs/submission/captions.md`](docs/submission/captions.md): a draft from the laptop door's ledger (11 live Setup B births) and the hg-dev desk's own records, until the filmed run |

## Design properties (tested, not measured)

These hold by construction. Each links to the code and the test that checks it; there is no platform number behind
them.

| Property | Code | Test |
|---|---|---|
| The ER sheet is put together by code; no model text reaches it (I-18) | [`src/glass/ersheet.ts`](src/glass/ersheet.ts) | [`test/glass.ersheet.test.ts`](test/glass.ersheet.test.ts): the golden sheet byte for byte, and "I-18: the model's state never reaches the sheet" |
| A glass can send only a capped number of records, so a flood cannot hide anything (I-28) | `GLASS_OUT_CAPS` in [`src/door/courier.ts`](src/door/courier.ts) | [`test/door.courier.test.ts`](test/door.courier.test.ts): "I-28: per-kind caps…" |
| Links are signed (HMAC-SHA256), each for one action and one id, and only a POST changes state (I-15, I-33) | [`src/door/tokens.ts`](src/door/tokens.ts), [`src/door/api.ts`](src/door/api.ts) | [`test/door.auth.test.ts`](test/door.auth.test.ts); [`test/door.api.test.ts`](test/door.api.test.ts): "links (I-15, I-33)" |
| The family's question is never written down on the door (I-8) | [`src/door/api.ts`](src/door/api.ts) | [`test/door.api.test.ts`](test/door.api.test.ts): a byte scan of ledger.db, its WAL, ops.db and the door's home |
| A family's incident never reaches a public stream or route (I-27) | `audienceFor` in [`src/shared/contracts.ts`](src/shared/contracts.ts), [`src/ui/server.ts`](src/ui/server.ts) | [`test/door.api.test.ts`](test/door.api.test.ts): "a drill never reaches a public route or stream…" |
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
