# W3 desk, integration fix round 1 (2026-11-29, 14:50–16:00 UTC)

MEASURED on hg-dev and the laptop unless a line says otherwise. Jev ran on fixtures (TypeSafe is not connected);
Pinecone and Apify ran live through the gateway. Box, Pushover and the card are not connected.

## Commits

| Commit | Item |
|---|---|
| 79ef070 | V3R-01: a lesson's backup comes from tonight's on-call order; any family role only for notify_relative |
| 6799396 | V3R-02, V3R-03, V3R-05 and the logistics beat: a stalled city search is sent once more; one index can answer alone; a failed lookup answers `none`; door queries are answered after decisions; unsettled Apify runs are read with backoff; desk_status only on change |
| 56f44e1 | the test for the single gateway discovery (pinecone.ts `warmGateway`) |
| d8a7b8c | the timing beat: keep-awake while the desk has work, the stall detector, discovery at start |
| f4ec4a4 | V3R-04: the door's lessons for the bad night come from `test/fixtures/desk/door-lessons.json` (synthetic) |
| 8d855a6 | W3P2-ACC-05: the arms are `m7.runnable_pick.*`; the sommelier's is 1 by construction |
| f821d83 | desk.db commits without an fsync (WAL + NORMAL); stalls carry the Sprite's I/O-stall time |

## Why the 14:02 desk took 53 s (the live desk's own ledger, read-only)

`/home/sprite/bg-desk/agent/ledger.db` on hg-dev, incident 800842. The desk was redeployed at 14:01:25.

| Time (UTC) | Row | ms |
|---|---|---|
| 14:02:35.020 | the fixtures judge (a `readFileSync` of a missing file plus hashing) | 972 |
| 14:02:48.8–52.6 | 5 × `/v1/gateway/list`, all started at 14:02:34.0: discovery caches only after its first call returns | 14,735–17,790 |
| 14:02:58.9–03:03.3 | 4 city searches, each started as its discovery returned, under a 4 s abort timer, all 200 | 9,091–10,644 |
| 14:03:06.3 / 09.7 | city lookups: parking, pharmacy (reranked) | 32,257 / 35,677 |
| 14:03:07.8 | describe bg-lessons | 8,842 |
| 14:03:23.8 | lessons search | 15,122 |
| 14:03:27.4 | decisions (DECIDE_WAIT_MS is 3 s) | – |
| 14:03:42.9 | the next pharmacy lookup, 15 s later | 4,650 |

Searches that returned 200 after 9–10.6 s under a 4 s abort, a 3 s wait that ended after 53 s, and a 972 ms section
with no network in it all say the desk process was not running on time. Two causes fit; neither is confirmed:
- **The disk.** hg-dev's `/` (and `/home/sprite`) is an overlay; `/tmp` is ext4 on `/dev/vdb`. At 15:20 UTC,
  `/proc/pressure/io` read `full total=2020869457` µs (2,021 s) over 13 h 58 min of uptime, about 4% of the time with
  every non-idle task stalled on I/O; CPU pressure `full` was 0. bun:sqlite defaults to `synchronous=2` (FULL): 50
  autocommit inserts took 306 ms on the overlay, and 2 ms with NORMAL (one run each). Every desk.db and ledger write
  waits for an fsync with FULL.
- **A pause.** A Sprite pauses when no exec session or HTTP request is active, even with services running
  (spike-fleet §2), and the desk held no keep-awake. Between 10:00 and 13:35 other agents' exec sessions kept hg-dev
  running; during the integration runs no builder was running.

What changed: desk.db uses NORMAL; the serving desk holds `bg-desk` awake while it has work; and every 500 ms sleep
that overruns by 2 s or more is logged as `desk stalled: …` with the Sprite's PSI `full` I/O-stall time in the same
window (near the stall's length: the disk; near 0: the process did not run). The next live run decides which it was.
The ledger itself (core/ledger.ts) still commits with FULL: reported to the architect.

## Tests

| Where | Tree | Result |
|---|---|---|
| laptop, Bun 1.4.5 | f821d83 | W3 prefixes + contracts + airlock-io: 318 pass, 0 fail; `tsc -p tsconfig/w3.json` clean |
| hg-dev `~/dev-w3-i1-1`, Bun 1.4.4 | 8d855a6 | 315 pass, 0 fail; tsc clean |

Every new test was also run against the code of 1ea031e (a `git archive` copy with only the new export names stubbed)
and failed there: the 3 dial tests, the 7 runner tests and the city test of this round, the discovery test
(5 `/v1/gateway/list` fetches instead of 1), and the W3 typecheck listed 4 `src/door` files (now 0).

## Acceptance 2, live, with this round's code (hg-dev, 15:18:08–15:18:10 UTC, a copy of root1)

Exit 0. out/: two answers from memory, then 9 decisions (0 `decisionIssues`), then desk_status (4 searches,
1 rerank unit). The run's own ledger: **one** `/v1/gateway/list` (287 ms) for the five parallel first calls, the four
city searches in 863–1,240 ms, the bg-lessons search in 811 ms, the rerank in 570 ms.

| Query | Answer | open_now | Lookup |
|---|---|---|---|
| l-930001-902 pharmacy_24h | Walgreens Pharmacy at Northwestern Memorial Hospital-Galter | true | 1,934 ms |
| l-930001-903 parking | Public Parking Garage | true | 1,541 ms |

The run read the 10 lessons that bg-lessons/demo holds now (the runbook's takes made them). The rows that went to
the notify-only aunt at 13:11 (V3R-01) now read:

| Decision | to | on_yes.to | lesson_ids |
|---|---|---|---|
| parking_info ask | child_b | child_b, child_a | lesson:parking_info:child_b:ask_timeout |
| pet_care ask | child_b | child_a (nobody else on call can do pets) | – |
| tell_employer ask | child_b | child_b, child_a | lesson:tell_employer:child_b:ask_timeout |
| notify_relative ask | child_b | aunt | – |

## Live Setup B with this round's desk (bg-desk redeployed at 15:37:51 UTC, bundle sha256 19fca81a6446…)

The desk was deployed from a `git archive` export of 9d7b9e7 with `./break-glass deploy desk --dev`. The first attempt
failed on a laptop network stall (`DELETE …/fs/delete: no answer within 3000 ms`), and its rollback stalled too
(`PUT …/services/bg-desk: no answer within 3000 ms`), which left no desk process for about a minute; the retry
succeeded (`bg-desk running as pid 30346, hardened`; `/proc/<pid>/status`: NoNewPrivs 1, CapEff 0). Reported to W5.
The desk's own rows at start: `desk serving /home/sprite/bg-desk (… keep-awake on)`, then
`gateway discovered at start in 1001 ms`.

**Run 1 (W3, incident 800938, 15:38:44–15:45:02): FAIL 3/12, every failure a laptop network stall on the door's
side.** Both births failed their egress read-back (`policy_get … → timeout (2 attempts)`, 6.1 and 6.2 s); the second
glass's destroy timed out 3 times, so the door failed the incident (`delete_failed`) and answered 409 busy to the
rest. The desk only ever got the session. It took its keep-awake 0.1 s after that record landed (15:38:48.403,
`desk holds bg-desk awake while it has work`), and hg-dev's Tasks API then listed `{"name":"bg-desk",…}`. Both
glasses read `{"error":"sprite not found"}` at 15:45:50. Slot A was held 15:35:48–15:46:23.

**Run 2 (W7's retry, incident 800946, 15:46:54–15:48:14, a 4c2d1f9 export; the desk code is the same as 9d7b9e7):
PASS 12/12.** From W7's timings JSON and the desk's ledger:

| | 14:02 run (old desk) | 800946 (this desk) |
|---|---|---|
| PIN → first desk decision | 73.2 s | **15.1 s** (§6: 15–18 s) |
| logistics answer from memory | none written (both searches aborted) | "CVS Pharmacy", 1,244 ms at the desk, seen 7.3 s after the request |
| the fixtures judge (one sync section) | 972 ms | 1 ms |
| `/v1/gateway/list` during the incident | 5, of 14.7–17.8 s | 0 (done at start) |
| city searches | 9.1–10.6 s | 0.73–1.10 s |
| judge → decisions written | 53 s | 1.9 s |
| `desk stalled` rows | (no detector) | 0 |

The hold was refreshed through the run (Tasks API at 15:48:48: started 15:48:48, expires 15:53:48). Other agents'
exec sessions were also on hg-dev during run 2, so it does not settle pause versus disk; the lag monitor's rows will.

## The desk's reports, where W5's `pullDeskReports` reads them (W3P2-ACC-06)

`/home/sprite/bg-desk/reports/` on hg-dev. Each command ran from `~/dev-w3-i1-1` with `--root /home/sprite/bg-desk`.
`prep` ran with `AGENT_HOME=/home/sprite/bg-desk/agent-reports`, so no second process wrote to the serving desk's
hash-chained ledger; `metrics` only read it.

| File | Written (UTC) | sha256 |
|---|---|---|
| m7-arms.json | 15:21 (`prep --arms`, keyless, $0) | 298d57bc… |
| prep-20261129T152209.json | 15:22 (`prep --budget 0.028`) | d67ba1b4… |
| metrics.json | 15:22 (`metrics`) | b80bae8a… |
| audit.json | 12:34 (unchanged) | 54db56e3… |

**The prep** (namespace `demo`, hosp_02 at 41.8955, −87.6208, radius 1.5 km, cap $0.007 per run). The budget was what
remained of the $0.05 prep cap after the morning's $0.0213. 16 validated records were upserted into both city
indexes. Total prep spend today: $0.0388.

| Need | Actor | Run | Start → items | Items | Kept | Refused | Settled |
|---|---|---|---|---|---|---|---|
| pharmacy | scraperlink/google-maps-scraper | aHtGilq7CxuVXwZIG | 6.1 s | 3 | 3 | – | $0.00230 |
| parking | scraperlink/google-maps-scraper | aPe7uuPttjmaS0EW1 | 6.1 s | 9 | 9 | – | $0.00680 |
| hotel | scraperlink/google-maps-scraper | TKslqKRCgeoYwDtIB | 7.3 s | 7 | 0 | 7 × no hours that parse | $0.00530 |
| urgent_care | scraperlink/google-maps-scraper | lhvYXm8Ah5eibyyWQ | 5.6 s | 4 | 4 | – | $0.00305 |

The Store favourite, compass/crawler-google-places, was refused for every place need: its minimum cap is $0.50.
Hotels still have no opening hours on Maps, so none was kept.

**M7, three arms over ten needs** (keyless Store reads, 15:21). The sommelier picked scraperlink for every place need
and website-content-crawler for both page facts. Its 10/10 is by construction: it runs only Actors it has a recipe
for, every one is on the answer key, and it picks only feasible ones (W3P2-ACC-05). The outcome of its picks is
`m7.needs_answered`: 3 of 4 runs answered (hotel 0/7).

| Need | Sommelier | First Store result (why wrong) | Fixed favourite |
|---|---|---|---|
| pharmacy_24h | scraperlink/google-maps-scraper | fantastic-jobs/career-site-job-listing-api (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| parking | scraperlink/google-maps-scraper | automation-lab/spothero-parking-rates-availability (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| hotel_near | scraperlink/google-maps-scraper | bovi/agoda-scraper (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| urgent_care | scraperlink/google-maps-scraper | epicscrapers/yelp-scraper (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| pet_boarding | scraperlink/google-maps-scraper | scrapesage/apartments-com-scraper (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| grocery_24h | scraperlink/google-maps-scraper | abotapi/coles-au-scraper (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| gas_station_24h | scraperlink/google-maps-scraper | scrapewise/tabelog-scraper (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| laundromat | scraperlink/google-maps-scraper | hichemdev/google-autocomplete-keywords (not on the places answer key) | minimum cap $0.5 above our $0.1 |
| visiting_hours | apify/website-content-crawler | parseforge/healthgrades-scraper (not on the page facts answer key) | not on the page facts answer key |
| cafeteria_hours | apify/website-content-crawler | compass/crawler-google-places (not on the page facts answer key) | not on the page facts answer key |

**metrics.json** (14 records, all pass V.metrics). `m8.search_from_memory_s` is the serving desk's own city lookups
(n = 29), including the 14:02 stall (32.3 s and 35.7 s), which is why its p95 is 32.3 s. The spike's warm p50 was
0.49 s.

| Key | Value | n | p50 | p95 | Data |
|---|---|---|---|---|---|
| `m6.jev_calls` | 11 | 11 | – | – | synthetic |
| `m6.jev_cost_usd` | 0 | 11 | – | – | synthetic |
| `m7.live_run_s` | 6.062 | 4 | 6.062 | 7.349 | measured |
| `m7.needs_answered` | 0.75 | 4 | – | – | measured |
| `m7.live_cost_usd` | 0.01745 | 4 | – | – | measured |
| `m7.usd_per_answer` | 0.001091 | 16 | – | – | measured |
| `m7.runnable_pick.sommelier` | 1 | 10 | – | – | measured |
| `m7.runnable_pick.first_result` | 0 | 10 | – | – | measured |
| `m7.runnable_pick.fixed` | 0 | 10 | – | – | measured |
| `m8.search_from_memory_s` | 2.813 | 29 | 2.813 | 32.257 | measured |
| `m8.canaries` | 30 | 30 | – | – | measured |
| `m8.canary_max_similarity` | 0.1996 | 360 | – | – | measured |
| `m8.canary_positive_min` | 0.6127 | 30 | – | – | measured |
| `m8.canary_exact_hits` | 0 | 30 | – | – | measured |

## Spend this round

Apify $0.01745 (4 prep runs, settled 15 s after the last; the arms used keyless reads only). Pinecone: acceptance 2
made 4 city searches, 1 lessons search and 1 rerank unit; the prep made 2 upserts of 16 records. Anthropic $0. Jev:
none. Ollama: none.

## The JSON reports, as written

### metrics.json

```json
{
  "v": 1,
  "generated_at": "2026-11-29T15:22:22.866Z",
  "git_sha": null,
  "records": [
    {
      "n": 11,
      "p50": null,
      "p95": null,
      "note": "11 of 11 calls answered by fixtures (generated or replayed, not measured)",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M6",
      "key": "m6.jev_calls",
      "label": "Jev calls by the desk",
      "value": 11,
      "unit": "count",
      "source": "desk.db jev_calls",
      "synthetic": true
    },
    {
      "n": 11,
      "p50": null,
      "p95": null,
      "note": "11 of 11 calls answered by fixtures (generated or replayed, not measured)",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M6",
      "key": "m6.jev_cost_usd",
      "label": "Jev bill",
      "value": 0,
      "unit": "usd",
      "source": "desk.db jev_calls",
      "synthetic": true
    },
    {
      "n": 4,
      "p50": 6.062,
      "p95": 7.349,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.live_run_s",
      "label": "Live Actor run, start request to items",
      "value": 6.062,
      "unit": "s",
      "source": "reports/prep-*.json",
      "synthetic": false
    },
    {
      "n": 4,
      "p50": null,
      "p95": null,
      "note": "pharmacy 3/3, parking 9/9, hotel 0/7, urgent_care 4/4",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.needs_answered",
      "label": "Needs with at least one validated record",
      "value": 0.75,
      "unit": "ratio",
      "source": "reports/prep-*.json",
      "synthetic": false
    },
    {
      "n": 4,
      "p50": null,
      "p95": null,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.live_cost_usd",
      "label": "Apify spend for the prep, settled",
      "value": 0.01745,
      "unit": "usd",
      "source": "reports/prep-*.json",
      "synthetic": false
    },
    {
      "n": 16,
      "p50": null,
      "p95": null,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.usd_per_answer",
      "label": "Apify spend per validated record",
      "value": 0.001091,
      "unit": "usd",
      "source": "reports/prep-*.json",
      "synthetic": false
    },
    {
      "n": 10,
      "p50": null,
      "p95": null,
      "note": "1 by construction where it picks: it runs only Actors it has a recipe for, all on the answer key, and only feasible ones. Not evidence of choice; the outcome of its picks is m7.needs_answered (prep runs)",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.runnable_pick.sommelier",
      "label": "Runnable pick on the answer key, sommelier arm",
      "value": 1,
      "unit": "ratio",
      "source": "reports/m7-arms.json (keyless Store reads)",
      "synthetic": false
    },
    {
      "n": 10,
      "p50": null,
      "p95": null,
      "note": "the Store's first hit for the need phrase: on the answer key for the kind of need and runnable at our $0.10 cap (no rental, minimum cap readable and within it)",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.runnable_pick.first_result",
      "label": "Runnable pick on the answer key, first result arm",
      "value": 0,
      "unit": "ratio",
      "source": "reports/m7-arms.json (keyless Store reads)",
      "synthetic": false
    },
    {
      "n": 10,
      "p50": null,
      "p95": null,
      "note": "the Store favourite, compass/crawler-google-places, for every need: on the answer key for the kind of need and runnable at our $0.10 cap",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M7",
      "key": "m7.runnable_pick.fixed",
      "label": "Runnable pick on the answer key, fixed arm",
      "value": 0,
      "unit": "ratio",
      "source": "reports/m7-arms.json (keyless Store reads)",
      "synthetic": false
    },
    {
      "n": 29,
      "p50": 2.813,
      "p95": 32.257,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M8",
      "key": "m8.search_from_memory_s",
      "label": "Answer from city memory (dense ∥ sparse, RRF)",
      "value": 2.813,
      "unit": "s",
      "source": "desk ledger memory rows",
      "synthetic": false
    },
    {
      "n": 30,
      "p50": null,
      "p95": null,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M8",
      "key": "m8.canaries",
      "label": "Canaries audited",
      "value": 30,
      "unit": "count",
      "source": "reports/audit.json (12 namespaces, 360 searches)",
      "synthetic": false
    },
    {
      "n": 360,
      "p50": null,
      "p95": null,
      "note": "pass: below 0.4627 (positive_min minus 0.15)",
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M8",
      "key": "m8.canary_max_similarity",
      "label": "Highest canary similarity to any stored record",
      "value": 0.1996,
      "unit": "ratio",
      "source": "reports/audit.json (12 namespaces, 360 searches)",
      "synthetic": false
    },
    {
      "n": 30,
      "p50": null,
      "p95": null,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M8",
      "key": "m8.canary_positive_min",
      "label": "Lowest canary-to-paraphrase similarity (what a leak looks like)",
      "value": 0.6127,
      "unit": "ratio",
      "source": "reports/audit.json (12 namespaces, 360 searches)",
      "synthetic": false
    },
    {
      "n": 30,
      "p50": null,
      "p95": null,
      "note": null,
      "measured_at": "2026-11-29T15:22:22.866Z",
      "id": "M8",
      "key": "m8.canary_exact_hits",
      "label": "Canaries found word for word",
      "value": 0,
      "unit": "count",
      "source": "reports/audit.json (12 namespaces, 360 searches)",
      "synthetic": false
    }
  ]
}
```

### m7-arms.json

```json
{
  "v": 1,
  "generated_at": "2026-11-29T15:21:03.975Z",
  "scored_by": "code: a pick is runnable when it is on M7_ANSWER_KEY for the kind of need, not a rental, and its minimum cap is readable and within $0.10. The sommelier's is 1 by construction where it picks (it runs only recipe Actors, all on the key); its outcome is m7.needs_answered",
  "answer_key": {
    "places": [
      "scraperlink/google-maps-scraper",
      "compass/google-maps-extractor",
      "compass/crawler-google-places",
      "microworlds/crawler-google-places"
    ],
    "page_facts": [
      "apify/website-content-crawler",
      "apify/rag-web-browser"
    ]
  },
  "rows": [
    {
      "need": "pharmacy_24h",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "fantastic-jobs/career-site-job-listing-api",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "parking",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "automation-lab/spothero-parking-rates-availability",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "hotel_near",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "bovi/agoda-scraper",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "urgent_care",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "epicscrapers/yelp-scraper",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "pet_boarding",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "scrapesage/apartments-com-scraper",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "grocery_24h",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "abotapi/coles-au-scraper",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "gas_station_24h",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "scrapewise/tabelog-scraper",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "laundromat",
      "cls": "places",
      "sommelier": {
        "actor": "scraperlink/google-maps-scraper",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "hichemdev/google-autocomplete-keywords",
        "right": false,
        "reason": "not on the places answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "minimum cap $0.5 above our $0.1"
      }
    },
    {
      "need": "visiting_hours",
      "cls": "page_facts",
      "sommelier": {
        "actor": "apify/website-content-crawler",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "parseforge/healthgrades-scraper",
        "right": false,
        "reason": "not on the page facts answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "not on the page facts answer key"
      }
    },
    {
      "need": "cafeteria_hours",
      "cls": "page_facts",
      "sommelier": {
        "actor": "apify/website-content-crawler",
        "right": true,
        "reason": null
      },
      "first_result": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "not on the page facts answer key"
      },
      "fixed": {
        "actor": "compass/crawler-google-places",
        "right": false,
        "reason": "not on the page facts answer key"
      }
    }
  ]
}
```

### prep-20261129T152209.json

```json
{
  "v": 1,
  "generated_at": "2026-11-29T15:22:09.999Z",
  "namespace": "demo",
  "place": "hosp_02",
  "budget_usd": 0.028,
  "cap_per_run_usd": 0.007,
  "steps": [
    {
      "need": "pharmacy",
      "cls": "places",
      "chosen": "scraperlink/google-maps-scraper",
      "favourite": {
        "actor": "compass/crawler-google-places",
        "feasible": false,
        "reason": "minimum cap $0.5 above our $0.007"
      },
      "candidates": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "score": 0.707,
          "feasible": true,
          "note": "chosen: about $0.00505 per run"
        },
        {
          "actor": "compass/crawler-google-places",
          "score": 0.777,
          "feasible": false,
          "note": "minimum cap $0.5 above our $0.007"
        },
        {
          "actor": "kaix/google-maps-places-scraper",
          "score": 0.773,
          "feasible": true,
          "note": "fits the cap; no input recipe here yet"
        }
      ],
      "attempts": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "run_id": "aHtGilq7CxuVXwZIG",
          "status": "SUCCEEDED",
          "ms": 6062
        }
      ],
      "run_ms": 6062,
      "items": 3,
      "kept": 3,
      "refused": {},
      "relevance": "not checked (Jev not live)"
    },
    {
      "need": "parking",
      "cls": "places",
      "chosen": "scraperlink/google-maps-scraper",
      "favourite": {
        "actor": "compass/crawler-google-places",
        "feasible": false,
        "reason": "minimum cap $0.5 above our $0.007"
      },
      "candidates": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "score": 0.707,
          "feasible": true,
          "note": "chosen: about $0.00505 per run"
        },
        {
          "actor": "compass/crawler-google-places",
          "score": 0.777,
          "feasible": false,
          "note": "minimum cap $0.5 above our $0.007"
        },
        {
          "actor": "kaix/google-maps-places-scraper",
          "score": 0.773,
          "feasible": true,
          "note": "fits the cap; no input recipe here yet"
        }
      ],
      "attempts": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "run_id": "aPe7uuPttjmaS0EW1",
          "status": "SUCCEEDED",
          "ms": 6086
        }
      ],
      "run_ms": 6086,
      "items": 9,
      "kept": 9,
      "refused": {},
      "relevance": "not checked (Jev not live)"
    },
    {
      "need": "hotel",
      "cls": "places",
      "chosen": "scraperlink/google-maps-scraper",
      "favourite": {
        "actor": "compass/crawler-google-places",
        "feasible": false,
        "reason": "minimum cap $0.5 above our $0.007"
      },
      "candidates": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "score": 0.707,
          "feasible": true,
          "note": "chosen: about $0.00505 per run"
        },
        {
          "actor": "compass/crawler-google-places",
          "score": 0.777,
          "feasible": false,
          "note": "minimum cap $0.5 above our $0.007"
        },
        {
          "actor": "kaix/google-maps-places-scraper",
          "score": 0.773,
          "feasible": true,
          "note": "fits the cap; no input recipe here yet"
        }
      ],
      "attempts": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "run_id": "TKslqKRCgeoYwDtIB",
          "status": "SUCCEEDED",
          "ms": 7349
        }
      ],
      "run_ms": 7349,
      "items": 7,
      "kept": 0,
      "refused": {
        "no hours that parse": 7
      },
      "relevance": "not checked (Jev not live)"
    },
    {
      "need": "urgent_care",
      "cls": "places",
      "chosen": "scraperlink/google-maps-scraper",
      "favourite": {
        "actor": "compass/crawler-google-places",
        "feasible": false,
        "reason": "minimum cap $0.5 above our $0.007"
      },
      "candidates": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "score": 0.707,
          "feasible": true,
          "note": "chosen: about $0.00505 per run"
        },
        {
          "actor": "compass/crawler-google-places",
          "score": 0.777,
          "feasible": false,
          "note": "minimum cap $0.5 above our $0.007"
        },
        {
          "actor": "kaix/google-maps-places-scraper",
          "score": 0.773,
          "feasible": true,
          "note": "fits the cap; no input recipe here yet"
        }
      ],
      "attempts": [
        {
          "actor": "scraperlink/google-maps-scraper",
          "run_id": "lhvYXm8Ah5eibyyWQ",
          "status": "SUCCEEDED",
          "ms": 5575
        }
      ],
      "run_ms": 5575,
      "items": 4,
      "kept": 4,
      "refused": {},
      "relevance": "not checked (Jev not live)"
    }
  ],
  "records": 16,
  "runs": [
    {
      "run_id": "aHtGilq7CxuVXwZIG",
      "actor": "scraperlink/google-maps-scraper",
      "booked_usd": 0,
      "final_usd": 0.0023000000000000004
    },
    {
      "run_id": "aPe7uuPttjmaS0EW1",
      "actor": "scraperlink/google-maps-scraper",
      "booked_usd": 0.00005,
      "final_usd": 0.0068000000000000005
    },
    {
      "run_id": "TKslqKRCgeoYwDtIB",
      "actor": "scraperlink/google-maps-scraper",
      "booked_usd": 0.00005,
      "final_usd": 0.0053
    },
    {
      "run_id": "lhvYXm8Ah5eibyyWQ",
      "actor": "scraperlink/google-maps-scraper",
      "booked_usd": 0,
      "final_usd": 0.00305
    }
  ],
  "cost_usd": 0.01745
}
```

### audit.json

```json
{
  "v": 1,
  "generated_at": "2026-11-29T12:34:43.394Z",
  "canaries": 30,
  "max_similarity": 0.1996,
  "max_at": {
    "canary": "c16",
    "index": "bg-city-dense",
    "namespace": "spike-stress"
  },
  "positive_min": 0.6127,
  "baseline_max": 0.1996,
  "exact_hits": 0,
  "exact": [],
  "threshold": 0.4627,
  "pass": true,
  "namespaces": [
    {
      "index": "hg-scratch",
      "kind": "dense",
      "namespace": "smoke",
      "records": 0
    },
    {
      "index": "hg-scratch",
      "kind": "dense",
      "namespace": "probe",
      "records": 0
    },
    {
      "index": "bg-city-dense",
      "kind": "dense",
      "namespace": "demo",
      "records": 19
    },
    {
      "index": "bg-city-dense",
      "kind": "dense",
      "namespace": "spike-eval",
      "records": 40
    },
    {
      "index": "bg-city-dense",
      "kind": "dense",
      "namespace": "spike-stress",
      "records": 36
    },
    {
      "index": "bg-city-dense",
      "kind": "dense",
      "namespace": "spike-live",
      "records": 4
    },
    {
      "index": "bg-city-sparse",
      "kind": "sparse",
      "namespace": "demo",
      "records": 19
    },
    {
      "index": "bg-city-sparse",
      "kind": "sparse",
      "namespace": "spike-stress",
      "records": 36
    },
    {
      "index": "bg-city-sparse",
      "kind": "sparse",
      "namespace": "spike-eval",
      "records": 40
    },
    {
      "index": "bg-city-sparse",
      "kind": "sparse",
      "namespace": "spike-live",
      "records": 4
    },
    {
      "index": "bg-lessons",
      "kind": "dense",
      "namespace": "fam-w3chk",
      "records": 0
    },
    {
      "index": "bg-lessons",
      "kind": "dense",
      "namespace": "demo",
      "records": 8
    }
  ],
  "searches": 360,
  "ms": 31640
}
```
