/**
 * The sommelier, place validation, the web reader and the prep, offline. Store listings are shaped like the spike's
 * measured keyless reads (docs/facts/spike-city.md §2); Maps items like the scraperlink README and the spike's run.
 * SYNTHETIC: no item here is a real measurement.
 */
import { describe, expect, test } from "bun:test";
import { ApifyRunError, RUN_CEILING_USD, startRun, type ActorDetails, type ApifyRun, type StoreCandidate } from "../src/partners/apify.ts";
import { hoursFromStruct, openAt } from "../src/desk/hours.ts";
import { parseDayHours, placeRecord, weekHours, type RunMeta } from "../src/desk/places.ts";
import { keepRelevant, runPrep } from "../src/desk/prep.ts";
import { RUN_CAP_USD, chooseActor, estimateUsd, runWithFallback, scoreCard, sommelierCandidates, type RunPort, type StorePort } from "../src/desk/sommelier.ts";
import { readPageFacts, timesIn, verifiedFact, type ReaderPort } from "../src/desk/webreader.ts";
import type { PineconeRecord } from "../src/partners/pinecone.ts";
import { validateEnvelope, type JevPort } from "../src/shared/contracts.ts";
import { DEMO_CONFIG } from "./fixtures/desk/samples.ts";

const HOSP = DEMO_CONFIG.places[0]!;
const SUN_0207 = new Date("2026-11-29T08:07:00Z");

const cand = (fullName: string, over: Partial<StoreCandidate> = {}): StoreCandidate => ({
  fullName,
  title: "Google Maps Scraper",
  description: "Extract places with opening hours, ratings and coordinates.",
  isVerified: true,
  notice: "NONE",
  users30d: 2_582,
  rating: 4.86,
  reviews: 32,
  pricingModel: "PAY_PER_EVENT",
  events: [
    { name: "apify-actor-start", usd: 0.00005, primary: false },
    { name: "apify-default-dataset-item", usd: 0.0005, primary: true },
  ],
  inputProps: ["query", "latitude", "longitude", "radiusKm", "num", "reviews", "maxReviews"],
  ...over,
});
const CRAWLER = cand("compass/crawler-google-places", { title: "Google Maps Scraper", users30d: 48_922, rating: 4.71, reviews: 1822, events: [{ name: "place-scraped", usd: 0.004, primary: true }], inputProps: ["searchStringsArray", "customGeolocation", "maxCrawledPlacesPerSearch", "maxReviews"] });
const SCRAPERLINK = cand("scraperlink/google-maps-scraper");
const EXTRACTOR = cand("compass/google-maps-extractor", { title: "Google Maps Extractor", users30d: 1_550, reviews: 233, events: [{ name: "place-scraped", usd: 0.005, primary: true }], inputProps: ["searchStringsArray", "customGeolocation", "maxCrawledPlacesPerSearch", "scrapeContacts"] });
const ETSY = cand("someone/etsy-scraper", { title: "Etsy Scraper", description: "Products and shops." });
const WCC = cand("apify/website-content-crawler", { title: "Website Content Crawler", description: "Crawl websites and extract text content as Markdown for AI.", pricingModel: "FREE", events: [], users30d: 40_000, rating: 4.6, reviews: 300, inputProps: ["startUrls", "crawlerType", "maxCrawlDepth", "maxCrawlPages", "saveMarkdown"] });

const DETAILS: Record<string, ActorDetails> = {
  "compass/crawler-google-places": { minimalMaxTotalChargeUsd: 0.5, defaultMemoryMbytes: 1024, isDeprecated: false },
  "scraperlink/google-maps-scraper": { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: 128, isDeprecated: false },
  "compass/google-maps-extractor": { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: 1024, isDeprecated: false },
  "apify/website-content-crawler": { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: 4096, isDeprecated: false },
};
function store(): StorePort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async search(p) {
      calls.push(p.search ?? `@${p.username}`);
      if (p.username === "compass") return [CRAWLER, EXTRACTOR];
      if (p.search?.startsWith("google maps")) return [CRAWLER, SCRAPERLINK];
      if (p.search?.startsWith("website content")) return [WCC];
      return [ETSY];
    },
    async details(n) {
      return DETAILS[n] ?? null;
    },
  };
}

const run = (id: string, status: ApifyRun["status"] = "SUCCEEDED"): ApifyRun => ({ id, actId: "a", status, statusMessage: null, startedAt: "2026-11-29T10:00:00.000Z", finishedAt: null, defaultDatasetId: `ds${id}`, defaultKeyValueStoreId: "kv", runTimeSecs: 8.3, computeUnits: 0.0003, usageTotalUsd: 0.00005, memoryMbytes: 128, timeoutSecs: 120 });
function runs(items: Record<string, Array<Record<string, unknown>>>, fail: Set<string> = new Set()): RunPort & { started: Array<{ actor: string; caps: unknown; input: unknown }>; settled: string[] } {
  const started: Array<{ actor: string; caps: unknown; input: unknown }> = [];
  const settled: string[] = [];
  let n = 0;
  return {
    started,
    settled,
    async start(actor, input, caps) {
      started.push({ actor, caps, input });
      return run(`run${++n}${actor.split("/")[0]}`);
    },
    async wait(id) {
      if ([...fail].some((a) => id.endsWith(a))) throw new ApifyRunError(run(id, "TIMED-OUT"));
      return run(id);
    },
    async items(ds) {
      return items[Object.keys(items).find((k) => ds.includes(k)) ?? ""] ?? [];
    },
    async settle(id) {
      settled.push(id);
      return { runId: id, status: "SUCCEEDED", previousUsd: 0.00005, finalUsd: 0.00305, adjustmentUsd: 0.003 };
    },
  };
}

const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  title: "Night Owl Pharmacy",
  categoryName: "Pharmacy",
  address: "1 E Ontario St, Chicago, IL",
  location: { lat: 41.8932, lng: -87.6262 },
  placeId: "ChIJ-night-owl",
  googleMapsUrl: "https://www.google.com/maps/place/?q=place_id:ChIJ-night-owl",
  totalScore: 4.2,
  reviewsCount: 87,
  timezone: "America/Chicago",
  openingHoursDetailed: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((day) => ({ day, hours: ["Open 24 hours"] })),
  scrapedAt: "2026-11-29T10:00:00.000Z",
  ...over,
});
const META: RunMeta = { runId: "Gtn8zrRZ17VbvVcje", datasetId: "yyZsbeZT5GNOI2QiT", actorId: "scraperlink/google-maps-scraper", query: "24 hour pharmacy", fetchedAt: new Date("2026-11-29T10:00:00Z") };

describe("the feasibility gate and the score", () => {
  test("the Store favourite whose minimum cap is above ours is refused; the next feasible Actor with a recipe is chosen", async () => {
    const s = store();
    const c = await chooseActor(s, "places", "24 hour pharmacy near a hospital open tonight", "google maps pharmacy");
    expect(c.favourite?.actor).toBe("compass/crawler-google-places");
    expect(c.favourite?.feasible).toBe(false);
    expect(c.favourite?.reasons[0]).toBe(`minimum cap $0.5 above our $${RUN_CAP_USD}`);
    expect(c.chosen?.actor).toBe("scraperlink/google-maps-scraper");
    expect(c.cards.map((x) => [x.actor, x.feasible])).toEqual([
      ["scraperlink/google-maps-scraper", true],
      ["compass/google-maps-extractor", true],
      ["compass/crawler-google-places", false],
      ["someone/etsy-scraper", false],
    ]);
    // The need phrase, the tool query, the top developers' other Actors, then one details read per top candidate.
    expect(s.calls).toEqual(["24 hour pharmacy near a hospital open tonight", "google maps pharmacy", "@compass", "@scraperlink"]);
    const card = sommelierCandidates(c);
    expect(card.map((x) => [x.actor, x.feasible, x.note])).toEqual([
      ["scraperlink/google-maps-scraper", true, "chosen: about $0.00505 per run"],
      ["compass/crawler-google-places", false, "minimum cap $0.5 above our $0.1"],
      ["compass/google-maps-extractor", true, "fits the cap"],
    ]);
    const answer = { query_id: "l-1207-902", need: "pharmacy_24h", place: "hosp_02", kind: "places", candidates: card, source: "none", latency_ms: 1, cost_usd: 0, answer: null, actor: null, recipe: null };
    expect(validateEnvelope("desk_out", { v: 1, epoch: "0miixt9k0abc", seq: 1, kind: "logistics_answer", incident_id: null, from: "desk", at: "2026-11-29T10:00:00.000Z", body: answer }).issues).toEqual([]);
  });

  test("an unreadable minimum cap, a monthly rental or an expected cost above the cap is not feasible; a places tool needs hours", () => {
    expect(scoreCard(SCRAPERLINK, null, "places").reasons).toContain("minimum cap unreadable");
    expect(scoreCard(cand("x/rental", { pricingModel: "FLAT_PRICE_PER_MONTH" }), DETAILS["scraperlink/google-maps-scraper"]!, "places").reasons).toContain("monthly rental");
    expect(scoreCard(cand("x/dear", { events: [{ name: "place", usd: 0.05, primary: true }] }), DETAILS["scraperlink/google-maps-scraper"]!, "places").reasons[0]).toMatch(/expected \$0.5000 above the cap/);
    expect(scoreCard(cand("x/nohours", { description: "Fast places export." }), DETAILS["scraperlink/google-maps-scraper"]!, "places").parts.fit).toBeLessThan(1);
    expect(scoreCard(ETSY, DETAILS["scraperlink/google-maps-scraper"]!, "places").parts.fit).toBeLessThanOrEqual(0.3);
    // scraperlink for 10 results on FREE prices: 10 × $0.0005 + one start = $0.00505 (the spike's $0.0051).
    expect(estimateUsd(SCRAPERLINK, 128, 120)).toBeCloseTo(0.00505, 6);
    // A FREE Actor's usage is bounded by timeout × memory at $0.32 per CU.
    expect(estimateUsd(WCC, 1024, 60)).toBeCloseTo((60 / 3600) * 0.32, 6);
  });

  test("Apify caps: every run carries maxTotalChargeUsd ≤ $0.10 and a timeout; the module refuses a cap above its ceiling", async () => {
    const r = runs({ scraperlink: [item()] });
    const c = await chooseActor(store(), "places", "pharmacy", "google maps pharmacy");
    await runWithFallback(r, c, "places", { query: "24 hour pharmacy", lat: 41.8955, lng: -87.6208, radiusKm: 1.5, startUrls: [] }, 0.5);
    expect(r.started[0]!.caps).toEqual({ maxTotalChargeUsd: RUN_CAP_USD, timeoutSecs: 120, memoryMbytes: 128, maxItems: 10 });
    // Coordinates and a radius, never "near <landmark>" in the query string.
    expect(r.started[0]!.input).toMatchObject({ query: ["24 hour pharmacy"], latitude: 41.8955, longitude: -87.6208, radiusKm: 1.5, num: 10, reviews: false });
    await expect(startRun("x/y", {}, { maxTotalChargeUsd: RUN_CEILING_USD + 1, timeoutSecs: 60 })).rejects.toThrow();
  });

  test("one real fallback: a timed-out run hands the need to the next feasible Actor", async () => {
    const r = runs({ compass: [item()] }, new Set(["scraperlink"]));
    const c = await chooseActor(store(), "places", "pharmacy", "google maps pharmacy");
    const out = await runWithFallback(r, c, "places", { query: "24 hour pharmacy", lat: 41.8955, lng: -87.6208, radiusKm: 1.5, startUrls: [] });
    expect(out.attempts.map((a) => [a.actor, a.status])).toEqual([
      ["scraperlink/google-maps-scraper", "TIMED-OUT"],
      ["compass/google-maps-extractor", "SUCCEEDED"],
    ]);
    expect([out.card.actor, out.items.length]).toEqual(["compass/google-maps-extractor", 1]);
    const none = runs({}, new Set(["scraperlink", "compass"]));
    await expect(runWithFallback(none, c, "places", { query: "x", lat: 0, lng: 0, radiusKm: 1, startUrls: [] })).rejects.toThrow(/no places Actor answered/);
  });
});

describe("Actor output is validated in code before it becomes memory", () => {
  test("hours parse per day; an unparsed day is unknown; a store's pharmacy counter hours are kept beside the store's", () => {
    expect(parseDayHours("7 AM–10 PM")).toEqual([[420, 1320]]);
    expect(parseDayHours("11 AM–2:30 PM, 5–10 PM")).toEqual([[660, 870], [1020, 1320]]);
    expect(parseDayHours("10 PM–2 AM")).toEqual([[1320, 1560]]);
    expect(parseDayHours("Closed")).toEqual([]);
    expect(parseDayHours("by appointment")).toBeNull();
    const w = weekHours({ Sunday: "Open 24 hours", Monday: "by appointment" }, "America/Chicago")!;
    expect(w.daysKnown).toEqual([0]);
    const v = placeRecord(item({ serviceHours: { Pharmacy: { Sunday: "9 AM–5 PM", Saturday: "9 AM–5 PM" } } }), "pharmacy", HOSP, META);
    expect(v.ok).toBe(true);
    const rec = (v as { record: PineconeRecord }).record;
    expect(rec).toMatchObject({ _id: "gm-ChIJ-night-owl", kind: "pharmacy", synthetic: false, run_id: META.runId, fetched_at: "2026-11-29T10:00:00.000Z", valid_to: "2026-12-29T10:00:00.000Z" });
    expect(openAt(hoursFromStruct(String(rec.hours_struct))!, SUN_0207)).toBe(true);
    expect(openAt(hoursFromStruct(String(rec.pharmacy_hours_struct))!, SUN_0207)).toBe(false);
  });

  test("wrong category, too far, closed, no rating, no hours and no coordinates are refused, each with its reason", () => {
    const why = (over: Record<string, unknown>) => {
      const v = placeRecord(item(over), "pharmacy", HOSP, META);
      return v.ok ? "ok" : v.reason;
    };
    expect(why({ categoryName: "Medical clinic", categories: ["Medical clinic"] })).toBe('category "Medical clinic" is not pharmacy');
    expect(why({ location: { lat: 41.8786, lng: -87.6363 } })).toMatch(/^2\d{3} m away$/);
    expect(why({ permanentlyClosed: true })).toBe("flagged closed");
    expect(why({ totalScore: undefined, reviewsCount: 0 })).toBe("no rating or reviews");
    expect(why({ openingHoursDetailed: [], openingHours: undefined })).toBe("no hours that parse");
    expect(why({ location: undefined })).toBe("no name, coordinates or https url");
  });

  test("relevance: only a live Jev filters, on typed fields with no names or addresses", async () => {
    const recs = [1, 2].map((i) => (placeRecord(item({ placeId: `p${i}` }), "pharmacy", HOSP, META) as { record: PineconeRecord }).record);
    const seen: unknown[] = [];
    const live: JevPort = {
      backend: "live",
      judge: async () => Promise.reject(new Error("not used")),
      fanout: (async (state: unknown, items: unknown[], questionsFor: (it: unknown, i: number) => unknown) => {
        seen.push(state, ...items.map((it, i) => questionsFor(it, i)));
        return { items: items.map((it, index) => ({ item: it, index, answers: { relevant: { type: "noul", p: index === 0 ? 0.9 : 0.2 } } })), requests: 1, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, ms: 1, models: ["jev-1.14.0"] };
      }) as never,
    };
    expect((await keepRelevant(live, "pharmacy", recs, SUN_0207)).map((r) => r._id)).toEqual(["gm-p1"]);
    expect(JSON.stringify(seen)).not.toMatch(/Night Owl|Ontario/);
    expect(await keepRelevant({ ...live, backend: "fixtures" }, "pharmacy", recs, SUN_0207)).toHaveLength(2);
  });
});

describe("the web reader is copy-proof", () => {
  const page = { url: "https://www.example-hospital.org/visitors", text: "Welcome.\nVisiting hours are 8 a.m. to 8 p.m. daily for family.\nThe cafeteria on floor 2 is open from 6:30 a.m. to 7 p.m." };

  test("a fact is kept only if its quote is on the page and states both times", () => {
    expect(timesIn("open from 6:30 a.m. to 7 p.m., or until midnight")).toEqual(new Set([390, 1140, 0]));
    expect(verifiedFact("visiting_hours", { found: true, open: "08:00", close: "20:00", quote: "Visiting hours are 8 a.m. to 8 p.m. daily for family." }, page)).toMatchObject({ open: 480, close: 1200 });
    expect(verifiedFact("visiting_hours", { found: true, open: "08:00", close: "21:00", quote: "Visiting hours are 8 a.m. to 8 p.m. daily for family." }, page)).toBeNull();
    expect(verifiedFact("visiting_hours", { found: true, open: "08:00", close: "20:00", quote: "Visiting hours are 8 a.m. to 8 p.m. every day." }, page)).toBeNull();
    expect(verifiedFact("visiting_hours", { found: false, open: null, close: null, quote: "" }, page)).toBeNull();
  });

  test("readPageFacts keeps the first verified fact of each need across pages", async () => {
    const reader: ReaderPort = {
      async read(p) {
        return p.url.endsWith("visitors")
          ? { cafeteria_hours: { found: true, open: "06:30", close: "19:00", quote: "The cafeteria on floor 2 is open from 6:30 a.m. to 7 p.m." }, visiting_hours: { found: true, open: "08:00", close: "20:00", quote: "made up" } }
          : { cafeteria_hours: { found: false, open: null, close: null, quote: "" }, visiting_hours: { found: true, open: "09:00", close: "21:00", quote: "Visitors welcome 9 a.m. to 9 p.m." } };
      },
    };
    const facts = await readPageFacts([page, { url: "https://www.example-hospital.org/guide", text: "Visitors welcome 9 a.m. to 9 p.m." }], reader);
    expect(facts.map((f) => [f.need, f.open, f.close, f.url.split("/").at(-1)])).toEqual([
      ["cafeteria_hours", 390, 1140, "visitors"],
      ["visiting_hours", 540, 1260, "guide"],
    ]);
  });
});

describe("the prep", () => {
  test("validated records of every kind and page fact go into both indexes; each run is capped at budget / runs and settled after 15 s", async () => {
    const r = runs({ scraperlink: [item(), item({ placeId: "far", location: { lat: 41.87, lng: -87.65 } })], apify: [{ url: "https://www.example-hospital.org/visitors", markdown: "Visiting hours are 8 a.m. to 8 p.m. daily for family." }] });
    const upserts: Array<[string, string, number]> = [];
    const slept: number[] = [];
    const reader: ReaderPort = { read: async () => ({ cafeteria_hours: { found: false, open: null, close: null, quote: "" }, visiting_hours: { found: true, open: "08:00", close: "20:00", quote: "Visiting hours are 8 a.m. to 8 p.m. daily for family." } }) };
    const report = await runPrep({
      place: HOSP,
      namespace: "demo",
      placeName: "Example Hospital",
      kinds: ["pharmacy"],
      pageUrls: ["https://www.example-hospital.org/visitors"],
      store: store(),
      runs: r,
      reader,
      jev: null,
      upsert: async (index, ns, recs) => void upserts.push([index, ns, recs.length]),
      sleep: async (ms) => void slept.push(ms),
      now: () => new Date("2026-11-29T10:00:00Z"),
    });
    expect(r.started.map((s) => [s.actor, (s.caps as { maxTotalChargeUsd: number }).maxTotalChargeUsd])).toEqual([
      ["scraperlink/google-maps-scraper", 0.025],
      ["apify/website-content-crawler", 0.025],
    ]);
    expect(report.steps.map((s) => [s.need, s.chosen, s.items, s.kept, s.refused])).toEqual([
      ["pharmacy", "scraperlink/google-maps-scraper", 2, 1, { "more than 2 km away": 1 }],
      ["page_facts", "apify/website-content-crawler", 1, 1, {}],
    ]);
    expect(report.steps[0]!.favourite).toEqual({ actor: "compass/crawler-google-places", feasible: false, reason: "minimum cap $0.5 above our $0.025" });
    expect(upserts).toEqual([
      ["bg-city-dense", "demo", 2],
      ["bg-city-sparse", "demo", 2],
    ]);
    expect([slept, r.settled.length, report.cost_usd, report.records]).toEqual([[15_000], 2, 0.0061, 2]);
    await expect(runPrep({ place: HOSP, namespace: "spike-live", placeName: "x", kinds: [], pageUrls: [], store: store(), runs: r, reader: null, jev: null })).rejects.toThrow(/namespace/);
  });
});
