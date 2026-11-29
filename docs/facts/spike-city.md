# City memory spike: Pinecone (dense + sparse) and Apify, measured

Measured from Sprite `hg-dev` (org o-o-jae) on 2026-11-29 between 02:11 and 02:26 UTC, through the connector gateway
with no keys on the box. The keyless Store, Actor-detail and default-build response shapes were also checked from the
laptop just before. Code: `scripts/spike-city.ts`. Phases are `selftest`, `store`, `pinecone`, `stress`, `apify`,
`hours` and `memory`. Raw outputs are on hg-dev in `~/dev-city/.agent/spike-city/*.json` (`AGENT_HOME=~/dev-city/.agent`).
Percentiles are nearest-rank, and latencies are wall clock from the Sprite.

## Headlines
1. **Sparse create-for-model works through the gateway.** `bg-city-sparse` (`pinecone-sparse-english-v0`) was Ready
   3.5 s after the request, with `vector_type: sparse` and `metric: dotproduct`. No `/embed` fallback is needed.
   `pinecone.ensureIndex()` works for it unchanged.
2. **On this corpus, hybrid buys margin, not accuracy.**
   - Dense-only and dense+sparse RRF were both **20/20** top-1 on the 20-query eval (10 exact names, 10 needs). Two
     identical runs. Sparse alone was 18/20.
   - On a stress set of 36 same-brand chain stores, all arms were 10/10. Dense won those identifier queries by a hair:
     the runner-up scored **0.967 of the winner at the median and 0.997 at worst**. Sparse separated them clearly
     (0.72 median).
   - RRF adds **+67–91 ms p50** (469 vs 378–402 ms).
3. **Rerank only on disagreement is cheap and changed nothing here.**
   - The dense and sparse top hits disagreed on 3/20 queries (15%). Reranking those cost +31 ms p50 overall.
   - Always reranking doubles latency (p50 about 1.0 s) and spends 20 units per 20 queries, with no accuracy gain.
4. **The Store can't be searched by need.** The raw need phrase surfaced **0 places Actors for 5/5 needs** (Etsy,
   Instagram, jobs, rentals). A tool query, "google maps <kind>", is required.
   - The top Actor, `compass/crawler-google-places`, is **infeasible at a $0.10 cap**: its minimum cap is $0.50.
   - Chosen: `scraperlink/google-maps-scraper`.
5. **The one run.**
   - Run `Gtn8zrRZ17VbvVcje`: SUCCEEDED, **8.3 s on Apify, 10.1 s wall, $0.00305**.
   - It returned **4 places, not 10**, and relevance was poor. The landmark in the query string ("near Northwestern
     Memorial Hospital") made Google return the hospital's own pavilions.
6. **Open now can be computed in code. Yes**, with caveats (section 3).
   - The Actor returns weekly hours per day, an IANA `timezone` and Google's live state.
   - The computed state at fetch time matched Google's for **3/3** places with hours. The 4th had no hours and reads
     "unknown"; it is never guessed.
7. **From memory vs live:** the "24 h pharmacy" lookup took **486 ms p50 / 568 ms p95** (n = 20), against 10.1 s for
   the live run. The on-screen claim "0.36 s vs about 41 s" in CHAMPION.md should become these measured numbers.

---

## 1. Pinecone

### Indexes (create-for-model through the gateway)
| Index | Model | vector_type / metric | Dimension | Ready after request | Read / write params Pinecone set |
|---|---|---|---|---|---|
| `bg-city-sparse` | pinecone-sparse-english-v0 | sparse / dotproduct | null | **3,519 ms** | `input_type` query/passage, `truncate END`, `max_tokens_per_sequence 512`, `return_tokens false` |
| `bg-city-dense` | llama-text-embed-v2 | dense / cosine | 1024 | **3,112 ms** | `input_type` query/passage, `truncate END`, `dimension 1024` |

- Both indexes are tagged `owner=hacksgiving, app=break-glass, purpose=city-memory`.
- `ensureIndex` on an existing index took 250–720 ms.
- The Starter plan now has **3 of its 5 indexes in use**: `hg-scratch`, `bg-city-dense` and `bg-city-sparse`. The gateway
  cannot delete indexes. `bg-lessons` (planned) would be the 4th.
- Namespaces in both indexes:
  - `spike-eval`: 40 synthetic records.
  - `spike-stress`: 36 synthetic records.
  - `spike-live`: 4 real places from the Apify run.

  Synthetic records carry `synthetic: true`, `source: "synthetic"`, `source_url: "synthetic:bg-spike/<id>"` and
  `run_id: "synthetic"`, and use fictional names. **Never surface them as real places.**
- The production namespaces (`demo`, `fam-<id>`) are untouched.

### City record as stored (`cityRecord()` in the script)
- **Required fields:** `name, kind, geo_cell, hours_struct, source_url, run_id, dataset_id, fetched_at, valid_to, half_life_days`.
- **Helper fields:**
  - `rid`: a copy of `_id`, so a search can be restricted with `{rid: {$in: [...]}}`. Filtering on `_id` itself was not tried.
  - `text`: the embedded field, built as name + kind + address + hours summary.
  - `category, address, lat, lng, tz, source, synthetic, place_id, actor_id, query`.
  - `distance_m`: haversine distance to the hospital, computed in code.
  - `open_24_7`.
  - `fetched_at_ts`, `valid_to_ts`: epoch seconds, because Pinecone range filters work on numbers only and not on ISO strings.
  - `phone, rating, state_at_fetch`: when the Actor gives them. These are business data only.
  - `services`, `pharmacy_service`, `pharmacy_hours_struct`, `pharmacy_open_24_7`: when the Actor returns service hours.
- **`geo_cell`:** geohash precision 6 (about 1.2 × 0.6 km). The hospital is in `dp3wq4`.
- **`hours_struct`:** metadata must be flat, so this is a JSON string:
  `{"v":1,"tz":"America/Chicago","tz_source":"actor","days_known":[0..6],"periods":[[day,openMin,closeMin],…],"always_open":true}`.
  Day 0 is Sunday. Minutes are counted from local midnight, and a close above 1440 runs past midnight.
- **Validity windows (design choices, not measured):**
  - `valid_to` = `fetched_at` + 30 days.
  - `half_life_days`: pharmacy 90, urgent care 60, parking 30, pet boarding 90, hotel 30.

### Write → searchable
| Write | Upsert (one NDJSON request) | Visible after the upsert ack |
|---|---|---|
| 40 records, `spike-eval` | dense 1,327 / 1,396 ms; sparse 1,105 / 1,172 ms (2 runs) | first search poll: 557–941 ms |
| 36 records, `spike-stress` | dense 1,868 / 1,068 ms; sparse 826 / 698 ms | first search poll: 202–1,078 ms |
| 4 records, `spike-live` | dense 1,052 / 1,094 ms; sparse 1,271 / 786 ms | fetch by id: 260–1,108 ms |

### Eval design (`pinecone` phase)
- **Corpus:** 40 fictional businesses near Northwestern Memorial Hospital (41.8956, −87.6214):
  - 10 pharmacies, 8 urgent cares, 8 parking, 7 pet boarding, 7 hotels.
  - They include deliberate near-duplicates: `Lakefront Drug #4521` vs `#4512`, `Lot 7A` vs `Lot 7B`,
    `Lakeshore Urgent Care` vs `Lakeshore Walk-In Clinic`, and one brand at two sites.
- **Queries:** 10 exact names (E1–E10, one gold record each) and 10 needs (N1–N10, gold = the acceptable set, e.g. all
  three 24 h pharmacies). Two passes. Accuracy comes from pass 1; latency from both passes (n = 40).
- **Arms:**
  - dense-only (top 10).
  - sparse-only.
  - RRF over both top-10 lists: k = 60, ties broken by best rank, then dense rank.
  - RRF + integrated rerank on disagreement. "Disagreement" means dense top-1 ≠ sparse top-1. Integrated rerank is a
    dense-index search with `filter: {rid: {$in: fused top-10}}` plus `rerank` (`bge-reranker-v2-m3`, `rank_fields: [text]`).
    It returned all 10 candidates every time.
  - The same with standalone `/rerank` over the fused texts.
  - Always rerank (integrated, every query).

### Accuracy (two full runs at 02:13 and 02:24 UTC; identical results)
| Arm | Top-1, all | Top-1, exact names | Top-1, needs | Hit@3 | MRR@10 |
|---|---|---|---|---|---|
| dense only | **20/20** | 10/10 | 10/10 | 20/20 | 1.000 |
| sparse only | 18/20 | 10/10 | 8/10 | 19/20 | 0.938 |
| RRF (dense + sparse) | **20/20** | 10/10 | 10/10 | 20/20 | 1.000 |
| RRF + integrated rerank on disagreement | 20/20 | 10/10 | 10/10 | 20/20 | 1.000 |
| RRF + standalone `/rerank` on disagreement | 20/20 | 10/10 | 10/10 | 20/20 | 1.000 |
| RRF + always rerank | 20/20 | 10/10 | 10/10 | 20/20 | 1.000 |

- **Disagreements, 3/20:**
  - **N1** "24 hour pharmacy near Northwestern Memorial Hospital": both top hits were correct but different (MedMart vs Night Owl).
  - **N2** "pharmacist available at 3 am…": sparse put Erie Street Urgent Care first; the right answer was 4th.
  - **N5** "dog boarding tonight with late-night drop-off": sparse put Lakefront Pet Lodge first; the right answer was 2nd.
- RRF kept dense's answer in all three, so reranking never changed a top-1.

### Latency (ms, wall, from hg-dev; run 1 / run 2)
| Path | n | p50 | p95 |
|---|---|---|---|
| dense search, one call | 40 | 378 / 402 | 779 / 654 |
| sparse search, one call | 40 | 405 / 393 | 601 / 711 |
| **RRF: dense + sparse in parallel, fused** | 40 | **469 / 469** | 769 / 849 |
| **RRF + rerank on disagreement** | 40 | **500 / 500** | 801 / 964 |
| RRF + always rerank | 20 | 913 / 1,010 | 1,478 / 1,563 |
| integrated rerank call alone (search + rerank) | 23 | 466 / 395 | 913 / 647 |
| standalone `/rerank` call alone, 10 docs | 3 | 239 / 276 | 313 / 293 |
| memory lookup in `spike-live`: dense + sparse with `kind` filter, RRF, open-now in code | 20 | **486** | **568** |

### Stress set (`stress` phase): same-brand chains told apart only by store number or street address
- **Corpus:** 36 records in `spike-stress`: "Lakefront Drug #4501–#4524" and "MedMart Pharmacy #201–#212".
  - The notes are identical within each brand.
  - Addresses come in digit-permuted pairs on the same street (1531 vs 1351 N Wells St; 2828 vs 2882 N Broadway).
- **Queries:** 5 by store number ("Lakefront Drug #4517", "Lakefront Drug store 4509", "MedMart #211") and 5 by address
  ("pharmacy at 2882 N Broadway", "3104 N Southport Ave pharmacy").
- **Results:**
  - All arms 10/10; no disagreements, so no rerank was spent.
  - Latency (n = 10): dense p50 481 / 215, RRF p50 615 / 402.

**Top-2 / top-1 score ratio** (how close the runner-up came; 1.0 is a tie):

| Query set | dense median (worst) | sparse median (worst) |
|---|---|---|
| main eval, exact names | 0.795 (0.922) | 0.617 (0.720) |
| main eval, needs | 0.805 (0.991) | 0.699 (0.994) |
| **stress, store numbers** | **0.967 (0.997)** | **0.718 (0.732)** |
| **stress, addresses** | **0.973 (0.977)** | **0.798 (0.852)** |

### Reading
- Up to 40 records per namespace, with names and identifiers written as in the record, **dense alone is at ceiling**.
  Do not claim that hybrid beats dense on accuracy from this spike.
- **What hybrid really buys is robustness on identifiers.** Dense ranked "#4517" first with a runner-up at 99.7% of
  its score. Any reformatting, typo or larger chain could flip it. Sparse keeps a clear margin, and RRF keeps dense's
  wins where sparse misreads a need (N2, N5).
  - Cost: one more index, one parallel request, +67–91 ms p50.
  - For the M8 chart to show a difference, the eval needs harder cases: identifiers formatted differently in query and
    record ("Walgreens Clark & Division" vs "1201 N Clark St"), typos, or hundreds of same-brand records.
- **Rerank:** gate it on disagreement, and use **standalone `/rerank` over the fused texts**. It was faster than
  integrated rerank (p50 239–276 vs 395–466 ms) because it skips re-embedding and the search.
- **Budget:** each full `pinecone` run spends **26 rerank units** (20 always + 3 + 3). This spike spent **52**, plus 3 in
  earlier sessions, of Starter's 500 per month. The stress run spent 0.

---

## 2. Apify

### Keyless Store search
- **Store search:** `GET https://api.apify.com/v2/store?search=…&limit=10&includeInputSchema=true` works with no token.
  - **With `includeInputSchema=true`, `limit` must be ≤ 10.** Otherwise Apify answers 400 `invalid-parameter`
    ("Parameter 'limit' must be 10 or less when 'includeInputSchema' is true").
  - The embedded `inputSchema` has only property **names and types**: no titles, descriptions, defaults or min/max.
  - `username=<dev>` lists one developer's Store Actors.
  - Latency from hg-dev (n = 13 per run): **p50 556 ms / p95 1,902 ms** on the first run, then p50 131 / p95 1,956 ms,
    probably cached.
- **Actor details:** `GET https://api.apify.com/v2/acts/<user>~<name>` (keyless) gives `pricingInfos[].minimalMaxTotalChargeUsd`
  and `defaultRunOptions`. Neither is in the Store listing. p50 104–108 ms, p95 290–294 ms (n = 6).
- **Default build:** `GET https://api.apify.com/v2/acts/<user>~<name>/builds/default` (keyless; fetched from the laptop)
  gives:
  - the full input schema with min/max/defaults (scraperlink: `num` min **10** / max 500 / default 200);
  - `actorDefinition.minMemoryMbytes` / `maxMemoryMbytes` (scraperlink: **128 / 128**);
  - the dataset views and the README with an example item.
- `apify.storeSearch()` drops `currentPricingInfo` details, `inputSchema` and `readmeSummary`, so the script calls the
  public API itself.

### Need phrase vs tool query (`store` phase)
| Need | Places tools among the raw phrase's top 10 | Best raw candidate (score, fit) | Tool query → top 3 |
|---|---|---|---|
| 24 hour pharmacy | 0 (Etsy, Instagram, jobs) | khadinakbar/instagram-highlights-scraper (0.533, 0.29) | "google maps pharmacy" → compass/crawler-google-places, compass/Google-Maps-Reviews-Scraper, lukaskrivka/google-maps-with-contact-details |
| hospital parking | 0 (SpotHero rates, a Japan restaurant site, Healthgrades) | tri_angle/airbnb-scraper (0.546, 0.30) | same top 3 |
| pet boarding | 0 (apartments, rentals, Kijiji) | petersutarik/aso-keyword-intel (0.532, 0.30) | same top 3 |
| urgent care open now | 0 (Yelp, Facebook, job boards) | johnvc/workday-career-sites-api (0.515, 0.30) | same top 3 |
| hotel near hospital | 0 (Agoda, Tripadvisor, Booking) | vittuhy/google-travel-hotel-prices (0.548, 0.29) | same top 3 |

`compass/google-maps-extractor` **never appears in text search**: it is not in the top 100 for "google maps",
"google maps scraper", "google maps places" or "places". It was found only by listing the top developers' other Actors
(`username=compass`). The script does this "developer expansion" for the top 3 developers per need.

### Scores (the CHAMPION's five criteria; identical for all five needs, since one Maps tool serves every kind)
Weights: verification 0.10, 30-day users 0.20, rating 0.15, price 0.20, schema fit 0.35.
- **Verification:** `isVerified`, notice NONE and not deprecated. Every candidate seen was 1.
- **Users:** log10(1 + users30d) / log10(50,001).
- **Rating:** a Bayesian mean shrunk toward 4.0 with the weight of 20 reviews, then mapped from 3–5 onto 0–1.
- **Price:** 1 − (expected charge for 10 results, add-ons off, FREE-tier prices) / $0.10.
- **Fit:** 7 checks:
  - a places tool, judged by title;
  - query, location and result-limit inputs;
  - "opening hours" mentioned in the description or readme;
  - reviews can be turned off;
  - contacts can be turned off.

  If it is not a places tool or does not mention opening hours, fit is capped at 0.3.
- **Feasibility gate:** the Actor's minimum cap must be ≤ our cap, the price must be known and ≤ the cap, and it must
  not be a rental.

| Actor | Score | V / U / R / P / F | 30-day users | Rating (reviews) | Expected for 10, FREE tier | Minimum cap | Verdict |
|---|---|---|---|---|---|---|---|
| **scraperlink/google-maps-scraper** | **0.900** | 1 / 0.73 / 0.76 / 0.95 / 1.00 | 2,582 | 4.86 (32) | $0.0051 (10 × $0.0005 + start) | none | **chosen** |
| compass/google-maps-extractor | 0.820 | 1 / 0.68 / 0.90 / 0.50 / 1.00 | 1,550 | 4.86 (233) | $0.0501 (10 × $0.005) | none | feasible, 2nd |
| compass/crawler-google-places | 0.897 | 1 / 1.00 / 0.85 / 0.60 / 1.00 | 48,922 | 4.71 (1,822) | $0.0402 (10 × $0.004) | **$0.50** | **infeasible at a $0.10 cap** |

- The crawler's start would be refused with `max-total-charge-usd-below-minimum`. That code is in the Apify API docs, and
  the message "Maximum cost per run is less than the allowed minimum of $0.50" comes from a forum report. We did not
  trigger it.
- `microworlds/crawler-google-places` has a $0.60 minimum.
- The extractor would win only with a price weight below about 0.02.
- **Two bugs were found and fixed while scoring:**
  - Store categories are noisy: an Indeed jobs scraper is tagged `PLACES`, and a Japan-only restaurant site is tagged
    `MAPS_AND_LOCAL_BUSINESSES`. The places check now reads the title only.
  - A bare "hours" matched job listings; the check now requires "opening hours", "business hours" or "hours of operation".
- Store descriptions are third-party text. They are only matched with regexes and never given to a model.
- **FREE-tier event prices are much higher than paid tiers on some Actors.** One example is a jobs Actor's
  `apify-actor-start`, charged per GB of memory: $0.01 on FREE vs $0.0001 on BRONZE. Estimates must use our tier.

### The one capped run (`apify` phase; run guard `apify-run.json`)
| | |
|---|---|
| Actor | `scraperlink/google-maps-scraper` (PAY_PER_EVENT) |
| Input | `query:["24 hour pharmacy near Northwestern Memorial Hospital Chicago"], num:10, hl:en, gl:us, placeDetails:true, reviews:false, maxReviews:0, includeImages:false, maxImages:0, popularTimes:false, skipClosedPlaces:false`. The Actor has no contact enrichment |
| Caps sent | `maxTotalChargeUsd=0.1, timeout=180, memory=2048, maxItems=10`. Apify echoed `isMaxTotalChargeUsdSetByUser: true` |
| **Memory actually used** | **128 MB**: the request was silently clamped to the Actor's `maxMemoryMbytes` |
| Run / dataset | **`Gtn8zrRZ17VbvVcje`** / `yyZsbeZT5GNOI2QiT` |
| Timing | start request → 201 in **845 ms**; **8.27 s on Apify** (`runTimeSecs`); **10.1 s** from start request to items in hand; 0.000287 CU |
| **Cost** | **$0.00305**: 4 × `apify-default-dataset-item` $0.0005, 4 × `popular-times-enrichment` $0.00025, and 1 × `apify-actor-start` $0.00005. `usageTotalUsd` equals the event sum |
| Items | **4** (asked for 10) |

**Cost settles late, more so than for FREE Actors.**
- When the run ended, `usageTotalUsd` held only the start event ($0.00005), and that is what `waitForRun()` booked.
- The per-item charges arrived within 15 s, and `settleRunCost()` booked **+$0.003**, which was **98% of the cost**.
- Always settle PPE runs.

**The detail add-on (`placeDetails`) is billed as `popular-times-enrichment`** at $0.25 per 1,000 places. It returned
Popular Times data even with `popularTimes: false`.

**Total Apify spend in this spike: $0.00305** for one run. Store, details and build reads are free. That leaves $0.247 of
the $0.25 spike budget.

### What came back
| Place | Category | Distance from hospital | Hours | Google state at fetch |
|---|---|---|---|---|
| Northwestern Memorial Hospital Arkes Pavilion | Medical clinic | 170 m | Open 24 hours, 7 days | "Open 24 hours" |
| Northwestern Memorial Hospital Galter Pavilion | Medical clinic | 141 m | Open 24 hours, 7 days | "Open 24 hours" |
| Anabolic Pharmacy | Pharmacy | **2,218 m** (233 S Wacker Dr) | Open 24 hours, 7 days | "Open 24 hours" |
| Aacs | Pharmacy | 203 m (737 N Michigan Ave #2100) | **none** | none |

- **Quality.**
  - The hospital ranked 1st and 2nd.
  - The only "24 hour pharmacy" is 2.2 km away and has no rating and no reviews.
  - The nearest pharmacy is an office suite with no hours.
  - Shown unchecked, the memory card would send a relative at 2 a.m. to a pharmacy we cannot vouch for.
- **Cause.** "near <landmark>" in the query string makes Google return the landmark.
- **Fix.** Put the type in `query` ("24 hour pharmacy") and the hospital's coordinates in the Actor's
  `latitude`/`longitude`/`radiusKm`. `apify --geo` in the script does this, with its own guard and `*-geo.json` outputs.
  **It has not been run.** That needs approval for a second paid run, about $0.006–0.01.
- **Output fields (95 keys):**
  - Hours and state: `openingHours`, `openingHoursDetailed`, `openingHoursState`, `currentStatus`, `nextOpensAt`,
    `serviceHours`, `timezone`, `permanentlyClosed`, `temporarilyClosed`, `scrapedAt`.
  - Place: `title`, `categoryName`, `categories`, `address`, `location{lat,lng}`, `placeId`, `googleMapsUrl`, `phone`,
    `totalScore`, `reviewsCount`, `rank`.
  - Detail add-on: `about`, `placeAttributes` and `popularTimes*`.
  - Also present: `free_usage: {count: 1, limit: 100}`, whose meaning is unclear.
- **Mapping.**
  - 4/4 items mapped to city records (2 `pharmacy`, 2 `other` / Medical clinic) and were upserted into both indexes in
    `spike-live`.
  - `_id` is `gm-<placeId>`, and `source_url` is the place's `googleMapsUrl`.
  - `fetched_at` is the item's `scrapedAt` (2026-11-29T02:19:57Z), and `valid_to` is 2026-12-29.

---

## 3. Can "open now" be computed in code from the Actor's hours? **Yes**, with the caveats below

**What the Actor returns** (scraperlink, measured on 4 items and its README example):
- `openingHoursDetailed: [{day:"Saturday", hours:["Open 24 hours"]}, …]` (7 days) and the same data as `openingHours: {Day: string}`.
- `timezone: "America/Chicago"`, an IANA zone, on **4/4** items. There is no need to infer it from coordinates.
- `openingHoursState` / `currentStatus` ("Open 24 hours"; the README shows "Open · Closes 12 AM"): Google's own
  open/closed state **at scrape time**, plus `scrapedAt`.
- `serviceHours: {"<service>": {Day: hours}}` for service-specific hours. The README shows Lunch, Happy hours, Kitchen,
  Dinner and Brunch. It was **null for all 4 items, even with `placeDetails: true`**.

**How the code does it** (`hoursFromItem` → `Hours`; `openAt(h, now)`):
- Each day's strings are parsed into minute spans. The current weekday and minute come from `Intl.DateTimeFormat` in
  the place's own time zone.
- Spans that run past midnight carry into the next day.
- An unparsed or missing day returns **null ("unknown")**, never a guess.
- `permanentlyClosed` / `temporarilyClosed` force "closed".
- For a prescription, a "Pharmacy" entry in `serviceHours` wins over the store's hours.

**Evidence:**
- **Live:** the state computed at `scrapedAt` matched Google's state for **3/3** items that had hours. The 4th had no
  hours, so the computed state is null.
- **Offline (`selftest`, 28 checks, all pass):**
  - "Open 24 hours" and "Closed".
  - "7 AM–10 PM", including narrow no-break spaces (U+202F, U+2009).
  - A midnight close, "11:30 AM–12 AM".
  - A split shift with an implied first meridiem, "11 AM–2:30 PM, 5–10 PM".
  - Past midnight, "10 PM–2 AM", which is open Saturday 01:00 and closed 03:00.
  - compass's "8 AM to 10 PM" in `[{day, hours}]`.
  - Notes in parentheses.
  - Unknown formats → null.
  - Sunday 02:07 in Chicago from UTC.
  - A store that is 24/7 while its pharmacy counter is closed.
  - Partial-week service hours → null.
  - The Actor's README example item: tz from the Actor, all 7 days parsed, closes at midnight, "2:30–5:30 PM" happy hours.

**Caveats:**
1. Live hour strings were all "Open 24 hours". The varied formats are verified only against the selftest and the
   README sample. The geo run would give about 10 real pharmacies with mixed hours.
2. **Store hours are not pharmacy-counter hours.** A "24 hour" store can close its pharmacy. The Actor's field for this
   (`serviceHours`) was empty on this run, so for chain pharmacies, check whether `placeDetails` fills it before
   trusting `open_24_7` for prescriptions.
3. **Holiday hours are not modelled.** This was Thanksgiving weekend, and no holiday annotations appeared. Only Google's
   state at fetch time reflects them.
4. `openingHoursState` / `currentStatus` are snapshots. Never reuse them later as "open now"; compute from
   `hours_struct` at query time and show "hours as of <fetched_at>".
5. Service hours often list a single day. The other days are unknown by design.

---

## Gotchas for module owners
1. **apify.ts:** for this pay-per-event run, the cost booked at the end was 98% low. `settleRunCost()` 15 s or more
   later is mandatory, not a rounding fix.
2. **apify.ts:** a `memory` above the Actor's `maxMemoryMbytes` is silently clamped. The options echo on the run shows
   the effective value. Start events are charged per GB actually used, so estimate from the Actor's own min/max memory.
3. **apify.ts:** `storeSearch()` should keep `currentPricingInfo` and `inputSchema`, and accept `includeInputSchema`
   (with `limit` ≤ 10) and `username`.
4. **The sommelier needs the keyless `/v2/acts/{id}` read** for the minimum cap. Without it, the Store's favourite Actor
   fails at start. Read `/builds/default` for input constraints such as scraperlink's `num` minimum of 10.
5. **pinecone.ts:** `ensureIndex()` handles a sparse index (`dimension: null`) unchanged.
   `vector_type` appears both at the top level and inside `embed`.
6. **Re-processing a finished run in a new process** with `waitForRun()`/`settleRunCost()` books its cost again,
   because bookings are kept per process. The script re-reads reused runs with `getRun()`, which books nothing.

## Design implications for Break Glass
- **Sommelier.** Two searches: the need phrase, then a tool query. Then developer expansion and a keyless details read
  (minimum cap, memory), with a feasibility gate before scoring decides. Cards show V/U/R/P/F.
- **Actor input filling.** Pass coordinates and a radius, never "near <landmark>". Respect input minimums.
- **Validate Actor output in code before it becomes memory:**
  - the category matches the need;
  - `distance_m` ≤ 2 km;
  - hours are present, and the closed flags are false;
  - there is a rating or reviews.

  Only then ask Jev to check relevance on typed fields.
- **City memory.** Keep dense + sparse RRF (+67–91 ms p50) for identifier robustness. Rerank only on disagreement, with
  standalone `/rerank`, which used about 15% of the always-rerank budget here.
- **Open now.** Compute it at query time from `hours_struct` in the place's tz, and prefer pharmacy-counter hours.
  Answer "unknown" rather than guessing.
- **Demo numbers.** 0.49 s from memory vs 10.1 s live, both measured.
- **Before the demo card uses `spike-live`:** run the geo-scoped query (second paid run, about $0.01, needs approval).
  Then copy the validated records to `demo`.
