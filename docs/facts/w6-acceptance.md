# W6 acceptance on hg-dev (2026-11-29, 08:04 and 08:11 UTC)

Measured by running W6's acceptance commands on hg-dev (Linux, Bun 1.4.4), after the §0 tar-sync into `~/dev-w6`
(the sync excluded `docs/strategy`, which no test reads).

| When, at commit | Command | Result |
|---|---|---|
| 08:04, `2eb0110` | `bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json` | exit 0. 158 pass, 0 fail, 1962 `expect()` calls, 570–655 ms over three runs |
| 08:11, `6d19912` | the same | exit 0. 168 pass, 0 fail, 2251 `expect()` calls, 581 ms |
| 08:11, `6d19912` | `bun run src/demo/seed.ts check` | exit 0. `demo/binder.seed.json` 27,161 bytes (sha256 `a24714efbc8c04bb…`); `demo/fixtures/removed-line.seed.json` 4,759 bytes (sha256 `e3eb2b43607dc323…`) |
| 08:11, `6d19912` | `bun run src/demo/decks.ts check` | exit 0. deck-01 44,185 bytes, deck-02 25,121, deck-03 25,297, labels-synthetic 12,363 |

What this shows:
- The seeds and decks rebuild byte for byte on Linux from a tree with no `.git`, the same as on the laptop (Bun 1.4.5, macOS).
- Nothing in W6's tests touches the network: the pager's Pushover tests use a fake transport, and the fake Box runs in
  memory or in a temp directory. No Pushover, Box or Sprite was created or called.
