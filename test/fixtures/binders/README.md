# Synthetic family binders

Twenty made-up emergency binders, shaped like the `Family Binder/` folder that Break Glass reads.
**Everyone and everything in them is fictional**: people, doctors, hospitals, insurers, ID numbers
and phone numbers. Not medical advice.

- Medicare-style numbers start with `0`, which no real Medicare Beneficiary Identifier does.
- Phone numbers use `555-0100` to `555-0199`, the range reserved for fiction.
- The insurers (Harborview Mutual, Cedar Plains Health, Lakeshore Senior Care, Northgate Benefit
  Trust, "State Medicaid") are invented. The medicines and strengths are realistic so that the
  extraction task is realistic.

## Layout

```
b01-brennan/
  plan.md            who to phone, in what order, on weekdays and weekends (plain family words)
  medical/dad.md     one file per person: medicines, allergies, conditions, doctors, insurance
  gold.json          the right answers (BinderGold in scripts/bench-models.ts)
```

There are 20 binders. Ten have one medical file and ten have two, for 30 medical files in all.

## How they were made

`scripts/gen-binders.ts` writes the **facts first**, from seeded code: which medicines at which
strength, which IDs, and who is on call in what order. The gold is therefore exact by construction.
Claude then wrote the messy prose around those facts through `src/partners/anthropic.ts`: Haiku 5.5
for the medical notes and Sonnet 5.5 for the plans. Code checked that every gold value appears
verbatim and that no medicine outside the facts was invented. Failing drafts were rewritten with the
problems listed. `test/binders.test.ts` re-checks all of this on every `bun test`.

Every plan was then read by hand against its gold order. One sentence was edited: the dated update in
`b04-lindqvist/plan.md` said Ada should be called last "on every day, not just weekends", although the weekend rule
drops her. It now says weekdays only. The gold did not change. Re-running the generator rewrites the prose, so
re-check by hand after regenerating. The facts and gold are reproducible; the prose is not.

## Planted traps

Medical notes (`gold.json` → `people[].distractors`):
- **Stopped medicines**: replaced by another drug, with the old strength still written.
- **Old strengths**: a dose changed. Either the list still shows the old strength and a later
  note from another relative corrects it, or the note says "was X, now Y" inline.
- **Not-allergies**: side effects, intolerances or dislikes the note says are not allergies.
- **Other numbers**: group numbers, RxBIN/PCN, hospital MRNs and prescription numbers next to the
  real member IDs, plus every doctor's phone number.

Plans (`gold.json` → `plan.tricks`):
- `weekend_same`, `weekend_swap`, `weekend_front`, `weekend_drop`, `weekend_extra_person` and
  `weekend_explicit`: the weekend order is stated relative to the weekday order, or explicitly.
- `update_front`, `update_last` and `update_remove`: a dated UPDATE at the bottom changes the
  order. The final order is never written out.
- `struck_line`: a `~~struck-through~~` old line about someone who moved away.
- `not_called_person`: someone named in the plan who must not be phoned.
- `nicknames`: people appear under nicknames ("Benji", "Aunt Ruthie").

`plan.roster` lists everyone the plan names, including people who must not be called, as the door's
enrolled roster would. `weekday` and `weekend` are the final call orders, first to last.

## Used by

- `scripts/bench-models.ts`: the local-model benchmark (results in `docs/facts/model-bench.md`).
- Any test of the ER-sheet renderer or the plan compiler can load these through `loadBinders()`.
