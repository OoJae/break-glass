# Runbook: filming the drill (draft 3, W7)

Who taps what, and when, so every shot in `docs/submission/shots.md` happens in one run. The beat checker
(`scripts/beats.ts`) watches the run and says, beat by beat, whether it happened. It prints one line per stage on
stderr while it runs (what it is waiting for, and what it saw), and it ends within seconds if the door fails the
incident, with the door's warning in its table.

Filming window: 18:00–21:00 UTC, after the 18:00 feature freeze. Rehearse first, then film.

## Pick the variant first

The door allows on-page phones, "Join as Aunt" and the scripted plan edit **only in a demo** (mode `demo`, the Demo
Family). A family drill (mode `drill`, the family's binder) has none of them: people ack and answer through Pushover
links, and Ada edits `plan.md` in Box herself. So the variant follows from what is connected:

| | Variant 1: Demo Family demo (the one we film) | Variant 2: family drill |
|---|---|---|
| When | Setup A with the real Box and the Demo Family's made-up people (no real family is deployed: `/api/scan` answers 503). Also Setup B, or any take without Box | Setup A with Box, Pushover, a real family's binder **and** the family's consent |
| Starts with | the demo PIN typed on `/drill` | the fridge card scanned, "this is a drill" set, the family PIN |
| Phones | on-page phones on `/drill` (`bg-door` runs `--pager webphones`); one real phone joined through "Join as Aunt" | real phones with Pushover |
| Ack and Yes | tapped on the on-page phones | tapped through the Pushover links (each opens a confirm page whose button POSTs) |
| The plan edit | real Box: Ada edits `plan.md` in Box as Ada Demo. Fake Box: the Operator presses the scripted edit on `/drill` | Ada edits `plan.md` in Box |
| The kitchen shot | the same phone opens `/drill` and types the demo PIN | the card scan |
| Checker token | the demo token from `/drill`'s URL (`#t=…`) | the incident token from the scanner's link (`#t=…`) |

Variant 2 needs the family's consent before anything is filmed.

## People and devices

| Part | Who | Holds | Does |
|---|---|---|---|
| Starter | the user | a phone | variant 1: types the demo PIN on `/drill`; variant 2: scans the card and types the PIN |
| Ben (#1, `child_b`, the owner) | a helper or the user | variant 1: an on-page phone, and Box signed in as Ben Demo for the reset; variant 2: a phone with Pushover | acks at once, taps Yes on the ASK, taps Resolve; after each take, resets `plan.md` in Box |
| Ada (#2, `child_a`) | a helper | a phone signed in to Box as Ada Demo | does not ack the first page; edits `plan.md`; acks the page that follows |
| Mom (#3, `spouse`) | a helper | a phone, or an on-page phone | does not ack until the door rings her a second time |
| Aunt Rosa (`aunt`, notify only) | a helper | variant 1: a phone joined through "Join as Aunt"; variant 2: Pushover | nothing; her phone shows the notice |
| Operator | at the laptop | the `/drill` page and two terminals | runs the checker, the logistics card, the proofs and the Ask box; with the fake Box: the scripted edit |
| Camera | a second person | a camera, or a phone on a stand | films the kitchen shot and the phones |

## Before you start (T−30 min)

1. **One glass slot.** `sprite list` shows only `hg-dev`, `bg-door` and `bgx-desk`. If a `bgx-glass-…` is still
   there, wait for the reaper, or ask whoever owns it. Setup A needs the card **and** the org on Pay As You Go: on the
   Free plan the 3-Sprite cap is full once `bgx-desk` exists, and every birth gets HTTP 402 (measured 16:33 UTC).
2. **Door settings for filming.** `BG_DEMO_MAX_AGE_S=1800`, so a demo glass is not reaped in the middle of a take.
   `deploy door --prod` cannot set it yet, so `bg-door` runs demos with the 600 s default: keep each take under 10
   minutes (a take takes about 4).
3. **Rehearse with the checker playing every part** (a demo):
   - Setup A, while the door's URL is private: `sprite proxy -s bg-door 18080:8080` in its own terminal, then
     `bun run scripts/beats.ts --door http://localhost:18080 --setup A`. Once the URL is public:
     `--door https://bg-door-b642d.sprites.app`.
   - Setup B: `bun run scripts/beats.ts --door http://<laptop LAN ip>:8080 --setup B`.

   With the real Box the checker cannot edit `plan.md` itself: when it prints "ASK answered … the plan edit can go
   now", Ada saves her edit in Box (step 5 below, and the T+30 s row). Film only after it prints `PASS`. The door
   allows one demo per client per 5 minutes, and on the laptop door every client shares one bucket. A `--setup` that
   does not match the door's `/health` fails at once.
4. **Connectors.** Box (free plans, the Demo Family), TypeSafe and Pushover are live. `/health` on the door says which
   ones this take uses: `box gateway` is the real Box, `box fake` the simulated one, whose shots carry the "simulated"
   label; `pager webphones` means on-page phones.
5. **Box, before every take (real Box).**
   - `plan.md` is Ben's version: the Demo Family folder row reads "plan.md … Today by Ben Demo · 1 KB". If it says
     "by Ada Demo", reset it first (After each take, step 3).
   - No Box editor is open on `plan.md`, on any phone or browser tab. The editor locks the file until it closes, and
     another account's save then fails with "File is locked".
   - Each take leaves `Incidents/<id>/` and `Drills/<id>/` in Box, written by the agent account, which cannot delete
     them. If the folder shot should look clean, Ben deletes old rehearsal folders by hand in the Box app.
6. **Phones.** Charged, sound on, Do Not Disturb off, a long screen lock. On-page and joined phones: tap "arm" and keep
   the page open.
7. **Screens.** Terminal 1: `watch -n1 sprite list`. Terminal 2: free, for `./break-glass access --prod --every 1 --incident <id>`
   (Setup B: `--dev` instead of `--prod`). Terminal 3: the checker, whose stage lines say where the run is.
   Browser: `/drill`. Start the laptop's screen recording.
8. **Setup B only, before the desk's disclosure probe:** the shared hg-dev cleanup (W7). It removes every builder's
   `~/dev-*/demo` and `~/dev-*/test/fixtures/binders`, so no synthetic medical file sits on the desk's machine.
   Nobody re-syncs a working copy to hg-dev after it, until the probe is done.

## The run

Times are from the PIN. "Wait" means do nothing on camera. The times are the plan; wait for each event, not for the
clock. In the Setup A rehearsals with the real Box (`docs/facts/setup-a-rehearsal.md`) the ER sheet came 7.8–10.0 s
after the PIN, the ASK was answered about 13 s after it, Ada's save paged her 3–6 s later, the re-ring came 60 s after
the first page, the model was ready about 2 minutes after the PIN, and the glass read 404 about 10 s after Resolve.

| When | Who | Does | Beat |
|---|---|---|---|
| T+0 | Starter | Variant 1: types the demo PIN on `/drill`. Variant 2: scans the card, sets "this is a drill", types the PIN | – |
| T+0 | Operator | Copies the token from the link (`#t=…`) and starts the checker: `bun run scripts/beats.ts --door <url> --mode drill --token <token> --setup A\|B`. It writes its timings to `scratch/beats/` (git-ignored) | – |
| T+0–5 s | Ben | Acks his page | `ack` |
| T+0–60 s | Ada, Mom | Wait. Do not ack yet | – |
| T+5–15 s | everyone | Wait for the ER sheet. Camera on the Box app (with the fake Box: the `render` output, see `shots.md`) | `er_sheet` |
| T+10–15 s | Ben | The ASK arrives. He opens it and taps Yes on the confirm page (variant 1: Yes on his on-page phone) | `ask_answered` |
| T+25 s | Operator | `./break-glass access --prod --every 1 --incident <id>` in terminal 2 (Setup B: `--dev`), beside `watch -n1 sprite list` | `access_before`, `access_during` |
| T+30 s | Ada, or the Operator | Only after the checker prints "ASK answered". Real Box: Ada opens `plan.md` in Box's web editor, moves herself to the top of "On call", saves **once**, and **closes the editor**. Fake Box: the Operator presses the scripted edit on `/drill` | `plan_edit` |
| T+33–40 s | Ada | Her phone rings: "you're now #1". She acks it. Watching, the checker times this from the door's fake_edit crossing (fake Box); with real Box it checks who was paged, but cannot time the save | `plan_edit` |
| T+40 s | Operator | The logistics card: a 24-hour pharmacy near Northwestern Memorial | `logistics_memory` |
| T+60–70 s | Mom | The door rings her again. Now she acks | `rering` |
| T+70 s | Operator | The proof buttons: `dns_example`, `dns_registry`, `env_keys`, `box_delete_refused`, `gateway_list` | – |
| when the model is ready (about T+2 min) | Operator, Ada | The Operator presses `ollama_ps`, which now shows the loaded runner. Ada types a question in the Ask box on `/drill` | `model_answer` (only when the shelf is on) |
| T+3 min | Ben | Taps Resolve | `postmortem`, `lessons_kept`, `glass_gone`, `access_after`, `outside_window` |
| T+3–4 min | Operator | Waits until the glass row reads "deleted · 404" and the checker prints its table | – |

Order matters in three places:
- Ben answers the ASK **before** Ada's edit. After the edit, unanswered ASKs move to Ada, the new #1.
- Ada and Mom wait out the first minute. The door rings an unacked person again every 60 s; that is the re-ring shot.
- `ollama_ps` waits for the model. Pressed earlier (as at T+13 s in the rehearsals), it reads "no answer from
  127.0.0.1:11434", because the pushed model is up only about 2 minutes after the PIN.

## After each take

1. Read the checker's table. A required beat that is not `PASS` means a retake. The table says which beat and why,
   and the door's warnings follow the verdict. "door warned at …: the glass sent no status within N s of the PIN"
   usually means the laptop's or the door's `sprite api` calls stalled (live at 15:26 UTC: every call timed out for a
   minute): wait until `sprite list` answers in about a second, then retake. If the next take fails the same way, stop
   and have the glass build checked (W2): a glass that never starts sends the same warning. When the door failed the
   incident, every beat it took with it reads "the door failed the incident at +N s: …".
2. The timings file stays in `scratch/beats/`. A variant 2 take is the family's incident: its details (who acked, the
   place near their hospital) never go into the repo. Only a variant 1 take may be copied to `docs/submission/beats/`,
   to back a claim in the README. A take against a fake door is marked `synthetic: true`.
3. **Real Box: reset `plan.md`** after the checker has printed its table and the glass is gone, never during a take
   (the glass would read it as a second plan edit). As Ben Demo, upload Ben's version of `plan.md`
   (`demo/binder/Demo Family/plan.md`) into the Demo Family folder. Box asks nothing: a same-name upload becomes the
   current version. Reload the folder: the row must read "plan.md … Today by Ben Demo · 1 KB".
4. Wait until `sprite list` no longer shows the glass before the next take. Incident ids never repeat, so every take
   gets a new glass.

## After filming

1. `./break-glass report --prod --from-desk` refreshes `docs/metrics/metrics.json` from `bg-door`'s ledger and the
   desk's records (W5).
2. `bun run scripts/captions.ts --setup A|B --box fake|gateway --shelf on|off [--family yes]` writes
   `video/captions.json` and `docs/submission/captions.md`. A take on the real Box is `--box gateway`. It refuses a
   missing or synthetic record. Never type a number into the edit.
3. Cut the two-minute video and the vertical version from the recordings of the take that passed.
