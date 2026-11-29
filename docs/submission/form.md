# Google Form answers (draft 2, W7)

The form's ten fields are in `docs/facts/submission-form.md`. It is due 11:59 PM Pacific on Sunday 29 November
(07:59 UTC Monday); we aim to submit by 02:00 UTC. Fields 1–3 and 9 are personal: the user fills them in, and they
never go into this repo.

| # | Field | Answer |
|---|---|---|
| 1 | Your name | the user |
| 2 | Email address | the user |
| 3 | Fly.io account email, if different | the user |
| 4 | What is your agent called? | Break Glass |
| 5 | What does your agent do? | below |
| 6 | Which Sprites connectors did you use? | below: only the ones the filmed take used live |
| 7 | Link to your code | the GitHub repo, made public first (§11 Q7) |
| 8 | Link to your demo | the hosted video |
| 9 | Link to your post tagging @flydotio | the user posts `post.md`, then pastes its link |
| 10 | Anything else for the judges? | `judges-note.md`, filled in |

## 5. What does your agent do?

> Break Glass is an emergency agent for one family. Scanning the card on the fridge pages everyone on call and
> creates one Sprite for that incident. The Box connector answers only Sprites named bgx-glass-…, and one exists only
> during an incident. Resolve deletes it, so between incidents nothing can open the binder.

If Box was simulated in the take, replace the last two sentences with: "It holds the binder in RAM with no internet
but the Sprites API, and Resolve deletes it."

## 6. Which Sprites connectors did you use?

List a connector only if the filmed take used it live. A simulated one goes in the judges' note instead. Check each
against the take:

| Connector | Who calls it | Used live when |
|---|---|---|
| Box | the glass | the checker's `access_during` row reads 200 and the ER sheet has a Box file id |
| Pushover | bg-door's pager (Setup A only) | the take's pages show backend `pushover` |
| TypeSafe (Jev) | the desk | the desk ran with `BG_JEV=live` and its ledger has Jev calls in the take |
| Pinecone | the desk (lessons, city memory) | the `lessons` event and the logistics answer came from the desk |
| Apify | the desk (one capped live run) | the logistics card showed a live run |
| Anthropic | the desk | the desk's ledger has Anthropic calls in the take |

The door's ledger holds only the door's own calls (Pushover). The desk's calls are in the desk's ledger, whose
records `./break-glass report --from-desk` pulls into `docs/metrics/metrics.json`. Check Pinecone, Apify, Anthropic and
TypeSafe there.

## Before you submit

- Open the code link and the video link in a private window. Both must work without signing in.
- The README's claims table links only to files that exist in the public repo.
- `docs/submission/captions.md` says "Complete" and has no "SYNTHETIC" line.
