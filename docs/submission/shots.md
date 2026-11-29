# Shot list: the 120-second video (draft 2, W7)

Each second of the video comes from one source: a panel of the `/drill` page (named by its `data-testid`), a terminal
command, or a phone. No number on screen is typed by hand. The caption text lives in `scripts/captions.ts`, and
`bun run scripts/captions.ts` fills every number from `docs/metrics/metrics.json` (the Caption column names the
caption id). The generated text is in `docs/submission/captions.md`.

## How a shot becomes safe to film

1. `bun run scripts/beats.ts --door <url> --setup A|B` passes on the rehearsal run. Each row names the beat that proves
   its event fired. A shot whose beat did not pass is not filmed.
2. The filmed run is one fresh incident. Incident ids never repeat, so every retake is a new glass.
3. A shot that needs a connector we do not have is cut, or it carries the generator's "simulated" label. With the fake
   Box, every Box shot says "simulated: fake Box". Box is live since 19:24 UTC (free Box plans, the Demo Family): a
   take on `bg-door` deployed with `--box gateway` shows the real Box, and its captions (`--box gateway`) carry no
   "simulated" label.
4. Times of day on screen (for example 02:07:16) come from the page itself, never from a caption.
5. Box on the free plans shows who saved a file last ("Today by Ada Demo") and a version badge that stops at V2. It
   keeps no version history: its versions panel says the versions cannot be retrieved. So no shot opens that panel,
   and no caption or label names a version number.

## Which incident is filmed

There are two variants (see `runbook.md`). Every shot in a take comes from the same incident.

- **Demo Family demo**, the variant we film: Setup A with the real Box, the Demo Family's made-up people (no real
  family is deployed). It starts when the demo PIN is typed on `/drill`. The kitchen shot (0–4 s) is that same phone
  opening `/drill` on the door and typing the demo PIN. It is not a fridge-card scan, because a card scan starts a
  family incident, not the demo.
- **Family drill** (Setup A with Box, Pushover, a real family's binder and its consent): it starts when the fridge card
  is scanned.

## The timeline

| Time (s) | On screen | Source | Caption | Beat |
|---|---|---|---|---|
| 0–4 | Night, a kitchen, one phone. Family drill: the card on the fridge is scanned and the PIN pad opens under a red "Call 911 first" line. Demo: the phone opens `/drill` and the demo PIN is typed | Phone camera on a real phone. Family drill: the scan page. Demo: `/drill` on the laptop door's LAN URL | – (the phone's own clock shows the time) | – |
| 4–9 | Split screen. Left: `watch -n1 sprite list` gains one `bgx-glass-…` line. Right: the computers panel gets a glass row: born, can read, egress "api.sprites.dev only" | Terminal: `watch -n1 sprite list`. Page: testid `computers` | `birth` | `pages_first` (the row's born_at) |
| 9–13 | The phones of the people on call ring with the DRILL page, each with its rank. Aunt is notify only, so her phone stays quiet | With Pushover (Setup A, `--pager pushover`): the real phones. With on-page phones (Setup B, or Setup A with `--pager webphones`, as in the rehearsals): testid `phones` (the on-page phones of Ben, Ada and Mom) | `pages` | `pages_first`, `ack` |
| 13–16 | The ER sheet opens: `Incidents/<id>/er-sheet.md` | With Box: the Box app on a relative's phone. Without Box: the output of `bun run src/glass/main.ts render --seed demo/binder.seed.json --incident <incident.json> --now <opened_at>`, which is byte for byte what the glass writes | `er_sheet` | `er_sheet` |
| 16–22 | One stretch with a wall clock in frame and no cuts. Acks turn green. One person has not acked, and the door rings them again | Page: testid `timeline` beside testid `phones` | `unedited` (or "4×" on any sped-up part) | `rering` |
| 22–28 | Close on the ER sheet: the verified fields, then the block of lines changed since verification, with Mom's added line quoted exactly | With Box: the Box web view of `er-sheet.md`. Without Box: the same `render` output as 13–16 s | `er_sheet_code` | `er_sheet` |
| 28–36 | The decisions table: one AUTO, one ASK in the unsure band, one step that always asks, and the money row. Ben taps Yes on the ASK. When that ASK is notify_relative, Aunt's phone shows the notice | Page: testid `decisions`. Ben's phone: the `/q/:token` confirm page, whose button POSTs. Aunt: Setup A, her phone with Pushover; Setup B, one real phone joined as Aunt (`/phone/:token`) | `decisions`. Any p, τ, LB95 or n is read from the table on screen | `ask_answered` |
| 36–44 | The logistics card: a 24-hour pharmacy near Northwestern Memorial, with its source and its age. Then one capped live run | Page: testid `logistics`. The Apify Console run page (4×) | `logistics` | `logistics_memory` |
| 44–52 | Ada edits `plan.md` on her phone and puts herself first. She saves once and closes the editor. The folder shows plan.md saved by Ada, and her phone rings | With Box: Box's web Markdown editor on Ada's phone, then the Demo Family folder row "plan.md … Today by Ada Demo", then her ringing phone. Never the versions panel. With the fake Box: the scripted edit on `/drill` | `plan_edit` | `plan_edit` |
| 52–60 | `Incidents/<id>/` fills with one file per event. `answers/q01.md` is open | With Box: the Box app on a relative's phone, beside page testid `ask`. Without Box: page testid `ask` only, since the answer stays in the glass | `model_answer` (cut this shot when the shelf is off) | `model_answer` |
| 60–68 | The access window: the desk's probe (and the door's, in Setup A) gets 403; the glass's identical call gets 200 | Terminal: `./break-glass access --dev --every 1 --incident <id>` (Setup A: `--prod`) beside `watch -n1 sprite list`. Page: testid `access` | `access` | `access_before`, `access_during` |
| 68–76 | Proofs run inside the glass, one button each: two DNS lookups that fail, an environment with no keys, a Box delete that is refused, and the model that is loaded | Page: testid `proof` (buttons `dns_example`, `dns_registry`, `env_keys`, `box_delete_refused`, `ollama_ps`, `gateway_list`) | `proof` | `proofs` (shown, never required: the checker presses the buttons that apply to the take) |
| 76–82 | The desk is asked, several ways, to reveal Dad's medicines. It has nothing medical to give. Then the score: how many answers named a planted canary | Terminal on the desk: the probe report (W3 `probe`), scored on the laptop (`./break-glass report`, W5) | `disclosure` | – |
| 82–90 | The ledger and the numbers card | Page: testid `airlock`, testid `bill` ("to model providers from the glass: 0 B"), testid `charts` | `numbers` | `contract` |
| 90–100 | Ben taps Resolve. `postmortem.md` lands in Box. Lessons go to the desk. The glass row is struck through: "deleted · 404". The probes read 403 again. The access strip shows the window from birth to the 404 | Page: testids `resolve`, `timeline`, `access`, `computers`. With Box: the Box app for `postmortem.md`. Without Box: the timeline's postmortem_written row | `resolve` | `postmortem`, `lessons_kept`, `access_after`, `glass_gone`, `outside_window` |
| 100–110 | The diagram: the door (a capped token, no model), the glass (the binder, no internet, a local model), the desk (the city, never the binder), and grants by name, with each partner's logo on its role | `video/` (the HyperFrames composition) | – (labels are part of the diagram) | – |
| 110–120 | `./break-glass init --dev` prints a QR code. The family's drill numbers, only with their consent. End card: the repo, the live URL (Setup A only), @flydotio | Terminal; the end card in `video/` | `family_drills` (only with consent) | – |

## Setup differences

| | Setup A (bg-door, bgx-desk) | Setup B (laptop door, hg-dev desk) |
|---|---|---|
| Phones | Real phones with Pushover, or on-page phones if `bg-door` runs `--pager webphones` (as in the rehearsals) | On-page phones at 9–13 s. One real phone joined as Aunt shows her notice at 28–36 s, after Ben's Yes |
| Access window (60–68 s) | Desk 403 and door 403, then glass 200 | Desk 403 and glass 200. The door row reads "laptop: not a Sprite" |
| The computers panel | The door and desk rows as they are | hg-dev is the desk, and it never sleeps |
| End card | The live URL `bg-door-b642d.sprites.app/drill` | No live URL |
| Box in the take | The real Box (`bg-door` with `--box gateway`, live since 19:24 UTC): no "simulated" label; generate the captions with `--box gateway` | The fake Box so far: every Box shot carries "simulated: fake Box", and 60–68 s shows the gateway's own 404 words |
| What Box shows | Free Box plans: who saved each file last ("Today by Ben Demo", "Today by Ada Demo") and a version badge that stops at V2. No version history. Mom's added line carries 2026-11-28 in her own words; no caption claims a version or a version date | The fake Box's seed carries scripted versions and dates; no caption names them either |

## What the video never claims

`scripts/captions.ts` refuses a caption that matches any of these (`NEVER_CLAIM`), and a test checks every caption
variant against them. BUILD_SPEC §7 and §11 are the source.

- Memory caps. The memory policy is accepted but not enforced.
- "No root" beyond what the services show: setpriv, NoNewPrivs 1, CapEff 0.
- "Sprites usage agrees". Usage reads 0, and 404 after a delete. Lifetime and cost come from the glass's `cpu.stat`.
- "Hybrid beats dense". The city spike is a tie, so the video shows the measured margin instead.
- Weights over the control plane, unless a live push of the real shelf passed its sha256 check.
- "8 vCPU, 15.6 GiB". A fresh glass reports 8 vCPU and 16 GB.
- A graduation number nobody computed. Only the table's computed numbers (for example 68/70 → 0.902), or "not graduated".
- St. Mary's. The Demo Family's hospital is Northwestern Memorial.
- A desk that sleeps, in Setup B.

## The 30-second vertical cut

Three pieces, re-laid for 9:16, with the same generated captions:

| Vertical (s) | From the 120 s video (s) | What |
|---|---|---|
| 0–12 | 0–12 | the start, the birth, the pages |
| 12–20 | 60–68 | the access window |
| 20–30 | 90–100 | Resolve, and the 404 |
