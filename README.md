# Break Glass

An emergency agent for one family, built on Fly.io Sprites for Hacksgiving 2026.

Status: under construction. This page describes the design the code is being built to. The claims → code table, where
every claim links to a file, a test and a measurement, comes with the submission.

Scanning the card on the fridge and typing the family PIN pages everyone on call and creates one computer for this
incident, named `bgx-glass-<r|d>-<id>`. The Box connector is granted only to names that start with `bgx-glass-`
(`docs/BUILD_SPEC.md` §2.7), so that computer is the only one that can open the family's binder. When the emergency is
resolved, the glass is deleted, and no computer can open the binder again until the next scan.

## The three computers

| Computer | What it does | What it cannot do |
|---|---|---|
| **door** | Checks the PIN, pages the family, creates and deletes glasses, and carries typed records between glass and desk | It runs no model and never touches Box |
| **glass** (one per incident) | Copies the binder into RAM, writes the ER sheet with code, and can answer questions with a local model | Its egress is `api.sprites.dev` only, set from outside and read back before the binder arrives |
| **desk** | Knows the city and the family's lessons: logistics, the autonomy dial, memory in Pinecone | It never touches Box. The cloud connectors answer only Sprites labeled `bg-desk` |

Only typed records cross between glass and desk: enums, bounded numbers and ids (`src/shared/contracts.ts`,
`src/shared/airlock-io.ts`).

## Setups

| | Setup A | Setup B |
|---|---|---|
| Door | `bg-door`, with a token that can only touch `bgx-` names | the laptop, through `sprite api` |
| Desk | `bgx-desk` | `hg-dev` |
| Pages | Pushover (once it is added) and on-page phones | on-page phones |

**Setup B caveats.**
- The desk shares `hg-dev`, the development Sprite. It has unrestricted egress, it is never restored, and it never sleeps.
- `hg-dev` also holds the builders' working copies, which include synthetic test fixtures. Before the desk's disclosure
  probe runs, the synthetic medical files are removed from them (`~/dev-*/demo/canaries.json` and
  `~/dev-*/test/fixtures/binders`).
- The laptop door is not a Sprite, so it cannot make the door's own Box call. Its access row reads "laptop: not a Sprite".

## Layout

- `src/door/`, `src/glass/`, `src/desk/`: the three programs. `src/ui/`: the `/drill` page and its server. `src/cli/`: `./break-glass`.
- `src/shared/`: the contracts every boundary is checked against.
- `scripts/beats.ts`: the beat checker (below).
- `docs/BUILD_SPEC.md`: the build spec. `docs/facts/`: what we measured on the platform.

## Run the checks

```
bun test
bunx tsc --noEmit -p .
```

The beat checker drives one demo through the door's public API and event stream. It fails unless every beat the demo
video shows fires in that run, and it writes a timings JSON:

```
bun run scripts/beats.ts --door http://localhost:8090 --setup B
```
