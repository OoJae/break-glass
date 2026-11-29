# Runbook: filming the drill (draft 2, W7)

Who taps what, and when, so every shot in `docs/submission/shots.md` happens in one run. The beat checker
(`scripts/beats.ts`) watches the run and says, beat by beat, whether it happened.

Filming window: 18:00–21:00 UTC, after the 18:00 feature freeze. Rehearse first, then film.

## Pick the variant first

The door allows on-page phones, "Join as Aunt" and the scripted plan edit **only in a demo** (mode `demo`, the Demo
Family). A family drill (mode `drill`, the family's binder) has none of them: people ack and answer through Pushover
links, and Ada edits `plan.md` in Box herself. So the variant follows from what is connected:

| | Variant 1: Demo Family demo | Variant 2: family drill |
|---|---|---|
| When | Setup B; or no Box; or no Pushover; or no family consent (BUILD_SPEC §11 Q5) | Setup A with Box, Pushover **and** the family's consent |
| Starts with | the demo PIN typed on `/drill` | the fridge card scanned, "this is a drill" set, the family PIN |
| Phones | on-page phones on `/drill`; one real phone joined through "Join as Aunt" | real phones with Pushover |
| Ack and Yes | tapped on the on-page phones | tapped through the Pushover links (each opens a confirm page whose button POSTs) |
| The plan edit | the Operator presses the scripted edit on `/drill` (fake Box), or Ada edits `plan.md` in Box (real Box with Demo Family) | Ada edits `plan.md` in Box |
| The kitchen shot | the same phone opens `/drill` and types the demo PIN | the card scan |
| Checker token | the demo token from `/drill`'s URL (`#t=…`) | the incident token from the scanner's link (`#t=…`) |

The Demo Family people are made up. Variant 2 needs the family's consent before anything is filmed.

## People and devices

| Part | Who | Holds | Does |
|---|---|---|---|
| Starter | the user | a phone | variant 1: types the demo PIN on `/drill`; variant 2: scans the card and types the PIN |
| Ben (#1, `child_b`, the owner) | a helper or the user | variant 1: an on-page phone; variant 2: a phone with Pushover | acks at once, taps Yes on the ASK, taps Resolve |
| Ada (#2, `child_a`) | a helper | variant 2, or real Box: a phone signed in to Box | does not ack the first page; edits `plan.md`; acks the page that follows |
| Mom (#3, `spouse`) | a helper | a phone, or an on-page phone | does not ack until the door rings her a second time |
| Aunt Rosa (`aunt`, notify only) | a helper | variant 1: a phone joined through "Join as Aunt"; variant 2: Pushover | nothing; her phone shows the notice |
| Operator | at the laptop | the `/drill` page and two terminals | runs the checker, the logistics card, the proofs and the Ask box; variant 1 with the fake Box: the scripted edit |
| Camera | a second person | a camera, or a phone on a stand | films the kitchen shot and the phones |

## Before you start (T−30 min)

1. **One glass slot.** `sprite list` shows only `hg-dev` and `bg-door` (plus `bgx-desk` with the card). If a
   `bgx-glass-…` is still there, wait for the reaper, or ask whoever owns it.
2. **Door settings for filming.** `BG_DEMO_MAX_AGE_S=1800`, so a demo glass is not reaped in the middle of a take.
3. **Rehearse with the checker playing every part** (a demo):
   - Setup A: `bun run scripts/beats.ts --door https://bg-door-b642d.sprites.app --setup A`
   - Setup B: `bun run scripts/beats.ts --door http://<laptop LAN ip>:8080 --setup B`

   Film only after it prints `PASS`. Add `--runs 2` once, to check that lessons are superseded on a second run. The door
   allows one demo per client per 5 minutes, and on the laptop door every client shares one bucket, so the second run
   waits. A `--setup` that does not match the door's `/health` fails at once.
4. **Connectors.** Write down which are live: Box, Pushover, TypeSafe. A connector that is not live by 16:00 UTC is
   mocked, and its shots carry the "simulated" label.
5. **Phones.** Charged, sound on, Do Not Disturb off, a long screen lock. On-page and joined phones: tap "arm" and keep
   the page open.
6. **Screens.** Terminal 1: `watch -n1 sprite list`. Terminal 2: free, for `./break-glass access --dev --every 1 --incident <id>`
   (Setup A: `--prod` instead of `--dev`).
   Browser: `/drill`. Start the laptop's screen recording.
7. **Setup B only, before the desk's disclosure probe:** the shared hg-dev cleanup (W7). It removes every builder's
   `~/dev-*/demo` and `~/dev-*/test/fixtures/binders`, so no synthetic medical file sits on the desk's machine.
   Nobody re-syncs a working copy to hg-dev after it, until the probe is done.

## The run

Times are from the PIN. "Wait" means do nothing on camera. The times are the plan; wait for each event, not for the
clock. In the live Setup B runs (`docs/facts/w7-beats.md`, `docs/facts/integ-setup-b.md`) the ER sheet came 7.8–21.6 s
after the PIN, the first ASK 15–65 s after it, and the re-ring about 60 s after the first page.

| When | Who | Does | Beat |
|---|---|---|---|
| T+0 | Starter | Variant 1: types the demo PIN on `/drill`. Variant 2: scans the card, sets "this is a drill", types the PIN | – |
| T+0 | Operator | Copies the token from the link (`#t=…`) and starts the checker: `bun run scripts/beats.ts --door <url> --mode drill --token <token> --setup A\|B`. It writes its timings to `scratch/beats/` (git-ignored) | – |
| T+0–5 s | Ben | Acks his page | `ack` |
| T+0–60 s | Ada, Mom | Wait. Do not ack yet | – |
| T+5–15 s | everyone | Wait for the ER sheet. Camera on the Box app (with the fake Box: the `render` output, see `shots.md`) | `er_sheet` |
| T+15–20 s | Ben | The ASK arrives. He opens it and taps Yes on the confirm page (variant 1: Yes on his on-page phone) | `ask_answered` |
| T+25 s | Operator | `./break-glass access --dev --every 1 --incident <id>` in terminal 2 (Setup A: `--prod`), beside `watch -n1 sprite list` | `access_before`, `access_during` |
| T+30 s | Ada, or the Operator | Real Box: Ada opens `plan.md` in Box's web editor, moves herself to the top of "On call", and saves once. Variant 1 with the fake Box: the Operator presses the scripted edit on `/drill` | `plan_edit` |
| T+30–37 s | Ada | Her phone rings: "you're now #1". She acks it. Watching, the checker times this from the door's fake_edit crossing (fake Box); with real Box it checks who was paged, but cannot time the save | `plan_edit` |
| T+40 s | Operator | The logistics card: a 24-hour pharmacy near Northwestern Memorial | `logistics_memory` |
| T+60–70 s | Mom | The door rings her again. Now she acks | `rering` |
| T+70 s | Operator | The proof buttons: `dns_example`, `dns_registry`, `env_keys`, `box_delete_refused`, `gateway_list`, `ollama_ps` | – |
| when the model is ready | Ada | Types a question in the Ask box on `/drill` | `model_answer` (only when the shelf is on) |
| T+3 min | Ben | Taps Resolve | `postmortem`, `lessons_kept`, `glass_gone`, `access_after`, `outside_window` |
| T+3–4 min | Operator | Waits until the glass row reads "deleted · 404" and the checker prints its table | – |

Order matters in two places:
- Ben answers the ASK **before** Ada's edit. After the edit, unanswered ASKs move to Ada, the new #1.
- Ada and Mom wait out the first minute. The door rings an unacked person again every 60 s; that is the re-ring shot.

## After each take

1. Read the checker's table. A required beat that is not `PASS` means a retake. The table says which beat and why,
   and the door's warnings follow the verdict. "door warned at …: the glass sent no status within 60 s of the PIN"
   means the laptop's `sprite api` calls stalled (live at 15:26 UTC: every call timed out for a minute). Wait until
   `sprite list` answers in about a second, then retake.
2. The timings file stays in `scratch/beats/`. A variant 2 take is the family's incident: its details (who acked, the
   place near their hospital) never go into the repo. Only a variant 1 take may be copied to `docs/submission/beats/`,
   to back a claim in the README. A take against a fake door is marked `synthetic: true`.
3. Wait until `sprite list` no longer shows the glass before the next take. Incident ids never repeat, so every take
   gets a new glass.

## After filming

1. `./break-glass report` refreshes `docs/metrics/metrics.json` from the door's ledger (W5).
2. `bun run scripts/captions.ts --setup A|B --box fake|gateway --shelf on|off [--family yes]` writes
   `video/captions.json` and `docs/submission/captions.md`. It refuses a missing or synthetic record. Never type a
   number into the edit.
3. Cut the two-minute video and the vertical version from the recordings of the take that passed.
