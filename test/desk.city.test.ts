/** City memory: rrf, open-now in code, and the lookup (RRF over both indexes, rerank only on disagreement). */
import { describe, expect, test } from "bun:test";
import { ledger } from "../src/core/ledger.ts";
import { CITY_INDEX, CityMemoryError, MAX_DISTANCE_M, lookupMemory, margin, rrf, type CityIndex, type MemoryQuery } from "../src/desk/city.ts";
import { hoursFromStruct, hoursToday, localClock, openAt, openAtLocal } from "../src/desk/hours.ts";
import type { MetadataValue, SearchQuery, SearchResult } from "../src/partners/pinecone.ts";
import { validateEnvelope } from "../src/shared/contracts.ts";
import { DEMO_CONFIG } from "./fixtures/desk/samples.ts";

const SUN_0207 = new Date("2026-11-29T08:07:00Z"); // Sunday 02:07 in Chicago
const H24 = JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0, 1, 2, 3, 4, 5, 6], periods: [0, 1, 2, 3, 4, 5, 6].map((d) => [d, 0, 1440]), always_open: true });
const DAYTIME = JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0, 1, 2, 3, 4, 5, 6], periods: [0, 1, 2, 3, 4, 5, 6].map((d) => [d, 420, 1320]), always_open: false });

describe("rrf", () => {
  test("score is Σ 1/(k + rank); ties go to the better best rank, then to the first list", () => {
    expect(rrf([["a", "b", "c"], ["b", "a", "d"]]).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    expect(rrf([["x"], ["x"]])[0]!.score).toBeCloseTo(2 / 61, 12);
    expect(rrf([["x"], ["x"]], 1)[0]!.score).toBeCloseTo(1, 12);
    expect(rrf([["a", "b"], []]).map((r) => r.id)).toEqual(["a", "b"]);
    expect(rrf([["a", "a", "b"]])).toEqual([
      { id: "a", score: 1 / 61 },
      { id: "b", score: 1 / 63 },
    ]);
    expect(rrf([])).toEqual([]);
  });

  test("a document ranked well in both lists beats one ranked first in only one", () => {
    expect(rrf([["solo", "both"], ["both", "other"]]).map((r) => r.id)[0]).toBe("both");
  });
});

describe("open now is computed in code, and unknown stays unknown", () => {
  test("stored hours parse; anything else reads as unknown (null)", () => {
    expect(hoursFromStruct(H24)?.periods.length).toBe(7);
    for (const bad of ["{", "null", JSON.stringify({ v: 2 }), JSON.stringify({ v: 1, tz: "Mars/Olympus", days_known: [], periods: [] }), JSON.stringify({ v: 1, tz: "UTC", days_known: [9], periods: [] }), JSON.stringify({ v: 1, tz: "UTC", days_known: [1], periods: [[1, 600, 500]] })]) {
      expect(hoursFromStruct(bad)).toBeNull();
    }
  });

  test("2026-11-29T08:07Z is Sunday 02:07 in Chicago; a 24-hour place is open, a 7 AM–10 PM place is closed", () => {
    expect(localClock(SUN_0207, "America/Chicago")).toEqual({ d: 0, m: 127 });
    expect(openAt(hoursFromStruct(H24)!, SUN_0207)).toBe(true);
    expect(openAt(hoursFromStruct(DAYTIME)!, SUN_0207)).toBe(false);
    expect(hoursToday(hoursFromStruct(DAYTIME)!, SUN_0207)).toBe("7 AM–10 PM");
    expect(hoursToday(hoursFromStruct(H24)!, SUN_0207)).toBe("Open 24 hours");
  });

  test("past midnight carries into the next day; a missing day is unknown, a closed day is closed", () => {
    const fri = { periods: [{ d: 5, open: 1320, close: 1560 }], daysKnown: [5, 6] };
    expect([openAtLocal(fri, 6, 60), openAtLocal(fri, 6, 180), openAtLocal(fri, 2, 600)]).toEqual([true, false, null]);
    const weekdays = hoursFromStruct(JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0, 1, 6], periods: [[1, 540, 1080]], always_open: false }))!;
    expect([hoursToday(weekdays, SUN_0207), openAt(weekdays, SUN_0207)]).toEqual(["Closed", false]);
    const unknownSunday = hoursFromStruct(JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [1], periods: [[1, 540, 1080]], always_open: false }))!;
    expect([hoursToday(unknownSunday, SUN_0207), openAt(unknownSunday, SUN_0207)]).toEqual([null, null]);
  });

  test("an unknown yesterday makes the early hours unknown, and yesterday's span past midnight shows in today's hours", () => {
    // Sunday known (9 AM–5 PM), Saturday unknown: a Saturday span past midnight could still cover 02:07.
    const satUnknown = hoursFromStruct(JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0], periods: [[0, 540, 1020]] }))!;
    expect([openAt(satUnknown, SUN_0207), hoursToday(satUnknown, SUN_0207)]).toEqual([null, "9 AM–5 PM"]);
    // Saturday 10 PM–3 AM covers Sunday 02:07; Sunday has no spans of its own.
    const lateSat = hoursFromStruct(JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0, 6], periods: [[6, 1320, 1620]] }))!;
    expect([openAt(lateSat, SUN_0207), hoursToday(lateSat, SUN_0207)]).toEqual([true, "until 3 AM"]);
    const lateSatAndDay = hoursFromStruct(JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0, 6], periods: [[6, 1320, 1620], [0, 540, 1020]] }))!;
    expect(hoursToday(lateSatAndDay, SUN_0207)).toBe("until 3 AM, 9 AM–5 PM");
    const sunEmptySatUnknown = hoursFromStruct(JSON.stringify({ v: 1, tz: "America/Chicago", days_known: [0], periods: [] }))!;
    expect([openAt(sunEmptySatUnknown, SUN_0207), hoursToday(sunEmptySatUnknown, SUN_0207)]).toEqual([null, null]);
  });
});

// ---------------------------------------------------------------------------------------------
// The lookup, against a fake index
// ---------------------------------------------------------------------------------------------

type Fields = Record<string, MetadataValue>;
const rec = (id: string, over: Fields = {}): { id: string; fields: Fields } => ({
  id,
  fields: {
    text: `${id} text`,
    name: `Pharmacy ${id}`,
    address: "1 Demo Ave, Chicago, IL",
    lat: 41.8957,
    lng: -87.6197,
    hours_struct: H24,
    source_url: `https://www.google.com/maps/place/${id}`,
    run_id: "Gtn8zrRZ17VbvVcje",
    dataset_id: "yyZsbeZT5GNOI2QiT",
    fetched_at: "2026-11-29T02:19:57.000Z",
    valid_to: "2026-12-29T02:19:57.000Z",
    actor_id: "scraperlink/google-maps-scraper",
    ...over,
  },
});

function fakeIndex(dense: Array<{ id: string; fields: Fields }>, sparse: Array<{ id: string; fields: Fields }>, rerankOrder: number[] = []) {
  const calls: Array<{ index: string; namespace: string; q: SearchQuery }> = [];
  let reranks = 0;
  const result = (hits: typeof dense): SearchResult => ({ hits: hits.map((h, i) => ({ ...h, score: 0.9 - i * 0.1 })), usage: { readUnits: 1, embedTokens: 5, rerankUnits: 0 }, ms: 5 });
  const index: CityIndex = {
    async search(i, namespace, q) {
      calls.push({ index: i, namespace, q });
      return result(i === CITY_INDEX.dense ? dense : sparse);
    },
    async rerank(_q, docs) {
      reranks++;
      return { order: rerankOrder.length ? rerankOrder : docs.map((_, i) => i), units: 1 };
    },
  };
  return { index, calls, reranks: () => reranks };
}

const Q: MemoryQuery = { query_id: "l-1207-902", need: "pharmacy_24h", place: DEMO_CONFIG.places[0]!, namespace: "demo", now: SUN_0207, rerankBudget: 5 };

describe("city memory lookup", () => {
  test("both indexes are searched in the session's namespace, filtered to real, unexpired records of the need's kind", async () => {
    const f = fakeIndex([rec("a")], [rec("a")]);
    const r = await lookupMemory(f.index, Q);
    expect(f.calls.map((c) => [c.index, c.namespace])).toEqual([
      [CITY_INDEX.dense, "demo"],
      [CITY_INDEX.sparse, "demo"],
    ]);
    expect(f.calls[0]!.q.filter).toEqual({ $and: [{ kind: { $eq: "pharmacy" } }, { synthetic: { $eq: false } }, { valid_to_ts: { $gte: Math.floor(SUN_0207.getTime() / 1000) } }] });
    expect([r.searches, r.rerank_units, f.reranks()]).toEqual([2, 0, 0]);
    expect(r.answer.source).toBe("memory");
    expect(r.answer.answer).toMatchObject({ name: "Pharmacy a", open_now: true, hours_today: "Open 24 hours", run_id: "Gtn8zrRZ17VbvVcje", fetched_at: "2026-11-29T02:19:57.000Z" });
    expect(r.answer.answer!.distance_km).toBeLessThan(0.2);
    expect([r.answer.kind, r.answer.actor, r.answer.candidates, r.answer.cost_usd]).toEqual(["places", "scraperlink/google-maps-scraper", [], 0]);
    const env = { v: 1, epoch: "0miixt9k0abc", seq: 1, kind: "logistics_answer", incident_id: "1207", from: "desk", at: "2026-11-29T08:07:16Z", body: r.answer };
    expect(validateEnvelope("desk_out", env).issues).toEqual([]);
  });

  test("rerank runs only when the top hits disagree, within the budget, and its order wins", async () => {
    const dis = fakeIndex([rec("a"), rec("b")], [rec("b"), rec("a")], [1, 0]);
    const r = await lookupMemory(dis.index, Q);
    expect([dis.reranks(), r.rerank_units, r.answer.answer!.name]).toEqual([1, 1, "Pharmacy b"]);
    const broke = fakeIndex([rec("a"), rec("b")], [rec("b"), rec("a")], [1, 0]);
    const nb = await lookupMemory(broke.index, { ...Q, rerankBudget: 0 });
    expect([broke.reranks(), nb.answer.answer!.name]).toEqual([0, "Pharmacy a"]);
  });

  test("a failed rerank keeps the fused RRF order and spends nothing", async () => {
    const f = fakeIndex([rec("a"), rec("b")], [rec("b"), rec("a")]);
    const failing: CityIndex = { search: f.index.search, rerank: async () => Promise.reject(new Error("gateway 503")) };
    const r = await lookupMemory(failing, Q);
    expect([r.rerank_units, r.answer.source, r.answer.answer!.name]).toEqual([0, "memory", "Pharmacy a"]);
  });

  test("a record with no known distance is not an answer", async () => {
    const nowhere = rec("nowhere", { lat: "?", lng: "?" });
    const f = fakeIndex([nowhere], [nowhere]);
    expect((await lookupMemory(f.index, Q)).answer.source).toBe("none");
  });

  test("open now beats closed; the pharmacy counter's hours beat the store's", async () => {
    const closedNow = rec("day", { hours_struct: DAYTIME });
    const f = fakeIndex([closedNow, rec("night")], [closedNow, rec("night")]);
    expect((await lookupMemory(f.index, Q)).answer.answer!.name).toBe("Pharmacy night");
    const counterClosed = rec("store", { pharmacy_hours_struct: DAYTIME });
    const g = fakeIndex([counterClosed], [counterClosed]);
    expect((await lookupMemory(g.index, Q)).answer.answer).toMatchObject({ open_now: false, hours_today: "7 AM–10 PM" });
  });

  test("records too far away, without an https source, without a fetch time or flagged closed are never answers", async () => {
    const far = rec("far", { lat: 41.8786, lng: -87.6363, distance_m: 2218 });
    const bad = [far, rec("http", { source_url: "http://example.com" }), rec("nofetch", { fetched_at: "yesterday" }), rec("gone", { closed_flag: true })];
    const f = fakeIndex(bad, bad);
    const r = await lookupMemory(f.index, Q);
    expect([r.answer.source, r.answer.answer, r.answer.actor]).toEqual(["none", null, null]);
    expect(MAX_DISTANCE_M).toBe(2000);
  });

  test("a record whose source URL is longer than an answer can carry (300) is never an answer", async () => {
    const long = rec("long", { source_url: `https://www.google.com/maps/search/${"a".repeat(270)}` });
    expect(String(long.fields.source_url).length).toBe(305);
    const f = fakeIndex([long], [long]);
    const r = await lookupMemory(f.index, Q);
    expect([r.answer.source, r.answer.answer]).toEqual(["none", null]);
    const ok = await lookupMemory(fakeIndex([rec("short")], [rec("short")]).index, Q);
    expect(ok.answer.answer?.source_url).toBe("https://www.google.com/maps/place/short");
  });

  test("an empty namespace answers none; needs city memory does not hold answer none without a search; spike namespaces are refused", async () => {
    const f = fakeIndex([], []);
    expect((await lookupMemory(f.index, Q)).answer.source).toBe("none");
    const g = fakeIndex([rec("a")], [rec("a")]);
    const taxi = await lookupMemory(g.index, { ...Q, need: "taxi" });
    expect([taxi.answer.source, taxi.answer.kind, taxi.searches, g.calls.length]).toEqual(["none", "places", 0, 0]);
    const vh = await lookupMemory(g.index, { ...Q, need: "visiting_hours" });
    expect([vh.answer.kind, vh.searches, (g.calls[0]!.q.filter as { $and: unknown[] }).$and[0]]).toEqual(["page_facts", 2, { kind: { $eq: "visiting_hours" } }]);
    await expect(lookupMemory(g.index, { ...Q, namespace: "spike-live" })).rejects.toThrow(/namespace/);
  });

  test("margin: runner-up over winner, per list", () => {
    expect(margin({ hits: [{ id: "a", score: 0.5, fields: {} }, { id: "b", score: 0.4835, fields: {} }] })).toBe(0.967);
    expect(margin({ hits: [{ id: "a", score: 0.5, fields: {} }] })).toBeNull();
  });

  test("one index failing leaves the other to answer alone (no rerank); both failing throws CityMemoryError", async () => {
    const failing = (bad: ReadonlySet<string>, f = fakeIndex([rec("a"), rec("b")], [rec("b"), rec("a")])): CityIndex & { reranks: () => number } => ({
      search: (i, ns, q) => (bad.has(i) ? Promise.reject(new Error("The operation was aborted.")) : f.index.search(i, ns, q)),
      rerank: f.index.rerank,
      reranks: f.reranks,
    });
    const denseDown = failing(new Set([CITY_INDEX.dense]));
    const rows: string[] = [];
    const on = (r: { summary: string }) => rows.push(r.summary);
    ledger().on("row", on);
    try {
      const r = await lookupMemory(denseDown, Q);
      // Sparse alone ranks b first; the indexes cannot disagree with one list, so nothing is reranked.
      expect([r.answer.source, r.answer.answer?.name, r.searches, r.rerank_units, denseDown.reranks()]).toEqual(["memory", "Pharmacy b", 1, 0, 0]);
      expect(rows.at(-1)).toBe("city pharmacy_24h in demo: 0+2 hits, dense failed (dense: The operation was aborted.), sparse alone → answer");
      const both = failing(new Set([CITY_INDEX.dense, CITY_INDEX.sparse]));
      await expect(lookupMemory(both, Q)).rejects.toBeInstanceOf(CityMemoryError);
      expect(rows.at(-1)).toMatch(/^city pharmacy_24h in demo: both indexes failed \(dense: The operation was aborted\.; sparse: The operation was aborted\.\)$/);
    } finally {
      ledger().off("row", on);
    }
  });
});
