# The judges' note (draft 2, W7)

This is the answer to the form's last question ("Is there anything else you'd like the judges to know?"). Before
pasting it, fill in the two lists marked ⟨fill⟩ from the filmed take's checker output (`scratch/beats/…json`) and
from `docs/metrics/metrics.json`. Keep it under about 250 words.

---

Start with README.md: its table links each claim to the code, a test and a measurement.

Break Glass is three kinds of Sprite. The door checks the PIN, pages the family and creates one glass per incident. It
runs no model, and its token touches only bgx- names. The glass's only egress is api.sprites.dev, read back before the
binder arrives. It holds the binder in RAM and writes the ER sheet with code. Box answers only bgx-glass- names. The
desk knows the city and never touches Box. Only typed records cross between glass and desk, and the door checks each
one.

Live in the filmed take: ⟨fill: the connectors it used live⟩. Simulated: ⟨fill, or "nothing"⟩, labeled on screen.

What we do not claim:
- A memory cap. The memory policy is accepted but not enforced.
- Measured costs. They are estimates from each glass's cgroup `cpu.stat`.
- One glass per binder. With one Box connection a demo glass can call Box too, so the Box account sees only Demo
  Family while the public demo is open.
- Setup B, if filmed: the door is a laptop using `sprite api`, and the desk is our development Sprite, with open
  egress. It never sleeps.
- The org owner can exec into any Sprite. A taken-over door could create a glass, but every glass pages the family.

Every number in the video comes from `docs/metrics/metrics.json`, built from the door's ledger and the desk's records.
`scripts/beats.ts` fails unless every filmed beat fired in one run.
