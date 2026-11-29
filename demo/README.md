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
| `box-human-script.md` | The 20-minute script that makes the human versions in real Box, from people's own accounts |

Rebuild or check the seeds (the check needs no git, so it runs on hg-dev):

```
bun run src/demo/seed.ts build
bun run src/demo/seed.ts check   # exit 0 only if every rebuild is byte-identical to the committed file
```

JSON has no comments. Files whose shape is a contract (`family.demo.json`, the seeds) stay exactly in that shape, so
every consumer validates them unchanged; their text content carries the banner instead. W6's own JSON formats lead
with `"banner"` and `"synthetic": true`.
