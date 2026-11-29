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

## With the real Box (19:24–19:43 UTC)

bg-door was redeployed from `c4f0f4a` (the same code as `0014d53`) with the real Box:
`BG_BOX_CONNECTIONS=demo=<the Box connection> deploy door --prod --pager webphones --box gateway --box-users child_b=…,child_a=…,spouse=…`.
The Demo Family lives in four free Box accounts (made-up people): Ben owns the folder; Ada, Mom and the Break Glass
agent are Editors. The agent's own files (`records/`, `Proposals/P-0004-dad.md`) were written by `seedBox` from a test
glass, as the agent.

| Beat | Run 1 (incident 2169) | Run 2 (incident 2180) |
|---|---|---|
| Result | **16 of 16 required beats** | **16 of 16 required beats** |
| Access before the glass: the desk and the door | 403 and 403 ("sprite name must start with 'bgx-glass-'") | 403 and 403 |
| Access during: the glass | 200 "Break Glass Agent" | 200 |
| Access after Resolve: the desk and the door | 403 and 403 | 403 and 403 |
| ER sheet (door / seen) | 10.0 / 11.1 s | 7.8 / 8.8 s |
| Ada's real edit (an upload from her own Box account) → the door pages her as #1 | about 3 s after the upload finished | about 6 s |
| Local model's answer written to Box | 77.1 s | 51.5 s |
| Box writes outside the access window | 0 of 30 | 0 of 30 |

- Ada's edit is not timed by the checker: a save in Box is not on the door's clock. The times above are from the
  operator's watch log against the door's `on_call_changed` event.
- After each run, `plan.md` was put back to Ben's version by an upload from Ben's account. The glass leaves
  `Incidents/<id>/` (the ER sheet, one file per timeline event, the postmortem and the answer) and `Drills/<id>/` in Box,
  written by the agent account; it never mounts those folders.
- **Box free plan:** no version history (Box answers that versions cannot be retrieved, and the badge stops at V2), and
  the gateway's Box connector does not forward folder collaborations, so the people's Box ids were read from each
  person's own Box session.

## The filmed take (incident 2252, 20:51–20:55 UTC)

The video is this run, recorded by the capture rig through `sprite proxy` (the door's URL stayed private), on the same
deployed build (`c4f0f4a`) with the real Box: **16 of 16 required beats**. ER sheet 10.8 s after the PIN; Ada's edit
(an upload from her own Box account) paged her as #1 about 6.5 s after the upload; the local model's answer was written
to Box after 59.5 s; Resolve → glass deleted (404) in 8.7 s, after 182 s alive; 0 of 30 Box writes outside the access
window; 391 events and 15 responses valid. Two earlier attempts did not count: incident 2243 failed when the glass's
first Box write failed (`box_write_failed`, cause not found; the next run wrote normally), and one attempt never started
because the tunnel stalled. The captions come from `docs/metrics/metrics.json`, built from a consistent copy of bg-door's
ledger (`report --prod --ledger <copy> --from-desk`); the logistics and disclosure captions were edited by hand to drop
numbers that do not exist for Setup A (no Apify live run, no canary probe).
