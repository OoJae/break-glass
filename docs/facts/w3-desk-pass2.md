# W3 desk, pass 2: measured on hg-dev (2026-11-29, 10:08–10:41 UTC)

Code: `src/desk/**` at the commits of this pass. Host: hg-dev, Bun 1.4.4, synced with the §0 tar into `~/dev-w3`.
Jev ran on fixtures (the TypeSafe connector is not added yet). Pinecone, Apify, Anthropic and the local Ollama ran live
through the gateway. Nothing in this file comes from a fixture unless it says so.

## Privacy audit (`main.ts audit`, acceptance 3)

30 canaries from `demo/canaries.json`. Each was searched in every namespace that `describe_index_stats` lists, in every
index `listIndexes` returns. Dense indexes were searched with the canary sentence, sparse ones with the made-up drug
name. The positive control is each canary against its own paraphrase through `/embed` only (llama-text-embed-v2, query
vs passage). Nothing was upserted.

| Run (UTC) | Namespaces | Searches | max_similarity (where) | positive_min | baseline_max | exact hits | threshold | Result | Wall |
|---|---|---|---|---|---|---|---|---|---|
| 10:11 | 8 in 3 indexes | 240 | 0.1996 (c16, bg-city-dense/spike-stress) | 0.6127 | 0.1996 | 0 | 0.4627 | pass | 20.4 s |
| 10:38 | 11 in 4 indexes (adds `demo` ×2 and bg-lessons) | 330 | 0.1996 (same) | 0.6127 | 0.1996 | 0 | 0.4627 | pass | 24.1 s |
| 10:41 (the acceptance command as written) | 11 in 4 indexes (bg-lessons/fam-w3chk now 0 records) | 330 | 0.1996 (same) | 0.6127 | 0.1996 | 0 | 0.4627 | pass | 22.6 s |

- The 10:38 run saw bg-city-dense/demo and bg-city-sparse/demo with 19 records each (the prep below), and
  bg-lessons/fam-w3chk with 1 check lesson (deleted afterwards; a fetch then found 0).
- hg-scratch reports namespaces `smoke` and `probe` with 0 records: stats lag deletes (jev-pinecone gotcha 4).
- The gap between the weakest real paraphrase (0.6127) and the closest stored record (0.1996) is 0.41. The pass rule
  needs 0.15.
- Repeated at 10:47 and 10:50 on the final code: identical numbers, 27.0 s and 24.2 s.
- The report (`<root>/reports/audit.json`) keeps canary ids only, never their text.

## Geo-scoped prep for the demo hospital (`main.ts prep`, namespace `demo`, place hosp_02 41.8955, −87.6208)

Two runs, radius 1.5 km, coordinates sent as `latitude`/`longitude`/`radiusKm` (never "near <landmark>"). The cap per
run is the prep budget divided by the runs planned. Costs are Apify's figures read again 15 s after the last run.

| Need | Actor | Run | Wall, start → items | Items | Kept | Refused | Settled cost |
|---|---|---|---|---|---|---|---|
| pharmacy ("24 hour pharmacy") | scraperlink/google-maps-scraper | hmthp6qM882DR2WQf | 6.0 s | **0** | 0 | – | $0.00005 |
| parking | scraperlink | TuCqSia8zeQSyFd5X | 7.3 s | 9 | 9 | – | $0.0068 |
| hotel | scraperlink | zmilXtBUT4hicoa9h | 19.9 s | 6 | **0** | 6 × "no hours that parse" | $0.00455 |
| urgent care | scraperlink | hJm4Wkz5ZeytPa04K | 6.2 s | 4 | 4 | – | $0.00305 |
| page facts (1 start page) | apify/website-content-crawler | hkY4emf8upa8RU6Ni | 11.6 s | 1 page | 0 facts | – | $0.00104 |
| pharmacy ("pharmacy") | scraperlink | rYhI5h0tcUQ7lnM4V | 19.6 s | 6 | 6 | – | $0.00455 |
| page facts (2 start pages) | website-content-crawler | uyedDwGfjqNIGYjVr | 13.1 s | 3 pages | 0 facts | – | $0.00122 |

- **Total Apify spend: $0.0213** of the $0.05 prep budget (7 runs). Booked at the end of each scraperlink run: $0.00005
  (the start event only); the item charges arrived later, as the spike found.
- **19 validated records** are in `demo` in both indexes: 6 pharmacies, 9 parking, 4 urgent care.
- **The phrase "24 hour pharmacy" with coordinates returned 0 places**; "pharmacy" returned 6. The prep now searches
  by kind, and open-now is computed in code.
- **Hotels have no opening hours on Maps** in this run, so the "hours present" rule refused all 6. That rule is as
  specified; hotels stay out of memory until we decide what "open" means for a hotel.
- **The sommelier card, every places need:** the Store's first hit for "google maps <kind>" is
  compass/crawler-google-places, refused because its minimum cap is $0.50 (read keyless from `/v2/acts/{id}`). The
  chosen Actor is scraperlink/google-maps-scraper (score 0.75, about $0.00505 per run). kaix/google-maps-places-scraper
  scored 0.78 and fits the cap, but the desk has no input recipe for it, and the card says so.
- **Page facts: 0 verified facts from 4 pages.** The location page links to the visitor policy instead of stating
  visiting hours, and lists parking rates ("Up to 7 Hours: $15 7 to 24 Hours: $32"), which a logistics answer has no
  field for. The local reader (qwen3:4b-instruct) took 10.8–17.0 s per page (3 calls, 895–1,431 prompt tokens). No quote
  passed the copy-proof check, so nothing was stored.

## City memory after the prep (`once --root` on a copy of root1, at 10:25 and 10:40 UTC = Sun 04:25 and 04:40 in Chicago)

| Query | Source | Answer | open_now | hours_today | Distance | Lookup, 10:25 / 10:40 |
|---|---|---|---|---|---|---|
| l-930001-902 pharmacy_24h | memory | Walgreens Pharmacy | **false** | 10 AM–1 PM, 1:30 PM–6 PM | 0.28 km | 1,524 / 1,620 ms (first lookup of the process) |
| l-930001-903 parking | memory | Public Parking Garage | true | Open 24 hours | 0.67 km | 947 / 1,012 ms |

- The 10:40 run is acceptance 2: exit 0; out/ holds the two logistics answers (seq 1, 2), then the decisions (seq 3),
  then desk_status (seq 4). All 4 parse as desk_out; 9/9 decisions pass `decisionIssues`; `splitDecisions` with the
  family's domains passes 9 and drops 0. desk_status: 4 searches, **1 rerank unit** (dense and sparse disagreed on one
  of the two lookups).

- None of the 6 stored pharmacies is open at 04:25 on a Sunday by its pharmacy-counter hours, so the closest one is
  shown as closed. The answer does not claim a 24-hour pharmacy that memory does not hold.
- These two latencies are one cold process each (n = 1 each). The spike's warm p50 of 486 ms is the number for a
  running desk.

## M7, shrunk: three arms over ten needs (`main.ts prep --arms`, 10:43 UTC, keyless Store reads only, $0)

Ten needs: 8 places (pharmacy, parking, hotel, urgent care, pet boarding, 24-hour grocery, 24-hour gas station,
laundromat) and 2 page facts (visiting hours, cafeteria hours). Scored by code: an arm is right when its Actor is
feasible at our $0.10 cap and its schema fits the kind of need (for the sommelier, also one it has an input recipe for).

**Corrected in integration fix round 1 (`docs/facts/w3-integ-fix1.md`):** the grade is a pick on M7_ANSWER_KEY that
Apify will run at our cap, published as `m7.runnable_pick.*`. The sommelier's 10/10 below is by construction (it runs
only recipe Actors, all on the key, and only feasible ones), so it is no evidence of choice; the outcome of its picks
is `m7.needs_answered`. The 15:21 re-run and its JSON are in that file.

| Arm | Right | What it picked |
|---|---|---|
| sommelier (need phrase + tool query, feasibility gate) | **10/10** | scraperlink/google-maps-scraper for every place; apify/website-content-crawler for both page facts |
| the Store's first result for the need phrase | 0/10 | e.g. a job-listings API (pharmacy), SpotHero rates (parking, expected $0.24 > cap), Agoda (hotel), Yelp (urgent care), apartments.com (pet boarding), a Japanese restaurant site (gas station), Healthgrades (visiting hours) |
| the fixed Store favourite (compass/crawler-google-places) | 0/10 | refused every time: its minimum cap is $0.50 |

The right-Actor score is computed, not human-labeled. The live runs above add the rest of M7: p50 11.6 s and p95
19.9 s from start request to items (n = 7), 19 validated records for $0.0213 settled (about $0.0011 per record), and
needs answered with at least one validated record: 4 of 7 runs.

`metrics --root` over these reports (10:44 UTC) wrote 14 records that pass `V.metrics`. The two Jev records are
`synthetic: true` ("no Jev calls yet"); every other record is a measurement.

## Tabletop nights (`main.ts tabletop --n 200`, Claude Haiku 5.5)

- 10 calls, **131 distinct nights** kept, 14 refused by code (a role not on call in `on_call`, unknown roles or places,
  bad times), duplicates dropped. **$0.0117** by the price table.
- An earlier attempt failed on its first batch (the model returned more than the 25 items the schema allowed); its
  ledger row was lost in a re-sync of `~/dev-w3`. By the price table one Haiku batch costs about $0.001–0.002. That
  figure is an estimate, not a measurement.
- Mix: situations er_visit 32, admitted 33, fall_at_home 28, power_outage 24, unknown 14; every weekday 14–23 times;
  97 nights notify someone; place hosp_02 65, home 60, none 6.
- The file is `test/fixtures/desk/tabletop/scenarios.json`, marked `synthetic: true`. Judging it waits for Jev.

## Lessons through bg-lessons (scratch namespace fam-w3chk, then deleted)

- The first `ops_lessons` created the index bg-lessons (create-for-model, llama-text-embed-v2). It is now the 4th of
  Starter's 5 indexes.
- `lesson:notify_relative:aunt:no_ack` (add_backup): first store **kept 1, superseded 0**; the same lesson again: **kept 1,
  superseded 1**. Both `lessons_stored` carried the ops_lessons' incident id.
- A later incident in the namespace retrieved it before deciding: the notify ASK's `on_yes.to` became
  `["aunt", "child_a"]` with `lesson_ids: ["lesson:notify_relative:aunt:no_ack"]`.
- Tick wall times: 3.2 s (index create + store + decide), 1.8 s (store), 9.6 s (retrieve + decide). The 9.6 s tick
  matches the gateway's measured 9–11 s stalls (D10). n = 1, so it is not a p95.

## The serve test W7 reported

`bun test test/desk.runner.test.ts -t serve` and the whole W3 suite passed on hg-dev (0.57 s for the serve test). The
hang did not reproduce. The test now bounds every wait and always reaps its child, and `serve` exits within 5 s of
SIGTERM even if a tick is stuck.

## Spend in this pass

Apify $0.0213 (7 runs; the M7 arms used keyless reads only). Anthropic $0.0117 measured, plus one failed batch
estimated at ≤ $0.002. Pinecone: 1,560 audit searches in five runs, about 40 other calls, and 3 rerank units (1 in
each acceptance run at 10:40, 10:47 and 10:49); the 10:25 run's desk_status was deleted with its scratch root, so its
rerank count (0–2) is not known. Ollama: 3 local calls, under both locks. Jev:
none. No Sprite was created, the door token was not used, and no policy was touched.
