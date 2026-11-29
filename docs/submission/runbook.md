# Runbook: the filmed drill (draft 1, W7)

Who taps what, and when, so every shot in `docs/submission/shots.md` happens in one run. The beat checker
(`scripts/beats.ts`) watches the run and says, beat by beat, whether it did.

Filming window: 18:00–21:00 UTC, after the 18:00 feature freeze. Rehearse first, then film.

## People and devices

| Part | Who | Holds | Does |
|---|---|---|---|
| Scanner | the user | a phone | scans the fridge card, types the PIN |
| Ben (#1, `child_b`, the owner) | a helper or the user | a phone (Setup A: Pushover; Setup B: the on-page phone) | acks at once, taps Yes on the ASK, taps Resolve |
| Ada (#2, `child_a`) | a helper | a phone signed in to Box (Setup A with Box) | does not ack the first page; edits `plan.md`; acks the page that follows |
| Mom (#3, `spouse`) | a helper, or an on-page phone | a phone | does not ack until the door rings her a second time |
| Aunt Rosa (`aunt`, notify only) | a helper | a phone joined through "Join as Aunt" | nothing; her phone shows the notice |
| Operator | at the laptop | the `/drill` page and two terminals | runs the checker, the logistics card, the proofs and the Ask box |
| Camera | a second person | a camera or a phone on a stand | films the kitchen shot and the phones |

The Demo Family people are fictional. For the family's own binder (mode `drill`), the user must have the family's
consent first (BUILD_SPEC §11 Q5). Otherwise the video uses the Demo Family only.

## Before you start (T−30 min)

1. **One glass slot.** `sprite list` shows only `hg-dev` and `bg-door` (plus `bgx-desk` with the card). If a
   `bgx-glass-…` is still there, wait for the reaper or delete it as its owner says.
2. **Door settings for filming.** `BG_DEMO_MAX_AGE_S=1800`, so a demo glass is not reaped mid-take.
3. **Rehearse.** On Setup A: `bun run scripts/beats.ts --door https://bg-door-b642d.sprites.app --setup A`. On Setup B:
   `bun run scripts/beats.ts --door http://<laptop LAN ip>:8080 --setup B`. The checker plays every part. Film only after
   it prints `PASS`. A beat it reports as `BLOCKED` waits on a contract change, not on you. Add `--runs 2` to check
   that lessons are superseded on a second run; the door allows one demo per IP per 5 minutes, so the second run waits.
4. **Connectors.** Note which are live: Box, Pushover, TypeSafe. A connector that is not live by 16:00 UTC is mocked, and its
   shots are labeled "simulated" (`shots.md`, Setup differences).
5. **Phones.** Charged, sound on, Do Not Disturb off, screen lock long. On-page and joined phones: tap "arm" and keep the
   page open.
6. **Screens.** Terminal 1: `watch -n1 sprite list`. Terminal 2: free, for `./break-glass access --incident <id>`.
   Browser: `/drill`. Start screen recording on the laptop.
7. **Before the disclosure probe on hg-dev (Setup B).** Remove the builders' synthetic medical files:
   `~/dev-*/demo/canaries.json` and `~/dev-*/test/fixtures/binders`. The README says that in Setup B the desk shares hg-dev.

## The run

Times are from the PIN. "Wait" means do nothing on camera.

| When | Who | Does | The beat it makes |
|---|---|---|---|
| T+0 | Scanner | Scans the card, sets "this is a drill", types the PIN | – |
| T+0 | Operator | Copies the token from the incident link (`#t=…`) and starts the checker: `bun run scripts/beats.ts --door <url> --mode drill --token <token> --setup A\|B --out docs/submission/beats/take-<n>.json` | – |
| T+0–5 s | Ben | Acks his page | `ack` |
| T+0–60 s | Ada, Mom | Wait. Do not ack yet | – |
| T+5–15 s | everyone | Wait for the ER sheet. Camera on the Box app (or on the incident view with the fake Box) | `er_sheet` |
| T+15–20 s | Ben | The ASK arrives. Opens it and taps Yes on the confirm page | `ask_answered` |
| T+25 s | Operator | `./break-glass access --incident <id>` in terminal 2, beside `watch -n1 sprite list` | `access_before`, `access_during` |
| T+30 s | Ada | Opens `plan.md` in Box's web editor, moves herself to the top of "On call", saves once. With the fake Box, the Operator presses the scripted edit on `/drill` instead | `plan_edit` |
| T+30–37 s | Ada | Her phone rings: "you're now #1". She acks it | `plan_edit` |
| T+40 s | Operator | Logistics card: "A 24-hour pharmacy" near Northwestern Memorial ER | `logistics_memory` |
| T+60–70 s | Mom | The door rings her again. Now she acks | `rering` |
| T+70 s | Operator | Proof buttons: `dns_example`, `dns_registry`, `env_keys`, `box_delete_refused`, `gateway_list`, `ollama_ps` | – |
| when the model is ready | Ada | Types a question in the Ask box on `/drill` | `model_answer` (only when the shelf is on) |
| T+3 min | Ben | Taps Resolve | `postmortem`, `lessons_kept`, `glass_gone`, `access_after` |
| T+3–4 min | Operator | Waits for the glass row to read "deleted · 404" and the checker's table | – |

Order matters in two places:
- Ben answers the ASK **before** Ada's edit. After the edit, pending ASKs move to Ada, the new #1.
- Ada and Mom wait out the first minute. The door rings unacked people again every 60 s; that is the re-ring shot.

## After each take

1. Read the checker's table. Any required beat that is not `PASS` means a retake. The table says which beat and why.
2. Keep the timings file (`docs/submission/beats/take-<n>.json`). A take against a fake door is marked `synthetic: true`.
3. Wait until `sprite list` no longer shows the glass before the next take. Incident ids never repeat, so every take
   is a new glass.

## After filming

1. `./break-glass report` refreshes `docs/metrics/metrics.json` from the door's ledger (W5).
2. Generate the captions from it (W7). Never type a number into the edit.
3. Edit the 120-second video and the 30-second vertical cut from the recordings and the take that passed.
