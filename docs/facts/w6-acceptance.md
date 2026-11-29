# W6 acceptance on hg-dev (2026-11-29, 08:04 UTC)

Measured by running W6's acceptance commands on hg-dev (Linux, Bun 1.4.4), after the §0 tar-sync into `~/dev-w6`
(the sync excluded `docs/strategy`, which no test reads). Commits: `341de61` (M0), `2eb0110` (pager).

| Command | Result |
|---|---|
| `bun install && bun test test/demo test/pager test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w6.json` | exit 0. 158 tests pass, 0 fail, 1962 `expect()` calls, 570–655 ms over three runs |
| `bun run src/demo/seed.ts check` | exit 0. `demo/binder.seed.json` 27,161 bytes (sha256 `a24714efbc8c04bb…`); `demo/fixtures/removed-line.seed.json` 4,759 bytes (sha256 `e3eb2b43607dc323…`) |

What this shows:
- The seeds rebuild byte for byte on Linux from a tree with no `.git`, the same as on the laptop (Bun 1.4.5, macOS).
- Nothing in W6's tests touches the network: the pager's Pushover tests use a fake transport, and the fake Box runs in memory
  or in a temp directory. No Pushover, Box or Sprite was created or called.
