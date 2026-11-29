# W6 acceptance on hg-dev (2026-11-29)

Measured by running W6's acceptance commands on hg-dev (Linux, Bun 1.4.4) in `~/dev-w6`.
- Pass 1 (08:04, 08:11 UTC): the §0 tar-sync of the working tree, excluding `docs/strategy`, which no test reads.
- Pass 2 (between 10:13:43 and 10:15:20 UTC, the times of the two commits around it): `git archive HEAD`, so only committed files reach hg-dev. Other workstreams had uncommitted
  edits in the working tree at the time; this way they could not fail W6's run, and none of them was tested as W6's.
  The tree on hg-dev had no `.git`.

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

What this shows:
- The seeds and decks rebuild byte for byte on Linux from a tree with no `.git`, the same as on the laptop (Bun 1.4.5, macOS).
- Nothing in W6's tests touches the network. The pager's Pushover tests use a fake transport, or a fake connector
  gateway on 127.0.0.1 reached through core `call()`. The fake Box runs in memory or in a temp directory. No Pushover,
  Box or Sprite was created or called.
- Afterwards `~/dev-w6` was deleted from hg-dev, because its `demo/` holds the canary text (see W7's M10 cleanup).
