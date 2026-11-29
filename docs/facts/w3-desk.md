# W3 desk, pass 1: measured on hg-dev (2026-11-29, 07:55–08:02 UTC)

Code: `src/desk/**`. Host: hg-dev, Bun 1.4.4, synced with the §0 tar into `~/dev-w3`. Jev ran on fixtures (the TypeSafe
connector is not added yet); city memory ran live through the Pinecone gateway. Two runs of each command.

## Acceptance

| Command | Result |
|---|---|
| `bun test test/desk test/jev test/pinecone test/apify test/anthropic test/link test/contracts test/airlock-io` | 234 pass, 0 fail (11 files, 1.82 s) |
| `bunx tsc --noEmit -p tsconfig/w3.json` | no errors |
| `bun run src/desk/main.ts once --root /tmp/r1` (copy of `test/fixtures/desk/root1`) | exit 0. 2 files applied, 1 dropped, 4 envelopes written; all 4 pass `parseEnvelope("desk_out")` and all 9 decisions pass `decisionIssues` |

The dropped file is root1's seq 2: a needs body with `hotel_for: "Aunt Rosa"` (a name where a role id belongs). The desk
logged it and never read its body again (I-5).

## The decisions root1 produces

Jev answers come from `root1/fixtures/jev/88876b94be419640-3081b5b07f90b6c1.json`, a curated answer set marked
`synthetic: true`, so every judged decision carries `model: "fixtures"`. None of these p values is a measurement.

| Decision | Step | Result | Why |
|---|---|---|---|
| d-930001-001 | notify_relative | ASK | p 0.93 ≥ τ, but not graduated (0 labels): the honest "not graduated" row |
| d-930001-002 | pharmacy_lookup | AUTO | plan fact, in allow_auto; `query_id` l-930001-902 |
| d-930001-003 | parking_info | ASK | plan fact, not in allow_auto |
| d-930001-004 | pet_care | ASK | p 0.55, unsure band |
| d-930001-005 | school_pickup | skip | Sunday: not_needed, Jev not asked |
| d-930001-006 | overnight_bag | skip | p 0.22 < 0.3 |
| d-930001-007 | tell_employer | ASK | T3, always asks |
| d-930001-008 | tell_school | skip | not_needed |
| d-930001-009 | hotel_for_relative | ASK | TM, `money_ask` to the owner (Link off) |

## City memory through the gateway (namespace `demo`)

- The `demo` namespace holds no records yet in either index (the geo prep has not run): every search returned 0 hits
  with HTTP 200, so both logistics answers read `source: "none"`. No rerank unit was spent.
- Each search cost 1 read unit. Dense searches embedded 11–13 query tokens; sparse reported 0 embed tokens.
- Latency, ms, wall clock from hg-dev (n = 2 runs, so no percentiles):

  | Lookup | Run 1 (07:55) | Run 2 (08:01) |
  |---|---|---|
  | pharmacy_24h: whole lookup (dense ∥ sparse) | 1,740 | 2,280 |
  | the dense search inside it | 1,391 | 1,109 |
  | the sparse search inside it | 737 | 1,350 |
  | parking: whole lookup | 729 | 1,121 |
  | `/v1/gateway/list`, first call of the process | 346 and 350 | 486 and 927 |

- **The first lookup of a process pays for discovery twice.** The two parallel searches both found the gateway cache cold
  and each called `/v1/gateway/list` (2 rows in the ledger, both runs). The spike's warm 469 ms p50 for RRF is the
  number to quote for a running desk; these cold runs are not.

## Gotchas found while building

1. `wilsonLowerBound(0, n)` can return about −1e-17. The desk floors the bound to 4 decimals (so a record never
   overstates graduation) and clamps it at 0; without the clamp the decision failed the schema minimum. The property
   test found it.
2. Floored, 35/35 is 0.901 and 68/70 is 0.9016 (the contracts example shows 68/70 rounded to 0.9017).
3. Airlock epochs are time-ordered. A writer made from the real clock before a fixture's fixed epoch sorts before it,
   and the reader correctly skips its files. Tests that append to root1 give their door a later epoch.
4. `JevState` is an interface, so it is not assignable to Jev's `Content` (no index signature). The desk spreads it
   (`jevContent()`); the bytes Jev sees are unchanged, and `state_hash` is the same.
