# W1: integration fix round 1 (2026-11-29, 14:27–15:20 UTC)

The dead fix round's 13 uncommitted files are reviewed, finished and committed (8c562ad, 9c1494d, 0749efd, dbdaf23,
6a07b26, 58a7dab), each fix with a regression test that fails before it.

## 1. Tests

| Where | Tree | `bun test test/door test/fleet test/contracts test/airlock-io` | `bunx tsc --noEmit -p tsconfig/w1.json` |
|---|---|---|---|
| laptop, Bun 1.4.5 | working tree at 6a07b26 | 288 pass, 1 skip (the Linux-only door.lock test), 0 fail | clean |
| hg-dev `~/dev-w1-i1-3`, Bun 1.4.4 | `git archive` of 6a07b26 | 289 pass, 0 fail | clean |

- V2R-02 on Linux: `test/door.state.test.ts` "a live holder stops a second door" passes again on hg-dev, and the new
  Linux test (a reused PID, another boot, the holder's own identity, no identity) passes there (`~/dev-w1-i1-2`).

## 2. Live: the door selftest with W2's glass (Setup B, cli transport)

`BG_MODE=dev bun run src/door/main.ts selftest` (W2's glass from `dist/glass.js`, fake Box, a local desk), at HEAD
6a07b26, 15:12:12–15:12:55 UTC, exit 0. Slot A held 15:12:05–15:13:11 UTC with its owner file; `sprite list` before and
after: bg-door, hg-dev. The glass was created through the laptop's `sprite api`, so no door-token birth was used.

```
incident 800912: glass bgx-glass-d-800912, PIN → ER sheet 9523 ms
incident 800912: resolved; GET /v1/sprites/bgx-glass-d-800912 → 404
```

- The laptop's own check afterwards: `sprite api /v1/sprites/bgx-glass-d-800912` → `{"error":"sprite not found"}`.
- door → glass, in order (ledger `airlock` rows): `event#1 … event#8, resolve#9`. The resolve went last (V2R-01), and
  the glass answered `postmortem_ready#6` (pass).
- Birth rows (ms): create 835, egress_set 705, egress_readback 777, push 1984, service 782; first status and er_sheet
  3833 ms after the service PUT; delete and confirm_404 2064.
- The network: 4 calls needed their second attempt (2 fs_writes and 1 fs_read answered 200 on it; 1 fs_list of the
  glass's out/ timed out on both, and the next poll read it).

## 3. What changed, and why

- **Resolve order (V2R-01).** `in/resolve` now goes after every event queued before it; after it the lane writes no
  event (the glass would never read it) and refuses other records. The glass writes its postmortem from what it read
  before the resolve, so before this the postmortem, the review and the Box timeline lost the last events.
- **No glass item waits on a desk write.** `writeDesk()` returns once the record is queued (`deskIdle()` for tests and
  stop). In run 2 of the integration check, a 13.4 s rename into hg-dev held the glass's roster for that long.
- **A resolve whose write answered late** (the glass already answered): the door no longer waits 60 s for a
  postmortem it already has. in/resolve is tried twice, and if neither write lands the door does not wait at all.
- **Birth (V5P2-6).** A failed attempt's destroy is tried up to 3 times; a glass never confirmed gone ends the birth
  (with a banner and the reaper at once) instead of 7 creates that get 402. A create 402 ends the birth.
- **Not fixed: the ER sheet beat in run 2 (25.4 s).** The cause was the laptop's network: the egress policy_set
  stalled on both 3 s attempts, so the door destroyed the glass and made `-2` (§6, D10), and the status read stalled
  5.1 s. Run 1 of the same door took 8.6 s, and this round's live run 9.5 s.
