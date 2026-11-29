# World partners: Apify, Box, Link

Measured from inside Sprite `hg-dev` (org o-o-jae) on 2026-11-29, between 00:20 and 00:55 UTC, through
`https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/...` with no Authorization header.
Code: `src/partners/{apify,box,link}.ts`. Tests: `test/{apify,box,link}.test.ts` (fixtures only).
Live check: `scripts/smoke-world.ts`.

| Partner | Connector state at 00:45 UTC | Status of the code |
|---|---|---|
| Apify | connected (`y99oJRq6MNTBCXYLB8Y-Ow`, api_key, allow_all) | **live-verified** |
| Box | `available`, not connected (default scope `root_readwrite`) | built against Box API v2 docs and Fly forum reports; fixtures only |
| Link | `available`, not connected (default scopes `payment_methods.agentic`, `userinfo:read`) | **spec-unverified**; built against the Fly docs and the link-cli 1.6.0 source |

---

## Apify: live-verified

### Gateway route allowlist (measured)
How it was measured: each route was called with fake IDs. If the route is forwarded, Apify answers itself
(for example a 404 with `record-not-found`). If it is blocked, the gateway answers
`403 {"error":"endpoint is not supported by the Apify connector"}`. No run was started by the probe.

| Route | Result |
|---|---|
| `GET /v2/actors` | forwarded (200; total was 0 before our first run) |
| `GET /v2/actor-tasks` | forwarded (200) |
| `POST /v2/actors/{user}~{actor}/runs` | forwarded (Apify 404 for an unknown Actor; 201 live) |
| `POST /v2/actor-tasks/{task}/runs` | forwarded (Apify 404 for an unknown task) |
| `GET /v2/actor-runs/{run}`, including `?waitForFinish=N` | forwarded; the long-poll works (one request held 5,083 ms until the run finished) |
| `GET /v2/datasets/{id}/items` | forwarded |
| `GET /v2/store` | **403** |
| `GET /v2/acts`, `GET /v2/acts/{id}`, `POST /v2/acts/{id}/runs` | **403**: only the `/v2/actors` path family is forwarded |
| `GET /v2/actors/{id}`, `/v2/actors/{id}/builds`, `GET /v2/actors/{id}/runs` | **403** |
| `POST /v2/actors/{id}/run-sync`, `/run-sync-get-dataset-items` | **403** |
| `GET /v2/actor-runs` (list), `POST /v2/actor-runs/{id}/abort`, `GET /v2/actor-runs/{id}/log`, `GET /v2/actor-runs/{id}/dataset/items` | **403** |
| `GET /v2/datasets`, `GET /v2/datasets/{id}` | **403** |
| `GET /v2/key-value-stores/{id}/records/{key}` | **403** |
| `GET /v2/users/me`, `/v2/users/me/limits`, `/v2/users/me/usage/monthly` | **403** |

The connector's `usage_snippet` says the same: list Actors with `/v2/actors?limit=1`; start a run with
`POST /v2/actors/your-account~your-actor/runs`; poll `GET /v2/actor-runs/<run-id>`; then read
`GET /v2/datasets/<defaultDatasetId>/items`.

### Store discovery
- The gateway refuses `GET /v2/store` in about 130 ms.
- The public Store API, `https://api.apify.com/v2/store?search=...&limit=...`, works **without a token**:
  200 in 294–744 ms, about 12.9 KB for 3 results.
- `storeSearch()` tries the gateway once per process. On a refusal it uses the public API from then on.
- Fields used: `username/name`, `title`, `isVerified`, `currentPricingInfo.pricingModel`
  (FREE or PAY_PER_EVENT were seen), `stats.totalUsers30Days`, `stats.actorReviewRating`.

### Live runs (all spend in this session: four runs, about $0.0016 in total at Apify's final figures)

**Run 1: success** (`smoke-world.ts --apify-run`)
- Actor `apify/website-content-crawler` in cheerio mode, on `https://example.com`, 1 page, with Apify Proxy.
- Caps: `maxTotalChargeUsd=0.05`, `timeout=120`, `memory=1024`, `maxItems=1`.
  Apify echoed `isMaxTotalChargeUsdSetByUser: true`.
- Run `wdaXEtXEwhpZ5aagt` **SUCCEEDED**:
  - `runTimeSecs` 4.95, 0.0014 CU, max memory 245 MB of 1024.
  - Timings: start 201 in 768 ms; one long-poll of 5,083 ms; dataset read 242 ms; 6.2 s wall clock in total.
  - Output: 1 item, `https://example.com/`, "Example Domain", 174 characters of Markdown.
  - Cost: `usageTotalUsd` was **$0.000395 at finish**, **$0.0000685 ten seconds later**, and
    **$0.000451 after about 4 minutes** (final). At +10 s its own `usageUsd` breakdown already summed
    to $0.00045. So the total briefly dipped while the breakdown did not.

**Run 2: failure path** (one-off script, `timeoutSecs=1`)
- Run `yBcbR6sXEeM8inGcJ` ended **TIMED-OUT**.
- It surfaced as a typed `ApifyRunError` with `status: "TIMED-OUT"`, after 1.7 s of wall time.
- Cost: $0.000106 at finish, $0.000172 fifteen seconds later (final).

**Run 3: how the cost settles** (one-off script; sampled `usageTotalUsd` and the `usageUsd` sum)
- Run `HaAkQBbBbA6E1o5Ds` SUCCEEDED.
- Both figures read $0.000292 at finish and $0.000412 at +5 s, then held at $0.000413 from +15 s to +120 s.
- At +30 s the total alone dipped to $0.00041256.

**Run 4: settlement** (`smoke-world.ts --apify-run`)
- Run `DWj0QMFyLuCvBCTH1` SUCCEEDED: 6.1 s on Apify, 6.7 s wall clock, 0.0017 CU, 1 item.
- $0.000457 was booked at the end. 15 s later, `settleRunCost()` read $0.000513 and booked **+$0.000056**.

**An earlier attempt that never started**
- With `proxyConfiguration.useApifyProxy=false`, Apify returned
  `400 Input is not valid: Field input.proxyConfiguration is required` before any run started, so nothing was charged.

### Gotchas
- **No abort.** The gateway refuses `/abort`, so once a run starts, only its own `timeoutSecs` stops it.
  `startRun()` therefore requires `maxTotalChargeUsd` and `timeoutSecs`. It refuses any cap above
  `APIFY_RUN_CEILING_USD`, which defaults to $1. If our wait times out, `ApifyWaitTimeoutError` says the
  run is still going.
- **A start is never retried** (`retries: 0`). A retried POST after a lost response could start a second paid run.
- **A run's cost is provisional for about 5–15 s after it ends.** At the end it was 12–38% below
  the final figure. The module handles this in three ways:
  - It treats the cost as the larger of `usageTotalUsd` and the sum of `usageUsd`, so a dip in the total
    is never booked.
  - `waitForRun()` books that figure once per run per process, on the status request that saw the end.
  - `settleRunCost(runId)`, called 15 s or more later, books the difference (possibly negative). Ledger
    totals then match Apify. It is one free status read.
- `maxTotalChargeUsd` caps the Actor's own charges (pay-per-event or per-result). A FREE Actor such as
  website-content-crawler costs platform usage instead, which is bounded by `timeoutSecs × memoryMbytes`.
- run-sync is blocked, so every run is start, then long-poll, then dataset. `waitForRun()` uses
  `waitForFinish` (at most 60 s per request), so a short run costs one status request, not a busy loop.

---

## Box: not connected; built to spec

### Gateway routes we expect (confirm against the connector's `usage_snippet` once it is connected)

| Purpose | Route | Source |
|---|---|---|
| whoami | `GET {base}/2.0/users/me` | doctor probe, Box docs |
| list folder | `GET {base}/2.0/folders/{id}/items?fields=...&limit=1000&offset=` | Box docs |
| create folder | `POST {base}/2.0/folders` `{name,parent:{id}}`; 409 `item_name_in_use` gives `context_info.conflicts[0]` | Box docs |
| file info | `GET {base}/2.0/files/{id}?fields=...` | Box docs |
| download | `GET {base}/2.0/files/{id}/content` (64 MiB per response; use Range for more) | Fly ecosystem card |
| versions | `GET {base}/2.0/files/{id}/versions` | Fly staff: forwarded since 2026-11-26 ([forum](https://community.fly.io/t/box-connector-enable-file-upload-and-version-endpoints/29168)) |
| upload a new file | `POST {base}/upload/files/content`, multipart, **`attributes` part before `file`** | same forum thread (the Hearth builder) |
| upload a new version | `POST {base}/upload/files/{id}/content` | same thread |
| move | `PUT {base}/2.0/files/{id}` `{parent:{id}}` | Box docs; **forwarding unverified** |
| not forwarded | DELETE, shared-link changes, account admin; Box AI returns 403 | Fly ecosystem card, research |

Calling `2.0/files/content` (the documented Box path) returned 403 "endpoint is not supported by the Box
connector" for another builder. The gateway's upload prefix is `upload/`.

### How the module behaves
- **Agent memory and UI layout:** `Agent/Inbox`, `Agent/Outbox`, `Agent/Approved` and `Agent/Memory`.
  `ensureFolderPath()` creates any missing folders under root `0` and caches their ids.
- **Writing an existing name makes a new version.** `uploadText()` looks the name up in the folder first,
  and falls back to Box's 409 conflict if another writer got there first. So history stays in Box rather
  than piling up `report-v2-final.md` files.
- **No overwriting human edits.** `ifMatch` (an etag) makes an upload fail with `BoxStaleWriteError` (412)
  rather than overwrite a human's newer edit. This matters on the free plan, which keeps only 1 version.
- **Detecting human edits.** The connector acts as the Box user who connected it, which may be the human,
  so `modified_by` alone can't tell the two apart. `changedSince()` also checks the SHA-1 of each file
  against the agent's own writes. Those are recorded as `memory` rows in the ledger, so the check
  survives restarts. A file counts as **human** if a different user modified it, or if its content
  matches no version the agent wrote.
- **Size limits and integrity.** Uploads are checked before sending: 50 MiB including a 4 KiB allowance
  for multipart overhead. `content-md5` (SHA-1) lets Box reject a corrupted upload.

### Open questions (answer them the first time Box appears in `/v1/gateway/list`)
1. The exact `usage_snippet` paths. Is it `{base}/2.0/...` and `{base}/upload/files/content`?
2. Is `PUT /2.0/files/{id}` (move) forwarded? If it isn't, the agent can't move files. Approvals would
   then come only from a human moving a draft into `Approved`, which the agent sees by listing that folder.
3. Are the `fields` query parameter and the `content-md5` and `if-match` headers passed through?
4. Does a download stream through the gateway, or redirect (302) to `dl.boxcloud.com`? Both work with
   `fetch`, but the byte accounting differs.
5. What does `/versions` return on the free plan: a Box 403 (handled as `historyAvailable: false`) or an empty list?
6. Is `/2.0/events?stream_type=changes` forwarded? It would be cheaper than listing folders for `changedSince`.
7. Which status does a refused DELETE return? `smoke-world.ts` checks this on the file it just created.

---

## Link Agent Payments: spec-unverified (the connector is not connected)

### Sources
- https://docs.fly.io/sprites/concepts/link-agent-payments.md, fetched 2026-11-29. Agents use `@stripe/link-cli`
  with `LINK_API_BASE_URL=https://api.sprites.dev/v1/gateway/link/<connection_id>`,
  `LINK_ACCESS_TOKEN=sprites-gateway` (a placeholder) and `LINK_NO_REFRESH=1`. "The same API is available
  over plain HTTP through the gateway: `curl .../spend_requests`" (that curl example has no auth header).
- The `@stripe/link-cli` 1.6.0 npm package: `dist/cli.js` (`SpendRequestResource`,
  `PaymentMethodsResource`) and its README section "Spend request lifecycle".

### API as implemented (paths relative to the gateway base, which replaces `https://api.link.com`)

| Call | Route | Notes |
|---|---|---|
| `listPaymentMethods()` | `GET /payment-details` → `{payment_details:[{id,type,name,is_default,...}]}` | the read-only connection check the docs suggest |
| `requestSpend()` | `POST /spend_requests` | the body is below; never retried |
| `getSpendRequest()` | `GET /spend_requests/{id}` (404 → `null`) | never asks for the card |
| `waitForApproval()` | polls `GET /spend_requests/{id}` every 5 s for up to 30 min | the approval window is 30 min |
| `useCard()` | `GET /spend_requests/{id}?include=card` | only when `status=approved` |
| `cancelSpend()` | `POST /spend_requests/{id}/cancel` | |
| never called | `POST /spend_requests/create_delegated`, `POST /spend_requests/{id}/update_delegated`, the body fields `approve`, `use_approval_policy` and `approval_details` | link-cli's delegated-approval flow, the only way an agent could approve its own spend |

- **Create body:**
  - `credential_type:"card"`, `amount` (cents, ≤ 50000), `currency:"usd"`
  - `merchant_name`, `merchant_url` (https), `context` (the purpose; at least 100 characters, shown to the human)
  - `request_approval:true`, `idempotency_key` (UUID)
  - optional: `test:true`, `payment_details` (a payment method id), `line_items`, `metadata`
- **Statuses:** `created`, `pending_approval`, `requires_action` (`status_details.requires_action.next_action`,
  with `resolution:"auto_resume"`), `approved`, `denied`, `expired`, `canceled`, `failed`, `submitted`, `succeeded`.
- **Card** (only with `include=card`, after approval): `number`, `cvc`, `exp_month`, `exp_year`, `brand`,
  `valid_until`, `billing_address`. Link's test card is `4000009990001984`.
- **Limits** (Fly docs): $500 per request, $500 a day, $20,000 per 30 days; approve within 30 min.
  The card is single-use, capped at the approved amount, and expires after 12 h. US and Canada only.

### Where we deliberately differ from link-cli
- **No Authorization header.** link-cli sends `Bearer sprites-gateway`. We follow the plain-HTTP curl
  example in the docs, and the gateway injects the real token.
- **The card never touches disk.** link-cli's documented flow writes `/tmp/link-card.json` with mode 0600.
  Our card lives in a `VirtualCard` with private fields:
  - It redacts itself (brand and last 4) in `JSON.stringify`, `String()` and `console.log`.
  - It is wiped when the checkout callback returns or throws.
  - `test/link.test.ts` proves the number never appears in ledger rows, in the raw SQLite db/WAL bytes,
    in any file under `AGENT_HOME`, or in console output. A canary row shows that the byte scan really
    does see what the ledger writes.

### Open questions
1. Does the gateway accept a Link request with **no** Authorization header? The docs' curl example
   suggests yes. If it insists on the placeholder, sending `Bearer sprites-gateway` would conflict with
   our no-Authorization rule, so decide then.
2. How does the gateway enforce "Sprites cannot approve their own requests"? By refusing `/create_delegated`
   and `approve:true`? Our module never sends them; probe once, expecting a 403.
3. Does the gateway honor `test:true`, so the test card is issued and nothing is charged? Does a test
   request still push to the Link app?
4. Error shapes and status codes for a duplicate (`error.duplicate_spend_request`, which we handle),
   an over-limit amount, the region refusal outside US/CA, and an unfunded or unverified wallet
   (`requires_action`).
5. Is `expires_at` in Unix seconds, as link-cli's schema says? Is `livemode` present in responses?
6. Does the gateway enforce the $500 daily cap itself, or only pass on Link's refusal?

---

## Notes on `src/core` (not changed here)
- By default `fetchWithRetry` retries a 409. For Box a 409 means `item_name_in_use`, a name conflict
  rather than a transient error. So Box writes pass `retryOn` (added to core in 0f169e7) with the
  default list minus 409.
- Core retries **network errors** whatever `retryOn` says. That is why an Apify run start and a Link
  spend-request create use `retries: 0`: after a lost response, a retry could start a second paid run
  or put a second request on the human's phone.
- `call(..., { raw: true })` returns non-2xx responses without throwing. `box.downloadText()` checks
  `res.ok` itself.
- A "connector refused this route" check (403 + "not supported by the … connector" / "endpoint not
  allowed") is duplicated in apify.ts and box.ts. It belongs on `GatewayError` in core.
