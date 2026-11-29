# The judges' note (draft 1, W7)

This is the answer to the form's last question ("Is there anything else you'd like the judges to know?"). Before
pasting it, fill in the two lists marked ⟨fill⟩ from the filmed take's checker output (`scratch/beats/…json`) and
from `docs/metrics/metrics.json`. Keep it under about 250 words.

---

Start with README.md. Its table links every claim to the code that makes it true, the test that checks it, and the
measurement behind it.

Break Glass is three kinds of Sprite. The door checks the PIN, pages the family and creates one glass per incident. It
runs no model, and its token can only touch names that start with bgx-. The glass gets egress to api.sprites.dev only,
read back before the binder arrives. It holds the binder in RAM and writes the ER sheet with code. The Box connector
answers only bgx-glass- names. The desk knows the city and the family's lessons, and never touches Box. Only typed
records (enums, bounded numbers, ids) cross between glass and desk, and the door checks each one.

Live in the filmed take: ⟨fill: the connectors the take used, for example Box, Pushover, Pinecone, Apify⟩.
Simulated: ⟨fill, or "nothing"⟩. Simulated shots say so on screen.

What we do not claim:
- No memory cap. The memory policy is accepted but not enforced.
- Costs are estimates from each glass's cgroup `cpu.stat`, read before the delete. Sprites usage read 0 for our org.
- Setup B, if that is what we filmed: the door runs on a laptop through `sprite api`, and the desk is our development
  Sprite, which has open egress and never sleeps.
- The org owner can exec into any Sprite. A door that was taken over could make a glass, but each glass it makes
  pages the family.

Every number in the video comes from `docs/metrics/metrics.json`, which is generated from the door's ledger and the
desk's own records.
`scripts/beats.ts` fails unless every filmed beat fired in one run.
