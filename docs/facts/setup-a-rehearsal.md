# Setup A rehearsal: bg-door + bgx-desk (2026-11-29, 16:33–17:10 UTC)

The first runs of the beat checker against Setup A: the door on the Sprite `bg-door` (the restricted `bgx-` token, on
Fly's network) and the desk on `bgx-desk`. The laptop only drove the public API through `sprite proxy -s bg-door
18080:8080`; the door's URL stayed private. Every number below comes from the checker's timings files (`--out`) and the
door's ledger.

## What ran

| | Value |
|---|---|
| Code | `0014d53` on both Sprites (full suite on that commit: 1206 pass, 1 skip, 0 fail) |
| bg-door | `deploy door --prod --pager webphones --box fake`: on-page phones, the fake Box, shelf push, max-glasses 1. door.js sha256 `c327547f9dd2…`, glass.js `f327fe7e37a2…`, service hardened |
| bgx-desk | created by `init --prod --card` (label `bg-desk`, DESK_EGRESS read back, privileges POSTed first, 60 s wait); `deploy desk --prod`, Jev fixtures for runs 2–3, **live Jev** for run 4. desk.js sha256 `19fca81a6446…`, service hardened |
| Box, Pushover | the fake Box and the on-page phones (the real connectors were added during these runs) |

Run 1 (incident 1994) failed at its first glass create: **HTTP 402 "The Free plan is limited to 3 sprites"**. Adding
a card does not change the plan; the org must be switched to **Pay As You Go**. After the switch, the first create
answered 201 in 772 ms. The door handled the 402 as designed: no retries, the incident failed with a banner.

## Runs 2–4: 13 of 13 required beats each

Seconds after the PIN unless noted. Setup B's ranges are from [`integ-setup-b.md`](integ-setup-b.md).

| Beat | Run 2 | Run 3 | Run 4 (live Jev) | Setup B |
|---|---|---|---|---|
| ER sheet (door / seen by the checker), budget 15 s | 3.4 / 4.5 | 2.2 / 4.4 | 2.6 / 4.0 | 8.5–16.6 |
| PIN → first desk decision | 8.8 | 8.7 | 7.8 | 41.2–61.9 |
| Plan edit pages the new #1 (after the edit), budget 7 s | 1.8 | 1.9 | 2.2 | 4.4–43.5 |
| Re-ring after the first page | 60.6 | 61.1 | 59.9 | 60.8–60.9 |
| Logistics from memory (desk / seen) | 1.4 / 2.7 | 1.3 / 2.9 | 1.9 / 3.5 | 3.7–18.8 / 12.9–33.3 |
| Local model ready after a pushed shelf | 123 | 119 | 133 | shelf off |
| Resolve → postmortem (before the delete) | 1.6 | 2.3 | 1.9 | 6.8–11.3 |
| Resolve → lessons (kept / superseded) | 4.1 (6/6) | 3.9 (5/5) | 5.0 (6/6) | 21.2–36.3 |
| Resolve → glass deleted (404); its lifetime | 2.1; 172 s | 2.3; 177 s | 2.3; 188 s | 13.3–19.4; 93–149 s |

- Every event and response valid: 383, 381 and 398 events, 15 responses each, no stream gaps. Box writes outside the
  access window: 0 of 29, 29 and 30 (fake Box).
- **The model shelf over the control plane:** 203 chunks in about 65 s (about 40 MB/s) each time, and the local model
  came up in all three runs.
- **Live Jev (run 4):** TypeSafe answered through the gateway in 308 ms, model `jev-1.14.0`, 9 questions, 1,192 input
  tokens, $0.00005. The decisions moved with it: 1 auto, 6 ask, 2 skip.
- Not shown here: real Box (the access-window beats were optional and read 404 "no box connection"), real phones, and
  the public URL.

## Known gaps found (queued for the fix loop)

- `deploy desk --prod` allows 3.8 s for a 193 KB write with no retry; on the laptop's link the live-Jev deploy took four
  tries.
- `deploy door --prod` cannot set the demo's max age, so bg-door runs demos with 600 s, not the runbook's 1800 s.
- The `ollama_ps` proof is pressed about 13 s after the PIN, before the model is up (about 2 minutes).
