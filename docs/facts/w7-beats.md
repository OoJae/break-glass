# W7: beat checker runs (2026-11-29)

MEASURED. What `scripts/beats.ts` saw against a live door, and against W4's fake door. All times UTC.

## Live Setup B, first run (10:29:35–10:32:00)

- Tree: commit a6e907f, run from a `git archive` export (so no one's uncommitted work was in it), with
  `dist/glass.js` built there by `./break-glass bundle glass` (127,563 B).
- Door: `BG_MODE=dev BG_DOOR_HOME=~/.bg/door PORT=8190 bun run src/door/main.ts serve` on the laptop. `/health`:
  version 2.1.0, transport cli, pager webphones, box fake, jev fixtures, shelf off, desk hg-dev.
- Desk: the `bg-desk` service already running on hg-dev (not redeployed for this run).
- Slot: `/tmp/bg-slots/A` taken 10:29:15Z, released 10:32:48Z. `sprite list` showed only bg-door and hg-dev before
  and after. `GET /v1/sprites/bgx-glass-d-800629` → `{"error":"sprite not found"}` after the run.
- Command: `bun run scripts/beats.ts --door http://localhost:8190 --setup B --timeout-s 540`. Exit 1:
  `FAIL: 10/12 required beats passed`. The timings JSON says `synthetic: false`.

| Beat | Result | What the checker saw |
|---|---|---|
| pages first | pass | 3 on-call pages, the last 2.6 s before the glass was born; first page 8 ms after the POST |
| ER sheet ≤ 15 s | pass | 14.9 s after the PIN (the door's `t_er_sheet_ms` 14,916) |
| ack | pass | child_b acked p-800629-001 |
| re-ring | pass | spouse's p-800629-003 delivered again, still unacked, 60.5 s after the first page. The checker counts a second delivery of the same page id, whatever its sent_at, and the timings JSON keeps no sent_at, so the re-ring's shape was not observed. W6's pager has stamped a new sent_at on every re-ring since b439056 |
| ASK answered | pass | child_b answered yes on notify_relative; first desk decision 20.9 s after the PIN |
| plan edit ≤ poll + 2 s | **fail** | on_call_changed → child_a **33.4 s** after the scripted edit; budget 7 s |
| logistics from memory | pass | the desk's answer came from memory, with `latency_ms` **18,336**; seen 29.4 s after the request |
| postmortem | pass | 8.4 s after Resolve, 8.9 s before the delete; files postmortem and review |
| lessons kept | **fail** | no `lessons` event and no `IncidentView.lessons` |
| glass deleted | pass | 17.3 s after Resolve; the glass lived 99 s (access window 100 s) |
| box_writes_outside_window = 0 | pass | 0 of 26 agent writes (fake Box) |
| contract | pass | 171 events and 9 responses, all valid; no stream gaps |
| access before / during / after | not required | Box is not connected: desk 404 and glass 404 "no box connection configured…"; the laptop door's row is status 0 |

The door's ledger (`~/.bg/door/agent/ledger.db`, read with `./break-glass report` into a scratch directory, and
its `airlock` rows read directly) explains both failures:

- **Plan edit.** The checker's POST `/edit` came at about 10:29:58.0. The door wrote `glass_in.fake_edit` at
  10:30:22.631, **24.6 s later**: the write queued behind the timeline events going to the same glass, each one a
  `sprite api` fs write. The glass's new roster was read at 10:30:31.369 (**8.7 s** after the fake_edit write), and
  `on_call_changed` went to child_a 3 ms after that.
- **Lessons.** `door>desk ops_lessons` passed at 10:31:10.552. No `desk>door lessons_stored` row exists at all, so
  the desk on hg-dev did not answer it before the run ended (the door was stopped at about 10:32:40).
- **Six airlock rejects** at 10:29:43.76, `logistics_answer` ×4 and `decisions` ×2: desk outputs for incidents
  800625 and 800627, which are not this door's (`$.incident_id: … is not a live incident of this door`). They are
  older desk files that the fresh door read from the desk's outbox: 800625 and 800627 are W1's own Setup B runs
  against the same desk at 10:25 and 10:27 (`docs/facts/w1-setup-b.md`). They match the six banners in the run.
- Other hops: `logistics_query` at 10:30:34.059 → `logistics_answer` at 10:31:00.809 (26.7 s). `resolve` at
  10:31:05.526 → `postmortem_ready` at 10:31:09.214 (3.7 s) → the `resolved` pages at 10:31:18.133.

## Live Setup B, second run (10:37:33–10:39:26)

Same setup, from an export of commit e78418e (glass bundle 134,515 B), with the checker's new optional proofs beat.
Slot taken 10:37:29Z, released 10:39:36Z; `GET /v1/sprites/bgx-glass-d-800637` → `{"error":"sprite not found"}`.
Exit 1: `FAIL: 9/12 required beats passed`.

| Beat | Result | What the checker saw |
|---|---|---|
| pages first | pass | the last of 3 pages 4.5 s before the birth |
| ER sheet ≤ 15 s | **fail** | **21.6 s** after the PIN (`t_er_sheet_ms` 21,597); 14.9 s in the first run |
| re-ring | pass | spouse's page delivered again 60.0 s after the first page |
| plan edit ≤ poll + 2 s | **fail** | on_call_changed → child_a **18.0 s** after the scripted edit |
| logistics from memory | pass | desk `latency_ms` **647** (18,336 in the first run); seen 11.7 s after the request |
| proofs (optional) | pass | `dns_example` and `dns_registry`: "status: REFUSED, rc=2"; `env_keys`: "0"; `gateway_list`: "no connectors listed" |
| postmortem | pass | 6.4 s after Resolve, 4.2 s before the delete |
| lessons kept | **fail** | no `lessons` event again |
| glass deleted | pass | 10.6 s after Resolve; the glass lived 66 s |
| outside window, contract | pass | 0 of 24 writes; 157 events and 13 responses valid |

Banners: three "airlock rejected decisions / logistics_answer" at 10:37:41.659, the same kind of stale desk outputs
as in the first run.

The hg-dev desk's own directories, listed read-only after the runs: `/home/sprite/bg-desk/in` holds three
`ops_lessons` files (from three door epochs), and `/home/sprite/bg-desk/out` holds no `lessons_stored` file at all
(its newest files are `desk_status` and `logistics_answer`, seq 13–16 of one epoch). The desk takes in `ops_lessons`
but has never answered one.

## Live Setup B, third run, after the desk was redeployed (10:55:16–10:57:26)

The hg-dev desk's `app/desk.js` was replaced at 10:47 (`desk.js.prev` is the 08:00 one), between the second and this
run. Export of commit a19d686. Slot taken 10:54:15Z, released 10:57:48Z;
`GET /v1/sprites/bgx-glass-d-800655` → `{"error":"sprite not found"}`. Exit 1: `FAIL: 11/12 required beats passed`.

| Beat | Result | What the checker saw |
|---|---|---|
| ER sheet ≤ 15 s | pass | 8.8 s after the PIN |
| re-ring | pass | child_a's page delivered again 60.7 s after the first page |
| ASK answered | pass | first desk decision 65.4 s after the PIN (see the banners) |
| plan edit ≤ poll + 2 s | **fail** | on_call_changed → child_a **13.0 s** after the scripted edit |
| logistics from memory | pass | desk `latency_ms` 14,791; seen 39.0 s after the request |
| proofs (optional) | pass | the same four results as the second run |
| postmortem | pass | 4.4 s after Resolve, 5.4 s before the delete |
| lessons kept | **pass** | 4 kept, 0 superseded, 0 rejected in `demo`, 12.3 s after Resolve; audit: 30 canaries, max similarity 0.1996, 0 exact hits |
| glass deleted, outside window, contract | pass | 9.8 s after Resolve; 0 of 20 writes; 153 events and 13 responses valid |

Banners: "desk courier off: the desk is leased by unreachable: GET /v1/sprites/hg-dev/fs/read: no answer within
5000 ms" at 10:55:54.583, then "desk courier on" at 10:56:19.878. One lease read that took longer than 5 s turned the
desk courier off for 25 s, which is why the first decision came 65 s after the PIN.

The first start of this door did not answer `/health` within 4 s, and was stopped before it did. It left
`~/.bg/door/state/door.lock` with its PID, and the next start (up about 8 s later) ran normally.

## Live Setup B, fourth run: lessons superseded (11:00:46–11:02:08)

Same export (a19d686), five minutes after the third run (one demo per client per 5 minutes). Slot taken 11:00:31Z,
released 11:02:29Z; `GET /v1/sprites/bgx-glass-d-800660` → `{"error":"sprite not found"}`. Exit 1:
`FAIL: 11/12 required beats passed`.

- **Lessons: 6 kept, 2 superseded, 0 rejected in `demo`**, 10.8 s after Resolve, with the same audit (30 canaries,
  max similarity 0.1996, 0 exact hits). The desk superseded two of the third run's lessons.
- ER sheet 13.3 s after the PIN. Re-ring 60.5 s after the first page. Logistics: desk `latency_ms` 1,970, seen 17.4 s
  after the request. Postmortem 5.0 s after Resolve, 3.4 s before the delete. 0 of 22 writes outside the window.
  140 events and 12 responses valid.
- **Plan edit: failed differently.** `POST /api/incidents/800660/edit` got no response within the checker's 30 s
  request timeout, and the ledger has **no** `door>glass fake_edit` row for this incident at all: 19 timeline events
  went to the glass, then `resolve` at 11:02:00.321. The edit never reached the glass in the 52 s between the request
  (about 11:01:08) and Resolve.

## Live Setup B, a birth retry (the integration step's run, 14:09:05–14:11:38, incident 800849)

The integration step ran the checker at 1c87e92 against the laptop door. The door's birth rows
(`~/.bg/door/agent/ledger.db`, read after the run):

| UTC | Row |
|---|---|
| 14:09:07.394 | create `bgx-glass-d-800849`, ok in 931 ms |
| 14:09:13.579 | egress_set, **policy_failed** in 6,184 ms |
| 14:09:15.698 | delete and confirm_404 of `bgx-glass-d-800849`, ok |
| 14:09:16.729 | create `bgx-glass-d-800849-2`, ok in 1,030 ms; then egress_set, egress_readback, push and service, all ok |
| 14:09:30.480 | first_status (the ER sheet) of `-2`, 8,981 ms after its service PUT: 25.4 s after the PIN |
| 14:11:26.275 | delete and confirm_404 of `bgx-glass-d-800849-2`, ok |

The checker took the first glass row it saw, the destroyed attempt, for the incident's glass. It printed "postmortem
written 126.6 s after the glass was deleted" (a false fail), "glass deleted -121.9 s after Resolve ·
bgx-glass-d-800849 lived 8 s" (a pass for the wrong glass), the during probe "out of order: probed 14.8 s after the
delete", and an access window of 8 s. 1ea031e takes the glass the incident summary names last (the door named `-2`),
else the attempt born last; the window runs from the first birth to that glass's 404, and a born attempt that never
reads gone fails the glass-gone beat. `test/beats.checker.test.ts` replays this run's shape. It has not run live since:
a birth retry cannot be forced.

## Where the PIN → ER sheet time went (the door's birth rows)

`ms` per step and `t_ms` since the PIN, from the `birth` rows of `~/.bg/door/agent/ledger.db`:

| Step | Run 1 (800629) ms | t_ms | Run 2 (800637) ms | t_ms |
|---|---|---|---|---|
| create | 779 | 2,597 | 3,838 | 4,542 |
| egress_set | 721 | 3,320 | 1,450 | 5,993 |
| egress_readback | 3,760 | 7,080 | 1,529 | 7,522 |
| push | 2,186 | 9,267 | 3,169 | 10,692 |
| service | 684 | 9,951 | 1,039 | 11,731 |
| first_status (= er_sheet) | 4,965 | 14,916 | 9,865 | 21,596 |
| delete, confirm_404 | 3,240 | 102,458 | 1,443 | 70,902 |

In both runs the largest single gap is from the service PUT to the door reading the glass's first status (5.0 s and
9.9 s): the glass boots, checks DNS, mounts the fake Box and renders, then the courier finds the file over `sprite
api`. BUILD_SPEC §6 estimates ≈ 6 s for the whole of Setup B's PIN → ER sheet.

## The plan edit's path

The door keeps one `glass_in` outbox per incident (`src/door/courier.ts`, `createOutbox`), and the airlock writer
finishes one file (write `.tmp`, then rename) before it starts the next. Every timeline event goes to the glass
through the same outbox (`src/door/runtime.ts`), so the scripted edit (`src/door/api.ts`, `writeGlass(…,
"fake_edit", …)`) waits behind the events already queued. Over the cli transport each file is two `sprite api`
calls.

## The captions draft from these runs

`./break-glass report --ledger ~/.bg/door/agent/ledger.db --out scratch/metrics-dev-live` after the two runs: 18
records, 0 synthetic, `m1.births` 2, `m1.pin_to_er_sheet_s` p50 14.92 (nearest rank of 14.9 and 21.6),
`m1.confirmed_404` 2, `m9.glass_out_bytes` 6,950 in 18 files, `m9.provider_bytes_out` 0, `m2.box_writes_outside_window`
0. `docs/submission/captions.md` is generated from it with `--draft yes`; its four placeholders without a record use
three keys: `m7.live_run_s`, `m8.search_from_memory_s` and `m10.canary_hits` (value and n). The first two are the
desk's own records (`src/desk/metrics.ts`), which `./break-glass report --from-desk` pulls from the desk's
`reports/metrics.json`; this report was run without it. The desk writes that file only when its `metrics` command runs
(`bun run src/desk/main.ts metrics`). At 12:16:57 UTC the hg-dev desk's `/home/sprite/bg-desk/reports/` held only
`audit.json` (10:50), and at 15:07:58 UTC still only `audit.json` (12:34), so `--from-desk` would add nothing yet.
`m10.canary_hits` needs the probe report.

The draft was generated again at 12:17:23 UTC from the same report, for the fix round's caption text (the fake Box
label on `resolve` and `model_answer`, "Only a computer named bgx-glass-… can open the binder", "Family drills: N").

**Regenerated at 15:50 UTC, with the desk's records.** W3 wrote the hg-dev desk's `reports/metrics.json` at 15:22.
`./break-glass report --ledger ~/.bg/door/agent/ledger.db --from-desk --out scratch/metrics-dev-live-2` (at 5f1fab4)
read it through the fleet and wrote 33 records, 2 synthetic (the M6 Jev fixtures, which no caption uses). The ledger
now holds every live Setup B run of this door home today: `m1.births` 11, 81.8% reached the ER sheet,
`m1.pin_to_er_sheet_s` p50 13.31 s and p95 25.42 s (n 9), `m1.confirmed_404` 11, `m9.glass_out_bytes` 30,552 in 79 files,
`m9.provider_bytes_out` 0, `m2.box_writes_outside_window` 0 (n 9). From the desk: `m7.live_run_s` p50 6.06 s (n 4) and
`m8.search_from_memory_s` p50 2.81 s, p95 32.26 s (n 29). So the logistics caption now reads "2.8 s from memory, 6.1 s
live", not the spike's 0.49 s and 10.1 s. In the integration runs, 6 of 14 Pinecone searches from hg-dev took 9.2–17.5 s
(`docs/facts/integ-setup-b.md` §4). The only gap left is `m10.canary_hits` (value and n), which needs the probe report.

## Live Setup B at HEAD, after the fix round (15:25–15:48 UTC)

Two runs of `bun run scripts/beats.ts --door http://localhost:8271 --setup B`, each from a `git archive` export with
its own `./break-glass bundle glass`, against `BG_MODE=dev BG_DOOR_HOME=~/.bg/door PORT=8271 bun run src/door/main.ts
serve` on the laptop. `/health`: transport cli, pager webphones, box fake, jev fixtures, shelf off, desk hg-dev. Slot A
held 15:25:23–15:33:14Z and 15:46:36–15:48:46Z; `sprite list` showed only bg-door and hg-dev before and after each, and
GET of each glass read `{"error":"sprite not found"}` afterwards.

**Run 1, 5daeef7, incident 800925, 15:25:56–15:32:16: a network stall, exit 1, FAIL 4/12.** The door's ledger: create
took 8,053 ms, egress_readback 6,081 ms and push 5,470 ms (writes needed a second attempt), and the service PUT was ok
at 15:26:20.517. From 15:26:30 to 15:27:17 every `fs_list` on the glass and on hg-dev timed out (10 s, two attempts
each). At 15:26:56.433 the door failed the incident: "the glass sent no status within 60 s of the PIN". Its delete timed
out at 15:27:23 (`delete_failed`); a second delete at 15:27:28 read 404 and the reaper logged "reaped
bgx-glass-d-800925 (resolved, 78 s old)". Edit, logistics, the proofs and resolve then got 409 busy. Passed: pages first
(the last page 9.0 s before the birth), ack, glass deleted, contract. The stream never carried a gone row for the glass:
the checker found it only in `GET /api/computers` at the end and printed "230.1 s after Resolve" (the reload's time) and
"lived ? s". b50ba22 now fails glass_gone on such a row, since the page follows the stream and never struck the glass
through. At 15:34 a `sprite api` fs/list to hg-dev took 0.8–2.6 s again, so the run was retried once.

**Run 2 (the retry), 4c2d1f9, incident 800946, 15:46:54–15:48:14: exit 0, PASS 12/12.** The desk was W3's build of
15:37 (9d7b9e7). Birth rows: create 850, egress_set 693, egress_readback 639, push 1,153, service 626 ms; first status
3,020 ms after the service PUT.

| Beat | What the checker saw |
|---|---|
| pages first | 3 pages, the last 1.6 s before the birth |
| ER sheet | 7.8 s after the PIN (door) |
| re-ring | spouse's page delivered again, 60.1 s after the first page |
| ASK answered | notify_relative; first desk decision 15.1 s after the PIN |
| plan edit | child_a paged 4.2 s after the edit; the fake_edit reached the glass 2.6 s after the POST, and the page followed the crossing by 1.6 s on the door's clock |
| logistics | "CVS Pharmacy" from memory, desk `latency_ms` 1,244; seen 7.3 s after the request |
| postmortem | 12.9 s after Resolve, 3.6 s before the delete; files postmortem and review |
| lessons | 6 kept, 6 superseded, 0 rejected in `demo`, 19.1 s after Resolve |
| glass deleted | 16.5 s after Resolve; lived 74 s (access window 75 s) |
| outside window, contract | 0 of 25 writes; 163 events and 13 responses valid, no stream gaps |

The door logged one lost event: `resolve_requested`'s `fs_rename` to the glass got no HTTP status (`sprite api`
exited 35), "not sent again". The postmortem still came.

## Against W4's fake door (synthetic)

`src/ui/fake-door.ts` at commit 23bd497, run from the same export (W4's working copy had a syntax error at the time).
Every run is `synthetic: true`, since the fake door's `/health` version is "fake-door".

| Where | Run | Result |
|---|---|---|
| laptop, :8197 | `--setup B`, `--auto off`, speed 1 | `PASS: 12/12`, exit 0, 13.6 s |
| laptop, :8198 | `--setup A --runs 2`, `--auto off`, speed 10 | run 1 `PASS: 13/13`; run 2 waited out "429 queue_full: retrying in 30 s", then `PASS: 14/14` with 2 superseded; exit 0 |
| hg-dev (Bun 1.4.4), :8397 | `--setup B`, `--auto off`, speed 1 | `PASS: 12/12`, exit 0 |
| laptop, :8291 | `--setup B`, `--auto off`, speed 1, after the fix round (cc5c9be) | `PASS: 12/12`, exit 0 |
