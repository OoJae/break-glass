/**
 * The Apify sommelier (BUILD_SPEC §5 W3, D19; docs/facts/spike-city.md §2): which Store Actor answers a need tonight,
 * within our spend cap.
 *
 *   1. Two keyless Store searches: the need phrase (it surfaced 0 places tools for 5/5 needs in the spike) and a tool
 *      query ("google maps <kind>" for places, "website content crawler" for page facts).
 *   2. A keyless /v2/acts/{id} read for the top candidates: the Actor's minimum cap. The feasibility gate refuses an
 *      Actor whose minimum cap is above ours (its start would fail), whose price is unknown or above the cap, or that is
 *      a monthly rental.
 *   3. A score on five criteria (verified 0.10, 30-day users 0.20, rating 0.15, price 0.20, schema fit 0.35).
 *   4. The run goes to the best feasible Actor we have an input recipe for. If its run fails or times out, the next
 *      feasible one runs instead: that, or the Store favourite refused at our cap, is the fallback the card shows.
 * Store titles and descriptions are third-party text: they are only matched with regexes, never given to a model.
 */
import { actorDetails, ApifyRunError, datasetItems, settleRunCost, startRun, storeCandidates, waitForRun, type ActorDetails, type ApifyRun, type CostSettlement, type RunCaps, type StoreCandidate } from "../partners/apify.ts";
import { displayText, type LogisticsAnswer } from "../shared/contracts.ts";

/** BUILD_SPEC §0 rule 8: each run's maxTotalChargeUsd ≤ $0.10 unless the Actor's minimum is higher (then skip it). */
export const RUN_CAP_USD = 0.1;
export const RESULT_LIMIT = 10;
/** Our Apify plan tier: event prices differ by tier (FREE start events cost up to 100× more, MEASURED). */
export const APIFY_TIER = "FREE";
/** Apify's list price of one compute unit, used to bound a FREE Actor's platform usage (timeout × memory). */
const CU_USD = 0.32;
export const WEIGHTS = { verified: 0.1, users: 0.2, rating: 0.15, price: 0.2, fit: 0.35 } as const;

export type NeedClass = "places" | "page_facts";

export interface RunQuery {
  /** places: the kind phrase ("24 hour pharmacy"), never "near <landmark>". page_facts: unused. */
  query: string;
  lat: number;
  lng: number;
  radiusKm: number;
  /** page_facts: the hospital's own pages. */
  startUrls: string[];
}
export interface Recipe {
  cls: NeedClass;
  memoryMbytes: number;
  timeoutSecs: number;
  input(q: RunQuery): Record<string, unknown>;
}

/** Input recipes the desk can fill. Result limit 10; reviews, images and contacts off; coordinates, not a landmark. */
export const RECIPES: Readonly<Record<string, Recipe>> = {
  "scraperlink/google-maps-scraper": {
    cls: "places",
    memoryMbytes: 128, // its actorDefinition pins 128 MB; Apify clamped a 2048 MB request to it (MEASURED)
    timeoutSecs: 120,
    input: (q) => ({ query: [q.query], latitude: q.lat, longitude: q.lng, radiusKm: q.radiusKm, num: RESULT_LIMIT, hl: "en", gl: "us", placeDetails: true, reviews: false, maxReviews: 0, includeImages: false, includeImageAuthors: false, maxImages: 0, popularTimes: false, skipClosedPlaces: true }),
  },
  "compass/google-maps-extractor": {
    cls: "places",
    memoryMbytes: 1024,
    timeoutSecs: 120,
    input: (q) => ({ searchStringsArray: [q.query], customGeolocation: { type: "Point", coordinates: [q.lng, q.lat], radiusKm: q.radiusKm }, maxCrawledPlacesPerSearch: RESULT_LIMIT, language: "en", scrapeContacts: false, skipClosedPlaces: true }),
  },
  "apify/website-content-crawler": {
    cls: "page_facts",
    memoryMbytes: 1024,
    timeoutSecs: 60,
    input: (q) => ({ startUrls: q.startUrls.map((url) => ({ url })), crawlerType: "cheerio", maxCrawlDepth: 1, maxCrawlPages: 8, saveMarkdown: true, proxyConfiguration: { useApifyProxy: true } }),
  },
};

export interface Card {
  actor: string;
  score: number;
  parts: { verified: number; users: number; rating: number; price: number; fit: number };
  est_usd: number | null;
  min_cap_usd: number | null;
  feasible: boolean;
  reasons: string[];
  has_recipe: boolean;
  /** The Store's pricing model (M7 grades a rental wrong whatever the score). */
  pricing: StoreCandidate["pricingModel"];
}

/** The Store, keyless (live) or a fixture (tests). */
export interface StorePort {
  search(params: { search?: string; username?: string }): Promise<StoreCandidate[]>;
  details(fullName: string): Promise<ActorDetails | null>;
}
export function apifyStore(actor = "desk"): StorePort {
  return { search: (p) => storeCandidates(p, { tier: APIFY_TIER, actor }), details: (n) => actorDetails(n, { actor }) };
}

/** Expected charge of one run: pay-per-event at our tier (start events per GB), or a FREE Actor's usage bound. */
export function estimateUsd(c: Pick<StoreCandidate, "pricingModel" | "events">, memoryMbytes: number, timeoutSecs: number): number | null {
  const gb = memoryMbytes / 1024;
  if (c.pricingModel === "PAY_PER_EVENT") {
    return c.events.reduce((t, e) => t + (e.name === "apify-actor-start" ? e.usd * Math.max(1, Math.ceil(gb)) : e.primary || e.name === "apify-default-dataset-item" ? e.usd * RESULT_LIMIT : 0), 0);
  }
  if (c.pricingModel === "FREE") return (timeoutSecs / 3600) * gb * CU_USD;
  return null;
}

/** Schema fit for the need's class, from the title (Store categories are noisy, MEASURED) and input property names. */
export function schemaFit(c: Pick<StoreCandidate, "title" | "description" | "inputProps">, cls: NeedClass): number {
  const has = (re: RegExp) => c.inputProps.some((p) => re.test(p));
  const text = `${c.title} ${c.description}`;
  const checks =
    cls === "places"
      ? [
          /google maps|\bmaps\b|\bplaces\b|local business/i.test(c.title) && !/\breviews?\b|\bphotos?\b|\bemails?\b/i.test(c.title),
          has(/^(searchStringsArray|query|queries|search|searchTerms?|keywords?)$/i),
          has(/^(customGeolocation|latitude|lat|locationQuery|location)$/i),
          has(/^(maxCrawledPlacesPerSearch|maxCrawledPlaces|maxResults|maxItems|num|limit)$/i),
          /opening hours|business hours|hours of operation/i.test(text),
          !has(/review/i) || has(/^(maxReviews|reviews)$/i),
        ]
      : [/website content|content crawler|web ?crawler/i.test(c.title), has(/^startUrls$/i), has(/^(maxCrawlPages|maxPages|maxRequestsPerCrawl)$/i), has(/^(maxCrawlDepth|maxDepth)$/i), /markdown|text content|clean text/i.test(text)];
  const frac = checks.filter(Boolean).length / checks.length;
  return checks[0] ? frac : Math.min(frac, 0.3);
}

export function scoreCard(c: StoreCandidate, det: ActorDetails | null, cls: NeedClass, capUsd = RUN_CAP_USD): Card {
  const recipe = RECIPES[c.fullName];
  const memory = recipe?.memoryMbytes ?? det?.defaultMemoryMbytes ?? 1024;
  const est = estimateUsd(c, memory, recipe?.timeoutSecs ?? 120);
  const bayes = ((c.rating ?? 0) * c.reviews + 4 * 20) / (c.reviews + 20); // shrunk toward 4.0 with the weight of 20 reviews
  const parts = {
    verified: c.isVerified && c.notice === "NONE" && !det?.isDeprecated ? 1 : 0,
    users: r3(clamp01(Math.log10(1 + c.users30d) / Math.log10(1 + 50_000))),
    rating: r3(clamp01((bayes - 3) / 2)),
    price: est === null ? 0 : r3(clamp01(1 - est / capUsd)),
    fit: r3(schemaFit(c, cls)),
  };
  const reasons: string[] = [];
  if (det === null) reasons.push("minimum cap unreadable");
  else if (det.minimalMaxTotalChargeUsd !== null && det.minimalMaxTotalChargeUsd > capUsd) reasons.push(`minimum cap $${det.minimalMaxTotalChargeUsd} above our $${capUsd}`);
  if (c.pricingModel === "FLAT_PRICE_PER_MONTH") reasons.push("monthly rental");
  if (est === null) reasons.push("price unknown");
  else if (est > capUsd) reasons.push(`expected $${est.toFixed(4)} above the cap`);
  if (parts.fit < 0.6) reasons.push(`schema fit ${parts.fit}`);
  const score = r3(WEIGHTS.verified * parts.verified + WEIGHTS.users * parts.users + WEIGHTS.rating * parts.rating + WEIGHTS.price * parts.price + WEIGHTS.fit * parts.fit);
  return { actor: c.fullName, score, parts, est_usd: est === null ? null : Number(est.toFixed(6)), min_cap_usd: det?.minimalMaxTotalChargeUsd ?? null, feasible: reasons.length === 0, reasons, has_recipe: recipe?.cls === cls, pricing: c.pricingModel };
}

export interface Choice {
  /** Feasible first, then by score. */
  cards: Card[];
  /** The Store favourite: the Store's own first hit for the tool query, refused when it does not fit our cap. */
  favourite: Card | null;
  /** The Actor that runs: the best feasible card with an input recipe for this class. */
  chosen: Card | null;
}

/** Search by the need phrase and the tool query, expand to the top developers' other Actors, read details, score. */
export async function chooseActor(store: StorePort, cls: NeedClass, needPhrase: string, toolQuery: string, capUsd = RUN_CAP_USD): Promise<Choice> {
  const pool = new Map<string, StoreCandidate>();
  const add = (cs: StoreCandidate[]) => cs.forEach((c) => pool.has(c.fullName) || pool.set(c.fullName, c));
  const [raw, tool] = await Promise.all([store.search({ search: needPhrase }), store.search({ search: toolQuery })]);
  add(raw);
  add(tool);
  // A developer's other Actors: text search never ranks some of them (compass/google-maps-extractor, MEASURED).
  const devs = [...new Set(tool.slice(0, 3).map((c) => c.fullName.split("/")[0]!))];
  for (const cs of await Promise.all(devs.map((username) => store.search({ username })))) add(cs);
  const prelim = [...pool.values()].map((c) => ({ c, s: scoreCard(c, { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: null, isDeprecated: false }, cls, capUsd).score })).sort((a, b) => b.s - a.s);
  const top = [...new Set([...(tool[0] ? [tool[0]] : []), ...prelim.slice(0, 6).map((x) => x.c)])];
  const details = await Promise.all(top.map((c) => store.details(c.fullName)));
  const scored = top.map((c, i) => scoreCard(c, details[i] ?? null, cls, capUsd));
  const cards = [...scored].sort((a, b) => Number(b.feasible) - Number(a.feasible) || b.score - a.score);
  const favourite = tool[0] ? (scored.find((c) => c.actor === tool[0]!.fullName) ?? null) : null;
  return { cards, favourite, chosen: cards.find((c) => c.feasible && c.has_recipe) ?? null };
}

/** The sommelier card on a logistics_answer: up to 3 candidates, each with its score, feasibility and one plain note. */
export function sommelierCandidates(choice: Choice): LogisticsAnswer["candidates"] {
  const shown = [...new Set([choice.chosen, choice.favourite, ...choice.cards].filter((c): c is Card => c !== null))].slice(0, 3);
  return shown.map((c) => ({
    actor: c.actor,
    score: c.score,
    feasible: c.feasible,
    note: displayText(c === choice.chosen ? `chosen: about $${(c.est_usd ?? 0).toFixed(5)} per run` : !c.feasible ? (c.reasons[0] ?? "not feasible") : c.has_recipe ? "fits the cap" : "fits the cap; no input recipe here yet", 120),
  }));
}

// ---------------------------------------------------------------------------------------------
// Runs, with one real fallback
// ---------------------------------------------------------------------------------------------

/** The Apify runs API (live through the gateway; a fake in tests). */
export interface RunPort {
  start(actor: string, input: unknown, caps: RunCaps): Promise<ApifyRun>;
  wait(runId: string, timeoutMs: number): Promise<ApifyRun>;
  items(datasetId: string, limit: number): Promise<Array<Record<string, unknown>>>;
  /** Re-read a finished run ≥ 15 s after it ended and book the cost correction (98% of a PPE run's cost, MEASURED). */
  settle(runId: string): Promise<CostSettlement>;
}
export function apifyRuns(actor = "desk"): RunPort {
  return {
    start: (a, input, caps) => startRun(a, input, caps, { actor }),
    wait: (id, timeoutMs) => waitForRun(id, { timeoutMs, actor }),
    items: (ds, limit) => datasetItems<Record<string, unknown>>(ds, { limit, actor }),
    settle: (id) => settleRunCost(id, { actor }),
  };
}

export interface Attempt {
  actor: string;
  run_id: string | null;
  status: string;
  ms: number;
}
export interface RunOutcome {
  card: Card;
  run: ApifyRun;
  items: Array<Record<string, unknown>>;
  attempts: Attempt[];
  /** Wall time from the start request to items in hand, for the run that answered. */
  ms: number;
}

/**
 * Run the first feasible card with a recipe; on a failed or timed-out run, the next one (at most `maxAttempts`). Every
 * run is capped at `capUsd`, never more than RUN_CAP_USD. Throws when no attempt succeeds.
 */
export async function runWithFallback(runs: RunPort, choice: Choice, cls: NeedClass, q: RunQuery, capUsd = RUN_CAP_USD, maxAttempts = 2): Promise<RunOutcome> {
  const attempts: Attempt[] = [];
  const cap = Math.min(capUsd, RUN_CAP_USD);
  for (const card of choice.cards.filter((c) => c.feasible && c.has_recipe).slice(0, maxAttempts)) {
    const recipe = RECIPES[card.actor]!;
    const t0 = performance.now();
    let runId: string | null = null;
    try {
      const started = await runs.start(card.actor, recipe.input(q), { maxTotalChargeUsd: cap, timeoutSecs: recipe.timeoutSecs, memoryMbytes: recipe.memoryMbytes, maxItems: RESULT_LIMIT });
      runId = started.id;
      const run = await runs.wait(started.id, (recipe.timeoutSecs + 60) * 1000);
      const items = await runs.items(run.defaultDatasetId, RESULT_LIMIT);
      const ms = Math.round(performance.now() - t0);
      attempts.push({ actor: card.actor, run_id: run.id, status: run.status, ms });
      return { card, run, items, attempts, ms };
    } catch (err) {
      attempts.push({ actor: card.actor, run_id: runId, status: err instanceof ApifyRunError ? err.status : "ERROR", ms: Math.round(performance.now() - t0) });
      if (!(err instanceof ApifyRunError)) throw Object.assign(err as Error, { attempts });
    }
  }
  throw Object.assign(new Error(`no ${cls} Actor answered (${attempts.map((a) => `${a.actor} ${a.status}`).join("; ") || "none feasible"})`), { attempts });
}


// ---------------------------------------------------------------------------------------------
// M7, shrunk: three arms over about ten needs, scored by code against a fixed answer key (keyless reads, no run)
// ---------------------------------------------------------------------------------------------

export interface ArmNeed {
  need: string;
  cls: NeedClass;
  /** How a family member would say it: the "first search result" arm searches the Store with this. */
  phrase: string;
  /** The sommelier's tool query. */
  tool: string;
}
/** Ten needs across both kinds (BUILD_SPEC §5 W3 "M7, shrunk"). */
export const M7_NEEDS: readonly ArmNeed[] = [
  { need: "pharmacy_24h", cls: "places", phrase: "24 hour pharmacy near the hospital", tool: "google maps pharmacy" },
  { need: "parking", cls: "places", phrase: "hospital parking tonight", tool: "google maps parking" },
  { need: "hotel_near", cls: "places", phrase: "hotel near the hospital", tool: "google maps hotel" },
  { need: "urgent_care", cls: "places", phrase: "urgent care open now", tool: "google maps urgent care" },
  { need: "pet_boarding", cls: "places", phrase: "pet boarding tonight", tool: "google maps pet boarding" },
  { need: "grocery_24h", cls: "places", phrase: "grocery store open all night", tool: "google maps grocery store" },
  { need: "gas_station_24h", cls: "places", phrase: "24 hour gas station", tool: "google maps gas station" },
  { need: "laundromat", cls: "places", phrase: "laundromat near me", tool: "google maps laundromat" },
  { need: "visiting_hours", cls: "page_facts", phrase: "hospital visiting hours", tool: "website content crawler" },
  { need: "cafeteria_hours", cls: "page_facts", phrase: "hospital cafeteria hours", tool: "website content crawler" },
];
/** The fixed-generic arm: the Store's favourite Maps Actor, used for every need whatever its kind. */
export const FIXED_ACTOR = "compass/crawler-google-places";
/**
 * M7's answer key, fixed before any arm runs and independent of the sommelier's own score: the Actors whose output
 * carries what the need requires. Places: Google Maps place records (name, coordinates, category, opening hours) from
 * a search around coordinates, the shape places.ts validates (docs/facts/spike-city.md §2-3). Page facts: the text of
 * the pages it is given (the hospital's own). An Actor not listed is wrong even if it would run.
 *
 * Every RECIPES Actor is on this key, and the sommelier picks only feasible recipe Actors, so its arm grades right
 * whenever it picks: that is by construction (W3P2-ACC-05), and metrics.ts publishes it as m7.runnable_pick with a note
 * saying so. The key grades the two naive arms; the sommelier's picks are graded by outcome (m7.needs_answered).
 */
export const M7_ANSWER_KEY: Readonly<Record<NeedClass, readonly string[]>> = {
  places: ["scraperlink/google-maps-scraper", "compass/google-maps-extractor", "compass/crawler-google-places", "microworlds/crawler-google-places"],
  page_facts: ["apify/website-content-crawler", "apify/rag-web-browser"],
};

export interface ArmPick {
  actor: string | null;
  /** Right: on the answer key for this kind of need, and Apify will run it for us at our cap (no rental, minimum cap). */
  right: boolean;
  /** Why it is wrong; null when right. */
  reason: string | null;
}
export interface ArmRow {
  need: string;
  cls: NeedClass;
  sommelier: ArmPick;
  first_result: ArmPick;
  fixed: ArmPick;
}

/**
 * Score one pick against the answer key. Besides the key, only facts Apify states count: the Actor's minimum cap
 * (/v2/acts, keyless) and whether it is a monthly rental. The sommelier's schema-fit and price estimates do not.
 */
export function gradePick(actor: string | null, cls: NeedClass, pricing: StoreCandidate["pricingModel"] | null, det: ActorDetails | null, capUsd = RUN_CAP_USD): ArmPick {
  const wrong = (reason: string): ArmPick => ({ actor, right: false, reason });
  if (actor === null) return wrong("no candidate");
  if (!M7_ANSWER_KEY[cls].includes(actor)) return wrong(`not on the ${cls.replace("_", " ")} answer key`);
  if (pricing === "FLAT_PRICE_PER_MONTH") return wrong("monthly rental");
  if (det === null) return wrong("minimum cap unreadable");
  if (det.minimalMaxTotalChargeUsd !== null && det.minimalMaxTotalChargeUsd > capUsd) return wrong(`minimum cap $${det.minimalMaxTotalChargeUsd} above our $${capUsd}`);
  return { actor, right: true, reason: null };
}

export async function evaluateArms(store: StorePort, needs: readonly ArmNeed[] = M7_NEEDS): Promise<ArmRow[]> {
  const [owner] = FIXED_ACTOR.split("/");
  const fixedCand = (await store.search({ username: owner! })).find((c) => c.fullName === FIXED_ACTOR) ?? null;
  const fixedDet = fixedCand ? await store.details(FIXED_ACTOR) : null;
  const rows: ArmRow[] = [];
  for (const n of needs) {
    const choice = await chooseActor(store, n.cls, n.phrase, n.tool);
    const chosen = choice.chosen;
    const first = (await store.search({ search: n.phrase }))[0] ?? null;
    const [chosenDet, firstDet] = await Promise.all([chosen ? store.details(chosen.actor) : null, first ? store.details(first.fullName) : null]);
    rows.push({
      need: n.need,
      cls: n.cls,
      sommelier: gradePick(chosen?.actor ?? null, n.cls, chosen?.pricing ?? null, chosenDet),
      first_result: gradePick(first?.fullName ?? null, n.cls, first?.pricingModel ?? null, firstDet),
      fixed: gradePick(fixedCand ? FIXED_ACTOR : null, n.cls, fixedCand?.pricingModel ?? null, fixedDet),
    });
  }
  return rows;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;
