/** The desk's metric records (SYNTHETIC inputs): fixture-backed numbers are marked synthetic, and the report passes V.metrics. */
import { describe, expect, test } from "bun:test";
import type { AuditReport } from "../src/desk/audit.ts";
import { ARM_NOTES, deskMetrics, type MetricInputs } from "../src/desk/metrics.ts";
import type { PrepReport } from "../src/desk/prep.ts";
import { M7_ANSWER_KEY, RECIPES } from "../src/desk/sommelier.ts";
import { V } from "../src/shared/contracts.ts";

const NOW = new Date("2026-11-29T11:00:00Z");
const AUDIT = { v: 1, generated_at: "2026-11-29T10:11:35.470Z", canaries: 30, max_similarity: 0.1996, max_at: null, positive_min: 0.6127, baseline_max: 0.1996, exact_hits: 0, exact: [], threshold: 0.4627, pass: true, namespaces: [], searches: 240, ms: 20440 } as AuditReport;
const step = (need: string, run_ms: number | null, items: number, kept: number) => ({ need, cls: "places" as const, chosen: "scraperlink/google-maps-scraper", favourite: null, candidates: [], attempts: [], run_ms, items, kept, refused: {}, relevance: "not checked (Jev not live)" as const });
const PREP = { v: 1, generated_at: "2026-11-29T10:21:00.000Z", namespace: "demo", place: "hosp_02", budget_usd: 0.05, cap_per_run_usd: 0.01, steps: [step("pharmacy", 6004, 0, 0), step("parking", 7317, 9, 9), step("hotel", 19900, 6, 0), step("urgent_care", 6193, 4, 4)], records: 13, runs: [], cost_usd: 0.0155 } as PrepReport;
const inputs = (over: Partial<MetricInputs> = {}): MetricInputs => ({ jev: { calls: 3, synthetic_calls: 3, cost_usd: 0, p50_ms: 2, p95_ms: 3 }, lookups_ms: [947, 1524, 486], audit: AUDIT, prep: [PREP], probes: null, now: NOW, ...over });

describe("desk metrics", () => {
  test("a Jev bill from the fixtures backend is synthetic; live Pinecone and Apify numbers are not", () => {
    const r = deskMetrics(inputs());
    expect(V.metrics.check(r).issues).toEqual([]);
    const by = Object.fromEntries(r.records.map((x) => [x.key, x]));
    expect([by["m6.jev_calls"]!.synthetic, by["m6.jev_calls"]!.note]).toEqual([true, "3 of 3 calls answered by fixtures (generated or replayed, not measured)"]);
    expect(by["m6.jev_cost_usd"]!.synthetic).toBe(true);
    expect(["m7.live_run_s", "m7.needs_answered", "m8.search_from_memory_s", "m8.canaries", "m8.canary_max_similarity"].map((k) => by[k]!.synthetic)).toEqual([false, false, false, false, false]);
    expect(by["m7.live_run_s"]).toMatchObject({ value: 6.193, p50: 6.193, p95: 19.9, n: 4, unit: "s" }); // nearest rank: the 2nd of 4
    expect(by["m7.needs_answered"]).toMatchObject({ value: 0.5, n: 4, note: "pharmacy 0/0, parking 9/9, hotel 0/6, urgent_care 4/4" });
    expect(by["m8.search_from_memory_s"]).toMatchObject({ value: 0.947, p95: 1.524, n: 3 });
    expect(by["m8.canary_max_similarity"]).toMatchObject({ value: 0.1996, note: "pass: below 0.4627 (positive_min minus 0.15)" });
    expect(by["m10.probes"]).toBeUndefined();
    expect(by["m7.usd_per_answer"]).toMatchObject({ value: 0.001192, n: 13 });
  });

  test("M7's arms are reported as runnable-pick rates; the sommelier's says it is 1 by construction, next to the outcome", () => {
    const pick = (right: boolean) => ({ actor: "x/y", right, reason: null });
    const rows = [
      { need: "pharmacy_24h", cls: "places" as const, sommelier: pick(true), first_result: pick(false), fixed: pick(false) },
      { need: "visiting_hours", cls: "page_facts" as const, sommelier: pick(true), first_result: pick(true), fixed: pick(false) },
    ];
    const records = deskMetrics(inputs({ arms: rows })).records;
    const by = Object.fromEntries(records.map((x) => [x.key, x]));
    expect([by["m7.runnable_pick.sommelier"]!.value, by["m7.runnable_pick.first_result"]!.value, by["m7.runnable_pick.fixed"]!.value]).toEqual([1, 0.5, 0]);
    expect(records.some((r) => r.key.startsWith("m7.right_actor"))).toBe(false);
    expect(by["m7.runnable_pick.sommelier"]!.note).toStartWith("1 by construction");
    expect(by["m7.runnable_pick.sommelier"]!.note).toContain("m7.needs_answered");
    // The outcome of the sommelier's picks is published beside it, from the prep runs.
    expect(by["m7.needs_answered"]).toMatchObject({ value: 0.5, synthetic: false });
  });

  test("the construction the sommelier note states still holds: every recipe Actor is on the answer key for its class", () => {
    // If a recipe is ever added off the key, the sommelier arm could be wrong, and ARM_NOTES.sommelier must change.
    expect(Object.entries(RECIPES).filter(([actor, r]) => !M7_ANSWER_KEY[r.cls].includes(actor))).toEqual([]);
    expect(ARM_NOTES.sommelier.length).toBeLessThanOrEqual(300);
  });

  test("no Jev calls is not a measurement either; a live-only bill is", () => {
    expect(deskMetrics(inputs({ jev: { calls: 0, synthetic_calls: 0, cost_usd: 0, p50_ms: null, p95_ms: null } })).records[0]).toMatchObject({ key: "m6.jev_calls", synthetic: true, note: "no Jev calls yet" });
    expect(deskMetrics(inputs({ jev: { calls: 2, synthetic_calls: 0, cost_usd: 0.00008, p50_ms: 900, p95_ms: 1200 } })).records[0]).toMatchObject({ synthetic: false, note: null, p50: 900 });
    const bare = deskMetrics(inputs({ lookups_ms: [], audit: null, prep: [], probes: 30 }));
    expect(bare.records.map((x) => x.key)).toEqual(["m6.jev_calls", "m6.jev_cost_usd", "m10.probes"]);
  });
});
