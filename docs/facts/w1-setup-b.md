# W1: Setup B live runs (laptop door, cli transport)

MEASURED on Sun 29 Nov 2026, 10:24–10:36 UTC, from the laptop (Bun 1.4.5, `sprite api` transport, at most 4 spawns at
once). Slot A was held 10:24:09–10:28:31 and 10:34:34–10:36:20 UTC with its owner file. Every glass was created through the laptop's
`sprite api` (no door-token births), deleted by the door, and confirmed 404. `sprite list` afterwards: bg-door, hg-dev.
Spend by the door: Anthropic $0, Apify $0, Pinecone 0 calls, no model. The desk's own calls (Jev fixtures, Pinecone
searches) are W3's to count; its plan-fact logistics queries are `live_ok: false`, so no Apify run. The Ollama lock
was not taken: the desk's incident path (src/desk/runner.ts) makes no Ollama call.

## 1. The acceptance selftest (stub glass, local desk)

`BG_MODE=dev bun run src/door/main.ts selftest --stub-glass`, 10:24:15–10:24:50 UTC, exit 0:

```
incident 800624: glass bgx-glass-d-800624, PIN → ER sheet 9342 ms
incident 800624: resolved; GET /v1/sprites/bgx-glass-d-800624 → 404
```

- The stub glass (`test/fixtures/door/stub-glass.ts`, SYNTHETIC: no binder, no ER sheet) answers with one `er_sheet`
  status and, on `resolve`, a `postmortem_ready`. It checks the door's path: birth, courier, resolve, delete, 404.
- Wall time 35.0 s for the whole command (bundling the stub, door start, birth, ER sheet, resolve, 404 check).
- Afterwards, from the laptop: `sprite api /v1/sprites/bgx-glass-d-800624` → `status=404`.
- Again at 10:34:34, after the courier change below (commit f1f38a3): exit 0, `incident 800634: … PIN → ER sheet
  8373 ms`, resolved, `GET … → 404`, wall time 30.4 s; the laptop's `sprite api` check also gave `status=404`.

## 2. W2's glass and hg-dev's desk (`bun run scripts/w1-setup-b.ts`)

The script bundles `src/glass/main.ts` (W2, 207,395 B), starts a door with its own temporary home and `BG_DESK=hg-dev`,
opens one demo (Demo Family, fake Box), waits for the ER sheet and the desk's first decision page, then resolves.

| | Run 1 (10:25:41) | Run 2 (10:27:35) | Run 3 (10:35:19, concurrent polling) |
|---|---|---|---|
| incident · glass | 800625 · `bgx-glass-d-800625-2` | 800627 · `bgx-glass-d-800627` | 800635 · `bgx-glass-d-800635` |
| PIN → ER sheet | 25.0 s (one birth retry, below) | 12.6 s | 9.6 s |
| PIN → first desk page | 29.1 s | 19.8 s | 21.1 s |
| decisions from the desk | 9 (1 AUTO logistics_ready, 6 ASK, 2 skip) | 9 (1 AUTO, 5 ASK, 3 skip) | 9 (1 AUTO, 5 ASK, 3 skip) |
| desk pages | 7, all to child_b (#1) | 6, all to child_b | 6, all to child_b |
| resolve → 404 confirmed | 36.8 s | 28.7 s | 29.7 s |
| postmortem_ready | ok, 19 Box writes, 0 outside the window | same | same |

Birth steps of run 2 (ledger `birth` rows; ms of each step): create 1151, egress_set 684, egress_readback 682,
push 2662 (glass.js, incident.json and the fake seed in parallel), service 997, then first_status and er_sheet 5738 ms
after the service PUT. The glass's own timings were self_check 148, mount 159, er_sheet 197 ms (its Bun start is not
in them), so most of those 5.7 s was probably the door's side: the courier polled the glass and the desk one after the
other, and each `sprite api` call is 0.6–0.9 s. The courier now polls each glass and the desk concurrently (commit
f1f38a3, after runs 1 and 2). In run 3 the first status came 2652 ms after the service PUT (create 1214, egress_set
699, egress_readback 662, push 2995, service 751 ms), so PIN → ER sheet fell from 12.6 to 9.6 s. PIN → first desk page
did not improve (21.1 s): it is the desk's decide time plus 4 `sprite api` calls per record each way.

## 3. Stalls, and what the 3 s retry did

The ledger keeps a `call` row for every state-changing call and for every read that failed or was retried. Run 2:
58 rows, no timeout; run 3: 56 rows, no timeout. Run 1: 70 rows; **6 calls timed out on their first 3 s attempt**:

| Call | Attempt 1 | Attempt 2 (the retry) |
|---|---|---|
| fs_write on `bgx-glass-d-800625` (push, about 1 s after create) | timeout 3228 ms | timeout 3192 ms |
| fs_write on `bgx-glass-d-800625` (push, the other file) | timeout 3956 ms | timeout 3919 ms |
| destroy `bgx-glass-d-800625` | timeout 3082 ms | **204 in 712 ms** |
| fs_write on `bgx-glass-d-800625-2` (a timeline event) | timeout 3080 ms | timeout 3094 ms |
| fs_read on hg-dev (desk out/) | timeout 5092 ms | **200 in 4264 ms** |
| get `bgx-glass-d-800625-2` (the 404 check) | timeout 3073 ms | **404 in 2935 ms** |

- **The retry saved 3 of the 6** (destroy, a desk read, the 404 check). The 3 it did not save were fs/writes to a
  glass, 2 of them within seconds of its create: a fresh-Sprite stall that outlasted both attempts (the laptop measured
  stalls of 9–11.5 s, spike-fleet.md).
- The push failure was recovered by the birth retry: destroy (404 confirmed), then attempt `-2`, whose push took
  2512 ms. Cost: about 13 s on PIN → ER sheet (25.0 s against 12.6 s in run 2).
- The lost event write left a gap in the glass's in/; airlock-io's reader skips a gap after its 10 s timeout, and the
  incident went on.
- bg-door saw no stall in 288 door-side attempts (w1-token-ops.md §3), so these numbers are for the laptop only.

## 4. Other observations

- The access probe ran live: "before" desk on hg-dev (`box_access` exec) answered 404, the laptop door row is status 0
  ("laptop: not a Sprite"), "during" on the glass answered 404 (Box is not connected yet).
- After the resolve, writes of late events (logistics_found, postmortem_written) to the glass failed with 404 or
  "open /dev/shm/bg/in: no such file or directory": the glass had wiped `/dev/shm/bg` or was already deleted. They are
  logged and dropped; nothing else is affected.
- The desk lease on hg-dev (`/home/sprite/bg-desk/in/.lease.json`) was free at the start of each run and the door
  took it. After run 3 the file read `{"door":"laptop:…/bg-setup-b-9I5xcz/home", …, "until":"2026-11-29T10:36:13.202Z"}`:
  the stopping door handed it back at its stop time, so the next door need not wait out the 90 s.

## 5. The same selftest door-side, with the restricted token (before the card)

`scripts/w1-door-selftest.ts`, bundled on the laptop and run on bg-door in an exec session (not the `door` service),
10:53:35–10:53:41 UTC, slot A held 10:53:34–10:53:59. One door-token birth. Token transport from
`/home/sprite/bg-door/secrets/token` (never printed), dev ids, a local desk, the stub glass. Exit 0:

```
incident 800653: glass bgx-glass-d-800653, PIN → ER sheet 2326 ms
incident 800653: resolved; GET /v1/sprites/bgx-glass-d-800653 → 404
```

- Wall time 6.7 s for the whole run. From the laptop afterwards: `sprite api /v1/sprites/bgx-glass-d-800653` →
  `status=404`; `sprite list`: bg-door, hg-dev.
- Birth rows: create 302 ms, egress_set 225, egress_readback 190, push 205 (three writes in parallel), service 210;
  first status and er_sheet 679 and 705 ms after the service PUT.
- **fs/rename works with the restricted token:** 11 door-side renames into the glass's `/dev/shm/bg/in/` (timeline
  events and the resolve), every one HTTP 200 in 95–219 ms. This closes the gap in w1-token-ops.md §1.
- The rest of the path door-side: the access probe "during" (`box_access` exec on the glass, 526 ms) answered 404
  (no Box connection yet); cpu_stat exec 103 ms; destroy 204 in 288 ms, 404 confirmed 396 ms after the DELETE.
- No call timed out or was retried (every `call` row has one attempt).
- The run's ledger and ops.db stay on bg-door under `/home/sprite/bg-door/spike/w1-st/run1/` for review.

## 6. Door-side again, with W2's glass

Same script, `--glass` = `src/glass/main.ts` bundled on the laptop at commit 688d41f (207,593 B), 10:58:15–10:58:21 UTC,
slot A held 10:58:14–10:58:32. One door-token birth (my total today: 4 of the team's 25). Exit 0:

```
incident 800658: glass bgx-glass-d-800658, PIN → ER sheet 2519 ms
incident 800658: resolved; GET /v1/sprites/bgx-glass-d-800658 → 404
```

- Birth rows: create 287 ms, egress_set 126, egress_readback 186, push 203, service 129; first status and er_sheet
  1163 and 1183 ms after the service PUT (W2's glass reads the fake Box seed from RAM and renders the ER sheet).
- postmortem_ready: ok, files postmortem and review, 11 Box writes, 0 outside the window. The ledger's
  `incident/resolved` row carries `box_writes_outside_window: 0` and `provider_bytes_out: 0`.
- 27 `call` rows, none retried; 9 fs/renames, all 200. Laptop check afterwards: `status=404`; `sprite list`: bg-door, hg-dev.
- So the door-side path that Setup A will run takes about 2.5 s from the PIN to the ER sheet with the fake Box. The
  gateway Box adds its own mount and upload (§6 budgets 2.5 s and 1.5 s); that is unmeasured until Box is connected.

## 7. The real model shelf pushed door-side to W2's glass

`scripts/w1-door-selftest.ts --shelf /home/sprite/bg-door/shelf` (W5's `shelf build`, manifest of 10:30 UTC:
qwen3:4b-instruct, Ollama 0.40.19, 53 files, 2,607,986,808 B), on bg-door with the restricted token, W2's glass at
commit 688d41f, 11:05:33–11:07:11 UTC, slot A held 11:05:32–11:07:22. One door-token birth (my total today: 5).

```
incident 800665: glass bgx-glass-d-800665, PIN → ER sheet 2466 ms
incident 800665: model failed 92140 ms after the ER sheet (glass timings_ms.model_ready null)
incident 800665: resolved; GET /v1/sprites/bgx-glass-d-800665 → 404
```

- **The push:** ledger `shelf` row: 203 of 203 chunks, 2,607,986,808 B in 66,852 ms, so **39.0 MB/s** at 8 streams
  (SHELF_PUSH_STREAMS), started right after the service PUT, in parallel with the ER sheet (PIN → ER sheet 2.5 s, the
  same as without a push). It matches the random-data measurement (38.6 MB/s, w1-token-ops.md §2).
- **The glass's model states** (its `glass_status` events, kept in the run's ops.db replay table):
  waiting (11:05:36) → verifying (11:06:43, the push had ended at 11:06:42) → **loading (11:07:03)** → failed (11:07:09).
  In W2's `src/glass/shelf.ts`, `receive()` moves from verifying to loading only after `joinShelf()` has joined every
  file and matched its size and sha256 (a mismatch throws ShelfMismatchError and goes straight to failed) and
  `ollama serve` has answered `/api/version`. So **all 53 files passed their sha256 check on the glass** and the
  runtime started, 20.4 s after the push.
- **The warm-up failed** 5.5 s later (the 1-token chat in `warm()`); the status carried `error: null`, so the cause is
  not known on the door. That is W2's to look at; the door side worked.
- The glass was deleted (404 confirmed by the door and by the laptop's `sprite api`); `sprite list`: bg-door, hg-dev.
