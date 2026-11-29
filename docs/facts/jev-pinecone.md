# Jev + Pinecone through the Sprites gateway: measured facts

Measured from Sprite `hg-dev` (org o-o-jae) on 2026-11-29, between 00:15 and 00:45 UTC. The gateway edge reported region `ams`
(suffix of `fly-request-id`), and Pinecone Starter runs only in aws/us-east-1, so every Pinecone call crosses the Atlantic.
Code: `src/partners/pinecone.ts`, `src/partners/jev.ts`. Live check: `scripts/smoke-jev-pinecone.ts`.

| Connector | Status |
|---|---|
| pinecone (`x4_359s-8i77-AU6UNubeA`) | **Live-verified end to end**: two smoke runs plus raw probes. |
| typesafe | **Spec-verified, not live.** The connector was not visible to the Sprite (`GET /v1/gateway/list`, last checked 00:45 UTC). Unit tests run against fixtures built from the OpenAPI response examples. |

## Pinecone

### What the gateway forwards (`https://api.sprites.dev/v1/gateway/pinecone/<conn>` + path, no key, no Authorization)

| Path | Result |
|---|---|
| `GET /indexes`, `GET /indexes/{name}` | 200 (404 `NOT_FOUND` for a missing index) |
| `POST /indexes/create-for-model` | 201. `hg-scratch` was created this way. |
| `POST /indexes/{name}/records/namespaces/{ns}/upsert` (NDJSON, `application/x-ndjson`) | 201, empty body |
| `POST /indexes/{name}/records/namespaces/{ns}/search` (text, filter, integrated rerank) | 200 |
| `POST /indexes/{name}/query` (by id or vector, with filter) | 200 |
| `GET /indexes/{name}/vectors/fetch?ids=…&namespace=…`, `GET …/vectors/list` | 200 |
| `POST …/vectors/upsert`, `…/vectors/update`, `…/vectors/delete` (by ids, and by metadata filter) | 200 |
| `POST /indexes/{name}/describe_index_stats` | 200 |
| `POST /embed`, `POST /rerank`, `GET /models` | 200. Models listed: llama-text-embed-v2, multilingual-e5-large, pinecone-sparse-english-v0, bge-reranker-v2-m3, cohere-rerank-3.5, cohere-rerank-4-fast, pinecone-rerank-v0 |
| `GET …/namespaces`, `DELETE …/namespaces/{ns}`, `…/namespace-aliases`, `POST …/vectors/fetch_by_metadata`, `GET …/bulk/imports`, `…/namespaces/{ns}/documents/*` (2026-07 Documents API), `PATCH /indexes/{name}`, `GET /models/{name}` | **403 from the gateway**: `{"error":"endpoint is not supported by the Pinecone connector"}` |
| `DELETE /indexes/{name}` | Not tried, to protect the only scratch index. Fly documents it as blocked ("must be deleted in the Pinecone console"). |

The data plane is reached by index **name**: `/indexes/<name>/<data-plane path>`. The gateway resolves the host
(`<name>-<id>.svc.<env>.pinecone.io`), so the Sprite never needs it.

### `X-Pinecone-Api-Version` is not honoured
- `GET /indexes/hg-scratch` returned byte-identical bodies with `2026-07`, `2026-04`, no header, and the bogus `1999-01`.
  A bogus version on `GET /indexes` also returned 200.
- The body is the **pre-2026-07 index model**: top-level `dimension`, `metric`, `spec.serverless`, `embed` (with
  `read_capacity`, so it is at least 2025-10). The 2026-07 shape (`schema`, `deployment`) never appears.
- The module sends `2026-04`, the newest version whose shapes match what we decode and in which create-for-model and
  the Records API are first-class. 2026-07 is current, but it calls this flow "legacy integrated index" and moves new
  work to the Documents API, which the gateway blocks. Re-check this once the gateway starts forwarding the header.
- Upstream response headers (for example `x-pinecone-*`) are not passed back; only Fly headers arrive.

### Index `hg-scratch` (the one scratch index; Starter allows 5 and the gateway cannot delete)
- Created with `{name, cloud:"aws", region:"us-east-1", embed:{model:"llama-text-embed-v2", field_map:{text:"text"}}}`,
  tags `owner=hacksgiving, purpose=scratch`.
- Pinecone set `dimension 1024`, `metric cosine`, `write_parameters.input_type=passage` and
  `read_parameters.input_type=query`, both with `truncate END`.
- Create returned 201 in 0.56 s with state `Initializing`; **Ready 2.6 s after the request** (polled every 1 s).
- `ensureIndex` on the existing index makes a single describe call: 219 ms warm, 1.77 s on a cold connection.

### Records, freshness, consistency
- 10 records (`{_id, text, run, i, pinned, tags[]}`) fit in one upsert request: 1312 ms and 703 ms in the two runs.
- **Search visibility.** In both runs, the first search sent right after the upsert's 201 already returned all 10
  new records (filtered to the run), at 981 ms and 365 ms after the ack. The delay is therefore below one search
  round trip; we cannot resolve it more finely.
- **Fetch by id lagged once.** Run 1 found all 10 on the first fetch (762 ms). Run 2 needed a second fetch (846 ms).
- **`describe_index_stats` lags deletes.** Minutes after `vectors/delete`, `list` and `fetch` were already empty but stats
  still counted the 2 deleted probe vectors. Don't use stats as a correctness check.
- Flat metadata round-trips intact: string, number, boolean, string[].
- Relevance sanity check: dense search put the right note first for 5/5 queries in both runs. `/rerank` and integrated
  rerank both put the right note first (score 0.9975 standalone, 0.9484 integrated).

### Latency (ms, from the Sprite, keep-alive, nearest-rank percentiles)
Attribution probe, n = 10 per row after one warm-up call:

| Request | p50 | p95 | min |
|---|---|---|---|
| Sprites API `GET /v1/gateway/list` | 185 | 846 | 173 |
| Gateway-rejected 403 (`GET /collections`, never forwarded): the hop alone | 159 | 545 | 124 |
| Control plane `GET /indexes/hg-scratch` | 201 | 297 | 179 |
| `POST /embed`, 1 short text | 243 | 355 | 225 |
| `POST /indexes/hg-scratch/describe_index_stats` | 555 | 915 | 267 |
| `POST /indexes/hg-scratch/query` by id (no embedding) | 553 | 775 | 323 |
| Records search with text (embeds the query) | 362 | 665 | 324 |

Smoke runs:

| | run 1 | run 2 |
|---|---|---|
| Gateway 403 floor p50 (n = 5) | 248 | 136 |
| Upsert 10 records | 1312 | 703 |
| Search p50 / p95 (n = 11) | 853 / 1360 | 368 / 606 |
| Embed 3 texts p50 (n = 3) | 326 | 302 |
| `/rerank` over 10 docs | 305 (1 unit) | 243 (1 unit) |
| Search + integrated rerank | 604 (1 rerank unit) | (not run) |

Reading:
- The gateway hop costs about 125–250 ms per request on its own.
- Data-plane calls (index host) cost about 200–350 ms more than control-plane or inference calls. We can't see
  whether the gateway's name-to-host resolution or the us-east-1 index host is responsible (inference).
- Latency varies a lot between runs, so batch work into few calls.

### Limits that shape the code
- Text records per upsert: 96 (the embedding batch limit). Request size: 2 MB. Record id: 512 characters. `/embed`: 96 inputs.
- bge-reranker-v2-m3: 100 documents and 1024 tokens per query+document pair.
- **Starter: 500 rerank requests per month.** Both `/rerank` and search-with-rerank reported `rerank_units: 1`.
  Each smoke run spends 1 (2 with `SMOKE_SEARCH_RERANK=1`); this session spent 3.
- Embedding usage was tiny: `embed_total_tokens` was 8 for a short query.
- A record must not carry both `_id` and `id` (Pinecone rejects it), and metadata must be flat. The module checks both before sending.

## Jev (TypeSafe System One): spec-verified, not live
Sources (fetched 2026-11-29): `docs.typesafe.ai/api/system-one.md`, `api.typesafe.ai/openapi.json` (0.2.0), `/confidence.md`,
`/patterns.md`, `/patterns/fan-out.md`, `/model-jaggedness.md`, `/models.md`, `/api/errors.md`, `fly.io/sprites/jev/`.

### Facts the code relies on
- **Gateway.** The Fly page says only `POST /v1/systemone` and `GET /v1/models` are forwarded (everything else is 403),
  and that 429/529 and `retry-after` pass through. **Not measured yet.**
- **Request.** `{model, state, questions:{name: Question}, assets?}`. State, instructions and criteria may each be a string,
  object or array. Finite numbers only, at most 64 nesting levels, 32 MiB body.
  The module rejects NaN/Infinity before sending, because `JSON.stringify` would silently turn them into `null`.
- **Response.** `{model, answers:{name: Answer}, usage:{input_tokens, output_tokens}}`, where `model` is the versioned id
  that answered.
  - noul: `{noul}`, which is P(true); no confidence.
  - choice: `{choice, confidence, probabilities}`.
  - score: `{score, confidence, legend, probabilities}`, keyed "0".."n-1".
  - box: `{box:{top,bottom,left,right}, confidence|null}`.
- **Models.** `jev-1.14.0` is pinned; `jev-latest` and `jev-preview` are aliases of it today. Context is 64k per request
  and 32k per question; the `TypeSafe-Danger-Zone-Long-Context` header raises it to 262k ("slower and less accurate").
  Box questions and images need `TypeSafe-Danger-Zone-Images: true`.
- **Price.** $0.042 per million input tokens; output is free. `costUsd = input_tokens × 0.042e-6`.
- **Confidence is a function of the probabilities.**
  - Choice: `(p_max − 1/n)/(1 − 1/n)`. Score: an ordinal spread around the mode.
  - Both formulas reproduce the OpenAPI examples exactly (choice 0.7, score 0.55) and the docs' worked example (0.28);
    unit tests cover this.
  - The module therefore exposes `p` (P(chosen option)) and `probabilities` for Choice, and drops `confidence`.
  - It keeps Score `confidence`, which detects answers split between distant levels.
- **First-option bias** is documented ("Jev leans toward the option that comes first").
  - Choice options are shuffled with mulberry32 seeded by SHA-256 of `(seed, state, question name)`, so the order is
    reproducible.
  - `orders: 2` adds the reversed order as a second question (`<name>__rev`) in the same request and averages the
    two distributions.
  - `orderSpread` reports how far the order moved the answer.
  - Score levels are ordinal and are never shuffled. Integer-like option names are refused, because JS objects
    cannot reorder them.
- **Noul thresholds.** The docs suggest yes above 0.7 and no below 0.3, with the band between as its own outcome.
  `band(p, 0.3, 0.7)` uses strict comparisons, so exactly 0.7 and exactly 0.3 are `unsure`.
- **Fan-out.** "Jev ingests the state once and evaluates every question against it in parallel." That the state is also
  *billed* once is a third-party measurement (jev-fanout-bench, UNVERIFIED). The smoke checks it live: 1 vs 10 questions
  on the same ~5 KB state.
  - `fanout()` packs items by question count (default 128) and by estimated tokens (UTF-8 bytes / 3; default budget
    56k of 64k).
  - On `400 max_tokens_exceeded` it halves the chunk and retries.
- **Errors.** 400 request rules / `max_tokens_exceeded`; 422 validation; 429 rate limit and 529 overloaded (both retried
  by the core client with `retry-after`).

### Verified offline (`test/jev.test.ts`, 23 tests)
- Typed answers decode from the OpenAPI examples.
- Each call is one POST with the pinned model and no Authorization header.
- The shuffle is reproducible and seed-dependent.
- With `orders: 2`, a fake Jev biased toward the first option comes back to exactly 0.5/0.5 (`orderSpread` 0.2).
- Box questions send the Danger-Zone images header.
- Ledger `judgment` rows carry the probabilities and the decision. A throwing `decide` still logs the judgment, then rethrows.
- Schema violations raise `JevShapeError`.
- `fanout` chunking by question count and by token budget, plus the split on `max_tokens_exceeded`.
- `band` boundaries.

### To live-verify once the connector is added
Run `AGENT_HOME=~/dev-jp/.agent bun run scripts/smoke-jev-pinecone.ts` on the Sprite. When it sees `typesafe` it:
- lists models (expects `jev-1.14.0`);
- measures the gateway-only floor (`GET /v1/not-forwarded` → 403);
- runs 10 sequential small judgments (noul + 3-way choice, `orders: 2`) and reports p50/p95;
- checks a raw response against the documented formulas (choice/score confidence, `score = Σ i·p_i`);
- compares billed input tokens for 1 vs 10 questions on the same state.

Paste the `SMOKE_JSON` line here.

## Gotchas
1. You cannot opt into Pinecone 2026-07 through the gateway: the version header is ignored and 2026-07 endpoints
   (Documents API, full-text search, namespace aliases) return 403. Build on create-for-model plus the Records API.
2. You cannot list or delete namespaces (403), and `fetch_by_metadata` is blocked. Delete by ids, or by
   `{filter, namespace}` on `vectors/delete` (forwarded, 200). Fetch by id, or search/query with `filter`.
3. The core client retries 409. Pinecone's 409 "already exists" is not transient, so `ensureIndex` calls create with
   `retries: 0` and `allowStatus: [409]`.
4. `describe_index_stats` is eventually consistent and lagged a delete by minutes. Use `list` or `fetch` to confirm state.
5. Jev: the vendor `choice`/`confidence` describe a single ordering. After averaging two orders, the module recomputes
   `choice` as the argmax of the averaged probabilities.
