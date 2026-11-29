> SYNTHETIC: fictional people. Made up for the Break Glass demo. Not medical advice.

# Demo data (W6)

Everything here is synthetic: the Demo Family, Dad's medicines, the doctors, the insurer and the IDs. Phone numbers
use 555-01xx. Medicare-style IDs start with `0`, which no real one does.

| Path | What it is |
|---|---|
| `family.demo.json` | The Demo Family's `family.json` (`V.family` + `familyIssues`). Demo PIN 4242. It has no fridge card: its capability hash has no known preimage |
| `binder/Demo Family/` | The current version of every binder file |
| `history/`, `edits/` | Older versions, and the content of the three scripted edits (`FAKE_EDIT_IDS`) |
| `binder.history.json` | Every version of every file: who made it, when, and which file above holds it |
| `binder.seed.json` | The fake Box's starting state (`V.fakeBoxSeed`), built from the history |
| `fixtures/removed-line/` | A second binder for W2: Mom deleted the warfarin line that the verified record still lists |
| `canaries.json` | 30 made-up facts with made-up drug names, planted in `medical/dad.md` and `medical/mom.md` |
| `decks/deck-0{1,2,3}.json` | Label decks as `DeckBody` (`V.deck`): deck-01 graduation (70 × `notify_relative`, p ≥ τ), deck-02 and deck-03 calibration (40 each, two per p decile). Every item's state leaves its step's need open, so code never decides it `not_needed` and the desk asks Jev the same question (BUILD_SPEC §3.3). **Their p is synthetic**: it stands in until Jev judges the same states. Each deck carries `namespace: "demo"` and `p_source: "synthetic"`, so the desk registers it but a synthetic-p deck never graduates a step (`deckScope`, BUILD_SPEC D39) |
| `decks/labels-synthetic.json` | Synthetic labels for tests only (yes with probability p; deck-01 at 68 of 70) |
| `scenarios/*.json` | Demo Family nights as `NeedsBody`, exactly what the glass compiles from `plan.md` at that version |
| `box-human-script.md` | The 20-minute script that makes the human versions in real Box, from people's own accounts |
| `real-family-template/` | A kit for a real family's binder: `SETUP.md` (the steps in Box), `plan.md` with the structured sections, `medical/person.md`, and a record with its verified source copy. Copy it out of the repo before filling it in |

Rebuild or check the generated files (a check needs no git, so it runs on hg-dev):

```
bun run src/demo/seed.ts build
bun run src/demo/seed.ts check   # exit 0 only if every rebuild is byte-identical to the committed file
bun run src/demo/decks.ts build | check
```

Check a real family's binder folder before anyone uploads it (plain-words problems and notes; exit 0 only with no
problems). It reads only the local folder, never Box:

```
bun run src/demo/seed.ts check-real ~/family-binder --family <path to family.json>
```

`family.demo.json` names the fake Box's user ids (`u-ben`, `u-ada`, `u-mom`). On real Box the glass can attribute a
plan.md edit only to a roster `box_user_id`, so a door on the gateway Box needs the people's own account ids
(`box-human-script.md`, "The Box user ids"):

```
bun run src/demo/seed.ts box-ids --connection <id>                  # on a test glass, after the human script
bun run src/demo/seed.ts box-family Ben=<id> Ada=<id> Mom=<id> > <file outside the repo>
bun run src/demo/seed.ts check-family <family.json> --box gateway   # exit 1 for this folder's family.demo.json
```

JSON has no comments. Files whose shape is a contract (`family.demo.json`, the seeds, the decks, the scenarios) stay
exactly in that shape, so every consumer validates them unchanged; the text inside the seeds carries the banner. W6's
own JSON formats lead with `"banner"` and `"synthetic": true`.
