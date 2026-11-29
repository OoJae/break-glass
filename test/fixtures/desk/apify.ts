/**
 * SYNTHETIC Apify fakes for the desk tests: Store listings shaped like the spike's keyless reads
 * (docs/facts/spike-city.md §2), and Maps items shaped like the scraperlink README and the spike's run.
 */
import { ApifyRunError, type ActorDetails, type ApifyRun, type StoreCandidate } from "../../../src/partners/apify.ts";
import type { RunPort, StorePort } from "../../../src/desk/sommelier.ts";

export const cand = (fullName: string, over: Partial<StoreCandidate> = {}): StoreCandidate => ({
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
export const CRAWLER = cand("compass/crawler-google-places", { title: "Google Maps Scraper", users30d: 48_922, rating: 4.71, reviews: 1822, events: [{ name: "place-scraped", usd: 0.004, primary: true }], inputProps: ["searchStringsArray", "customGeolocation", "maxCrawledPlacesPerSearch", "maxReviews"] });
export const SCRAPERLINK = cand("scraperlink/google-maps-scraper");
export const EXTRACTOR = cand("compass/google-maps-extractor", { title: "Google Maps Extractor", users30d: 1_550, reviews: 233, events: [{ name: "place-scraped", usd: 0.005, primary: true }], inputProps: ["searchStringsArray", "customGeolocation", "maxCrawledPlacesPerSearch", "scrapeContacts"] });
export const ETSY = cand("someone/etsy-scraper", { title: "Etsy Scraper", description: "Products and shops." });
export const WCC = cand("apify/website-content-crawler", { title: "Website Content Crawler", description: "Crawl websites and extract text content as Markdown for AI.", pricingModel: "FREE", events: [], users30d: 40_000, rating: 4.6, reviews: 300, inputProps: ["startUrls", "crawlerType", "maxCrawlDepth", "maxCrawlPages", "saveMarkdown"] });

export const DETAILS: Record<string, ActorDetails> = {
  "compass/crawler-google-places": { minimalMaxTotalChargeUsd: 0.5, defaultMemoryMbytes: 1024, isDeprecated: false },
  "scraperlink/google-maps-scraper": { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: 128, isDeprecated: false },
  "compass/google-maps-extractor": { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: 1024, isDeprecated: false },
  "apify/website-content-crawler": { minimalMaxTotalChargeUsd: null, defaultMemoryMbytes: 4096, isDeprecated: false },
};
export function store(): StorePort & { calls: string[] } {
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

export const run = (id: string, status: ApifyRun["status"] = "SUCCEEDED"): ApifyRun => ({ id, actId: "a", status, statusMessage: null, startedAt: "2026-11-29T10:00:00.000Z", finishedAt: null, defaultDatasetId: `ds${id}`, defaultKeyValueStoreId: "kv", runTimeSecs: 8.3, computeUnits: 0.0003, usageTotalUsd: 0.00005, memoryMbytes: 128, timeoutSecs: 120 });
export function runs(items: Record<string, Array<Record<string, unknown>>>, fail: Set<string> = new Set()): RunPort & { started: Array<{ actor: string; caps: unknown; input: unknown }>; settled: string[] } {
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

export const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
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
