# The judges' note (draft 2, W7)

This is the answer to the form's last question ("Is there anything else you'd like the judges to know?"). Before
pasting it, fill in the two lists marked ⟨fill⟩ from the filmed take's checker output (`scratch/beats/…json`) and
from `docs/metrics/metrics.json`. Keep it under about 250 words. If the take used Pushover while the README's I-27
row still says "Not yet true of Pushover", add this line to the list: "Pushover call rows: until the pager scopes them,
the door's Pushover calls for a family's incident are public ledger rows (counts and times, no names)."

---

Try it live: https://bg-door-b642d.sprites.app/drill (demo PIN 4242). A real Sprite is created for your demo, reads a
made-up family's binder from real Box, and is deleted when you tap Resolve. One demo runs at a time, 12 an hour. The
site: https://bg-door-b642d.sprites.app/home.

Start with README.md: its table links each claim to the code, a test and a measurement.

Break Glass is three kinds of Sprite. The door checks the PIN, pages the family and creates one glass per incident. It
runs no model, and its token touches only bgx- names. The glass's only egress is api.sprites.dev, read back before the
binder arrives. It holds the binder in RAM and writes the ER sheet with code. Box answers only bgx-glass- names. The
desk knows the city and never touches Box. Only typed records cross between glass and desk, and the door checks each
one.

Live in the filmed take (Setup A, incident 2252): Box, TypeSafe (Jev) and Pinecone. Simulated: nothing. Pushover is
connected and test-paged our two phones, but the take used the page's own phones; no Apify run happened in the take.

What we do not claim:
- A memory cap: the memory policy is accepted but not enforced.
- Measured costs: they are estimates from each glass's `cpu.stat`.
- One glass per binder: one Box connection serves demo glasses too, so the Box account sees only Demo Family.
- Box versions: the free Box plans show only who saved a file last.
- Safety from a taken-over door: it could create a glass with its token, nothing would page anyone, and the reaper
  deletes it after 30 minutes at the earliest, or never. The org owner can exec into any Sprite.

Every number in the video comes from `docs/metrics/metrics.json`, and `scripts/beats.ts` fails unless every filmed
beat fired in one run.
