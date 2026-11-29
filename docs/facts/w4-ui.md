# W4 UI facts (2026-11-29, 07:30–08:10 UTC)

What was checked for the door's UI layer (`src/ui/server.ts`, `src/ui/public/**`, `src/ui/fake-door.ts`), and how.
Everything on the fake door is synthetic; these facts are about the code, not the platform.

## Vendored QR module

- `src/ui/public/vendor/uqr.mjs` is `dist/index.mjs` of the npm package `uqr` 0.1.2 (MIT, Project Nayuki and Anthony
  Fu), published 2023-08-16. The tarball's sha512 matched the registry's `dist.integrity`
  (`sha512-MJu7…JIbA==`). The file is unmodified apart from a two-line header.
- It was read in full before vendoring: pure functions, no network, no `eval`, no DOM.
- The drill page renders `encode(url, {ecc: "M", border: 2}).data` as one SVG path. W5's terminal QR
  (`src/cli/qr.ts`) imports the same file and uses `renderUnicodeCompact`.

## The drill page in a browser

Chromium (Playwright), viewport 360 × 780, against `bun run src/ui/fake-door.ts --setup B` on the laptop (Bun 1.4.5):

- A demo plays end to end: the strip shows the laptop door (`0`, "laptop: not a Sprite"), the desk (`403`, the gateway
  words), then the glass at `200`. After resolve, the glass row is struck through as "deleted · 404" and the window
  reads, for example, "Access window: 02:03:41 → 02:04:13 (32 s)".
- The only console error was `GET /favicon.ico` 404. The CSP (`default-src 'self'`, no inline script or style) blocked
  nothing the page needs.
- The on-page Ack POSTs `/api/incidents/:id/ack` with the demo token. The button goes away and the timeline adds
  "Ben acknowledged after 7 s." "Join as Aunt" draws a 65 × 65-module QR (192 px wide) for `/phone/<token>`.
- `/drill#t=<incident token>` from a fake drill (`POST /api/scan`) shows only that drill: `bgx-glass-r-…`, its own
  timeline, no start form and no on-page phone buttons. The public `/api/incidents` and `/events` never listed it.
- Times: the door writes timeline lines in the family's zone, so the page reads the family's UTC offset from the first
  line (`familyOffset`) and uses it for every clock on the page. Before that fix the strip showed the browser's zone
  (08:58) next to the timeline's (01:58).
- Gotcha: a `display: flex` rule beats the `hidden` attribute, so the start form stayed visible during a demo. The
  stylesheet now has `[hidden] { display: none !important; }`.

## Tests on hg-dev

`git archive HEAD` synced to `~/dev-w4` on hg-dev (Bun 1.4.4), then the W4 acceptance command:
`bun install && bun test test/ui test/contracts test/airlock-io && bunx tsc --noEmit -p tsconfig/w4.json` →
158 pass, 0 fail, tsc exit 0 at 08:05 UTC; 159 pass, 0 fail, tsc exit 0 at 08:09 UTC (commit b5bb7c1). The runs left
hg-dev's `~/.agent/ledger.db` untouched: each test file uses a temporary `AGENT_HOME`.
- SQLite's `json_type()` (used by `/api/totals` to skip `{family}` rows) works in bun:sqlite on both machines:
  3.54.0 on the laptop, 3.53.4 on hg-dev.

## Pass 2 (09:52–10:45 UTC): M2, M3, M4 and the pass-1 fixes

All on the laptop (Bun 1.4.5) against `bun run src/ui/fake-door.ts` on ports 18094 and 18096, so :8090 stayed free
for W7. Chromium through Playwright, headless. Everything the fake door shows is synthetic.

### The pages in a browser

- `/drill` at 1920 × 1080 and at 360 × 800: all 12 panels render. At 360 px the document is 360 px wide (no
  horizontal scroll). No console error on `/drill` (`/favicon.svg` now exists).
- **Found and fixed: every render restarted the slide-in animations.** `sync()` re-inserted every child with
  `replaceChildren()`, and re-inserting an element restarts its CSS animation. One second after load, kept elements
  were still at opacity 0.41–0.45 because the 1-second clock re-render restarted them. Now only new or re-ordered
  children are inserted and text nodes are reused; a test counts the insertions.
- Also found and fixed in the browser:
  - the timings chart put ms and s on one scale;
  - a rule-order bug kept the proof buttons at 6 columns;
  - dark mode had white text on light green and red buttons;
  - the strip listed the desk before the door in a replay;
  - a demo started during boot could have its new token dropped;
  - the scan page asked the door for `config.json` (a 404).
- Flows tried by hand:
  - start a demo: `#t=<demo token>` stays in the URL;
  - reload: the session survives (Resolve and Ack shown, start form hidden);
  - a forged `#t=`: "This link has expired or is not valid", then the public page;
  - the scan page with `#c=`, PIN and the drill box: `/drill#t=<incident token>`, the family view (no start form, no
    on-page phone actions, no Join; the running demo was preempted);
  - the phone page: Arm took the wake lock, and the Aunt's page arrived and rang;
  - the label page: 5 blind items with Yes, No and Skip, then sent;
  - the verdict confirm page: `?v=yes`, then "Answer sent: yes";
  - the ack confirm page: "Acknowledged";
  - the info page;
  - `site/replay.html` from a local static server: "Skip to the end" shows the resolved demo.
- Headless gotchas:
  - an idle headless page can hand a screenshot a stale frame (it showed "0 s" twelve seconds after a demo started
    while the DOM said 20 s), so interact or evaluate first;
  - going to the same URL with the same fragment is a same-document navigation that reloads nothing, so go through
    `about:blank`.
- Screenshots: `docs/facts/w4-screens/`.
  - `drill-1080-live.png`, `drill-1080-resolved.png`, `drill-1080-full-resolved.png`, `drill-1080-dark.png`
  - `drill-360-live.png`, `drill-family-view-360.png`
  - one `panel-<testid>.png` per panel
  - `phone-360.png`, `label-360.png`, `verdict-360.png`, `ack-360-after-tap.png`, `info-360.png`, `scan-360.png`
  - `replay-1080-end.png`

### W7's beat checker against the fake door

Command: `bun run scripts/beats.ts --door http://localhost:18096 --setup B --runs 2`, against
`fake-door.ts --auto off`.

| Run | Required beats | Events valid | Responses valid |
|---|---|---|---|
| 1 | 12/12 | 97 | 9 |
| 2 | 13/13, including "lessons superseded" | 113 | 10 |

Exit code 0. Between the runs the checker waited out one `429 queue_full` (30 s) while run 1's demo was still
resolving.

### The synthetic replay on site/

`bun run src/ui/fake-door.ts --record site/replays/synthetic.json` produced 122 events over 33.0 s of script time
(speed 1, so the replay keeps the script's pace). Its label is "Demo 800620 (fake door, synthetic)". It passes
`validateReplay` and replays to `resolved` with no refusals. `replay.html` plays `replays/latest.json` first, once
someone records a real demo there.

### hg-dev acceptance

Commit af1d80e, synced with `git archive HEAD` to `~/dev-w4` (Bun 1.4.4): 220 pass, 0 fail, 2857 `expect()` calls,
tsc exit 0, at 10:35 UTC. hg-dev's `~/.agent/ledger.db` was last modified at 10:32:50, before the run.

The last run, at commit 52d3682 (10:42 UTC): 221 pass, 0 fail, 2868 `expect()` calls, tsc exit 0. `ledger.db` was
last modified at 10:38:34, before that run.

### Static files from a bundle in a path with a space (D4)

`bun build src/ui/fake-door.ts --target=bun` went into a directory named `bundle test.XXXX`, with `src/ui/public`
copied beside it as `public/` (as W5's door bundle does). Run from there, the bundle answered 200 for `/drill`, `/`,
`/js/view.js`, `/css/drill.css`, `/favicon.svg` and `/phone/<token>`.

### The Pages scan page offline (site/sw.js)

Checked at 10:38 UTC with `site/` on a local static server (port 18095, standing in for GitHub Pages), Chromium
headless.

- The first visit registered `sw.js` (scope `/`) and cached exactly the seven shell files: `/`, `index.html`,
  `favicon.svg`, `config.json`, `css/base.css`, `css/page.css`, `js/scan.js`.
- With the static server stopped, a reload still rendered the page from the cache: the `tel:911` link, the label from
  the cached `config.json`, and the styles.
- A PIN submitted with no door reachable gave "The door did not answer." and showed the phone tree.
- The four tries were 1.2, 2.2 and 4.2 s apart (1, 2 and 4 s plus request time).
- Those tries went to `door_url` in `site/config.json`, which is `https://bg-door-b642d.sprites.app`. Each stopped at
  the CORS preflight: `OPTIONS` got no `access-control-allow-origin`. So the browser never sent a POST body: neither
  the fake door's test capability nor its PIN left the page.
- Consequence for Setup A: the Pages copy can reach the door only once the bg-door URL is public and the door itself
  answers `OPTIONS /api/scan` with the family's origin. Today the Sprites URL proxy answers the preflight first.

### Fix round: the scan page's tries and phone tree (commit 45897e4)

Checked at 11:24 to 11:27 UTC in Chromium (Playwright). The Pages site was assembled like `.github/workflows/pages.yml`
and served by a scratch Bun server. Its `config.json` named a local "door" that logs each request and never answers.
Each try (config.json or one POST) now gives up after 5 s, and the phone tree timer starts on the tap.

- **config.json at once, door silent** (tap at 11:24:39.147):
  - The door got `OPTIONS /api/scan` at +0.015, +6.014, +13.019 and +22.025 s: 5 s per try, then waits of 1, 2 and 4 s.
  - The phone tree showed at +10.011 s.
  - At +27.026 s the page said "The door did not answer.", hid "This page is still trying the door." and enabled
    the button again.
  - The page's own origin got no POST. Screenshot: `w4-screens/scan-360-door-silent.png`.
- **config.json 404** (tap at 11:25:36.217):
  - The tree and "This copy of the page does not know the family's door, so your PIN was not sent." showed at +12 ms.
  - Nothing went to the door or to the page's own `/api/scan`.
- **config.json held 25 s per request**, the verifier's case (tap at 11:25:52.550, 1.3 s after load):
  - The tree showed at +10.004 s.
  - The page's own config.json tries started at load, then 6.0, 13.0 and 22.0 s later. All four timed out.
  - The service worker's install had also asked for config.json. That copy came back when the hold ended (25 s), so
    the worker cached it.
  - The tap's second config.json try went through the worker. Its 3 s network wait ran out and the cached copy
    answered.
  - The door got its first `OPTIONS` at 11:26:19.252 (+26.7 s), then +6.0, +7.0 and +9.0 s apart.
  - "The door did not answer." came at +53.716 s. The tree was up the whole time from +10 s.

The same commit on hg-dev (Bun 1.4.4, `~/dev-w4`, synced with the §0 tar at 11:23:45 UTC) gave 228 pass, 0 fail,
2912 `expect()` calls and tsc exit 0. The laptop (Bun 1.4.5) gave the same counts.
