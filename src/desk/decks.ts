/**
 * Label decks deployed to the desk (BUILD_SPEC §3.2, D39): <root>/decks/<deck_id>.json, each a DeckBody (V.deck). W5's
 * `deploy desk` copies W6's demo decks there; the desk's own tabletop batch writes Jev-judged decks there too. The desk
 * registers every deck at start and publishes a deck again only when its file changed.
 *
 * deckScope() decides what a deck's labels can do: they count in the deck's namespace, and toward graduation only when
 * p_source is "jev" (a recorded Jev judgment of exactly the item's state). Labels on synthetic-p decks are stored but
 * never graduate a step.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PATTERNS, V, type DeckBody } from "../shared/contracts.ts";

export interface LoadedDeck {
  deck: DeckBody;
  sha256: string;
}
export interface DeckProblem {
  file: string;
  issues: string[];
}

const DECK_FILE_RE = new RegExp(`${PATTERNS.deckId.slice(0, -1)}\\.json$`);

/** Every <deck_id>.json in `dir` that passes V.deck and whose deck_id matches its file name. A missing dir is empty. */
export function loadDecks(dir: string): { decks: LoadedDeck[]; problems: DeckProblem[] } {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return { decks: [], problems: [] };
  }
  const decks: LoadedDeck[] = [];
  const problems: DeckProblem[] = [];
  for (const file of names) {
    if (!DECK_FILE_RE.test(file)) {
      problems.push({ file, issues: [`file name does not match deck-NN.json`] });
      continue;
    }
    let bytes: Buffer;
    let raw: unknown;
    try {
      bytes = readFileSync(join(dir, file));
      raw = JSON.parse(bytes.toString("utf8"));
    } catch (err) {
      problems.push({ file, issues: [`not JSON: ${(err as Error).message.slice(0, 120)}`] });
      continue;
    }
    const checked = V.deck.check(raw);
    if (!checked.ok) problems.push({ file, issues: checked.issues.slice(0, 5) });
    else if (`${checked.value.deck_id}.json` !== file) problems.push({ file, issues: [`deck_id ${checked.value.deck_id} in ${file}`] });
    else decks.push({ deck: checked.value, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return { decks, problems };
}
