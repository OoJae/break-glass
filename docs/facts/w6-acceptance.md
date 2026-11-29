# W6 acceptance on hg-dev (2026-11-29)

Measured by running W6's acceptance commands on hg-dev (Linux, Bun 1.4.4) in `~/dev-w6`.
- Pass 1 (08:04, 08:11 UTC): the §0 tar-sync of the working tree, excluding `docs/strategy`, which no test reads.
- Pass 2 (between 10:13:43 and 10:15:20 UTC, the times of the two commits around it): `git archive HEAD`, so only committed files reach hg-dev. Other workstreams had uncommitted
  edits in the working tree at the time; this way they could not fail W6's run, and none of them was tested as W6's.
  The tree on hg-dev had no `.git`.
- Fix round (11:00:25–11:02:35 UTC): `git archive HEAD` again, at `7e7dbb2` (every W6 fix commit up to `ff522dd`, plus
  one later W5 commit) and then at `3548fba`.

| When, at commit | Command | Result |
|---|---|---|
| 08:04, `2eb0110` | `bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json` | exit 0. 158 pass, 0 fail, 1962 `expect()` calls, 570–655 ms over three runs |
| 08:11, `6d19912` | the same | exit 0. 168 pass, 0 fail, 2251 `expect()` calls, 581 ms |
| 08:11, `6d19912` | `bun run src/demo/seed.ts check` | exit 0. `demo/binder.seed.json` 27,161 bytes (sha256 `a24714efbc8c04bb…`); `demo/fixtures/removed-line.seed.json` 4,759 bytes (sha256 `e3eb2b43607dc323…`) |
| 08:11, `6d19912` | `bun run src/demo/decks.ts check` | exit 0. deck-01 44,185 bytes, deck-02 25,121, deck-03 25,297, labels-synthetic 12,363 |
| ~10:14, `b883ad8` | `bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json` | exit 0. 211 pass, 0 fail, 2515 `expect()` calls, 9 files, 2.01 s |
| ~10:15, `b883ad8` | `bun run src/demo/seed.ts check` | exit 0. Both seeds byte-identical, the same sizes and hashes as at 08:11 |
| ~10:15, `b883ad8` | `bun run src/demo/decks.ts check` | exit 0. deck-01 44,235 bytes (sha256 `ea993658be0063b5…`), deck-02 25,171 (`61810f944cf42b69…`), deck-03 25,347 (`13f49d75afe7e856…`), labels-synthetic 12,363 (`a1a39e22a5f4f8ff…`). Each deck grew by its two new header lines, `namespace` and `p_source` |
| ~10:15, `b883ad8` | `bun run src/demo/seed.ts check-real demo/real-family-template` | exit 1, as intended: "5 problem(s)", one per file the glass reads, each the template's SYNTHETIC line. No parse issue |
| 10:18:28–10:18:53, `377ea55` (final; one doc change since `b883ad8`) | the test and tsc command, then `seed.ts check` and `decks.ts check` | exit 0 each. 211 pass, 0 fail, 2515 `expect()` calls, 1.93 s; both seeds and all decks byte-identical |
| 11:00:53–11:01:01, `7e7dbb2` (fix round) | `bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json` | exit 0. 229 pass, 0 fail, 2754 `expect()` calls, 10 files, 2.63 s |
| 11:01:08, `7e7dbb2` | `bun run src/demo/seed.ts check` | exit 0. Both seeds byte-identical, the same sizes and hashes as at 08:11 |
| 11:01:08, `7e7dbb2` | `bun run src/demo/decks.ts check` | exit 0. deck-01 unchanged (44,235 bytes, `ea993658be0063b5…`); deck-02 25,182 (`e7b86a0bbfece0e5…`), deck-03 25,448 (`515b6a952ca35652…`), labels-synthetic 12,359 (`81d6a42dd064843f…`), rebuilt so every calibration item leaves its step's need open |
| 11:01:08, `7e7dbb2` | `bun run src/demo/seed.ts check-family demo/family.demo.json --box gateway`, then `--box fake` | exit 1 ("3 problem(s)": Ben, Ada and Mom carry the fake Box's u-* ids), then exit 0 |
| 11:02:30–11:02:35, `3548fba` (final; a doc and refactor commit since `7e7dbb2`) | the test and tsc command, then `seed.ts check` and `decks.ts check` | exit 0 each. 229 pass, 0 fail, 2754 `expect()` calls, 1.90 s; both seeds and all decks byte-identical. `~/dev-w6` deleted afterwards |

Calibration decks before and after the fix round (laptop, Bun 1.4.5): items whose step code decides `not_needed` under
the §3.3 rule written out in `test/demo.decks.test.ts`. Before: deck-02 pet_care 7 of 20 and overnight_bag 10 of 20,
deck-03 hotel_for_relative 15 of 20 and school_pickup 14 of 20 (46 in all); deck-01 0 of 70. After: 0 of 150. A
scratch probe (not a test: tests may not import `src/desk`) ran W3's own `notNeeded` from `src/desk/facts.ts` on the
rebuilt decks: "0 of 150 deck items not_needed".

What this shows:
- The seeds and decks rebuild byte for byte on Linux from a tree with no `.git`, the same as on the laptop (Bun 1.4.5, macOS).
- Nothing in W6's tests touches the network. The pager's Pushover tests use a fake transport, or a fake connector
  gateway on 127.0.0.1 reached through core `call()`. The fake Box runs in memory or in a temp directory. No Pushover,
  Box or Sprite was created or called.
- Afterwards `~/dev-w6` was deleted from hg-dev, because its `demo/` holds the canary text (see W7's M10 cleanup).

## Integration fix round 1 (14:40–14:58 UTC): W6-P2R-01 and W6-P2R-02

Both fixes are offline. Pushover and Box are not connected (the orchestrator's live-connectors file at 13:56 UTC), so
no Pushover, Box or Sprite was called; the pager tests use a fake transport, or a fake connector gateway on 127.0.0.1
reached through core `call()`.

| When, at commit | Where | Command | Result |
|---|---|---|---|
| 14:57:00–14:57:06, `57fdd57` | hg-dev (Linux 6.12, Bun 1.4.4), `git archive HEAD` into a new `~/dev-w6-i1-1` | `bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json`, then `bun run src/demo/seed.ts check` | exit 0 each. 234 pass, 0 fail, 2785 `expect()` calls, 1.51 s; both seeds byte-identical, the same sizes and hashes as at 08:11 |
| 14:57:40–14:57:42, working tree at `83420e4` (W6 files as at `57fdd57`) | laptop (macOS, Bun 1.4.5) | the same, with `AGENT_HOME=$(mktemp -d)` | exit 0 each. 234 pass, 0 fail, 2785 `expect()` calls, 1.31 s |

The verifier's offline probe for W6-P2R-01, re-run after `7e505a9` (a fake transport, so the answers are the ones the
probe chose):
- a typo'd key (400 `{"user":"invalid","errors":["user key is invalid"]}`): still muted; Ben's real page reaches the UI only (right);
- a valid key whose account has no active device (400 `{"errors":["user has no active devices"]}`): `valid: null`, reported as
  not checked; Ben's real emergency page goes to Pushover (1 `messages.json` call, backend `pushover`);
- a 400 about the app token: both keys `valid: null`; Ben's real page goes to Pushover.
A second `validateUsers` still does not re-send a refused request (a 4xx is never re-sent unchanged, BUILD_SPEC §3.5); it
gives the first answer again.

`~/dev-w6-i1-1` is still on hg-dev (remote scripts may not `rm -rf`), and its `demo/` holds the canary text: it is for
W7's M10 cleanup.
