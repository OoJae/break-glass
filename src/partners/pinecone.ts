/**
 * Pinecone through the Sprites connector gateway (provider "pinecone"). The Sprite holds no Pinecone key.
 *
 * Routing, measured from hg-dev on 2026-11-29 (docs/facts/jev-pinecone.md):
 *  - control plane: GET /indexes, GET /indexes/{name}, POST /indexes/create-for-model
 *  - data plane:    /indexes/{name}/<data-plane path>; the gateway resolves the index host by name
 *                   (records upsert/search, query, vectors/{fetch,list,upsert,update,delete}, describe_index_stats)
 *  - inference:     POST /embed, POST /rerank, GET /models
 *  - 403 at the gateway: namespaces, namespace-aliases, vectors/fetch_by_metadata, bulk/imports, the 2026-07
 *    Documents API, PATCH and DELETE of an index, GET /models/{name}
 *
 * The gateway does not honour X-Pinecone-Api-Version: 2026-07, 2026-04, no header and "1999-01" all returned the
 * same pre-2026-07 index shape (top-level dimension/metric/spec/embed). We still send a version, pinned to the shapes
 * this file decodes: 2026-04, the newest version in which create-for-model and the Records API are first-class
 * (2026-07 calls them "legacy" and moves new work to the Documents API, which the gateway blocks).
 */
import { call, discover, sleep, type CallOptions, type CallResult } from "../core/gateway.ts";
import { ledger } from "../core/ledger.ts";

export const PINECONE_PROVIDER = "pinecone";
export const PINECONE_API_VERSION = "2026-04";
/** Records with text per upsert request (the hosted embedding models' batch limit). */
export const UPSERT_BATCH_MAX = 96;
/** Inputs per /embed request (llama-text-embed-v2 and multilingual-e5-large). */
export const EMBED_BATCH_MAX = 96;
/** Request body limit for upserts. */
export const REQUEST_BYTES_MAX = 2 * 1024 * 1024;

export type EmbedModel = "llama-text-embed-v2" | "multilingual-e5-large" | (string & {});
export type RerankModel = "bge-reranker-v2-m3" | "cohere-rerank-3.5" | "cohere-rerank-4-fast" | (string & {});
export type Metric = "cosine" | "dotproduct" | "euclidean";

/** Flat metadata only: Pinecone filters on strings, numbers, booleans and lists of strings. */
export type MetadataValue = string | number | boolean | readonly string[];
export type PineconeRecord = { readonly _id: string } & { readonly [field: string]: MetadataValue };

type Scalar = string | number | boolean;
export interface FieldFilter {
  $eq?: Scalar;
  $ne?: Scalar;
  $gt?: number;
  $gte?: number;
  $lt?: number;
  $lte?: number;
  $in?: readonly Scalar[];
  $nin?: readonly Scalar[];
  $exists?: boolean;
}
export type MetadataFilter =
  | { readonly $and: readonly MetadataFilter[] }
  | { readonly $or: readonly MetadataFilter[] }
  | { readonly [field: string]: Scalar | FieldFilter };

export interface Common {
  actor?: string;
  /** Per-attempt limit (gateway default 110 s). A desk lookup passes a short one: D10 measured 9–11 s stalls. */
  timeoutMs?: number;
  /** Retries after a retryable status (gateway default 3), and after a timeout or network error when retryNetwork. */
  retries?: number;
  /**
   * Retry after a timeout or a network error (gateway default: GET only, since a POST may have been processed). A
   * records search is an idempotent read sent as a POST, so the desk's city lookups pass true (D10: one retry).
   */
  retryNetwork?: boolean;
}

let discovering: Promise<unknown> | null = null;

/**
 * One gateway discovery for every Pinecone caller in this process. core/gateway.ts caches /v1/gateway/list only after
 * its first call returns, so N parallel first calls each fetch it (MEASURED on hg-dev at 14:02 UTC: 5 at once, 14.7–
 * 17.8 s each, right after a desk restart). Callers share one fetch instead; a failure is not kept, so the next caller
 * tries again. The desk also calls this when it starts, so the first incident does not pay for discovery.
 * With GATEWAY_PINECONE_BASE set (tests), there is nothing to discover.
 */
export function warmGateway(): Promise<unknown> {
  if (process.env[`GATEWAY_${PINECONE_PROVIDER.toUpperCase()}_BASE`]) return Promise.resolve(null);
  return (discovering ??= discover().catch((err: unknown) => {
    discovering = null;
    throw err;
  }));
}

/** The response did not match the shape this module decodes. */
export class PineconeShapeError extends Error {
  override name = "PineconeShapeError";
}

// ---------------------------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------------------------

export interface IntegratedIndexSpec {
  readonly model: EmbedModel;
  readonly fieldMap: { readonly text: string };
  readonly metric?: Metric;
  /** Starter plan: aws / us-east-1 only (the defaults). */
  readonly cloud?: "aws" | "gcp" | "azure";
  readonly region?: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly readyTimeoutMs?: number;
  readonly pollMs?: number;
}

export interface IndexInfo {
  readonly name: string;
  readonly host: string;
  readonly ready: boolean;
  readonly state: string;
  readonly dimension: number | null;
  readonly metric: string | null;
  /** Integrated-embedding config; null for a bring-your-own-vectors index. */
  readonly embed: { readonly model: string; readonly fieldMap: Readonly<Record<string, string>> } | null;
  readonly tags: Readonly<Record<string, string>>;
}

export interface EnsuredIndex extends IndexInfo {
  /** True when this call created the index. */
  readonly created: boolean;
  /** Time from the first describe to Ready. */
  readonly waitedMs: number;
}

interface IndexModelWire {
  name?: unknown;
  host?: unknown;
  dimension?: unknown;
  metric?: unknown;
  status?: { ready?: unknown; state?: unknown };
  embed?: { model?: unknown; field_map?: unknown } | null;
  tags?: unknown;
}

const FAILED_STATES = new Set(["InitializationFailed", "Failed", "Terminating", "Disabled"]);

export async function listIndexes(opts: Common = {}): Promise<IndexInfo[]> {
  const r = await pc<{ indexes?: unknown }>("/indexes", {
    ...opts,
    label: "pinecone list indexes",
    summarize: (d) => `pinecone: ${((d as { indexes?: unknown[] }).indexes ?? []).length} indexes`,
  });
  if (!Array.isArray(r.data.indexes)) throw new PineconeShapeError("GET /indexes: indexes[] missing");
  return r.data.indexes.map((x) => toIndexInfo(x as IndexModelWire));
}

/** GET /indexes/{name}; null when it does not exist. */
export async function describeIndex(name: string, opts: Common = {}): Promise<IndexInfo | null> {
  assertIndexName(name);
  const r = await pc<IndexModelWire>(`/indexes/${name}`, {
    ...opts,
    label: `describe index ${name}`,
    allowStatus: [404],
    summarize: (d, status) => (status === 404 ? `index ${name}: not found` : `index ${name}: ${stateOf(d)}`),
  });
  return r.status === 404 ? null : toIndexInfo(r.data);
}

/**
 * Idempotent: returns the index when it exists with the same model and text field, creates it
 * (POST /indexes/create-for-model) when it does not, and waits until it is Ready. An existing index with a
 * different model or field map is an error, since neither can change after creation.
 * The gateway cannot delete indexes (Starter allows 5), so creation is deliberate.
 */
export async function ensureIndex(name: string, spec: IntegratedIndexSpec, opts: Common = {}): Promise<EnsuredIndex> {
  assertIndexName(name);
  const t0 = performance.now();
  let info = await describeIndex(name, opts);
  let created = false;
  if (!info) {
    const r = await pc<IndexModelWire>("/indexes/create-for-model", {
      ...opts,
      method: "POST",
      json: {
        name,
        cloud: spec.cloud ?? "aws",
        region: spec.region ?? "us-east-1",
        embed: { model: spec.model, field_map: { text: spec.fieldMap.text }, ...(spec.metric ? { metric: spec.metric } : {}) },
        ...(spec.tags ? { tags: spec.tags } : {}),
      },
      // 409 = someone else created it first; the core client would otherwise retry 409s.
      allowStatus: [409],
      retries: 0,
      label: `create index ${name}`,
      summarize: (_d, status) => (status === 409 ? `index ${name}: already exists` : `created index ${name} for ${spec.model}`),
    });
    created = r.status !== 409;
    info = created ? toIndexInfo(r.data) : null;
  }
  const deadline = t0 + (spec.readyTimeoutMs ?? 120_000);
  for (;;) {
    if (info) {
      assertMatches(info, spec);
      if (info.ready) break;
      if (FAILED_STATES.has(info.state)) throw new Error(`index ${name} is ${info.state}`);
    }
    if (performance.now() > deadline) throw new Error(`index ${name} not Ready after ${spec.readyTimeoutMs ?? 120_000} ms`);
    await sleep(spec.pollMs ?? 1_000);
    info = await describeIndex(name, opts);
  }
  return { ...info, created, waitedMs: performance.now() - t0 };
}

export interface IndexStats {
  readonly totalVectorCount: number;
  readonly dimension: number | null;
  readonly namespaces: Readonly<Record<string, { readonly vectorCount: number }>>;
}

/** POST /indexes/{name}/describe_index_stats. */
export async function indexStats(index: string, opts: Common = {}): Promise<IndexStats> {
  assertIndexName(index);
  const r = await pc<{ totalVectorCount?: unknown; dimension?: unknown; namespaces?: unknown }>(
    `/indexes/${index}/describe_index_stats`,
    {
      ...opts,
      method: "POST",
      json: {},
      label: `stats ${index}`,
      summarize: (d) => `stats ${index}: ${(d as { totalVectorCount?: number }).totalVectorCount ?? "?"} records`,
    },
  );
  const ns = (r.data.namespaces ?? {}) as Record<string, { vectorCount?: unknown }>;
  return {
    totalVectorCount: Number(r.data.totalVectorCount ?? 0),
    dimension: typeof r.data.dimension === "number" ? r.data.dimension : null,
    namespaces: Object.fromEntries(Object.entries(ns).map(([k, v]) => [k, { vectorCount: Number(v.vectorCount ?? 0) }])),
  };
}

// ---------------------------------------------------------------------------------------------
// Records (integrated embedding)
// ---------------------------------------------------------------------------------------------

export interface UpsertOptions extends Common {
  /** The index's field_map text field (default "text"). */
  textField?: string;
  /** Batches in flight at once (default 2). Upserts are idempotent by _id, so retries are safe. */
  concurrency?: number;
}

export interface UpsertResult {
  readonly upserted: number;
  readonly requests: number;
  readonly ms: number;
}

/**
 * POST /indexes/{index}/records/namespaces/{namespace}/upsert as NDJSON, at most 96 records and 2 MB per request.
 * Records are `{ _id, <text field>, ...flat metadata }`; Pinecone embeds the text field with the index's model.
 * Writes are eventually consistent: a record can take a moment to show up in search (see the facts doc).
 */
export async function upsertRecords(
  index: string,
  namespace: string,
  records: readonly PineconeRecord[],
  opts: UpsertOptions = {},
): Promise<UpsertResult> {
  assertIndexName(index);
  assertNamespace(namespace);
  const textField = opts.textField ?? "text";
  const lines = records.map((r, i) => {
    validateRecord(r, textField, i);
    return JSON.stringify(r);
  });
  const batches = batch(lines, UPSERT_BATCH_MAX, REQUEST_BYTES_MAX);
  const t0 = performance.now();
  await mapLimit(batches, opts.concurrency ?? 2, async (b) => {
    await pc(`/indexes/${index}/records/namespaces/${encodeURIComponent(namespace)}/upsert`, {
      ...opts,
      method: "POST",
      body: `${b.join("\n")}\n`,
      headers: { "content-type": "application/x-ndjson" },
      label: `upsert ${b.length} records → ${index}/${namespace}`,
      summarize: () => `upserted ${b.length} records → ${index}/${namespace}`,
    });
  });
  const ms = performance.now() - t0;
  if (records.length > 0) {
    ledger().record({
      kind: "memory",
      actor: opts.actor ?? "pinecone",
      provider: PINECONE_PROVIDER,
      endpoint: `/indexes/${index}/records/namespaces/{namespace}/upsert`,
      status: 201,
      ms,
      summary: `stored ${records.length} records in ${index}/${namespace}`,
      data: { index, namespace, count: records.length, ids: records.slice(0, 50).map((r) => r._id) },
    });
  }
  return { upserted: records.length, requests: batches.length, ms };
}

export interface SearchQuery {
  /** Query text; embedded with the index's model (input_type "query"). */
  readonly text: string;
  readonly topK: number;
  readonly filter?: MetadataFilter;
  /** Fields to return (default: all stored fields). */
  readonly fields?: readonly string[];
  /** Rerank the topK hits server-side; costs one rerank request (Starter: 500 per month). */
  readonly rerank?: {
    readonly model: RerankModel;
    readonly rankFields: readonly string[];
    readonly topN?: number;
    readonly query?: string;
    readonly parameters?: Readonly<Record<string, unknown>>;
  };
}

export interface SearchHit {
  readonly id: string;
  /** Similarity, or the reranker's relevance (0–1) when `rerank` was set. */
  readonly score: number;
  readonly fields: Readonly<Record<string, MetadataValue>>;
}

export interface SearchUsage {
  readonly readUnits: number;
  readonly embedTokens: number;
  readonly rerankUnits: number;
}

export interface SearchResult {
  readonly hits: readonly SearchHit[];
  readonly usage: SearchUsage;
  readonly ms: number;
}

/** POST /indexes/{index}/records/namespaces/{namespace}/search with text (integrated embedding). */
export async function search(index: string, namespace: string, q: SearchQuery, opts: Common = {}): Promise<SearchResult> {
  assertIndexName(index);
  assertNamespace(namespace);
  if (!q.text.trim()) throw new RangeError("search: text is empty");
  if (!Number.isInteger(q.topK) || q.topK < 1 || q.topK > 10_000) throw new RangeError(`search: topK ${q.topK} not in 1..10000`);
  const body = {
    query: { inputs: { text: q.text }, top_k: q.topK, ...(q.filter ? { filter: q.filter } : {}) },
    ...(q.fields ? { fields: q.fields } : {}),
    ...(q.rerank
      ? {
          rerank: {
            model: q.rerank.model,
            rank_fields: q.rerank.rankFields,
            ...(q.rerank.topN !== undefined ? { top_n: q.rerank.topN } : {}),
            ...(q.rerank.query !== undefined ? { query: q.rerank.query } : {}),
            ...(q.rerank.parameters ? { parameters: q.rerank.parameters } : {}),
          },
        }
      : {}),
  };
  const r = await pc<unknown>(`/indexes/${index}/records/namespaces/${encodeURIComponent(namespace)}/search`, {
    ...opts,
    method: "POST",
    json: body,
    label: `search ${index}/${namespace}`,
    summarize: (d) => {
      const s = parseSearch(d);
      const rr = s.usage.rerankUnits ? ` · ${s.usage.rerankUnits} rerank` : "";
      return `search ${index}/${namespace} → ${s.hits.length} hits · ${s.usage.readUnits} RU · ${s.usage.embedTokens} embed tok${rr}`;
    },
  });
  return { ...parseSearch(r.data), ms: r.ms };
}

export interface FetchResult {
  /** Stored fields per found id (vectors dropped). Missing ids are absent. */
  readonly records: ReadonlyMap<string, Readonly<Record<string, MetadataValue>>>;
  readonly readUnits: number;
  readonly ms: number;
}

/** GET /indexes/{index}/vectors/fetch?ids=…&namespace=… (the connector's documented data-plane path). */
export async function fetchRecords(index: string, namespace: string, ids: readonly string[], opts: Common = {}): Promise<FetchResult> {
  assertIndexName(index);
  assertNamespace(namespace);
  const records = new Map<string, Readonly<Record<string, MetadataValue>>>();
  let readUnits = 0;
  let ms = 0;
  for (const part of batch(ids, 100, Number.POSITIVE_INFINITY)) {
    const qs = [...part.map((id) => `ids=${encodeURIComponent(id)}`), `namespace=${encodeURIComponent(namespace)}`].join("&");
    const r = await pc<{ vectors?: Record<string, { metadata?: Record<string, MetadataValue> }>; usage?: { readUnits?: number } }>(
      `/indexes/${index}/vectors/fetch?${qs}`,
      {
        ...opts,
        label: `fetch ${part.length} ids ← ${index}/${namespace}`,
        summarize: (d) => `fetch ${part.length} ids → ${Object.keys((d as { vectors?: object }).vectors ?? {}).length} found`,
      },
    );
    for (const [id, v] of Object.entries(r.data.vectors ?? {})) records.set(id, v.metadata ?? {});
    readUnits += Number(r.data.usage?.readUnits ?? 0);
    ms += r.ms;
  }
  return { records, readUnits, ms };
}

/** POST /indexes/{index}/vectors/delete by id. (Index deletion itself is blocked by the gateway.) */
export async function deleteRecords(index: string, namespace: string, ids: readonly string[], opts: Common = {}): Promise<void> {
  assertIndexName(index);
  assertNamespace(namespace);
  for (const part of batch(ids, 1000, Number.POSITIVE_INFINITY)) {
    await pc(`/indexes/${index}/vectors/delete`, {
      ...opts,
      method: "POST",
      json: { ids: part, namespace },
      label: `delete ${part.length} ids ← ${index}/${namespace}`,
      summarize: () => `deleted ${part.length} ids from ${index}/${namespace}`,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Inference
// ---------------------------------------------------------------------------------------------

export interface EmbedOptions extends Common {
  model?: EmbedModel;
  /** "passage" for stored text, "query" for search text (default "passage"). */
  inputType?: "passage" | "query";
  truncate?: "END" | "NONE" | "START";
  /** llama-text-embed-v2: 384, 512, 768, 1024 (default) or 2048. */
  dimension?: number;
}

export interface EmbedResult {
  readonly vectors: readonly (readonly number[])[];
  readonly model: string;
  readonly dimension: number;
  readonly totalTokens: number;
  readonly requests: number;
  readonly ms: number;
}

/** POST /embed (hosted dense embedding), 96 inputs per request. */
export async function embed(texts: readonly string[], opts: EmbedOptions = {}): Promise<EmbedResult> {
  const model = opts.model ?? "llama-text-embed-v2";
  const vectors: number[][] = [];
  let totalTokens = 0;
  let ms = 0;
  const parts = batch(texts, EMBED_BATCH_MAX, Number.POSITIVE_INFINITY);
  for (const part of parts) {
    const r = await pc<{ data?: Array<{ values?: unknown }>; usage?: { total_tokens?: number }; model?: string }>("/embed", {
      ...opts,
      method: "POST",
      json: {
        model,
        parameters: {
          input_type: opts.inputType ?? "passage",
          truncate: opts.truncate ?? "END",
          ...(opts.dimension ? { dimension: opts.dimension } : {}),
        },
        inputs: part.map((text) => ({ text })),
      },
      label: `embed ${part.length} texts (${model})`,
      summarize: (d) => `embed ${part.length} texts (${model}) · ${(d as { usage?: { total_tokens?: number } }).usage?.total_tokens ?? "?"} tok`,
    });
    const data = r.data.data;
    if (!Array.isArray(data) || data.length !== part.length) {
      throw new PineconeShapeError(`/embed: expected ${part.length} embeddings, got ${Array.isArray(data) ? data.length : "none"}`);
    }
    for (const [i, e] of data.entries()) {
      if (!Array.isArray(e.values) || e.values.length === 0) throw new PineconeShapeError(`/embed: data[${i}] has no dense values`);
      vectors.push(e.values as number[]);
    }
    totalTokens += Number(r.data.usage?.total_tokens ?? 0);
    ms += r.ms;
  }
  return { vectors, model, dimension: vectors[0]?.length ?? 0, totalTokens, requests: parts.length, ms };
}

export type RerankDocument = string | Readonly<Record<string, string>>;

export interface RerankOptions extends Common {
  model?: RerankModel;
  /** Results to return (default: all documents). */
  topN?: number;
  /** Document fields to score (default ["text"]; bge-reranker-v2-m3 takes one field and 100 documents). */
  rankFields?: readonly string[];
  parameters?: Readonly<Record<string, unknown>>;
}

export interface RerankResult<D extends RerankDocument> {
  /** Most relevant first. `index` points into the documents you passed. */
  readonly results: ReadonlyArray<{ readonly index: number; readonly score: number; readonly document: D }>;
  readonly model: string;
  readonly rerankUnits: number;
  readonly ms: number;
}

/** POST /rerank. Strings are sent as { text }. Costs one rerank request (Starter: 500 per month). */
export async function rerank<D extends RerankDocument>(
  query: string,
  documents: readonly D[],
  opts: RerankOptions = {},
): Promise<RerankResult<D>> {
  const model = opts.model ?? "bge-reranker-v2-m3";
  if (documents.length === 0) return { results: [], model, rerankUnits: 0, ms: 0 };
  const r = await pc<{ data?: Array<{ index?: unknown; score?: unknown }>; usage?: { rerank_units?: number } }>("/rerank", {
    ...opts,
    method: "POST",
    json: {
      model,
      query,
      documents: documents.map((d) => (typeof d === "string" ? { text: d } : d)),
      return_documents: false,
      ...(opts.topN !== undefined ? { top_n: opts.topN } : {}),
      ...(opts.rankFields ? { rank_fields: opts.rankFields } : {}),
      ...(opts.parameters ? { parameters: opts.parameters } : {}),
    },
    label: `rerank ${documents.length} docs (${model})`,
    summarize: (d) => `rerank ${documents.length} docs (${model}) · ${(d as { usage?: { rerank_units?: number } }).usage?.rerank_units ?? "?"} unit`,
  });
  if (!Array.isArray(r.data.data)) throw new PineconeShapeError("/rerank: data[] missing");
  const results = r.data.data.map((x, i) => {
    const index = x.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= documents.length) {
      throw new PineconeShapeError(`/rerank: data[${i}].index out of range`);
    }
    if (typeof x.score !== "number") throw new PineconeShapeError(`/rerank: data[${i}].score missing`);
    return { index, score: x.score, document: documents[index] as D };
  });
  return { results, model, rerankUnits: Number(r.data.usage?.rerank_units ?? 0), ms: r.ms };
}

// ---------------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------------

/** Every Pinecone call: through the gateway, versioned, metered. Starter-plan usage within quota costs $0. */
async function pc<T>(path: string, opts: CallOptions & { label: string }): Promise<CallResult<T>> {
  await warmGateway();
  return call<T>(PINECONE_PROVIDER, path, {
    ...opts,
    actor: opts.actor ?? "pinecone",
    headers: { "X-Pinecone-Api-Version": PINECONE_API_VERSION, ...(opts.headers ?? {}) },
    cost: () => 0,
  });
}

function toIndexInfo(x: IndexModelWire): IndexInfo {
  if (typeof x?.name !== "string" || typeof x.host !== "string" || typeof x.status?.ready !== "boolean") {
    throw new PineconeShapeError("index model: name/host/status.ready missing");
  }
  const fm = x.embed?.field_map;
  return {
    name: x.name,
    host: x.host,
    ready: x.status.ready,
    state: String(x.status.state ?? ""),
    dimension: typeof x.dimension === "number" ? x.dimension : null,
    metric: typeof x.metric === "string" ? x.metric : null,
    embed:
      x.embed && typeof x.embed.model === "string" && fm && typeof fm === "object"
        ? { model: x.embed.model, fieldMap: fm as Record<string, string> }
        : null,
    tags: x.tags && typeof x.tags === "object" ? (x.tags as Record<string, string>) : {},
  };
}

function stateOf(d: unknown): string {
  const s = (d as IndexModelWire | null)?.status;
  return `${String(s?.state ?? "?")}${s?.ready ? "" : " (not ready)"}`;
}

function assertMatches(info: IndexInfo, spec: IntegratedIndexSpec): void {
  if (!info.embed) throw new Error(`index ${info.name} exists but has no integrated embedding`);
  if (info.embed.model !== spec.model || info.embed.fieldMap.text !== spec.fieldMap.text) {
    throw new Error(
      `index ${info.name} embeds field "${info.embed.fieldMap.text}" with ${info.embed.model}; ` +
        `asked for "${spec.fieldMap.text}" with ${spec.model} (neither can change after creation)`,
    );
  }
}

function parseSearch(d: unknown): Omit<SearchResult, "ms"> {
  const x = d as { result?: { hits?: unknown }; usage?: Record<string, unknown> } | null;
  const hits = x?.result?.hits;
  if (!Array.isArray(hits)) throw new PineconeShapeError("search: result.hits[] missing");
  return {
    hits: hits.map((h, i) => {
      const hit = h as { _id?: unknown; _score?: unknown; fields?: unknown };
      if (typeof hit._id !== "string" || typeof hit._score !== "number") throw new PineconeShapeError(`search: hits[${i}] malformed`);
      return { id: hit._id, score: hit._score, fields: (hit.fields ?? {}) as Record<string, MetadataValue> };
    }),
    usage: {
      readUnits: Number(x?.usage?.read_units ?? 0),
      embedTokens: Number(x?.usage?.embed_total_tokens ?? 0),
      rerankUnits: Number(x?.usage?.rerank_units ?? 0),
    },
  };
}

/** Pinecone index names: 1–45 chars of lowercase letters, digits and '-', starting and ending alphanumeric. */
function assertIndexName(name: string): void {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,43}[a-z0-9])?$/.test(name)) throw new RangeError(`invalid Pinecone index name "${name}"`);
}

function assertNamespace(ns: string): void {
  if (ns.length === 0 || ns.length > 512) throw new RangeError("namespace must be 1–512 characters");
}

function validateRecord(r: PineconeRecord, textField: string, i: number): void {
  if (typeof r._id !== "string" || r._id.length === 0 || r._id.length > 512) throw new RangeError(`record ${i}: _id must be 1–512 chars`);
  if ("id" in r) throw new RangeError(`record ${i} (${r._id}): carries both _id and id; Pinecone rejects that`);
  const text = r[textField];
  if (typeof text !== "string" || !text.trim()) throw new RangeError(`record ${i} (${r._id}): text field "${textField}" must be a non-empty string`);
  for (const [k, v] of Object.entries(r)) {
    const flat =
      typeof v === "string" ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (Array.isArray(v) && v.every((s) => typeof s === "string"));
    if (!flat) throw new TypeError(`record ${i} (${r._id}): field "${k}" must be a string, finite number, boolean or string[]`);
  }
}

function batch<T>(xs: readonly T[], maxItems: number, maxBytes: number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const x of xs) {
    const n = typeof x === "string" ? Buffer.byteLength(x) + 1 : 0;
    if (cur.length > 0 && (cur.length >= maxItems || bytes + n > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(x);
    bytes += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

async function mapLimit<T>(xs: readonly T[], limit: number, fn: (x: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      await fn(xs[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, xs.length)) }, worker));
}
