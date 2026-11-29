# Integration check: tests, Setup B live, fake door (2026-11-29)

MEASURED, 13:25–13:50 UTC, by the integration checker. No builder was running. Raw outputs are in the git-ignored
`scratch/integ/` on the laptop. The door's ledger is `~/.bg/door/agent/ledger.db`, incidents 800815 and 800819.

## 1. Tests and the root type check

Two trees: HEAD 7d7a4d9 (a `git archive` export), and the laptop's working tree. The working tree is HEAD plus W1's
uncommitted edits to `src/door/{api,auth,birth,courier,desk,lock,main,reaper,roster,runtime}.ts`,
`test/door.{api,runtime}.test.ts` and the new `test/fixtures/door/runtime.ts`.

| Where | Tree | `bun test` (78 files) | `bunx tsc --noEmit -p .` |
|---|---|---|---|
| laptop, Bun 1.4.5 | working tree | 1113 pass, 0 fail | clean |
| laptop, Bun 1.4.5 | HEAD 7d7a4d9 | 1113 pass, 0 fail | clean |
| hg-dev `~/dev-all`, Bun 1.4.4 | working tree | 1112 pass, **1 fail** | clean |
| hg-dev `~/dev-all`, Bun 1.4.4 | HEAD 7d7a4d9 | 1113 pass, 0 fail | clean |
| GitHub Actions `ci` run 46267875508, Bun 1.4.4 | HEAD 7d7a4d9 | 1113 pass, 0 fail | clean |

- The one failure is `test/door.state.test.ts:122`, "door.lock: a live holder stops a second door". It expects
  "another door" and gets "Received function did not throw".
  - The test writes a lock with a live PID and no boot id or process start time.
  - Where `/proc` exists, the working tree's `holderAlive()` (`src/door/lock.ts:67-72`) treats such a lock as stale.
  - The laptop has no `/proc`, so it passes there. HEAD passes everywhere.
- HEAD and the working tree have the same 1113 tests. W1's uncommitted edits add no test.
- The `pages` workflow (run 46267875387) built its artifact, then failed at deploy: `Failed to create deployment
  (status: 404) … Ensure GitHub Pages has been enabled`. The repo is private and Pages is not enabled.

## 2. Sprites and locks

- `sprite list` at 13:25, and after each run below: `bg-door`, `hg-dev`.
- At 13:25 there was no `/tmp/bg-slots/A` and no `/tmp/bg-ollama.lock`, on the laptop or on hg-dev.
- Slot A was held 13:35:26–13:41:53 UTC, with its owner file.
- Two glasses were created by the laptop door through `sprite api`, so no door-token birth was used:
  `bgx-glass-d-800815` and `bgx-glass-d-800819`. The door deleted each. The laptop then read
  `{"error":"sprite not found"}`, at 13:38:54 and 13:41:48.

## 3. Setup B live: two runs of the beat checker

Both runs used the same setup:
- The door: `BG_MODE=dev BG_DOOR_HOME=~/.bg/door bun run src/door/main.ts serve`. Its `/health` read transport cli,
  pager webphones, box fake, jev fixtures, shelf off, desk hg-dev.
- The glass: `dist/glass.js` from `./break-glass bundle glass` at 7d7a4d9 (137,859 B). `src/glass` is the same in
  both trees.
- The desk: the `bg-desk` service on hg-dev as W5 deployed it at 10:47 (8354a46). It is not W3's acb988f.
- The checker: `bun run scripts/beats.ts --door http://localhost:<port> --setup B`, in demo mode.

| Beat (required) | Run 1: HEAD 7d7a4d9, incident 800815 | Run 2: working tree, incident 800819 |
|---|---|---|
| pages before the birth | pass | pass |
| ER sheet ≤ 15 s | **fail: 16.6 s** | pass: 8.5 s |
| one ack | pass | pass |
| re-ring | pass, 60.8 s after the first page | pass, 60.9 s |
| ASK answered | pass (notify_relative) | pass (notify_relative) |
| plan edit ≤ 7 s | **fail: 43.5 s**. POST `/edit` got no response in 30 s, and the fake_edit reached the glass 41.1 s after the POST | pass: 4.4 s. The fake_edit reached the glass 2.3 s after the POST |
| logistics from memory | pass. The desk took 3,685 ms; the checker saw it 12.9 s after the request | pass. The desk took 18,811 ms; the checker saw it 33.3 s after the request |
| postmortem before the delete | pass, 11.3 s after Resolve | pass, 6.8 s after Resolve |
| lessons kept | pass: 6 kept, 4 superseded, 36.3 s after Resolve | pass: 5 kept, 5 superseded, 21.2 s after Resolve |
| glass deleted (404) | pass, 19.4 s after Resolve; it lived 149 s | pass, 13.3 s after Resolve; it lived 93 s |
| box_writes_outside_window = 0 | pass, 0 of 22 | pass, 0 of 23 |
| every event and response valid | pass: 163 events, 12 responses | pass: 155 events, 13 responses |
| **Result** | **FAIL: 10/12** | **PASS: 12/12** |

- Not required, and skipped in both runs:
  - the access window: Box is not connected, so the desk and the glass read 404 "no box connection configured", and
    the door reads status 0 "laptop: not a Sprite";
  - the local-model answer: the shelf is off.
- The optional proof buttons passed in both runs: REFUSED rc=2 twice, `env_keys` 0, and "no connectors listed".
- First desk decision after the PIN: 61.9 s in run 1 and 41.2 s in run 2. §6 estimates 15–18 s for Setup B.
- Pages in run 2, in order:
  1. incident_open ×3;
  2. er_sheet_ready;
  3. ask_yes_no ×4 and logistics_ready to child_b;
  4. money_ask;
  5. notify_relative to aunt;
  6. on_call_changed to child_a;
  7. ask_yes_no ×3 re-sent to child_a;
  8. the re-ring of spouse;
  9. resolved ×3.

  Run 1 had the same pages, plus one more ASK each to child_b and child_a, and one more incident_open re-ring each to
  child_a and spouse.

## 4. Where the time went

**The door's cli transport stalled.** These are `call` rows from 13:35 to 13:42 that took over 3 s, failed, or needed a
second attempt:
- 4 fs_renames to a glass timed out at 15 s: 3 in run 1 and 1 in run 2. One fs_write to a glass timed out on both
  attempts.
- fs_renames on hg-dev took up to 14.7 s.
- 24 calls needed a second attempt: 17 reads (fs_read, fs_list, list), 6 fs_writes and 1 exec.

The door logged each lost event, with "is not there (not sent again)" after a rename timeout. The glass never got
these timeline events:
- Run 1: page_sent, egress_locked and ask_answered (rename timeouts), and logistics_found (the fs_write timeout).
- Run 2: page_sent.
- Run 2 lost one more after the resolve: `resolve_requested` (`fs_rename → HTTP 500: open /dev/shm/bg/in: no such
  file or directory`). The door's glass_in order for 800819 ends `event #21, resolve #22`, so in/resolve went out
  while an event was still waiting. That is the order W1's V2R-01 describes. In run 1 (HEAD) the resolve was written
  after every event.

**The birth rows, in ms.**

| Run | create | egress_set | egress_readback | push | service | service PUT → first status | PIN → ER sheet |
|---|---|---|---|---|---|---|---|
| 1 (HEAD) | 972 | 798 | 726 | 3,952 | 727 | 8,550 | 16,556 |
| 2 (working tree) | 779 | 772 | 744 | 1,711 | 857 | 2,921 | 8,528 |

**The desk path.** The door wrote the roster to the desk 19.6 s (run 1) and 14.7 s (run 2) after the PIN. It read the
desk's decisions 42.3 s and 26.5 s after that write.

The desk's own ledger on hg-dev had 14 Pinecone searches in the two runs:
- 6 took over 4 s: 9.2, 11.7, 12.3, 12.5, 16.6 and 17.5 s.
- Between 10:00 and 13:35 the same desk made 38 searches: p50 0.78 s, p90 1.1 s, and 2 over 4 s.
- W3's acb988f, which hg-dev does not run yet, cuts each city search at 4 s with no retry (`CITY_TIMEOUT_MS`,
  `src/desk/city.ts:86`).

**Spend in the two runs:**
- Anthropic $0.
- Apify $0: the checker asks with `live: false`.
- The desk's Pinecone calls: 14 searches, 4 rerank calls, 2 fetches and 2 upserts.
- No Ollama use.

## 5. The fake door (synthetic)

`bun run src/ui/fake-door.ts`, at 7d7a4d9, on the laptop. Every result is `synthetic: true`.

| Fake door | Checker | Result |
|---|---|---|
| `--setup B --auto off`, speed 1 | `--setup B` | PASS: 12/12, 13.7 s |
| `--setup A --auto off`, speed 10 | `--setup A --runs 2` | run 1 PASS: 13/13. Run 2 waited out "429 queue_full: retrying in 30 s", then PASS: 14/14 with 2 superseded |
