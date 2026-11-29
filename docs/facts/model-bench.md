# Local model benchmark: which model reads Dad's binder (measured on Sprite `hg-dev`, 2026-11-29)

Measured, not taken from model cards, between 01:50 and 06:35 UTC. Code: `scripts/bench-models.ts`
(runner, scorer, report) and `scripts/gen-binders.ts` (fixtures). Fixtures: `test/fixtures/binders/`
(20 synthetic binders with gold answers). Raw rows: `docs/facts/model-bench/`. Re-score them anywhere with
`bun run scripts/bench-models.ts report --out=docs/facts/model-bench --errors`. Tests: `test/binders.test.ts`.

## Verdict: the glass runs `qwen3:4b-instruct`

It reads the binder best, by a wide margin on the hardest part: dated updates to the call plan. Its remaining medical
errors are the kind that can be engineered away. Its costs are speed, size and one Ollama quirk, all measured and all
handled in the design implications below.

| | **qwen3:4b-instruct** | llama3.2:3b | qwen3:1.7b | gemma3:4b |
|---|---|---|---|---|
| Medical files fully right (medicines, strengths, allergies, IDs), of 30 | **26** | 24 | 21 | 20 |
| … with copy-proof IDs and strengths (`@cand`) | **30** | not run | 22 | not run |
| Medicine / strength / allergy / ID F1 | **1.00 / 1.00 / 1.00 / 0.94** | 0.99 / 0.99 / 1.00 / 0.94 | 0.99 / 0.99 / 1.00 / 0.88 | 0.98 / 0.98 / 1.00 / 0.82 |
| Traps fallen for (stopped medicines, old strengths, not-allergies, other numbers as IDs) | **0** | 8 (all numbers as IDs) | 6 (1 stopped medicine, 5 numbers) | 7 (3 stopped medicines, 4 numbers) |
| `plan.md` exact with the roster enum, of 20 | **15** | 8 | 8 | 8 |
| … of the 10 plans with a dated update | **6** | 0 | 0 | 2 |
| … with the bounded `notes` scratchpad (`@notes`), of 20 | **18** (8 of 10 updates) | not run | 7 | not run |
| First person on call right, of 40 lists | **38** | 29 | 31 | 34 |
| Valid JSON, of 70 calls | 68 (2 ran out of tokens while reasoning) | 70 | 70 | 70 |
| Medical draft, paired speed pass (06:20–06:24, 2 files each) | 27.8 s, 27.4 s | could not load (Ollama's 5-min limit) | **19.0 s, 9.9 s** | not run (out of contention; its blob had gone cold) |
| Shelf: GB / 16 MiB chunks | 2.50 / 149 | 2.02 / 121 | **1.36 / 82** | 3.35 / 200 (0.85 GB is a vision projector) |
| Load from page cache / from remote storage | 5.4 s / 146–187 s | 3.9 s / failed 3 times (client timeout at 180 s once, then Ollama's own 5-min limit twice) | **2.6 s** / 76–180 s | 17.8 s / 245 s |
| RAM: `ollama ps` / peak RSS with the prompt cache | 3,039 / 5,964 MiB | 2,449 / 5,872 MiB | 1,799 / 5,811 MiB | 2,755 / 6,093 MiB |
| License | Apache 2.0 | Llama 3.2 Community License | Apache 2.0 | Gemma Terms of Use |

Why:
- **Accuracy where a mistake hurts.**
  - It was the only model with zero trap errors. Across 30 messy notes it never reported a stopped medicine or an old
    strength as current, never listed a side effect as an allergy, and never took a group, BIN or MRN number for a member ID.
  - Its only medical misses were 4 retyped IDs (a digit changed, added or dropped). The copy-proof schema removes those
    by construction. With copy-proof IDs and strengths it got 30 of 30 files fully right (member IDs 66 of 66, F1 1.00)
    and made no other error.
- **Plans.** It got 15 of 20 call plans exactly right, against 8 for the next best, and 6 of the 10 with a dated
  update, where the 3B and 1.7B models got none. With a bounded reasoning scratchpad it got 18 of 20, and every
  first-on-call was right.
- **What it costs is known.**
  - It is about twice as slow as `qwen3:1.7b`. Back to back on the same two files it took 27.8 s and 27.4 s per draft,
    against 19.0 s and 9.9 s. It also has a mid-size shelf (149 chunks).
  - On plans it reasons in free text before answering. That made it right, but it also hit the output cap on 2 of 70 calls.
  - The design below handles each: the model stays off the critical path, the shelf is pushed early, reasoning gets a
    bounded box and outputs are capped.
- **Why not the others.**
  - **llama3.2:3b** reads medicine names as well, but calls group, BIN and MRN numbers member IDs (8 times) and got 0 of
    10 dated updates.
  - **qwen3:1.7b** is the fastest and has the smallest shelf, but only 21 of 30 files were right and it got 0 of 10
    updates. Copy-proofing lifted it to just 22, because its errors are about which number is the member ID, not how to copy it.
  - **gemma3:4b** reports stopped medicines as current (3 times) and wraps the label around the ID
    (`Medicare #: 0P96-N25-GW37`), so its member-ID F1 is 0.82. It got 8 of 20 plans, once listing only the neighbor
    the plan says not to call. It is also the heaviest to ship and load, because of a vision projector we would never
    use, and it carries a custom license.

## Setup

- **Machine.** Sprite `hg-dev`: 8 vCPU, CPU only. Its resources policy reads
  `{"memory":{"limit_mb":8192,"autoscale":false}}`, and MemTotal was 8.0 GiB during the run (see "Other measured facts").
- **Runtime.** Ollama 0.40.19. Every model runs in a `llama-server` runner started with `-c 4096 -np 1 --flash-attn auto -b 512 -ub 512`.
- **One candidate at a time.** Before a candidate loads, every other candidate is unloaded (`keep_alive: 0`), and each is
  unloaded when it finishes. `nomic-embed-text` (0.3 GB, used by other agents) stayed resident and was not touched.
  The `ollama` service was never restarted. Bench calls ask for `keep_alive: "15m"`, so a crash cannot leave a
  model resident for the service's 24 h. `qwen3:4b-instruct` (LOCAL_MODEL) was reloaded at the end.
- **Calls.** Every task goes through `localChat` (`src/partners/ollama.ts`) with `format` set to a JSON Schema
  (grammar-constrained decoding), temperature 0 (localChat's default with `format`) and `num_predict` 1024. Every model
  gets the same prompts and schemas (`MEDICAL_SYSTEM`, `MEDICAL_SCHEMA`, `PLAN_SYSTEM_*`, `planSchema` in the script).
- **Thinking.** `qwen3:1.7b` is a hybrid model and gets `think: false`. `llama3.2:3b` and `gemma3:4b` have no thinking
  mode. `qwen3:4b-instruct` runs with `think` unset, as localChat calls it today; `think: false` changes nothing for it.
- **Memory guard.** Before each call, if MemAvailable is under 2 GiB, the runner is restarted (unload, then load). The
  reload does not count toward task latency. The first, unguarded run thrashed and was heading for the OOM killer.
- **Speed is noisy on this host.** See "CPU and throughput" below. Accuracy is deterministic (temperature 0), but
  latency depends on when a model ran, so the paired speed pass is the fair speed comparison.
- **Run history, for honesty.**
  - The first run had no memory guard. It was stopped after 29 calls, and its loads and memory traces are quoted below.
  - The `@nothink` replay was stopped after 14 calls, all identical to the base run, and is kept in
    `docs/facts/model-bench/nothink-replay.jsonl`.
  - A first load from remote storage once outran `localChat`'s timeout and crashed the runner script. Loads now use their
    own 15-minute timeout.
  - Every reported row comes from a complete pass.

### Fixtures and tasks

There are 20 synthetic binders (10 with one medical file, 10 with two): 30 medical files and 20 plans. Everyone in
them is fictional (`test/fixtures/binders/README.md`). Seeded code generated the facts first, so the gold is exact.
Claude then wrote the messy prose around them (Haiku 5.5 for medical notes, Sonnet 5.5 for plans), and code checked
that every gold value appears verbatim. One plan was hand-edited to remove an ambiguity (b04's update note).

- **Gold totals.** 120 medicines with strengths, 45 allergies (3 files have none), 66 member IDs, 97 conditions and
  106 doctors.
- **Planted traps in the medical files.** 15 stopped medicines, 18 old strengths and 33 not-allergies. There are 97
  non-member numbers (group, RxBIN/PCN, MRN, Rx numbers) beside the member IDs, plus every doctor's phone number.
- **Planted traps in the plans.**
  - 10 dated updates: 4 move someone first, 3 move someone last and 3 take someone off.
  - 7 struck-through lines.
  - 6 kinds of weekend rule, in 3 or 4 plans each.
  - Someone not to call in every plan.

| Task | Calls per model | Output schema |
|---|---|---|
| `medical`: draft the record from `medical/<person>.md` | 30 | `{allergies[], conditions[], doctors[], insurance_member_ids[], medications[{name, strength}]}` |
| `plan-enum`: `plan.md` → weekday and weekend call orders, names limited to the enrolled roster | 20 | `{weekday[], weekend[]}`, items `enum` = roster |
| `plan-free`: the same with free-text names and no roster in the prompt | 20 | `{weekday[], weekend[]}`, items `string` |

Scoring (`scoreMedical`, `scorePlan`):
- Fields get micro precision, recall and F1, with one-to-one matching.
- Medicine names match on whole tokens, aliases (brand names) included.
- A strength counts only when it belongs to the right medicine and has the same number and unit ("500mg" = "500 mg";
  "5 mg" ≠ "25 mg").
- IDs must match exactly once case, spaces and dashes are dropped.
- A plan is exact only if both lists have the right people in the right order.

## Results

Every number here comes from `bun run scripts/bench-models.ts report --out=docs/facts/model-bench`, and `--errors` lists
every miss.
- `@cand` rows use the copy-proof schema (`candidateSchema`), and `@notes` rows use the plan scratchpad (`planNotesSchema`).
- The cloud reference is Claude Haiku 5.5 through the gateway, with the same prompts and schemas passed as tools. It only
  calibrates the task and audits the gold, and it is never a candidate for the glass.
  - It agreed with the gold on every medicine, strength and member ID, and got all 20 plans in free text.
  - Its 3 medical misses are "No known drug allergies" written as an allergy. Its one plan miss is a weekend order in the enum run.

### Medical records (30 files: 120 medicines, 45 allergies, 66 member IDs)

| Model | Files fully right | Medicines P / R | Strengths P / R | Allergies P / R | Member IDs P / R | Conditions F1 | Doctors F1 | Valid JSON |
|---|---|---|---|---|---|---|---|---|
| qwen3:4b-instruct | 26/30 | 1.00 / 1.00 | 1.00 / 1.00 | 1.00 / 1.00 | 0.94 / 0.94 | 1.00 | 0.99 | 30/30 |
| … `@cand` | 30/30 | 1.00 / 1.00 | 1.00 / 1.00 | 1.00 / 1.00 | 1.00 / 1.00 | 1.00 | 0.98 | 30/30 |
| llama3.2:3b | 24/30 | 0.98 / 0.99 | 0.98 / 0.99 | 1.00 / 1.00 | 0.89 / 1.00 | 0.99 | 1.00 | 30/30 |
| qwen3:1.7b | 21/30 | 0.99 / 0.99 | 0.99 / 0.99 | 1.00 / 1.00 | 0.85 / 0.91 | 1.00 | 0.99 | 30/30 |
| … `@cand` | 22/30 | 0.99 / 0.99 | 0.99 / 0.99 | 1.00 / 1.00 | 0.91 / 0.97 | 1.00 | 0.99 | 30/30 |
| gemma3:4b | 20/30 | 0.96 / 1.00 | 0.96 / 1.00 | 1.00 / 1.00 | 0.80 / 0.85 | 1.00 | 1.00 | 30/30 |
| claude-haiku-5-5 (cloud reference) | 27/30 | 1.00 / 1.00 | 1.00 / 1.00 | 0.94 / 1.00 | 1.00 / 1.00 | 0.99 | 1.00 | 30/30 |

| Model | Stopped medicine reported as current | Old strength reported | Not-allergy listed | Other number taken as member ID | ID retyped (not in the text) |
|---|---|---|---|---|---|
| qwen3:4b-instruct | 0 | 0 | 0 | 0 | 4 |
| … `@cand` | 0 | 0 | 0 | 0 | 0 |
| llama3.2:3b | 0 | 0 | 0 | 8 | 0 |
| qwen3:1.7b | 1 | 0 | 0 | 5 | 1 |
| … `@cand` | 1 | 0 | 0 | 6 | 0 |
| gemma3:4b | 3 | 0 | 0 | 4 | 0 |
| claude-haiku-5-5 (cloud reference) | 0 | 0 | 0 | 0 | 0 |

### plan.md → call orders (20 plans, 40 lists)

| Model | Exact, roster enum | Exact, free text | Lists exact (enum) | First on call right (enum) | Dated updates exact (enum) | Valid JSON | Plan p50 / p95 |
|---|---|---|---|---|---|---|---|
| qwen3:4b-instruct | 15/20 | 16/20 | 32/40 | 38/40 | 6/10 | 38/40 | 20.7 s / 88.6 s |
| … `@notes` | 18/20 | – | 38/40 | 40/40 | 8/10 | 20/20 | 66.2 s / 117.9 s |
| llama3.2:3b | 8/20 | 10/20 | 19/40 | 29/40 | 0/10 | 40/40 | 5.6 s / 24.4 s |
| qwen3:1.7b | 8/20 | 6/20 | 20/40 | 31/40 | 0/10 | 40/40 | 3.8 s / 13.0 s |
| … `@notes` | 7/20 | – | 20/40 | 30/40 | 0/10 | 20/20 | 4.4 s / 14.3 s |
| gemma3:4b | 8/20 | 9/20 | 20/40 | 34/40 | 2/10 | 40/40 | 10.7 s / 36.5 s |
| claude-haiku-5-5 (cloud reference) | 19/20 | 20/20 | 39/40 | 40/40 | 9/10 | 40/40 | 0.9 s / 1.2 s |

| Trick (plans) | qwen3:4b-instruct | … `@notes` | llama3.2:3b | qwen3:1.7b | … `@notes` | gemma3:4b | claude-haiku-5-5 (cloud reference) |
|---|---|---|---|---|---|---|---|
| weekend_same (4) | 4 | 4 | 4 | 4 | 4 | 4 | 4 |
| weekend_swap (4) | 3 | 3 | 0 | 0 | 0 | 1 | 3 |
| weekend_front (3) | 3 | 3 | 2 | 2 | 1 | 1 | 3 |
| weekend_drop (3) | 2 | 2 | 0 | 0 | 0 | 0 | 3 |
| weekend_extra_person (3) | 2 | 3 | 2 | 2 | 2 | 1 | 3 |
| weekend_explicit (3) | 1 | 3 | 0 | 0 | 0 | 1 | 3 |
| update_front (4) | 3 | 3 | 0 | 0 | 0 | 1 | 3 |
| update_last (3) | 2 | 2 | 0 | 0 | 0 | 0 | 3 |
| update_remove (3) | 1 | 3 | 0 | 0 | 0 | 1 | 3 |
| struck_line (7) | 6 | 6 | 4 | 4 | 4 | 4 | 7 |

### Speed, memory and loads (main run)

| Model | Medical draft p50 / p95 | Gen tok/s p50 | Prompt tok/s p50 | Output tokens per draft | CPU-s per draft | Load: page cache / evicted / first as found | Peak RSS / `ollama ps` | Runner restarts |
|---|---|---|---|---|---|---|---|---|
| qwen3:4b-instruct | 45.9 s / 74.8 s | 8.0 | 73 | 236 | 179 | 5.4 s / 21.1 s / 32.0 s at 78 MB/s | 5964 / 3039 MiB | 3 |
| llama3.2:3b | 24.9 s / 50.1 s | 12.7 | 117 | 194 | 118 | 3.9 s / 44.6 s / 26.8 s at 75 MB/s | 5872 / 2449 MiB | 2 |
| qwen3:1.7b | 19.6 s / 30.4 s | 24.3 | 203 | 261 | 89 | 2.6 s / 3.1 s / 179.9 s at 8 MB/s | 5811 / 1799 MiB | 1 |
| gemma3:4b | 33.3 s / 62.5 s | 15.2 | 91 | 273 | 175 | 17.8 s / 27.6 s / 244.8 s at 14 MB/s | 6093 / 2755 MiB | 5 |

### Paired speed pass (06:20–06:24 UTC, back to back, one model resident at a time)

The planned pass was 4 models × 3 files × 2 rounds. It shrank to this, because `llama3.2:3b` could not be loaded at all:
its blob had gone cold, and Ollama's 5-minute load limit failed it twice (06:12–06:17 and 06:24–06:29).

| Model | Draft, b01 | Draft, b02 | Gen tok/s | Prompt tok/s |
|---|---|---|---|---|
| qwen3:4b-instruct | 27.8 s | 27.4 s | 21.3, 22.6 | 56, 55 |
| qwen3:1.7b | 19.0 s | 9.9 s | 17.4, 42.4 | 201, 262 |
| llama3.2:3b | could not load (Ollama's 5-minute limit, twice) | | | |
| gemma3:4b | not run (out of contention, cold blob) | | | |


**What the misses look like** (`report --errors`):
- **qwen3:4b-instruct.**
  - IDs: 4 retyped (`50040404H` → `500400404H`).
  - Plans:
    - dropped the last person (b05);
    - applied the weekend swap to the updated weekday list although the update said "weekends unchanged" (b08);
    - put the person to be called last first (b10);
    - took a removed person off weekdays only (b12) or not at all (b18).
- **llama3.2:3b.**
  - Medical: took group, BIN and MRN numbers for member IDs (8); listed `carbidopa-levodopa` and `Sinemet` as two
    medicines; wrote "Lamictal 500 mg" for levetiracetam 500 mg.
  - Plans: repeated a name (`Ada>Victor>Clara>Marcus>Ada>Pearl`).
- **qwen3:1.7b.**
  - IDs: put labels inside them (`Medicare card, Medicare #: 0P96-N25-GW37`).
  - Plans: wrote prose into a name field in free text (`Ada>Everyone else stays in the same order as the weekday list`);
    repeated a name (`Marcus>Ada>Ada`).
- **gemma3:4b.**
  - Medical: put labels inside IDs (`Medicare #: 0P96-N25-GW37`); reported a stopped glipizide as current twice.
  - Plans: on b11, returned a weekday list of only "Mr. Petrakis", the neighbor the plan says not to call.

## Design implications for the glass

1. **Show model proposals (BUILD_SPEC P2), as drafts a human ticks, and make them copy-proof.**
   - `qwen3:4b-instruct` found all 120 medicines with the right strength and all 45 allergies. It fell for none of the
     15 stopped medicines, 18 old strengths, 33 not-allergies or 97 other numbers.
   - Its only misses were retyped IDs: 4 of 66 came back with a digit changed, added or dropped
     (`0W21-HJ5-WA58` → `0W21-HJ5-WA57`, `36763309N` → `3676309N`). A wrong member ID on an ER sheet is worse than none.
   - So the glass never lets a model type an ID or a strength. Code offers every ID-shaped and strength-shaped string in
     the human's file as a JSON-schema `enum` (`candidateSchema`, about 8 ID and 5 strength candidates per note), and
     the model only chooses.
     - Measured on `qwen3:4b-instruct`: 30 of 30 files fully right, against 26 with free strings. Member IDs went
       from F1 0.94 to 1.00, and nothing else got worse.
     - On `qwen3:1.7b` it removed the retyped ID but not the wrong choices (21 → 22 files), because a small model's
       errors are about which number is the member ID.
   - The candidates are exact substrings of the source, so the remaining errors are choices, never typos.
     `test/binders.test.ts` proves that every gold ID and strength is among the candidates in all 30 files.
   - Names and allergies still pass the verbatim guard (`verbatim()`). Each value is shown with the source line it came
     from, and becomes a record only after a human ticks it. The ER sheet stays model-free.
2. **`plan.md`: keep the model on step 2 of the BUILD_SPEC order, as a proposal, never as the live roster.**
   - Step 2 is the model compiling prose. `qwen3:4b-instruct` got 15 of 20 plans exact, and 38 of 40 lists had the right
     first person. But only 6 of the 10 plans with a dated update came out right.
   - The misses read plausibly: the last person dropped, a removed person still called on weekends, an update applied
     to the wrong list.
   - Asking twice is no check. The roster-enum and free-text answers agreed on 15 of 18 plans and were right on 13 of
     those 15, because the errors are correlated.
   - The best fix measured is a bounded `notes` scratchpad before the lists (`planNotesSchema`, `maxLength` 1200).
     It lifted `qwen3:4b-instruct` from 15 to 18 of 20 plans: 8 of 10 updates, 40 of 40 first on call, and 20 of 20
     valid JSON. The cost is 66 s at p50 and 118 s at p95 per compile on this host.
   - It does not rescue a small model (`qwen3:1.7b`: 8 → 7). Even at 18 of 20, a compile still needs a human's Yes.
   - So the door pages from step 1, the structured `## On call` section that `parsePlanMd()` reads, or else from the last
     confirmed roster (step 3). A step-2 compile becomes a one-tap ASK to whoever edited `plan.md`: "New weekday order:
     Hana, Ruth, Ben, Marcus. Right?" It replaces the cached roster only on Yes.
   - Run the Ada beat on step 1. She edits the `## On call` list, version 6 appears, and the next page rings Ada,
     with no model in the loop.
   - With the enum, an unknown name is impossible rather than "dropped". The free-text schema produced
     `Ada>Everyone else stays in the same order…` as one name (`qwen3:1.7b`), so always pass the roster enum.
3. **Budget memory for llama-server's prompt cache, or restart the runner.**
   - Every distinct prompt adds its KV state: the runner grew from 3,133 to 5,964 MiB over 23 calls (about 129 MiB per
     call), up to a cache limit of 8 GiB.
   - A glass that answers questions all night grows toward the model's size plus 8 GiB.
   - Keep `keep_alive` short so the runner exits between bursts, or restart it when MemAvailable drops below 2 GiB (as
     the bench does; a restart costs 5–30 s). Size the glass memory policy for the model plus the cache you allow.
4. **Warm the model right after the shelf push, with a long timeout, and never on a request path.**
   - From the page cache, which a fresh push leaves warm, `qwen3:4b-instruct` loads in 4–6 s.
   - From remote storage, loads took 76–245 s (8–21 MB/s). `llama3.2:3b` overran `localChat`'s 180 s timeout, and
     Ollama aborted that load.
   - Ollama also has its own load limit. It returned HTTP 500 at exactly 5m0s (`timed out waiting for llama-server to
     start`), so a 2 GB blob read at the 7 MB/s seen then cannot load at all, whatever the client waits.
   - The desk, and anything that wakes cold, should first read the blob into the page cache: a sequential read with no
     timeout, like the shelf push. Then load, with a long client timeout, off any request path.
5. **Give reasoning a box, and cap output per task.**
   - `qwen3:4b-instruct` may reason in free text before the JSON, whatever `think` says.
   - Plan compiles get a bounded `notes` field (`planNotesSchema`, `maxLength` 1200) and `num_predict` 2048. Measured:
     0 of 20 ran out of tokens, against 2 of 40 plan calls without the scratchpad at 1024.
   - Medical drafts never reasoned (0 of 30) and need about 240 output tokens. Cap them at 512, so a loop fails in about
     20 s instead of 50.
6. **Declare schema keys alphabetically.** Ollama's two template paths order keys differently, so name fields so that
   alphabetical order is the order you want the model to think in: `name` before `strength`, `notes` before `weekday`.
7. **Keep the model off the critical path, with timeouts. This matches the design.**
   - On this host a `qwen3:4b-instruct` medical draft took 27–28 s in the paired pass at 06:20. An hour earlier it took
     46 s at p50 and 75 s at p95. Throughput swung 3–10× within minutes, for reasons the guest cannot see.
   - The ER sheet, paging and the timeline never wait for it.
   - At the spec's $0.0385 per CPU-hour (not checked against a bill), a draft costs about $0.0019 in CPU
     (178 CPU-seconds; llama-server keeps all 8 vCPUs busy).

## Other measured facts (Ollama 0.40.19 on a Sprite)

**Two template paths, chosen per model.** For `qwen3:4b-instruct`, the Ollama log says
`template selection … selected=gguf_chat_template renderer="" parser=""`, and llama-server reports `chat template, thinking = 1`.
The GGUF's own Jinja template runs inside llama-server. `qwen3:1.7b`, `llama3.2:3b` and `gemma3:4b` use Ollama's Go
templates. Two behaviours follow:
- **Key order under `format`.** We used a schema declared as `{zeta_name, alpha_dose, mid_route}`.
  `qwen3:4b-instruct` returned `{alpha_dose, mid_route, zeta_name}`: alphabetical, with or without `think:false`.
  `qwen3:1.7b`, `llama3.2:3b` and `gemma3:4b` kept the declared order. **Declare properties alphabetically**, or name them
  so that alphabetical order is the order you want. Otherwise `{name, dose}` makes `qwen3:4b-instruct` write the dose
  before it names the medicine.
- **Free reasoning before the JSON on `qwen3:4b-instruct`.** On reasoning-heavy prompts, the model writes plain
  step-by-step text before the JSON. The grammar does not stop it, and Ollama returns that text as `message.thinking`.
  - Measured on our calls: 0 of 30 medical calls, 3 of 20 roster-enum plans and 12 of 20 free plans.
  - Those calls cost 438–539 output tokens and 36–62 s at p50, against about 54 tokens and 9–12 s without it.
  - 2 of 70 calls spent all 1,024 `num_predict` tokens reasoning and returned empty content (`OllamaFormatError`).
  - **`think: false` changes nothing here.** All 14 of 14 calls re-run with `think:false` gave identical outputs and
    identical reasoning lengths. A 300-token probe gave the same 1,113-character reasoning with `think:false` as with
    `think` unset.
  - The reasoning itself was right. Every plan call that reasoned and finished was exact (13 of 13), against 18 of 25
    plan calls without it.

**llama-server keeps a RAM prompt cache of up to 8 GiB.**
- The log shows `cache state: 15 prompts, 1782 MiB` at 02:40 and `28 prompts, 3368 MiB` at 02:47
  (`limits: 8192.000 MiB`). That is about 140 MiB per 1K-token prompt for `qwen3:4b-instruct`, and every distinct
  prompt adds its KV state.
- Unguarded, the runner reached 6.65 GB RSS, MemAvailable fell to 1.1–1.4 GB and the page cache to about 80 MB.
  Generation then stalled for 10–17 s at a time (llama-server's `tg_3s` fell to 1.9 tok/s), and the next roughly 10
  distinct prompts would have triggered the OOM killer.
- Unloading the model frees all of it. The guarded run restarted the runner 3 times in 70 calls (20–73 s each).
  Peak RSS was 5,964 MiB, against `ollama ps` 3,039 MiB.

**Model blobs load from three storage tiers.**

| Tier | Raw read | Model load (qwen3:4b-instruct, 2.5 GB) | Notes |
|---|---|---|---|
| Guest page cache | 5–10 GB/s | 4.3–14.1 s (5.4 s median of 3, plus 3 earlier trials) | Warm right after a pull, a push or a load |
| Host-side cache, after evicting the blob from the guest page cache with `posix_fadvise(DONTNEED)` | about 1.5 GB/s | 21.1–23.5 s | The 6 GB/s re-read dropped to 1.5 GB/s, although `/proc/meminfo` "Cached" did not move |
| Remote storage (blob in neither cache) | 8–21 MB/s, varying between loads | **145.9 s and 187.4 s** (17 and 13 MB/s). Also `qwen3:1.7b` 76.3 s and 179.9 s (18 and 8 MB/s), `gemma3:4b` 244.8 s (14 MB/s) | `llama3.2:3b`'s first load had not finished after **180 s**, so `localChat`'s client timeout fired and Ollama aborted the load ("client connection closed before llama-server finished loading"). With a 15-minute client timeout, Ollama's own limit failed it again at 06:17: HTTP 500 at exactly 5m0s, `timed out waiting for llama-server to start`. Blobs fell back to this tier between 23 minutes and about 2 hours after their last use |

**CPU and throughput.**
- llama-server keeps all 8 vCPUs busy, so CPU-seconds ≈ 8 × wall time (about 178 CPU-s per medical record for
  `qwen3:4b-instruct`).
- **Throughput varies 3–10× over minutes with nothing else running.** For the same model within an hour, prefill ran
  at 14–106 tok/s and generation at 1.9–25.5 tok/s.
  - `/proc/stat` showed 99.5% user and 0.2% steal, and CPU pressure stayed low.
  - The cause is outside the guest. Shared host cores or memory bandwidth are likely, but that is inference.

**Memory on `hg-dev`.** `/proc/meminfo` read MemTotal 15.6 GiB at 02:04 UTC and 8.0 GiB from 02:49 UTC on, matching
the resources policy (`limit_mb 8192`, `autoscale false`). This spike read the policy but did not change it.

**Licenses** (from the Ollama manifests):
- `qwen3:4b-instruct` and `qwen3:1.7b`: Apache 2.0.
- `llama3.2:3b`: Llama 3.2 Community License.
- `gemma3:4b`: Gemma Terms of Use.

`gemma3:4b` also ships an 851 MB vision projector that is part of its shelf. Its capabilities are `completion` and
`vision`, with no `tools`.

## Reproduce

```
# On a Sprite with local Ollama and the models pulled, from the repo root:
AGENT_HOME=~/dev-bench/.agent bun run scripts/bench-models.ts run \
  --models=qwen3:4b-instruct,llama3.2:3b,qwen3:1.7b,gemma3:4b,qwen3:1.7b@cand,qwen3:4b-instruct@cand --cold-trials=3 --reference
AGENT_HOME=~/dev-bench/.agent bun run scripts/bench-models.ts run --models=qwen3:4b-instruct@notes,qwen3:1.7b@notes
AGENT_HOME=~/dev-bench/.agent bun run scripts/bench-models.ts speed --models=qwen3:4b-instruct,llama3.2:3b,qwen3:1.7b,gemma3:4b --rounds=2
bun run scripts/bench-models.ts report --errors                # tables plus every miss (default --out=.agent/model-bench)
bun run scripts/bench-models.ts report --out=docs/facts/model-bench   # re-score the committed rows, no Ollama needed
# Fixtures (need the Anthropic connector; about $0.20):
AGENT_HOME=~/dev-bench/.agent bun run scripts/gen-binders.ts
bun test test/binders.test.ts                                  # fixtures vs gold, scorer, candidates
```

## Spend and side effects

- **Claude, via the Anthropic connector.** These are price-table estimates from `src/partners/anthropic.ts`, from the
  bench ledger; they were not checked against a bill.
  - Fixtures: 55 calls, $0.2012. Haiku 5.5 wrote the medical notes and Sonnet 5.5 the plans; the total includes a trial run on 2 binders.
  - Reference run: 70 calls, $0.0185, sending only the synthetic fixtures. Total Claude spend for the spike: about $0.22.
- **Local inference.** 451 `localChat` calls, including the dry and stopped runs. The ledger records 0 bytes leaving the VM for them.
- **Side effects.**
  - Pulled `qwen3:1.7b` and `gemma3:4b` on hg-dev (4.7 GB).
  - Created no Sprites or connectors and minted no tokens. Did not change any policy or the `ollama` service.
  - `qwen3:4b-instruct` was reloaded at the end with the service's 24 h keep-alive, as found.
