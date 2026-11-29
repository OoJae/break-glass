/**
 * The geo-scoped prep (BUILD_SPEC §5 W3 "Now"): fill a namespace's city memory for one place before any emergency.
 *
 * For each place kind: the sommelier picks the Actor (feasibility gate, one fallback), one capped run searches by
 * coordinates and radius, every item is validated in code (places.ts), and, when Jev is live, judged for relevance on
 * typed fields only. Page facts: the hospital's own pages through website-content-crawler, read by the local web reader.
 * Validated records are upserted into both city indexes. Every run's cost is settled ≥ 15 s after the last one ends.
 *
 * Spend: each run is capped at budget / runs planned, so the whole prep can never exceed `budgetUsd` in Actor charges;
 * the FREE crawler's platform usage is bounded by its timeout × memory (sommelier.ts RECIPES).
 */
import { ledger } from "../core/ledger.ts";
import { noul } from "../partners/jev.ts";
import { upsertRecords, type PineconeRecord } from "../partners/pinecone.ts";
import { PATTERNS, type JevPort, type Place } from "../shared/contracts.ts";
import { CITY_INDEX } from "./city.ts";
import { hoursFromStruct, openAt } from "./hours.ts";
import { PLACE_KINDS, placeRecord, type PlaceKind, type RunMeta } from "./places.ts";
import { chooseActor, runWithFallback, sommelierCandidates, type Choice, type RunPort, type StorePort } from "./sommelier.ts";
import { pageFactRecord, readPageFacts, type ReaderPort } from "./webreader.ts";

export const PREP_BUDGET_USD = 0.05;
export const PREP_RADIUS_KM = 1.5;
export const SETTLE_AFTER_MS = 15_000;

export interface PrepOptions {
  place: Place;
  namespace: string;
  /** The family's time zone (DeskConfig.tz). */
  tz: string;
  /** Plain name for page-fact records ("Northwestern Memorial Hospital"). */
  placeName: string;
  kinds: readonly PlaceKind[];
  /** The hospital's own pages for page facts; empty: no page-facts run. */
  pageUrls: readonly string[];
  budgetUsd?: number;
  store: StorePort;
  runs: RunPort;
  reader: ReaderPort | null;
  /** Relevance on typed fields: only a live Jev's answers filter records (fixtures would be made-up numbers). */
  jev: JevPort | null;
  upsert?: (index: string, namespace: string, records: readonly PineconeRecord[]) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface PrepStep {
  need: string;
  cls: "places" | "page_facts";
  chosen: string | null;
  favourite: { actor: string; feasible: boolean; reason: string | null } | null;
  candidates: ReturnType<typeof sommelierCandidates>;
  attempts: Array<{ actor: string; run_id: string | null; status: string; ms: number }>;
  run_ms: number | null;
  items: number;
  kept: number;
  refused: Record<string, number>;
  relevance: "live" | "not checked (Jev not live)";
}
export interface PrepReport {
  v: 1;
  generated_at: string;
  namespace: string;
  place: string;
  budget_usd: number;
  cap_per_run_usd: number;
  steps: PrepStep[];
  records: number;
  runs: Array<{ run_id: string; actor: string; booked_usd: number; final_usd: number }>;
  cost_usd: number;
}

export async function runPrep(o: PrepOptions): Promise<PrepReport> {
  const now = o.now ?? (() => new Date());
  const budget = Math.min(o.budgetUsd ?? PREP_BUDGET_USD, PREP_BUDGET_USD);
  if (!new RegExp(PATTERNS.namespace).test(o.namespace)) throw new RangeError(`prep namespace ${o.namespace} is not demo or fam-<id>`);
  if (o.place.lat === null || o.place.lon === null) throw new RangeError(`place ${o.place.id} has no coordinates`);
  const planned = o.kinds.length + (o.pageUrls.length ? 1 : 0);
  const cap = Math.floor((budget / Math.max(1, planned)) * 1e4) / 1e4;
  const geo = { lat: o.place.lat, lng: o.place.lon, radiusKm: PREP_RADIUS_KM, startUrls: [...o.pageUrls] };
  const steps: PrepStep[] = [];
  const records: PineconeRecord[] = [];
  const started: Array<{ run_id: string; actor: string }> = [];

  for (const kind of o.kinds) {
    const spec = PLACE_KINDS[kind];
    const choice = await chooseActor(o.store, "places", `${spec.query} near a hospital open tonight`, `google maps ${kind.replace("_", " ")}`, cap);
    const step = stepOf(kind, "places", choice, o.jev);
    try {
      const r = await runWithFallback(o.runs, choice, "places", { ...geo, query: spec.query }, cap);
      for (const a of r.attempts) if (a.run_id) started.push({ run_id: a.run_id, actor: a.actor });
      Object.assign(step, { attempts: r.attempts, run_ms: r.ms, items: r.items.length });
      const meta: RunMeta = { runId: r.run.id, datasetId: r.run.defaultDatasetId, actorId: r.card.actor, query: spec.query, fetchedAt: now(), tz: o.tz };
      const valid: PineconeRecord[] = [];
      for (const it of r.items) {
        const v = placeRecord(it, kind, o.place, meta);
        if (v.ok) valid.push(v.record);
        else bump(step.refused, v.reason.replace(/^[0-9]+ m away$/, "more than 2 km away"));
      }
      const relevant = await keepRelevant(o.jev, kind, valid, now());
      if (relevant.length < valid.length) step.refused["not relevant (Jev)"] = valid.length - relevant.length;
      step.kept = relevant.length;
      records.push(...relevant);
    } catch (err) {
      const attempts = (err as { attempts?: PrepStep["attempts"] }).attempts ?? [];
      for (const a of attempts) if (a.run_id) started.push({ run_id: a.run_id, actor: a.actor });
      step.attempts = attempts;
      log(`prep ${kind}: no run answered (${(err as Error).message.slice(0, 160)})`);
    }
    steps.push(step);
  }

  if (o.pageUrls.length && o.reader) {
    const choice = await chooseActor(o.store, "page_facts", "hospital visiting hours cafeteria", "website content crawler", cap);
    const step = stepOf("page_facts", "page_facts", choice, null);
    try {
      const r = await runWithFallback(o.runs, choice, "page_facts", { ...geo, query: "" }, cap);
      for (const a of r.attempts) if (a.run_id) started.push({ run_id: a.run_id, actor: a.actor });
      Object.assign(step, { attempts: r.attempts, run_ms: r.ms, items: r.items.length });
      const pages = r.items.flatMap((it) => (typeof it.url === "string" && it.url.startsWith("https://") && typeof (it.markdown ?? it.text) === "string" ? [{ url: it.url, text: String(it.markdown ?? it.text) }] : []));
      const facts = await readPageFacts(pages, o.reader);
      const meta: RunMeta = { runId: r.run.id, datasetId: r.run.defaultDatasetId, actorId: r.card.actor, query: "hospital pages", fetchedAt: now(), tz: o.tz };
      for (const f of facts) records.push(pageFactRecord(f, o.place, o.placeName, meta));
      step.kept = facts.length;
    } catch (err) {
      step.attempts = (err as { attempts?: PrepStep["attempts"] }).attempts ?? [];
      log(`prep page facts: no run answered (${(err as Error).message.slice(0, 160)})`);
    }
    steps.push(step);
  }

  const upsert = o.upsert ?? ((index, ns, recs) => upsertRecords(index, ns, recs, { actor: "desk-prep" }).then(() => undefined));
  if (records.length) await Promise.all([upsert(CITY_INDEX.dense, o.namespace, records), upsert(CITY_INDEX.sparse, o.namespace, records)]);

  // Pay-per-event charges arrive after the run ends: settle every run once, ≥ 15 s later (spike-city gotcha 1).
  if (started.length) await (o.sleep ?? Bun.sleep)(SETTLE_AFTER_MS);
  const runs = [];
  for (const s of started) {
    const c = await o.runs.settle(s.run_id);
    runs.push({ ...s, booked_usd: c.previousUsd, final_usd: c.finalUsd });
  }
  const report: PrepReport = { v: 1, generated_at: now().toISOString(), namespace: o.namespace, place: o.place.id, budget_usd: budget, cap_per_run_usd: cap, steps, records: records.length, runs, cost_usd: Number(runs.reduce((t, r) => t + r.final_usd, 0).toFixed(6)) };
  log(`prep ${o.namespace}/${o.place.id}: ${records.length} records from ${runs.length} runs, $${report.cost_usd}`, report);
  return report;
}

function stepOf(need: string, cls: PrepStep["cls"], choice: Choice, jev: JevPort | null): PrepStep {
  const fav = choice.favourite;
  return {
    need,
    cls,
    chosen: choice.chosen?.actor ?? null,
    favourite: fav ? { actor: fav.actor, feasible: fav.feasible, reason: fav.reasons[0] ?? null } : null,
    candidates: sommelierCandidates(choice),
    attempts: [],
    run_ms: null,
    items: 0,
    kept: 0,
    refused: {},
    relevance: jev?.backend === "live" && cls === "places" ? "live" : "not checked (Jev not live)",
  };
}

/**
 * Jev judges each validated place on typed fields only (no names, addresses or web text): is it a sensible answer for
 * this kind of need tonight? Only a live Jev filters; with fixtures every validated record is kept.
 */
export async function keepRelevant(jev: JevPort | null, kind: PlaceKind, recs: readonly PineconeRecord[], at: Date): Promise<PineconeRecord[]> {
  if (!jev || jev.backend !== "live" || recs.length === 0) return [...recs];
  const typed = recs.map((r) => {
    const h = typeof r.hours_struct === "string" ? hoursFromStruct(r.hours_struct) : null;
    return { kind, category: String(r.category ?? "").slice(0, 40), distance_m: Number(r.distance_m ?? 0), open_now: h ? openAt(h, at) : null, rating: typeof r.rating === "number" ? r.rating : null, reviews: Number(r.reviews ?? 0) };
  });
  const r = await jev.fanout({ need: kind, situation: "a family member is at the hospital tonight" }, typed, (place) => ({
    relevant: noul({ question: "Is this place a sensible answer to the need tonight, judged only by these typed fields?", place }),
  }), { actor: "desk-prep", label: `relevance ${kind}` });
  return recs.filter((_, i) => {
    const a = r.items[i]?.answers as { relevant?: { p?: number } } | undefined;
    return (a?.relevant?.p ?? 0) >= 0.5;
  });
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function log(summary: string, data?: unknown): void {
  ledger().record({ kind: "system", actor: "desk-prep", summary: summary.slice(0, 240), ...(data !== undefined ? { data } : {}) });
}
