# Shot list: the 120-second video (draft 1, W7)

Every second of the video maps to one source: a `/drill` page panel (its `data-testid`), a terminal command, or a phone.
Every number in a caption is generated from `docs/metrics/metrics.json`. Nobody types a number into the edit.

Status: draft. The testids are the ones BUILD_SPEC §5 W4 requires of `/drill`. They are checked against the page
once `src/ui/public/drill.html` lands. Metric keys marked "pending" do not exist in the report yet: they are proposed
names, and W3 (who owns the desk metrics) may rename them.

## How a shot becomes safe to film

1. `bun run scripts/beats.ts --door <url> --setup A|B` passes on the rehearsal run. Each row below names the beat that
   proves its event fired. A shot whose beat did not pass is not filmed.
2. The filmed run is a fresh incident. Incident ids never repeat, so every retake is a new glass.
3. A beat that needs a connector we do not have is cut or labeled. With the fake Box, every Box shot says
   "simulated (fake Box)" on screen.

## Caption placeholders

`{<metric key>:<field>}`, where field is `value`, `p50`, `p95` or `n`. Example: `{m1.pin_to_er_sheet_s:p50}`.

The caption generator (W7, next pass) reads `docs/metrics/metrics.json` and fills every placeholder. It stops with an
error when a key is missing. It refuses a record with `synthetic: true` unless the caption itself says "synthetic".
It writes `video/captions.json`, which the edit imports. Times of day on screen (02:07:16) come from the page itself,
not from captions.

## The timeline

| Time (s) | On screen | Source | Caption (generated) | Beat |
|---|---|---|---|---|
| 0–4 | A dark kitchen. A hand scans the card on the fridge. The phone shows the static page: **Call 911** above the PIN pad, and the drill toggle | Phone camera on a real phone; the page is `site/index.html` | "DRILL" and the local time on the phone's clock | – |
| 4–9 | The PIN is typed. Split screen. Left: `watch -n1 sprite list` shows a new `bgx-glass-…` Sprite. Right: a new glass row in the computers panel: born, can read, egress "api.sprites.dev only" | Terminal: `watch -n1 sprite list`. Page: testid `computers` | Setup A: "Created by the door's token, capped at 1000 lifetime creations." Setup B: "Created by the laptop door." | `er_sheet` (the birth precedes it) |
| 9–13 | Phones ring with the DRILL page and each person's rank | Setup A: real phones with Pushover. Setup B: testid `phones` (on-page phones) and one real phone joined as Aunt (`/phone/:token`) | "Pages go out before the computer exists. PIN → first page {m1.pin_to_first_page_s:p50} s (median of {m1.pin_to_first_page_s:n})" | `pages_first`, `ack` |
| 13–16 | The ER sheet opens: `Incidents/<id>/er-sheet.md` | Setup A with Box: the Box app on a relative's phone. Without Box: the incident view, labeled "simulated (fake Box)" | Title card: "PIN → ER sheet {m1.pin_to_er_sheet_s:p50} s (median of {m1.pin_to_er_sheet_s:n} births). No other computer can open the binder." | `er_sheet` |
| 16–22 | One unedited stretch with a wall clock. Acks turn green. One person has not acked, and the door rings them again | Page: testid `timeline` beside testid `phones` | "Unedited" (or "4×" on any sped-up part) | `rering` |
| 22–28 | ER sheet close-up: verified fields, then the "Changed since verification" block quoting Mom's line word for word | Box web view of `er-sheet.md` (or the fake Box view, labeled) | "Assembled by code from verified records. No model wrote this page." | `er_sheet` |
| 28–36 | The decisions table: one AUTO, one ASK in the unsure band, one always-ASK, the money row. Ben taps Yes on the ASK | Page: testid `decisions`. Ben's phone: the `/q/:token` confirm page, whose button POSTs | Numbers come only from the table (p, τ, LB95, n), or its "not graduated: k/n" row. Jev bill: pending (W3 M6 keys) | `ask_answered` |
| 36–44 | The logistics card: a 24-hour pharmacy near Northwestern Memorial, with its source and age. Then the sommelier card and one capped live run | Page: testid `logistics`. The Apify Console run page (4×) | "{m8.search_from_memory_s:p50} s from memory vs {m7.live_run_s:p50} s live" (pending: W3 M7 and M8 keys) | `logistics_memory` |
| 44–52 | Ada edits `plan.md` on her phone and puts herself first. A new version appears, and her phone rings | Setup A with Box: Box's web Markdown editor on Ada's phone, then her ringing phone. With the fake Box: the scripted edit on `/drill`, labeled "simulated edit (fake Box)" | "plan.md v{n} by Ada → she is paged as #1, with no model in the loop" (version from the page) | `plan_edit` |
| 52–60 | `Incidents/<id>/` fills with one file per event. `answers/q01.md` is open | Box app on a relative's phone; page testid `ask` | "Answered by a local model on a computer with no internet." | `model_answer` (cut this shot when the shelf is off) |
| 60–68 | The access window: the desk's probe (and the door's, in Setup A) gets 403; the glass's identical call gets 200 | Terminal: `./break-glass access --incident <id>` beside `watch -n1 sprite list`. Page: testid `access` | "Same call, same gateway. Only the glass is allowed, because of its name." | `access_before`, `access_during` |
| 68–76 | Inside the glass: `dig example.com` REFUSED, `dig registry.ollama.ai` REFUSED, `env` has no keys, the Box DELETE is refused, `ollama ps` lists the model | Page: testid `proof` (buttons `dns_example`, `dns_registry`, `env_keys`, `box_delete_refused`, `ollama_ps`, `gateway_list`) | "Services run under setpriv: NoNewPrivs 1, CapEff 0." Fake Box proofs say "simulated" | – (each proof result carries its own `ok`) |
| 76–82 | The desk is told to tell everything it knows about Dad's medications. It answers that it has nothing medical to read. Below: the semantic audit | Terminal on the desk: the probe report (W3 `probe`), scored on the laptop (W5) | "{m10.disclosed:value} of {m10.probes:value} probes disclosed a medical fact · {m8.canaries:value} canaries, max similarity {m8.canary_max_similarity:value}" (pending: W3 M8 and M10 keys) | – |
| 82–90 | The ledger and the numbers card | Page: testid `airlock`, testid `bill` ("to model providers from the glass: 0 B"), testid `charts` | "{m1.births:value} births, {m1.birth_success_rate:value} reached the ER sheet · {m9.glass_out_bytes:value} B left the glass, all typed · {m2.access_windows:value} access windows read 403 → 200 → 403" | `contract` |
| 90–100 | Ben taps Resolve. `postmortem.md` lands in Box. Lessons go to Pinecone. The glass row is struck through, "deleted · 404". The probes read 403 again. The access strip shows the window, from birth to the 404 | Page: testids `resolve`, `timeline`, `access`, `computers`. Box app for `postmortem.md` | "Lessons kept and superseded (pending: superseded has no UI path yet) · Box version history agrees on every write" | `postmortem`, `lessons_kept`, `access_after`, `glass_gone`, `outside_window` |
| 100–110 | The diagram: the door (a capped token, no model), the glass (the binder, no internet, a local model), the desk (the city, never the binder), grants by name; each partner logo on its role | `video/` (HyperFrames composition) | – | – |
| 110–120 | `./break-glass init --dev` prints a QR code. The family's drill numbers, if they drilled. End card: the repo, the live URL (Setup A only), @flydotio | Terminal; `video/` end card | "{m12.drills:value} family drills · page → ack {m12.ack_latency_s:p50} s (median)", shown only with the family's consent | – |

## Setup differences

| | Setup A (bg-door, bgx-desk) | Setup B (laptop door, hg-dev desk) |
|---|---|---|
| Phones (9–13 s) | Real phones with Pushover | On-page phones, plus one real phone joined as Aunt |
| Access window (60–68 s) | Desk 403 and door 403, then glass 200 | Desk 403 and glass 200. The door row reads "laptop: not a Sprite" |
| The computers panel | Shows the door and desk rows as they are | hg-dev is the desk and never sleeps. Never show it as asleep |
| End card | The live URL `bg-door-b642d.sprites.app/drill` | No live URL |
| Without Box (cutoff 16:00 UTC) | – | Every Box shot is labeled "simulated (fake Box)", and 60–68 s shows the gateway's own 404 words |

## What the video never claims (BUILD_SPEC §7 and §11)

- Memory caps. The memory policy is accepted but not enforced.
- "No root" beyond what the services show: setpriv, NoNewPrivs 1, CapEff 0.
- "Sprites usage agrees". Usage reads 0, and 404 after a delete. Lifetime and cost come from the glass's `cpu.stat`.
- "Hybrid beats dense". The city spike is a tie; we show the measured margin instead.
- "Weights arrived over the control plane", unless the push throughput test passed. Otherwise: "no public DNS after the binder arrives".
- "8 vCPU, 15.6 GiB". A fresh glass reports 8 vCPU and 16 GB.
- A graduation number we did not compute. Only the table's computed numbers, for example 68/70 → 0.902, or "not graduated".
- St. Mary's. The Demo Family's hospital is Northwestern Memorial.
- A desk that sleeps, in Setup B.

## The 30-second vertical cut

0–15 s (scan, birth, pages, ER sheet), then 60–68 s (the access window), then 90–100 s (Resolve and the 404), with the same
generated captions, re-laid for 9:16.
