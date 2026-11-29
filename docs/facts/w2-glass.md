# W2 glass: measured facts (2026-11-29)

Everything here was run, not assumed. Synthetic data only (the W2 fixtures and W6's Demo Family seed).

## The ER sheet is byte-identical across machines (07:58 UTC)

- `bun run src/glass/main.ts render --seed demo/binder.seed.json --incident test/fixtures/glass/incident.json`
  - laptop (macOS, Bun 1.4.5): sha256 `fbda06823787935a8ec71f68531cce78bea55d9c1fcb0fb54f1f75ab6fae2189`
  - hg-dev (Linux, Bun 1.4.4), two runs, `cmp` equal: the same sha256, 2,319 bytes.
- The sheet includes local dates in America/Chicago (`Intl.DateTimeFormat` with an explicit time zone), so the time zone
  data agrees on both machines for these inputs.
- The same bytes come out of the bundle (`bun build src/glass/main.ts --target=bun`, then `bun run glass.js render …`)
  and out of a glass running on W6's fake Box with the same seed (test `glass.fakebox`).

## Pass 2 (10:00–10:33 UTC)

- **The sheet names editors as the family does.** `medical/dad.md` v3 is by Box user `u-mom`, whose account name in W6's
  demo seed is "Linda Demo". The sheet now says "v3 by Mom", from incident.json's roster (`box_user_id` → display
  name), as the on-call list and the pages do. So the render of `demo/binder.seed.json` changed:
  - sha256 `7c2a367f5e798a4cf8e79b1013b6b620ecaa459f1b5544c0bab41a7487bb02a7`, 2,305 bytes (was `fbda0682…2189`, 2,319);
  - the same on the laptop (Bun 1.4.5), on hg-dev (Bun 1.4.4, two renders, `cmp` equal) and from the bundle.
- **Bundle:** 207,593 B at commit 688d41f (the loop, shelf, model and proposals added about 58 KB). W5's limit is 1 MiB.
- **Tests on hg-dev** (`~/dev-w2`, synced at 10:31 UTC, commit 688d41f): `bun test test/glass test/box test/ollama
  test/contracts test/airlock-io` gave 256 pass, 0 fail, 42.0 s; `bunx tsc --noEmit -p tsconfig/w2.json` was clean.
- **The whole suite on the laptop** (`bun test`, 10:28 UTC, commit 71380db): 994 pass, 0 fail, 62.6 s. In pass 1,
  `glass.serve` failed in the full run because `provider_bytes_out` read the process-wide ledger, which the partner
  tests fill. Each test glass now gets its own ledger (`GlassOptions.ledger`).
- **The registry phase on a real glass:** see `docs/facts/w2-model-on-glass.md`.

## Bundle

- `bun build src/glass/main.ts --target=bun`: 147.7 KB at commit 8aaf12b, 149,415 B with `proof box-delete` (773f692).
  The W5 limit is 1 MiB.
- `import.meta.main` is true inside a Bun bundle run with `bun run glass.js`, so main.ts can both export `startGlass`
  and run its CLI.

## Tests (hg-dev, `~/dev-w2`, 07:59 UTC)

- `bun test test/glass test/box test/ollama test/contracts test/airlock-io`: 195 pass, 0 fail, 9.55 s (Bun 1.4.4).
- `bunx tsc --noEmit -p tsconfig/w2.json`: clean.
- Again at 08:11 UTC on the final pass-1 tree (commit 91201c9): 199 pass, 0 fail, 11.65 s; tsc clean; the render `cmp`
  passed with the same sha256 as above.

## Design choices that follow from measurements

- Statuses are spaced `STATUS_MIN_INTERVAL_MS + 100` ms apart (the courier quarantines a faster one, I-28). So the
  glass writes no status before `er_sheet`: a status at boot would hold the `er_sheet` record back by up to 2 s, and the
  door pages on it. The earlier phases are in `timings_ms`.
- The self-check uses `dns.lookup()` in Bun. Any lookup error means "does not resolve"; no answer within 3 s counts as
  "resolves" (fail closed), because a slow resolver cannot show that egress is locked.

## Live check on a test glass (bgx-glass-d-920001, 08:03–08:06 UTC, slot A)

Created from the laptop with `sprite api POST /v1/sprites` (201 at 08:03:35; not the door's token), deleted with
`sprite destroy --force`, then `GET` → 404. The glass ran as an exec session (`/.sprite/bin/bun run
/home/sprite/bg/app/glass.js serve`, Bun 1.4.4), not as a hardened service; W1 M2 covers the service path. Fake Box, W6's
`demo/binder.seed.json` pushed to `/dev/shm/bg/seed/`, `bundle_sha256` = the pushed bundle's sha256 (the check passed).

| Check | Result |
|---|---|
| I-3 with egress still open (fresh Sprite, no network policy) | `getent hosts example.com` rc=0. The glass: `failed/egress_unlocked`, `egress_ok:false`, `box.reads 0`, self-check 195 ms after process start, exit 1 after 298 ms wall. `/dev/shm/bg` afterwards held only `out/` |
| `GLASS_EGRESS` POST, then GET | 204, then the exact rules back |
| Under the lock | `getent hosts example.com` rc=2, `getent hosts registry.ollama.ai` rc=2; the glass's own `dns.lookup()` gate passed |
| Timings (fake Box, ms since process start) | self_check 46, mount 55, er_sheet 89 |
| Mount | 7 files, 9,657 bytes, all under `/dev/shm/bg/binder` (`medical/mom.md` included: it is a mounted kind). `find /home/sprite/bg -type f` → only `app/glass.js` |
| Keep-awake | `sprite-env curl /v1/tasks` → `{"name":"glass","started_at":"08:04:40Z","expires_at":"08:09:40Z"}` from an exec session |
| `proof box-delete` (exec, beside the running glass) | `{"refused":true,"status":403,"simulated":true}`, exit 0 |
| out/ | status `er_sheet` (file id 1000000000030, 2,319 B written), needs, roster (`edited_by child_b`, plan v5), status `steady` 2.1 s later, status `expired` |
| I-31 | opened_at 07:55:24Z + 600 s: `expired` written at 08:05:24.219Z, then `/dev/shm/bg` held only `out/`; exit 0 after 43.9 s wall |

Not covered by this run: the hardened service (setpriv) path, the gateway Box (no connector yet), a door courier.

## Fix round after the pass-2 review (11:20–11:50 UTC)

Code at 3b239c0. Tests on hg-dev (`~/dev-w2`, synced 11:44 UTC, Bun 1.4.4): `bun test test/glass test/box test/ollama
test/contracts test/airlock-io` → 275 pass, 0 fail (69.2 s); `bunx tsc --noEmit -p tsconfig/w2.json` → exit 0. The same
275 pass on the laptop (Bun 1.4.5).

Re-run at 4f54c1c (one more gateway test), 12:14 UTC: 276 pass, 0 fail (74.4 s), tsc exit 0, render `cmp` equal with the
sha256 below. From 11:50 to 12:13 every upload of the full tree (4.5 MB) to hg-dev failed (`i/o timeout` with stdin
attached, `failed to connect: EOF`, `fs/write` timing out awaiting headers), so this run synced only `src test demo
tsconfig tsconfig.json package.json bun.lock` (872 KB). Nothing these tests read lies outside them.

`render --seed demo/binder.seed.json --incident test/fixtures/glass/incident.json`, two runs on hg-dev: `cmp` equal,
2,305 bytes, sha256 `7c2a367f5e798a4cf8e79b1013b6b620ecaa459f1b5544c0bab41a7487bb02a7`. The laptop gives the same sha256,
and so does the code before this round (22c5cca) on the same seed: the section-aware diff does not change the demo sheet.

A gateway Box that stalls, with `GLASS_BOX_LIMITS` (5 s to the headers, 1 retry, 10 s for a body, 20 s per read in all).
Laptop, Bun 1.4.5, fetch replaced by an emulator of the connector (no network), times from `startGlass`:

| Stall | Before this round (verifier's probe) | Now |
|---|---|---|
| The body of `medical/dad.md` never ends | still `mounting` after 16 s, nothing in out/ | `failed/box_unreachable` at 10.0 s |
| The same with real Bun fetch (a local `Bun.serve` that sends headers and 10 bytes, then nothing; the verifier's `real-fetch-stall.ts`) | `readText` still pending after 330 s | rejected after 10,011 ms: "the download did not finish within 10 s" |
| users/me never answers | after 16 s only `status:er_sheet` | er_sheet, needs, then roster at 10.7 s (agent id unknown) |
| A download's headers never come | 4 attempts × 110 s | 2 attempts, 10.7 s (verifier's probe) |
| One binder re-poll's listing never answers | the in/ loop froze: no event file, no resolve | the event file is written and resolve starts at once (the probe's count of writes outside the window then waits out its own 30 s deadline, because that probe stalls every listing) |

## Integration fix round 1 (14:30–15:45 UTC)

The model's warm-up failure is fixed and was proven live: see `docs/facts/w2-model-on-glass.md`, second part. The cause
was `llama-server` at mode 0644 in W5's shelf manifest.

**The pass-2 majors were already fixed at 3b239c0 and 83e06d0. Their recheck had not run.** I re-ran the verifiers' own
probes from the scratchpad against this code. Every one now shows the fixed behaviour:

| Item | Probe output now |
|---|---|
| V2P2-01 | A `## Needs` edit on a structured plan, model ready: `model calls: 0`, only the initial roster |
| V2P2-02, V2P2S-06 | A slow compile, then a structured edit: `initial v2`, `plan_edit v4`, and no stale model_proposal after it. The demo-seed ordering probe finds no `model_proposal v6` |
| V2P2S-01 | Apixaban moved to `## Old notes`: the banner says v4 changed it, and the line is quoted under Added and under Removed |
| V2P2S-02 | users/me answering 200 with no id: `whoami()` throws "answered without a usable user id", and the agent-ticked proposal is not applied |
| V2P2S-03, V2P2-03 | whoami failed: `{"ok":false,…,"error":"box_unreachable"}` |
| V2P2S-04 | A header stall costs 2 attempts in 10.7 s (it was 4 × 110 s). A body-stalled mount fails `box_unreachable` at about 10 s. A stalled users/me no longer holds back needs and roster |
| V2P2S-05 | A stalled re-poll no longer blocks the event file or the start of resolve. With every listing stalled, the count of writes outside the window waits its 30 s deadline, then says `box_unreachable` (§6 allows 60 s) |
| V2P2S-07, V2P2-06 | The drill probe passes, and the same test is in `test/glass.loop.test.ts` |

**Fixed in this round, each with a test that fails on the old code:**

| Item | Commit | What |
|---|---|---|
| W2-WARMUP | 83420e4 | An ELF program in the pushed runtime is joined executable. A failed model says `model_failed` or `model_sha_mismatch` in the status |
| V2P2S-09 | 07e8508 | A proposal's source must be its own person's medical file. A ticked `P-0009-dad.md` naming `medical/mom.md` is not applied |
| V2P2S-11 | 832a108 | "Found word for word" is checked as a whole phrase. "iron" is not found in "environment", "5 mg" not in "25 mg", and an ID not inside a longer one |
| V2P2S-12 | 1aaf2d1 | `proof box-delete` aims at the incident's first timeline file, never the ER sheet. With no timeline file it says `no_timeline_file` |
| V2P2-07, V2P2S-08 | a37172e | A process restarted after its incident ended (terminal status in out/) holds, reads and writes nothing. It sleeps 30 s, with no hold, so an instant restart cannot spin. The hold is taken only once a valid incident is in hand |
| V2P2-04, V2P2-05 | 5daeef7 | Tests only. The model settings and the 180 s lock wait are pinned as literals; a shelf_ready for qwen3:1.7b spawns nothing; a 64 MiB incident budget is clamped to 32 MiB (34 MB binder: 1 file skipped); `glassDirs` is tested |
| V2P2S-10 | 0c7ade5 | With the agent's Box id known, a record someone else changed in Box is still shown but not called verified, and a source copy someone else changed is not diffed against. The sheet waits at most 1 s past the mount for users/me. `render` uses the seed's agent id |

**Tests:**
- Laptop, 0c7ade5: `bun test test/glass test/box test/ollama test/contracts test/airlock-io` → 294 pass, 0 fail (78.6 s);
  `bunx tsc --noEmit -p tsconfig/w2.json` → 0.
- hg-dev, `~/dev-w2-i1-2` (git archive of 0c7ade5, Bun 1.4.4): 294 pass, 0 fail (76.9 s); tsc 0.
- The render `cmp` is equal, sha256 `7c2a367f5e798a4cf8e79b1013b6b620ecaa459f1b5544c0bab41a7487bb02a7`, unchanged.
  The demo binder's records are the agent's, so the filmed sheet does not change.
- An earlier run at 0ae8d0e (`~/dev-w2-i1-1`) gave 280 pass with the same sha256.
