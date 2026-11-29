/**
 * City memory (docs/facts/spike-city.md): validated public business records near the family's hospital, in two
 * Pinecone indexes over the same records, bg-city-dense (llama-text-embed-v2) and bg-city-sparse
 * (pinecone-sparse-english-v0), in the session's namespace ("demo" or "fam-<id>"; never the spike's "spike-*").
 *
 * A lookup searches both indexes in parallel, fuses them with reciprocal rank fusion, and calls the standalone /rerank
 * only when the two top hits disagree (3/20 queries in the spike; RRF kept dense's answer every time). Open-now is
 * computed here from hours_struct in the place's time zone; unknown hours stay unknown.
 *
 * What hybrid buys is margin, not accuracy (the spike's 20/20 tie): each lookup records the runner-up/winner score ratio
 * of both lists in the ledger (spike medians on same-brand store numbers: dense 0.967, sparse 0.718).
 */
import { ledger } from "../core/ledger.ts";
import { rerank as pineconeRerank, search as pineconeSearch, type MetadataFilter, type MetadataValue, type SearchQuery, type SearchResult } from "../partners/pinecone.ts";
import { PATTERNS, TEXT_PATTERNS, displayText, type LogisticsAnswer, type NeedKind, type Place } from "../shared/contracts.ts";
import { hoursFromStruct, hoursToday, openAt, type Hours } from "./hours.ts";
import { MAX_DISTANCE_M, MAX_SOURCE_URL, haversineM } from "./places.ts";

export const CITY_INDEX = { dense: "bg-city-dense", sparse: "bg-city-sparse" } as const;
export const RRF_K = 60;
export const TOP_K = 10;
export const RERANK_MODEL = "bge-reranker-v2-m3";
/**
 * Per-attempt limit on a city search or rerank. D10: 9–11 s stalls on 4.3% of gateway calls, so a stalled search is
 * cut off and sent once more (CITY_RETRIES): a records search is an idempotent read, even as a POST. The desk decides
 * after DECIDE_WAIT_MS either way and writes a late answer when it comes (runner.ts).
 */
export const CITY_TIMEOUT_MS = 4_000;
/** One retry after a timeout, a network error or a retryable status (D10: "3 s timeout + one retry"). */
export const CITY_RETRIES = 1;
export { MAX_DISTANCE_M };

/**
 * Needs city memory can answer, with the record kind and the search text. Places come from a Maps Actor; page facts
 * from the hospital's own pages, read by the web reader (prep.ts). Other needs answer "none" here.
 */
export const MEMORY_NEEDS: Readonly<Partial<Record<NeedKind, { kind: string; query: string }>>> = {
  pharmacy_24h: { kind: "pharmacy", query: "24 hour pharmacy with a pharmacist on duty tonight" },
  parking: { kind: "parking", query: "parking garage open all night near the hospital" },
  hotel_near: { kind: "hotel", query: "hotel within walking distance of the hospital" },
  pet_boarding: { kind: "pet_boarding", query: "overnight pet boarding with late drop-off" },
  urgent_care: { kind: "urgent_care", query: "urgent care open late tonight" },
  grocery_24h: { kind: "grocery", query: "grocery store open all night" },
  gas_station_24h: { kind: "gas_station", query: "gas station open 24 hours" },
  laundromat: { kind: "laundromat", query: "laundromat open late" },
  visiting_hours: { kind: "visiting_hours", query: "hospital visiting hours for family" },
  cafeteria_hours: { kind: "cafeteria_hours", query: "hospital cafeteria hours" },
};
/** Needs answered from the hospital's own pages (the web reader); everything else is a place. */
export const PAGE_FACT_NEEDS: ReadonlySet<NeedKind> = new Set(["visiting_hours", "cafeteria_hours", "er_wait"]);

const FIELDS = ["text", "name", "address", "lat", "lng", "distance_m", "hours_struct", "pharmacy_hours_struct", "source_url", "run_id", "dataset_id", "fetched_at", "valid_to", "actor_id", "closed_flag"];
const NAMESPACE_RE = new RegExp(PATTERNS.namespace);
const HTTPS_RE = new RegExp(TEXT_PATTERNS.https);
const APIFY_ID_RE = new RegExp(TEXT_PATTERNS.apifyId);
const ACTOR_RE = new RegExp(TEXT_PATTERNS.actorName);
const ISO_RE = new RegExp(PATTERNS.isoUtc);

/**
 * Reciprocal rank fusion: score(id) = Σ over lists of 1 / (k + rank), rank from 1. Ties go to the better best rank,
 * then to the better rank in the first list (dense), then to the id.
 */
export function rrf(lists: ReadonlyArray<readonly string[]>, k = RRF_K): Array<{ id: string; score: number }> {
  const acc = new Map<string, { id: string; score: number; ranks: number[] }>();
  lists.forEach((list, li) =>
    list.forEach((id, i) => {
      const r = acc.get(id) ?? { id, score: 0, ranks: lists.map(() => Number.POSITIVE_INFINITY) };
      if (r.ranks[li] !== Number.POSITIVE_INFINITY) return; // a list names each id once
      r.score += 1 / (k + i + 1);
      r.ranks[li] = i + 1;
      acc.set(id, r);
    }),
  );
  const best = (r: { ranks: number[] }) => Math.min(...r.ranks);
  return [...acc.values()]
    .sort((a, b) => b.score - a.score || best(a) - best(b) || a.ranks[0]! - b.ranks[0]! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id, score }) => ({ id, score }));
}

/** The two indexes and the reranker. Live: pineconeCity(); tests pass a fake. */
export interface CityIndex {
  search(index: string, namespace: string, q: SearchQuery): Promise<SearchResult>;
  /** Indices of `documents`, most relevant first, and the rerank units spent. */
  rerank(query: string, documents: readonly string[]): Promise<{ order: number[]; units: number }>;
}

/** `timeoutMs` is CITY_TIMEOUT_MS unless a test needs it shorter. */
export function pineconeCity(actor = "desk", o: { timeoutMs?: number } = {}): CityIndex {
  const timeoutMs = o.timeoutMs ?? CITY_TIMEOUT_MS;
  return {
    search: (index, namespace, q) => pineconeSearch(index, namespace, q, { actor, timeoutMs, retries: CITY_RETRIES, retryNetwork: true }),
    // A rerank is billed per call and only reorders, so a timed-out one is not sent again: the RRF order stands.
    async rerank(query, documents) {
      const r = await pineconeRerank(query, [...documents], { model: RERANK_MODEL, actor, timeoutMs });
      return { order: r.results.map((x) => x.index), units: r.rerankUnits };
    },
  };
}

/** Both city indexes failed for one lookup (after their retries). */
export class CityMemoryError extends Error {
  override name = "CityMemoryError";
}

export interface MemoryQuery {
  query_id: string;
  need: NeedKind;
  place: Place;
  namespace: string;
  now: Date;
  /** Rerank units this lookup may spend (0 = never rerank). */
  rerankBudget: number;
}
/** What building an answer needs from a query. */
export type AnswerQuery = Pick<MemoryQuery, "query_id" | "need" | "place" | "now">;

export interface MemoryResult {
  answer: LogisticsAnswer;
  searches: number;
  rerank_units: number;
}

/**
 * Look one need up in city memory and build the logistics_answer (source "memory", or "none" with no answer). If one
 * index fails after its retry, the other answers alone (no fusion, no rerank). Throws CityMemoryError only when both
 * fail; the desk then answers "none" (runner.ts), so a page that links to the query still gets an answer.
 */
export async function lookupMemory(index: CityIndex, q: MemoryQuery): Promise<MemoryResult> {
  if (!NAMESPACE_RE.test(q.namespace)) throw new RangeError(`city namespace "${q.namespace}" is not demo or fam-<id>`);
  const t0 = performance.now();
  const spec = MEMORY_NEEDS[q.need];
  if (!spec) return { answer: answerOf(q, null, null, t0), searches: 0, rerank_units: 0 };
  const filter: MetadataFilter = { $and: [{ kind: { $eq: spec.kind } }, { synthetic: { $eq: false } }, { valid_to_ts: { $gte: Math.floor(q.now.getTime() / 1000) } }] };
  const search: SearchQuery = { text: spec.query, topK: TOP_K, filter, fields: FIELDS };
  const settled = await Promise.allSettled([index.search(CITY_INDEX.dense, q.namespace, search), index.search(CITY_INDEX.sparse, q.namespace, search)]);
  const failed = (["dense", "sparse"] as const).filter((_, i) => settled[i]!.status === "rejected");
  const why = settled.map((s, i) => (s.status === "rejected" ? `${i ? "sparse" : "dense"}: ${errText(s.reason)}` : null)).filter((x): x is string => x !== null);
  if (failed.length === 2) {
    ledger().record({ kind: "memory", actor: "desk", provider: "pinecone", endpoint: "city lookup", ms: performance.now() - t0, summary: `city ${q.need} in ${q.namespace}: both indexes failed (${why.join("; ")})`.slice(0, 240), data: { query_id: q.query_id, need: q.need, namespace: q.namespace, failed, answer_id: null } });
    throw new CityMemoryError(`both city indexes failed: ${why.join("; ")}`.slice(0, 300));
  }
  const none: SearchResult = { hits: [], usage: { readUnits: 0, embedTokens: 0, rerankUnits: 0 }, ms: 0 };
  const [dense, sparse] = settled.map((s) => (s.status === "fulfilled" ? s.value : none)) as [SearchResult, SearchResult];
  const fields = new Map<string, Readonly<Record<string, MetadataValue>>>();
  for (const h of [...sparse.hits, ...dense.hits]) fields.set(h.id, h.fields);
  let fused = rrf([dense.hits.map((h) => h.id), sparse.hits.map((h) => h.id)]).map((r) => r.id);
  const disagree = dense.hits.length > 0 && sparse.hits.length > 0 && dense.hits[0]!.id !== sparse.hits[0]!.id;
  let units = 0;
  let rerank: "none" | "done" | "failed" = "none";
  if (disagree && q.rerankBudget > 0) {
    const docs = fused.map((id) => String(fields.get(id)?.text ?? ""));
    try {
      const r = await index.rerank(spec.query, docs);
      units = r.units;
      fused = r.order.map((i) => fused[i]!).filter(Boolean);
      rerank = "done";
    } catch {
      rerank = "failed"; // keep the fused RRF order; the ledger row says so
    }
  }
  const best = pick(fused.map((id) => candidate(id, fields.get(id) ?? {}, q)).filter((c): c is Candidate => c !== null));
  const result = { answer: answerOf(q, best, best ? actorOf(best.f) : null, t0), searches: 2 - failed.length, rerank_units: units };
  const fusion = failed.length ? `${failed[0]} failed (${why[0]}), ${failed[0] === "dense" ? "sparse" : "dense"} alone` : disagree ? { none: "disagreed", done: "disagreed → reranked", failed: "disagreed → rerank failed, RRF order kept" }[rerank] : "agreed";
  ledger().record({
    kind: "memory",
    actor: "desk",
    provider: "pinecone",
    endpoint: "city lookup",
    ms: result.answer.latency_ms,
    summary: `city ${q.need} in ${q.namespace}: ${dense.hits.length}+${sparse.hits.length} hits, ${fusion} → ${best ? "answer" : "none"}`.slice(0, 240),
    data: { query_id: q.query_id, need: q.need, namespace: q.namespace, hits: { dense: dense.hits.length, sparse: sparse.hits.length }, failed, disagree, rerank, rerank_units: units, margin: { dense: margin(dense), sparse: margin(sparse) }, answer_id: best?.id ?? null },
  });
  return result;
}

/** The answer when memory could not be searched: source "none", nothing found, and the time spent trying since `t0`. */
export function noAnswer(q: AnswerQuery, t0: number): LogisticsAnswer {
  return answerOf(q, null, null, t0);
}

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 100);
}

/** The best answer among records already in hand (a live run's validated records), checked as memory's are. */
export function answerFromRecords(q: AnswerQuery, records: ReadonlyArray<{ id: string; fields: Readonly<Record<string, MetadataValue>> }>, t0: number): LogisticsAnswer {
  const best = pick(records.map((r) => candidate(r.id, r.fields, q)).filter((c): c is Candidate => c !== null));
  return answerOf(q, best, best ? actorOf(best.f) : null, t0);
}

/** Runner-up / winner score in one list (1.0 is a tie); null with fewer than two hits. */
export function margin(r: Pick<SearchResult, "hits">): number | null {
  const [a, b] = r.hits;
  return a && b && a.score > 0 ? Math.round((b.score / a.score) * 1000) / 1000 : null;
}

// ---------------------------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------------------------

interface Candidate {
  id: string;
  f: Readonly<Record<string, MetadataValue>>;
  fetchedAt: string;
  open: boolean | null;
  hours: Hours | null;
  distanceKm: number;
}

/**
 * A record becomes a candidate only if it is usable as typed display data: a name, an https source the answer can
 * carry (at most MAX_SOURCE_URL characters), a fetch time, not flagged closed, and a known distance within
 * MAX_DISTANCE_M of the place (from both coordinates, else the record's distance_m; unknown distance is not an
 * answer). For a pharmacy, the counter's hours win.
 */
function candidate(id: string, f: Readonly<Record<string, MetadataValue>>, q: AnswerQuery): Candidate | null {
  const fetchedAt = iso(f.fetched_at);
  const url = f.source_url;
  if (typeof f.name !== "string" || !f.name.trim() || typeof url !== "string" || url.length > MAX_SOURCE_URL || !HTTPS_RE.test(url) || !fetchedAt || f.closed_flag === true) return null;
  const distanceKm = distanceKmOf(f, q.place);
  if (distanceKm === null || distanceKm * 1000 > MAX_DISTANCE_M) return null;
  const counter = q.need === "pharmacy_24h" && typeof f.pharmacy_hours_struct === "string" ? hoursFromStruct(f.pharmacy_hours_struct) : null;
  const hours = counter ?? (typeof f.hours_struct === "string" ? hoursFromStruct(f.hours_struct) : null);
  return { id, f, fetchedAt, open: hours ? openAt(hours, q.now) : null, hours, distanceKm };
}

/** Open now first, then unknown, then closed; fused order within each. */
function pick(cs: readonly Candidate[]): Candidate | null {
  return cs.find((c) => c.open === true) ?? cs.find((c) => c.open === null) ?? cs[0] ?? null;
}

function distanceKmOf(f: Readonly<Record<string, MetadataValue>>, place: Place): number | null {
  if (typeof f.lat === "number" && typeof f.lng === "number" && place.lat !== null && place.lon !== null) return Math.round(haversineM(place.lat, place.lon, f.lat, f.lng) / 10) / 100;
  return typeof f.distance_m === "number" && f.distance_m >= 0 ? Math.round(f.distance_m / 10) / 100 : null;
}

function actorOf(f: Readonly<Record<string, MetadataValue>>): string | null {
  return typeof f.actor_id === "string" && ACTOR_RE.test(f.actor_id) && f.actor_id.length <= 129 ? f.actor_id : null;
}

function answerOf(q: AnswerQuery, c: Candidate | null, actor: string | null, t0: number): LogisticsAnswer {
  return {
    query_id: q.query_id,
    need: q.need,
    place: q.place.id,
    kind: PAGE_FACT_NEEDS.has(q.need) ? "page_facts" : "places",
    candidates: [],
    source: c ? "memory" : "none",
    latency_ms: Math.round(performance.now() - t0),
    cost_usd: 0,
    answer: c
      ? {
          name: displayText(String(c.f.name), 120),
          address: typeof c.f.address === "string" && c.f.address.trim() ? displayText(c.f.address, 160) : null,
          open_now: c.open,
          hours_today: c.hours ? nullable(hoursToday(c.hours, q.now), 80) : null,
          distance_km: c.distanceKm,
          source_url: String(c.f.source_url),
          run_id: apifyId(c.f.run_id),
          dataset_id: apifyId(c.f.dataset_id),
          fetched_at: c.fetchedAt,
          valid_to: iso(c.f.valid_to),
        }
      : null,
    actor: c ? actor : null,
    recipe: null,
  };
}

function nullable(s: string | null, max: number): string | null {
  return s === null ? null : displayText(s, max);
}
function apifyId(x: MetadataValue | undefined): string | null {
  return typeof x === "string" && APIFY_ID_RE.test(x) ? x : null;
}
function iso(x: MetadataValue | undefined): string | null {
  if (typeof x !== "string") return null;
  const t = Date.parse(x);
  if (!Number.isFinite(t)) return null;
  const s = new Date(t).toISOString();
  return ISO_RE.test(s) ? s : null;
}
