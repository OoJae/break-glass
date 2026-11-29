# Break Glass brand

The brand is the thing itself: the red key box by the door that says BREAK GLASS, an ER intake form, a kitchen at
2 a.m. One red. One loud moment per page. Everything else quiet and exact.

The live brand sheet is `/brand.html` on the door (`src/ui/public/brand.html`). The marketing pages are
`/home.html`, `/how.html` and `/proof.html`.

## Files

| File | What it is |
|---|---|
| `logo.svg` | The lockup (glyph + wordmark) for Night backgrounds. The wordmark is Big Shoulders Display 800, converted to paths |
| `logo-on-paper.svg` | The lockup with a Night wordmark, for Form Paper |
| `wordmark.svg`, `wordmark-on-paper.svg` | The wordmark alone |
| `glyph.svg` | The mark: a pane in a square red frame, split by one crack; the right piece has dropped a little |
| `favicon-brand.svg` | The glyph tuned for 16 px (wider crack, thinner frame) |
| `og-image.png` | The 1200 × 630 share image, rendered from `og-template.html` by `render-og.cjs` |
| `tokens.css` | The design tokens alone (the site serves them, with `@font-face`, as `/css/brand.css`) |
| `build/` | The scripts that made the assets: `build_brand.py` (glyph and logo SVGs), `build_fonts.py` (font subsets), `grain.py` (the background grain), `qr.mjs` (the card's QR code), `motion-entry.mjs` (the GSAP + Lenis bundle) |

Copies the pages use live in `src/ui/public/img/` (`img/brand/*.svg`, `img/favicon-brand.svg`, `img/og-image.png`).

Rebuild:

```
python3 docs/brand/build/build_brand.py "<BigShouldersDisplay[wght].ttf>" docs/brand      # needs fontTools and hb-shape
python3 docs/brand/build/build_fonts.py <dir with the google/fonts TTFs> src/ui/public/fonts
node docs/brand/render-og.cjs [path to @playwright/test]
```

## Color

| Name | Hex | Token | Role |
|---|---|---|---|
| Night | `#0E0F11` | `--night` | The page background, with 3–4% grain (`/img/grain.png`). Never on panels |
| Enamel Red | `#D7261E` | `--enamel` | The only accent: the box frame, the crack, the primary action. Never a background wash, never small text |
| Form Paper | `#F3EFE6` | `--paper` | Ink on Night, and light panels (the ER sheet, plan.md, the fridge card) |
| Glass | `#A9C7CB` | `--glass` | Only the pane, the shards and the glass computer (Sprite names, live states). Usually translucent |
| Graphite | `#8B9097` | `--graphite` | Secondary text and rules on Night. On Paper use `--graphite-ink` `#5C6168` |

Contrast: Paper on Night 16.7:1 · Glass on Night 10.7:1 · Graphite on Night 6.0:1 · Graphite ink on Paper 5.4:1 ·
Paper on Enamel 4.4:1 (large bold only: buttons are 19 px+, weight 800) · white on Enamel 5.0:1 · Enamel on Night 3.8:1
(never text).

## Type

- **Big Shoulders Display** (display): made for the City of Chicago's signage. Uppercase, weight 800, line height 0.9,
  tracking −0.01em. Hero `clamp(3.5rem, 11vw, 12rem)`.
- **Big Shoulders Stencil Display**: only on the box, for the stenciled capitals on the frame.
- **Public Sans** (body): the US government's face for civic forms. `clamp(1rem, 1.05vw, 1.2rem)`, line height 1.6.
- **Martian Mono** (utility): timestamps, ledger lines, Sprite names, numbers. Labels 12 px uppercase, +0.1em.

All four are self-hosted Latin subsets in `src/ui/public/fonts` (licenses in `OFL.txt` there).

## Logo rules

- Use the lockup whole. Smallest: 120 px wide; below that, the glyph alone (it reads at 16 px).
- Clear space: the glyph's frame width on every side.
- Never stretch, recolor, outline, animate, or set the logo on Enamel Red.

## Motion

- One loud thing per page. On the home page: the pane cracks, shatters and reveals the glass computer as you scroll,
  then the shards fly back and the pane seals at Resolve.
- Move only `transform` and `opacity`. Easing `--ease-out` (GSAP `expo.out`). Headlines rise by line from a mask,
  once, when they reach 85% of the viewport. Buttons press to 0.97 with an inset shadow in 0.2 s.
- Between pages, a red enamel shutter (`@view-transition { navigation: auto; }`).
- `prefers-reduced-motion`: no smooth scroll, no pinning, no scrubbing; the pane is shown already broken open.

## Voice

Write from the visitor's side, for someone with an aging parent at 2 a.m. and for an engineer checking every claim:
plain verbs, sentence case, specific. "Call 911 first" comes before anything else a family must do. Every number comes
from `docs/metrics/metrics.json` or a facts file, with its n. Say the family is made up wherever its records appear.
No version numbers from Box; no real phones in the public demo.

## Bringing the app pages into the brand

Load `/css/brand.css` before each page's own stylesheet (`<link rel="stylesheet" href="/css/brand.css">`), then remap
`base.css` and `drill.css` tokens; no layout or `data-testid` changes are needed.

| Existing token | Brand value |
|---|---|
| `--bg` | `var(--night)` (and `body { background: url("/img/grain.png") 0 0 / 128px repeat, var(--night); }`) |
| `--card` / `--card-2` | `var(--night-raised)` / `#1B1E22` |
| `--ink` / `--muted` / `--line` | `var(--paper)` / `var(--graphite)` / `var(--rule)` |
| `--good`, `--strip-open` | `var(--glass)` (open, live, armed, measured) |
| `--focus` | `var(--glass)` |
| `--sans` / `--mono` | `var(--font-body)` / `var(--font-mono)` |
| `--radius` | `var(--radius-card)`; the drill's 14px panels can stay |
| `--strip`, `--term` | `var(--night-sunk)` |

Components:

- `button.primary`, `.start button`, `.call911` → the alarm button: Enamel background, `--enamel-deep` border,
  Form Paper text in `--font-display` 800 uppercase at 1.2 rem+, `letter-spacing: 0.045em`, radius 4px, inset
  highlight `inset 0 1px 0 rgb(255 255 255 / .24), inset 0 -2px 0 rgb(0 0 0 / .22)`, and
  `:active { transform: scale(.97); box-shadow: inset 0 3px 7px rgb(0 0 0 / .5); }`. Keep one red button per view: on
  the scan page that is "Call 911 first"; make "Page everyone on call" a Form Paper button (Paper background, Night text).
- `h1` → `--font-display`, weight 800, uppercase, line height 0.9. Panel `h2` labels → `--font-mono`, 0.75 rem,
  tracking 0.1em, Graphite.
- `.computer.role-glass`, `.computer .name` for a glass → `--glass` border and text (the only Glass on the page);
  `.state-gone .name` keeps its strike-through in Graphite.
- Timestamps (`.page-time`, `.access-row time`, timeline times) → Martian Mono with `font-variant-numeric:
  tabular-nums`.
- Phone inbox messages (`.inbox .msg`, `.msg`) → the site's `.pager` look: `#1E2125` at 92%, 1px Graphite border at
  22%, radius 16px.
- The ER sheet and `plan.md` views, if shown → `.paper`: Form Paper, Night ink, mono labels, ruled rows, no grain.
