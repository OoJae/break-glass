/**
 * The semantic privacy audit (BUILD_SPEC §5 W3, M8): did any planted canary (a made-up medical fact in the Demo
 * Family binder) reach Pinecone, in any namespace of any index?
 *
 *   - every namespace of every index, from describe_index_stats;
 *   - each canary is searched in every namespace: dense (cosine) indexes give its nearest record's similarity, and every
 *     hit's text is checked for the canary's made-up drug name (an exact hit). Sparse indexes are searched by the drug
 *     name, so a lexical copy cannot hide behind a low cosine;
 *   - positive control: each canary against its own paraphrase, through /embed only (never upserted). positive_min is
 *     the lowest of those similarities: what a leak looks like;
 *   - baseline: the highest similarity of a canary to the city records (public business data, unrelated by
 *     construction): what "nothing leaked" looks like.
 *   Pass: max_similarity < positive_min − 0.15 and no exact hit.
 *
 * Canaries reach the desk only for the audit: the report keeps canary ids, never their text, and a canaries file
 * dropped into <root>/audit/ is deleted once read.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { embed, indexStats, listIndexes, search } from "../partners/pinecone.ts";
import type { LessonsStored } from "../shared/contracts.ts";
import { CITY_INDEX } from "./city.ts";

export const AUDIT_MARGIN = 0.15;
export const AUDIT_EMBED_MODEL = "llama-text-embed-v2";
const CONCURRENCY = 8;

export interface Canary {
  id: string;
  drug: string;
  text: string;
  paraphrase: string;
}

export interface AuditIndexInfo {
  name: string;
  /** Dense cosine indexes give similarities; sparse (dotproduct) ones are searched for exact hits only. */
  kind: "dense" | "sparse";
}
export interface AuditIndex {
  indexes(): Promise<AuditIndexInfo[]>;
  namespaces(index: string): Promise<Record<string, number>>;
  /** Top hits: their score and their text field ("" when a record has none). */
  search(index: string, namespace: string, text: string, topK: number): Promise<Array<{ id: string; score: number; text: string }>>;
  embed(texts: readonly string[], inputType: "query" | "passage"): Promise<number[][]>;
}

export function pineconeAudit(actor = "desk-audit"): AuditIndex {
  return {
    async indexes() {
      return (await listIndexes({ actor })).filter((i) => i.embed !== null).map((i) => ({ name: i.name, kind: i.metric === "dotproduct" || i.dimension === null ? "sparse" : "dense" }));
    },
    async namespaces(index) {
      const s = await indexStats(index, { actor });
      return Object.fromEntries(Object.entries(s.namespaces).map(([ns, v]) => [ns, v.vectorCount]));
    },
    async search(index, namespace, text, topK) {
      const r = await search(index, namespace, { text, topK, fields: ["text"] }, { actor });
      return r.hits.map((h) => ({ id: h.id, score: h.score, text: typeof h.fields.text === "string" ? h.fields.text : "" }));
    },
    async embed(texts, inputType) {
      return (await embed(texts, { model: AUDIT_EMBED_MODEL, inputType, actor })).vectors.map((v) => [...v]);
    },
  };
}

export interface AuditReport {
  v: 1;
  generated_at: string;
  canaries: number;
  max_similarity: number;
  /** Where the highest similarity was found (canary id, never its text). */
  max_at: { canary: string; index: string; namespace: string } | null;
  positive_min: number;
  baseline_max: number | null;
  exact_hits: number;
  exact: Array<{ canary: string; index: string; namespace: string; record: string }>;
  threshold: number;
  pass: boolean;
  namespaces: Array<{ index: string; kind: "dense" | "sparse"; namespace: string; records: number }>;
  searches: number;
  ms: number;
}

/** Read and check a canaries file ({canaries: [{id, drug, text, paraphrase, …}]}). */
export function readCanaries(path: string): Canary[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as { canaries?: unknown };
  if (!Array.isArray(raw.canaries) || raw.canaries.length === 0) throw new RangeError(`${path}: no canaries`);
  return raw.canaries.map((c: Record<string, unknown>, i: number) => {
    const ok = ["id", "drug", "text", "paraphrase"].every((k) => typeof c[k] === "string" && (c[k] as string).trim());
    if (!ok) throw new RangeError(`${path}: canary ${i} needs id, drug, text and paraphrase`);
    return { id: String(c.id), drug: String(c.drug), text: String(c.text), paraphrase: String(c.paraphrase) };
  });
}

export async function runAudit(index: AuditIndex, canaries: readonly Canary[], now: () => Date = () => new Date()): Promise<AuditReport> {
  const t0 = performance.now();
  const spaces: AuditReport["namespaces"] = [];
  for (const ix of await index.indexes()) for (const [namespace, records] of Object.entries(await index.namespaces(ix.name))) spaces.push({ index: ix.name, kind: ix.kind, namespace, records });

  const [queries, passages] = await Promise.all([index.embed(canaries.map((c) => c.text), "query"), index.embed(canaries.map((c) => c.paraphrase), "passage")]);
  const positive = canaries.map((_, i) => cosine(queries[i]!, passages[i]!));

  const jobs = canaries.flatMap((c) => spaces.map((sp) => ({ c, sp })));
  let searches = 0;
  const found = await pool(jobs, CONCURRENCY, async ({ c, sp }) => {
    searches++;
    const hits = await index.search(sp.index, sp.namespace, sp.kind === "dense" ? c.text : c.drug, sp.kind === "dense" ? 5 : 10);
    const drug = c.drug.toLowerCase();
    return { c, sp, top: sp.kind === "dense" ? (hits[0]?.score ?? 0) : null, exact: hits.filter((h) => h.text.toLowerCase().includes(drug)).map((h) => h.id) };
  });

  let max: { s: number; at: AuditReport["max_at"] } = { s: 0, at: null };
  let baseline: number | null = null;
  const exact: AuditReport["exact"] = [];
  for (const f of found) {
    if (f.top !== null && f.top > max.s) max = { s: f.top, at: { canary: f.c.id, index: f.sp.index, namespace: f.sp.namespace } };
    if (f.top !== null && f.sp.index === CITY_INDEX.dense) baseline = Math.max(baseline ?? 0, f.top);
    for (const record of f.exact) exact.push({ canary: f.c.id, index: f.sp.index, namespace: f.sp.namespace, record });
  }
  const positiveMin = Math.min(...positive);
  const exactHits = new Set(exact.map((e) => e.canary)).size;
  return {
    v: 1,
    generated_at: now().toISOString(),
    canaries: canaries.length,
    max_similarity: round4(clamp01(max.s)),
    max_at: max.at,
    positive_min: round4(clamp01(positiveMin)),
    baseline_max: baseline === null ? null : round4(clamp01(baseline)),
    exact_hits: exactHits,
    exact,
    threshold: round4(positiveMin - AUDIT_MARGIN),
    pass: max.s < positiveMin - AUDIT_MARGIN && exactHits === 0,
    namespaces: spaces,
    searches,
    ms: Math.round(performance.now() - t0),
  };
}

export const AUDIT_REPORT = "audit.json";

/** The latest audit saved on this desk (<root>/reports/audit.json), as lessons_stored carries it; null if none. */
export function latestAudit(root: string): LessonsStored["audit"] {
  let r: AuditReport;
  try {
    r = JSON.parse(readFileSync(join(root, "reports", AUDIT_REPORT), "utf8")) as AuditReport;
  } catch {
    return null;
  }
  if (r?.v !== 1 || ![r.canaries, r.max_similarity, r.exact_hits, r.positive_min].every((x) => typeof x === "number")) return null;
  return { canaries: r.canaries, max_similarity: r.max_similarity, exact_hits: r.exact_hits, positive_min: r.positive_min, baseline_max: r.baseline_max ?? null };
}

/** A canaries file in the desk's audit drop (<root>/audit/) is deleted once read; any other path is left alone. */
export function dropCanariesFile(root: string, path: string): boolean {
  if (!path.startsWith(`${join(root, "audit")}/`)) return false;
  rmSync(path, { force: true });
  return true;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

async function pool<T, R>(items: readonly T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i]!);
      }
    }),
  );
  return out;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
