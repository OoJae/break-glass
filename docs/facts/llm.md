# LLM facts (measured on Sprite `hg-dev`, 2026-11-29)

Measured through the connector gateway and local `ollama serve`, not taken from docs. Code:
`src/partners/anthropic.ts`, `src/partners/ollama.ts`. Live check: `bun run scripts/smoke-llm.ts`.

## Claude via the gateway (provider `anthropic`)

| What | Measured |
|---|---|
| `GET /v1/models` | 15 models. Current: `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-2`. All have a 1M context and 128K max output. |
| Haiku 5.5 thinking options (`/v1/models` capabilities) | `adaptive` and `disabled` are supported. `enabled` (budget_tokens) and `between_tools` are not. |
| Haiku 5.5, one-sentence answer, default effort (medium) | 27 in / 254 out, **142 of them thinking**. 1.8 s, $0.00013. |
| Haiku 5.5, same prompt, `effort: "low"` | 27 in / 92 out, no thinking tokens. 1.17 s, **$0.000049**. |
| Haiku 5.5 `extract` (forced `tool_choice`) | Correct receipt (total 13 = 2 × 5.50 + 2.00 tip). 650 in / 116 out, no thinking. 1.0 s, **$0.000123**. The tool definition adds about 600 input tokens. |
| Sonnet 5.5, `effort: "low"`, `max_tokens: 200` | Hit `max_tokens` on a one-sentence answer: 27 in / 200 out, 1.8 s, $0.002054 estimated. |
| Opus 5.5 `extract` (auto `tool_choice`, `effort: "low"`) | Tool called, correct total. 444 in / 118 out, 1.76 s, $0.004136 estimated. |
| Prompt caching, 1,673-token system prompt with `cache_control` | Call 1 wrote 1,673 tokens ($0.000213). Call 2 read 1,673 tokens ($0.0000205), 10x cheaper. Works through the gateway. |
| `temperature: 0` on Haiku 5.5 | **HTTP 400**: "`temperature` is deprecated for this model." |
| `fallbacks: "default"` + `anthropic-beta: server-side-fallback-2026-07-01` on Sonnet 5.5 | Accepted. The gateway passes `anthropic-beta` through. |

Gotchas
- **Thinking counts toward `max_tokens`, and it is on by default** on Haiku, Sonnet and Opus 5.5. A
  small cap can end with `stop_reason: "max_tokens"` and no text. `complete()` throws
  `ClaudeMaxTokensError`, which carries the partial text and the cost, unless `allowTruncated`.
  `usage.output_tokens_details.thinking_tokens` reports how many output tokens were thinking. The
  ledger line shows it.
- Thinking blocks come back with an empty `thinking` string and a long `signature`. Read content
  blocks by `type`, never `content[0]`.
- **Forced `tool_choice` returns a 400 on Sonnet and Opus 5.5** (per the API docs; not spent on
  here). Haiku 5.5 accepts it and then skips thinking, so `extract()` forces the tool on Haiku. On
  Sonnet and Opus it uses `auto`, adds an instruction naming the tool, and throws
  `ClaudeExtractError` if no call comes back. Opus followed the instruction on the live call.
- Sampling parameters are effectively gone on the 5.5 models. Steer with the prompt, `effort`, or `extract()`.
- `usage.iterations` appears when the fallback beta is on. Each entry has `type: "message"` and
  `model: null` for the requested model. Top-level usage covers only the final attempt, so
  `priceOf` sums the iterations.
- Never send `Authorization`/`x-api-key`: the gateway injects the key. Only `anthropic-version: 2023-06-01` (+ beta) is sent.
- Non-streaming only: the gateway's 120 s limit is why `DEFAULT_MAX_TOKENS` is 4096 and not the 16K an SDK would use.

Prices used by `priceOf` (USD per MTok; claude-api skill table cached 2026-11-03). The dollar
figures above are `usage × this table`. They were not checked against a bill, because the
connector usage endpoint needs an unrestricted token. The token counts are measured.
Whole task: 11 Claude calls, about $0.0068 estimated.

| Model | Input | Output | Cache read | Cache write 5m / 1h |
|---|---|---|---|---|
| claude-haiku-5-5 (prompt ≤ 100K) | 0.10 | 0.50 | 0.01 | 0.125 / 0.20 |
| claude-haiku-5-5 (prompt > 100K) | 0.50 | 2.50 | 0.05 | 0.625 / 1.00 |
| claude-sonnet-5-5 | 2 | 10 | 0.10 | 2.50 / 4 |
| claude-opus-5-5 | 4 | 20 | 0.20 | 5 / 8 |
| claude-fable-5-2 | 8 | 40 | 0.20 | 10 / 16 |

## Local Ollama (provider `ollama-local`, 127.0.0.1:11434, CPU only, 8 vCPU / 8 GiB)

**Why `think:false` "didn't work": the installed `qwen3:4b` is Qwen3-4B-*Thinking*-2507**
(`/api/show`: `general.finetune: Thinking`, context 262144). It is a thinking-only model.

| Request to `qwen3:4b` | Result (warm) |
|---|---|
| `think: false` | Reasoning lands **in `content`**, ending in a stray `</think>`. 150 tokens. |
| `think` omitted, or `think: true` | Ollama splits reasoning into `message.thinking`; `content` = `"OK"`. 130–137 tokens, about 5 s. |
| `/no_think` prompt suffix + `think: false` | No effect: reasoning in `content` again. 164 tokens. |

The right fix is a non-thinking model. `splitThinking()` still strips inline `<think>` or a stray
`</think>` defensively.

Model eval: the actual redaction prompt (find PERSON/ADDRESS spans) on 5 texts, plus 2 receipt
extractions, all with `format` (JSON Schema) and temperature 0.

| Model | Warm median | Output tokens per call | Names/addresses found (nested `{text,kind}` schema) | False positives | Receipts | Invalid JSON |
|---|---|---|---|---|---|---|
| **qwen3:4b-instruct** (Qwen3-4B-Instruct-2507, 2.5 GB) | 2.4 s | 30 | 6/10 | 0 | 2/2 | 0 |
| llama3.2:3b (2.0 GB) | 2.3 s | 37 | 4/10 | 3 ("Box" as a person; "4242" and "Austin" as addresses) | 2/2 | 0 |
| qwen3:4b (Thinking-2507) | about 5 s for a one-word reply (130+ thinking tokens) | 600 and no answer | With `format`, used all 600 tokens thinking (2.4K chars) and returned **no content**, at temperature 0 and at 0.6 | – | – | – |

Round 2 changed the redaction prompt on qwen3:4b-instruct and added a sixth text:
- The flat schema `{people: string[], addresses: string[]}` found **12/12**. Its one "false positive" was the username `jkowalski`, which is worth redacting anyway.
- The same flat schema with a one-shot example found 11/12 (it missed "Dana").
- `redact()` uses the flat schema with no example.

**Default `LOCAL_MODEL = qwen3:4b-instruct`** (Qwen3-4B-Instruct-2507, 2.5 GB). It is non-thinking, so a short extraction costs 20–50 output tokens: a one-word reply
in 114 ms warm, and structured extraction in 1.7–2.5 s. It was the most accurate here (12/12 with
the flat schema), never invented a span, and returned valid JSON every time. llama3.2:3b is the
same speed but less accurate. qwen3:4b cannot finish a structured extraction inside 600 tokens.
Override with `LOCAL_MODEL=…`.

Other measurements
- Cold vs warm for qwen3:4b-instruct:
  - A cold start is almost all model load: 9.9 s when the blob is in the page cache (just
    pulled), 74–128 s when it is not (see the disk note below).
  - Warm: a one-word reply takes 114 ms, a structured extraction 1.7–2.5 s.
  - Generation speed for a 4B Q4_K_M model on 8 vCPUs is 17–27 tok/s, depending on how many
    other agents are calling the same service.
- Structured outputs (`format` = JSON Schema) are grammar-constrained, and every eval reply parsed.
  Ollama **Cloud** has no structured outputs, so JSON extraction stays local.
- `nomic-embed-text`: 768 dims; warm 84–213 ms for 2 texts and 735 ms for 32 (about 23 ms per text); 15.7 s for a call that included the cold load. Use `task: "search_document" | "search_query"` (nomic was trained with those prefixes).
- Redaction round-trip on a two-sentence message:
  - It found 6 spans (2 PERSON, EMAIL, PHONE, CARD, ADDRESS), and `unredact` restored the text
    byte for byte.
  - 2.6–3.9 s warm, since the model pass dominates. A regex-only pass (`model: false`) takes
    4.5 ms but leaves names visible.
  - Known limit: if the regex already claimed a street ("1420 Willow Creek Road"), a longer
    model span ("…, Austin") overlaps it and is dropped, so the city alone stays visible.
- The service runs with `OLLAMA_KEEP_ALIVE=24h`, so every model that gets loaded stays resident.
  The Sprite has 8 GiB, and two 4B models (about 3.2 GB each at 4K context) plus the embedder fit.
  A third model causes an eviction and a cold reload. Agents should share one `LOCAL_MODEL`.
- **Model loads are disk-bound.** An uncached read of a model blob runs at **19 MB/s**
  (`dd`, overlay on `/mnt/user-data`); a cached re-read runs at 1.5 GB/s. A 2.5 GB model takes
  74–128 s to load when its blob is not in the page cache. That happens after a Sprite restart
  (one happened at 00:22:55 UTC mid-eval) or after the cache is evicted. Pulls ran at about
  200 MB/s (2.5 GB in 12 s) and leave the blob cached. Warm `LOCAL_MODEL` before a demo, for
  example by running `scripts/smoke-llm.ts`.
- **Always cap output.** Ollama's default `num_predict` is unlimited. The eval's first qwen3:4b
  request, uncapped at temperature 0, ran for over 10 minutes. `localChat` defaults
  `num_predict` to 1024 (`LOCAL_NUM_PREDICT`).

## Ollama Cloud via the gateway (provider `ollama`)

- `GET /api/tags` works and lists 25 cloud models: kimi-k3, kimi-k3.1-pro, glm-5.3, glm-5.3-flash,
  deepseek-v4.1-flash, gpt-oss:20b/120b, gemma4:31b, clef:27b, mistral-large-4, ….
- `POST /api/chat` returns **HTTP 402** with `{"error":"Add usage credits or subscribe and save up to 66%: https://ollama.com/plans (ref: …)"}`.
  `cloudChat()` maps it to `OllamaCloudUnfundedError`, a `GatewayError` subclass, and
  `privateChat()` falls back to the local model.
- 402 is not in core's retry set, so the failure is immediate. It costs one ledger row and no money.
- `CLOUD_PRICES` come from ollama.com/pricing (2026-11-28) and are unverified, since no cloud call has been billed.

## Privacy split

- `redact()` runs regexes (email, IBAN with mod-97, card with Luhn, SSN, phone, street address),
  then the local model for names and other addresses. It replaces each span with a stable
  `⟦KIND_n⟧` and writes one `decision` ledger row with counts only. It fails closed: if the model
  pass can't run, it throws.
- `cloudChat()` only accepts `RedactedText` (a branded string from `redact()`, or `markPublic()`
  for text with no personal data). Passing raw text to the cloud is a **compile error**, and a
  `@ts-expect-error` test pins it.
