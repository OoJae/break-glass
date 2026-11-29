/**
 * Apify through the Sprites connector gateway. The Sprite holds no Apify token.
 *
 * Measured on hg-dev, 2026-11-29 (see docs/facts/world.md). The connector forwards only:
 *   GET  /v2/actors                    GET  /v2/actor-tasks
 *   POST /v2/actors/{actor}/runs       POST /v2/actor-tasks/{task}/runs
 *   GET  /v2/actor-runs/{run}          (the ?waitForFinish long-poll is forwarded)
 *   GET  /v2/datasets/{dataset}/items
 * Everything else gets 403 "endpoint is not supported by the Apify connector". That includes
 * /v2/store, /v2/acts/*, run-sync*, /v2/actor-runs/{run}/abort and /log.
 *
 * Consequences for this module:
 *  - Store search uses Apify's public Store API, which needs no token. The gateway is tried once
 *    per process, in case Fly adds the route later.
 *  - A run is start → long-poll → dataset.
 *  - The agent cannot abort a run, so the caps sent with startRun() are the only brake.
 *    They are required and checked against a ceiling before any request is made.
 *  - A run's cost is booked on the ledger when it ends, and settleRunCost() books the correction
 *    once Apify's usage figure settles (it moved 12–38% in the 5–15 s after each live run).
 */
import { call, callUrl, GatewayError, sleep } from "../core/gateway.ts";

const PROVIDER = "apify";
const DEFAULT_ACTOR = "agent";
export const PUBLIC_STORE_URL = "https://api.apify.com/v2/store";
/** No single run may allow more than this in Actor charges (override: APIFY_RUN_CEILING_USD). */
export const RUN_CEILING_USD = Number(process.env.APIFY_RUN_CEILING_USD ?? 1);
/** Apify holds a status request open for at most 60 s; the gateway's hard limit is 120 s. */
const LONG_POLL_SECS = 60;

export type RunStatus =
  | "READY"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "TIMING-OUT"
  | "TIMED-OUT"
  | "ABORTING"
  | "ABORTED";
export type RunFailure = "FAILED" | "TIMED-OUT" | "ABORTED";
const FAILURES: ReadonlySet<string> = new Set<RunFailure>(["FAILED", "TIMED-OUT", "ABORTED"]);
/** A run in this status will not change any more: its cost can be settled. */
export const isTerminal = (s: string): boolean => s === "SUCCEEDED" || FAILURES.has(s);

export interface StoreActor {
  id: string;
  /** "username/name": pass it straight to startRun(). */
  fullName: string;
  title: string;
  description: string;
  isVerified: boolean;
  /** FREE | PAY_PER_EVENT | PRICE_PER_DATASET_ITEM | FLAT_PRICE_PER_MONTH | ... */
  pricingModel: string;
  users30d: number;
  rating: number | null;
  url: string;
}

export interface StoreSearchOptions {
  limit?: number;
  pricingModel?: string;
  category?: string;
  actor?: string;
}

export interface RunCaps {
  /** Ceiling on what the Actor may charge for this run (pay-per-event / per-result pricing). */
  maxTotalChargeUsd: number;
  /** Apify stops the run after this many seconds. Required because the gateway refuses /abort. */
  timeoutSecs: number;
  /** Power of two between 128 and 32768. Compute cost scales with it. */
  memoryMbytes?: number;
  /** Most dataset items a pay-per-result Actor may charge for. */
  maxItems?: number;
  build?: string;
}

export interface ApifyRun {
  id: string;
  actId: string;
  status: RunStatus;
  statusMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
  defaultDatasetId: string;
  defaultKeyValueStoreId: string;
  runTimeSecs: number;
  computeUnits: number;
  /**
   * What the run has cost so far (platform usage plus Actor charges): Apify's usageTotalUsd, or the
   * sum of its per-item usageUsd breakdown if that is higher. The total briefly dips while Apify
   * settles a finished run, and the breakdown does not. The figure is provisional for about
   * 5–15 s after the run ends; see settleRunCost().
   */
  usageTotalUsd: number;
  memoryMbytes: number | null;
  timeoutSecs: number | null;
}

export interface CostSettlement {
  runId: string;
  status: RunStatus;
  /** What this process had already booked on the ledger for the run. */
  previousUsd: number;
  finalUsd: number;
  /** finalUsd - previousUsd, booked on the ledger row of the settling request. May be negative. */
  adjustmentUsd: number;
}

export interface WaitOptions {
  /** Pause between status requests if Apify answers before the run ends. Default 2 s. */
  pollMs?: number;
  /** Stop waiting after this long. The run itself keeps going until its timeoutSecs cap. */
  timeoutMs?: number;
  actor?: string;
}

export interface RunResult<T> {
  run: ApifyRun;
  items: T[];
  /** run.usageTotalUsd as of the end of the run (provisional; see settleRunCost()). */
  costUsd: number;
  /** Wall-clock time from start request to items in hand. */
  ms: number;
}

/** A run reached a terminal state other than SUCCEEDED. Its cost is still in `run.usageTotalUsd`. */
export class ApifyRunError extends Error {
  readonly status: RunFailure;
  constructor(readonly run: ApifyRun) {
    super(`Apify run ${run.id} ended ${run.status}${run.statusMessage ? `: ${run.statusMessage}` : ""}`);
    this.name = "ApifyRunError";
    this.status = run.status as RunFailure;
  }
}

/** We stopped waiting. The run is not aborted (the connector refuses that); its own cap ends it. */
export class ApifyWaitTimeoutError extends Error {
  constructor(
    readonly runId: string,
    readonly lastStatus: RunStatus | null,
    readonly waitedMs: number,
  ) {
    super(
      `Stopped waiting for Apify run ${runId} after ${Math.round(waitedMs / 1000)} s (last status ${lastStatus ?? "unknown"}). ` +
        "The connector cannot abort runs, so it ends at its own timeoutSecs cap.",
    );
    this.name = "ApifyWaitTimeoutError";
  }
}

/** The caps are missing, malformed or above RUN_CEILING_USD. Nothing was sent. */
export class ApifyCapsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApifyCapsError";
  }
}

// ---------------------------------------------------------------------------------------------
// Store discovery
// ---------------------------------------------------------------------------------------------

interface RawStoreItem {
  id?: string;
  name?: string;
  username?: string;
  title?: string;
  description?: string;
  isVerified?: boolean;
  url?: string;
  currentPricingInfo?: { pricingModel?: string } | null;
  stats?: { totalUsers30Days?: number; actorReviewRating?: number } | null;
}
interface StoreResponse {
  data: { total: number; items: RawStoreItem[] };
}

let storeRoute: "gateway" | "public" | null = null;

/** Search the Apify Store for Actors. Free: no run starts and no credits are used. */
export async function storeSearch(query: string, opts: StoreSearchOptions = {}): Promise<StoreActor[]> {
  const q = {
    search: query,
    limit: Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 5))),
    pricingModel: opts.pricingModel,
    category: opts.category,
  };
  const shown = query.length > 60 ? `${query.slice(0, 57)}...` : query;
  const common = {
    query: q,
    actor: opts.actor ?? DEFAULT_ACTOR,
    summarize: (p: unknown) => {
      const items = (p as StoreResponse).data.items;
      const top = items[0];
      const best = top ? `; top: ${top.username}/${top.name} (${top.currentPricingInfo?.pricingModel ?? "?"})` : "";
      return `Apify Store: ${items.length} Actor(s) for "${shown}"${best}`;
    },
  };
  if (storeRoute !== "public") {
    try {
      const r = await call<StoreResponse>(PROVIDER, "/v2/store", { ...common, label: "store search via gateway" });
      storeRoute = "gateway";
      return r.data.data.items.map(toStoreActor);
    } catch (err) {
      if (!isRouteRefused(err) && !isNotConnected(err)) throw err;
      storeRoute = "public";
    }
  }
  // The public Store API needs no token, so nothing secret is sent.
  const r = await callUrl<StoreResponse>(PROVIDER, PUBLIC_STORE_URL, {
    ...common,
    label: "store search (public API, no token)",
  });
  return r.data.data.items.map(toStoreActor);
}

function toStoreActor(raw: RawStoreItem): StoreActor {
  const fullName = `${raw.username ?? ""}/${raw.name ?? ""}`;
  return {
    id: String(raw.id ?? ""),
    fullName,
    title: String(raw.title ?? raw.name ?? ""),
    description: String(raw.description ?? ""),
    isVerified: raw.isVerified === true,
    pricingModel: String(raw.currentPricingInfo?.pricingModel ?? "UNKNOWN"),
    users30d: Number(raw.stats?.totalUsers30Days ?? 0),
    rating: typeof raw.stats?.actorReviewRating === "number" ? raw.stats.actorReviewRating : null,
    url: String(raw.url ?? `https://apify.com/${fullName}`),
  };
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

interface RawRun {
  id: string;
  actId?: string;
  status: string;
  statusMessage?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
  defaultDatasetId?: string;
  defaultKeyValueStoreId?: string;
  stats?: { runTimeSecs?: number; computeUnits?: number } | null;
  usageTotalUsd?: number | null;
  usageUsd?: Record<string, number> | null;
  options?: { memoryMbytes?: number; timeoutSecs?: number } | null;
}

/** Start an Actor run with hard caps. Returns as soon as Apify accepts it (status READY/RUNNING). */
export async function startRun(
  actorId: string,
  input: unknown,
  caps: RunCaps,
  opts: { actor?: string } = {},
): Promise<ApifyRun> {
  const id = actorPathId(actorId);
  checkCaps(caps);
  const r = await call<{ data: RawRun }>(PROVIDER, `/v2/actors/${id}/runs`, {
    method: "POST",
    json: input ?? {},
    query: {
      timeout: caps.timeoutSecs,
      memory: caps.memoryMbytes,
      maxItems: caps.maxItems,
      maxTotalChargeUsd: caps.maxTotalChargeUsd,
      build: caps.build,
    },
    // A retried POST after a lost response could start a second paid run. Core retries network
    // errors regardless of retryOn, so a failed start is reported, never retried.
    retries: 0,
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: `start ${id}`,
    summarize: (p) => {
      const run = runOf(p);
      return `Started ${id} run ${run.id} (caps: ${usd(caps.maxTotalChargeUsd)}, ${caps.timeoutSecs} s, ${run.memoryMbytes ?? caps.memoryMbytes ?? "default"} MB)`;
    },
  });
  return toRun(r.data.data);
}

/** One status read. Costs nothing and records no cost. */
export async function getRun(runId: string, opts: { actor?: string } = {}): Promise<ApifyRun> {
  const r = await call<{ data: RawRun }>(PROVIDER, `/v2/actor-runs/${pathId(runId)}`, {
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: `run ${runId} status`,
    summarize: (p) => describeRun(runOf(p)),
  });
  return toRun(r.data.data);
}

/** runId → cost already booked on the ledger by this process. */
const booked = new Map<string, number>();

/**
 * Wait for a run to finish, using Apify's long-poll (`waitForFinish`), so a 20-second run takes one
 * request, not a tight loop. Resolves on SUCCEEDED. Throws ApifyRunError on FAILED, TIMED-OUT or
 * ABORTED, and ApifyWaitTimeoutError if `timeoutMs` passes first.
 * The run's cost as of the moment it ended goes on the ledger row of the request that saw it end.
 * That figure is provisional; settleRunCost() books the correction.
 */
export async function waitForRun(runId: string, opts: WaitOptions = {}): Promise<ApifyRun> {
  const pollMs = opts.pollMs ?? 2_000;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const t0 = Date.now();
  let last: ApifyRun | null = null;
  for (;;) {
    const remaining = timeoutMs - (Date.now() - t0);
    if (remaining <= 0) throw new ApifyWaitTimeoutError(runId, last?.status ?? null, Date.now() - t0);
    const waitSecs = Math.min(LONG_POLL_SECS, Math.floor(remaining / 1000));
    const r = await call<{ data: RawRun }>(PROVIDER, `/v2/actor-runs/${pathId(runId)}`, {
      query: { waitForFinish: waitSecs },
      timeoutMs: waitSecs * 1000 + 20_000,
      actor: opts.actor ?? DEFAULT_ACTOR,
      label: `run ${runId} status`,
      cost: (p) => billOnce(runOf(p)),
      summarize: (p) => describeRun(runOf(p)),
    });
    last = toRun(r.data.data);
    if (last.status === "SUCCEEDED") return last;
    if (FAILURES.has(last.status)) throw new ApifyRunError(last);
    await sleep(Math.max(0, Math.min(pollMs, timeoutMs - (Date.now() - t0))));
  }
}

/** Read a dataset's items. `clean` (default true) drops empty items and hidden "#" fields. */
export async function datasetItems<T = Record<string, unknown>>(
  datasetId: string,
  opts: { limit?: number; offset?: number; clean?: boolean; fields?: string[]; actor?: string } = {},
): Promise<T[]> {
  const r = await call<T[]>(PROVIDER, `/v2/datasets/${pathId(datasetId)}/items`, {
    query: {
      format: "json",
      clean: opts.clean ?? true,
      limit: Math.max(1, Math.trunc(opts.limit ?? 100)),
      offset: opts.offset,
      fields: opts.fields?.join(","),
    },
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: `dataset ${datasetId} items`,
    summarize: (p) => `Read ${Array.isArray(p) ? p.length : 0} item(s) from Apify dataset ${datasetId}`,
  });
  if (!Array.isArray(r.data)) throw new Error(`Apify dataset ${datasetId} did not return a JSON array`);
  return r.data;
}

/** Start a capped run, wait for it, and read its default dataset. */
export async function runAndCollect<T = Record<string, unknown>>(
  actorId: string,
  input: unknown,
  caps: RunCaps,
  opts: { pollMs?: number; timeoutMs?: number; itemLimit?: number; actor?: string } = {},
): Promise<RunResult<T>> {
  const t0 = performance.now();
  const started = await startRun(actorId, input, caps, opts);
  const run = await waitForRun(started.id, {
    pollMs: opts.pollMs,
    // The run's own cap, plus time for container start and the final status write.
    timeoutMs: opts.timeoutMs ?? (caps.timeoutSecs + 60) * 1000,
    actor: opts.actor,
  });
  const items = await datasetItems<T>(run.defaultDatasetId, {
    limit: opts.itemLimit ?? caps.maxItems ?? 100,
    actor: opts.actor,
  });
  return { run, items, costUsd: run.usageTotalUsd, ms: performance.now() - t0 };
}

/**
 * Apify revises a run's usage after it ends. Measured: 12–38% low at the end, settled 5–15 s later.
 * Call this 15 s or more after a run ends to book the difference (possibly negative) on the ledger,
 * so totals match Apify. It is one free status read. A run this process never booked is booked in full.
 */
export async function settleRunCost(runId: string, opts: { actor?: string } = {}): Promise<CostSettlement> {
  const previousUsd = booked.get(runId) ?? 0;
  const adjustment = (run: ApifyRun) => (isTerminal(run.status) ? run.usageTotalUsd - previousUsd : 0);
  const r = await call<{ data: RawRun }>(PROVIDER, `/v2/actor-runs/${pathId(runId)}`, {
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: `settle run ${runId} cost`,
    cost: (p) => adjustment(runOf(p)),
    summarize: (p) => {
      const run = runOf(p);
      if (!isTerminal(run.status)) return `Apify run ${run.id} is still ${run.status}; no cost to settle yet`;
      const d = adjustment(run);
      return `Settled Apify run ${run.id} at ${usd(run.usageTotalUsd)} (${d < 0 ? "-" : "+"}${usd(Math.abs(d))} vs booked)`;
    },
  });
  const run = toRun(r.data.data);
  if (isTerminal(run.status)) booked.set(run.id, run.usageTotalUsd);
  return { runId: run.id, status: run.status, previousUsd, finalUsd: run.usageTotalUsd, adjustmentUsd: adjustment(run) };
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function toRun(raw: RawRun): ApifyRun {
  return {
    id: String(raw.id),
    actId: raw.actId ?? "",
    status: raw.status as RunStatus,
    statusMessage: raw.statusMessage ?? null,
    startedAt: raw.startedAt ?? "",
    finishedAt: raw.finishedAt ?? null,
    defaultDatasetId: raw.defaultDatasetId ?? "",
    defaultKeyValueStoreId: raw.defaultKeyValueStoreId ?? "",
    runTimeSecs: raw.stats?.runTimeSecs ?? 0,
    computeUnits: raw.stats?.computeUnits ?? 0,
    usageTotalUsd: Math.max(
      raw.usageTotalUsd ?? 0,
      Object.values(raw.usageUsd ?? {}).reduce((sum, v) => sum + (Number.isFinite(v) ? v : 0), 0),
    ),
    memoryMbytes: raw.options?.memoryMbytes ?? null,
    timeoutSecs: raw.options?.timeoutSecs ?? null,
  };
}

const runOf = (parsed: unknown): ApifyRun => toRun((parsed as { data: RawRun }).data);

/** Book a finished run's cost once per process; later reads of the same run book nothing. */
function billOnce(run: ApifyRun): number {
  if (!isTerminal(run.status) || booked.has(run.id)) return 0;
  booked.set(run.id, run.usageTotalUsd);
  return run.usageTotalUsd;
}

function describeRun(run: ApifyRun): string {
  const cost = isTerminal(run.status) ? ` · ${run.computeUnits.toFixed(4)} CU · ${usd(run.usageTotalUsd)}` : "";
  return `Apify run ${run.id} ${run.status} after ${run.runTimeSecs.toFixed(1)} s${cost}`;
}

function checkCaps(c: RunCaps): void {
  if (!(Number.isFinite(c.maxTotalChargeUsd) && c.maxTotalChargeUsd > 0 && c.maxTotalChargeUsd <= RUN_CEILING_USD)) {
    throw new ApifyCapsError(`maxTotalChargeUsd must be > 0 and <= ${usd(RUN_CEILING_USD)}; got ${c.maxTotalChargeUsd}`);
  }
  if (!(Number.isInteger(c.timeoutSecs) && c.timeoutSecs > 0 && c.timeoutSecs <= 3600)) {
    throw new ApifyCapsError(`timeoutSecs must be a whole number of seconds from 1 to 3600; got ${c.timeoutSecs}`);
  }
  const m = c.memoryMbytes;
  if (m !== undefined && !(Number.isInteger(m) && m >= 128 && m <= 32768 && (m & (m - 1)) === 0)) {
    throw new ApifyCapsError(`memoryMbytes must be a power of two from 128 to 32768; got ${m}`);
  }
  if (c.maxItems !== undefined && !(Number.isInteger(c.maxItems) && c.maxItems > 0)) {
    throw new ApifyCapsError(`maxItems must be a positive whole number; got ${c.maxItems}`);
  }
}

/** "apify/website-content-crawler" → "apify~website-content-crawler" (the API's path form). */
function actorPathId(actorId: string): string {
  const id = actorId.trim().replace("/", "~");
  if (!/^[A-Za-z0-9._-]+(~[A-Za-z0-9._-]+)?$/.test(id)) throw new Error(`Not an Apify Actor id: "${actorId}"`);
  return id;
}

function pathId(id: string): string {
  if (!/^[A-Za-z0-9._~-]+$/.test(id)) throw new Error(`Not an Apify id: "${id}"`);
  return id;
}

function usd(n: number): string {
  return `$${n.toFixed(n !== 0 && Math.abs(n) < 0.01 ? 4 : 2)}`;
}

/** The gateway refused the route (its allowlist), as opposed to Apify answering 403. */
function isRouteRefused(err: unknown): boolean {
  return (
    err instanceof GatewayError &&
    err.status === 403 &&
    /not supported by the \w+ connector|endpoint not allowed/i.test(err.message)
  );
}

function isNotConnected(err: unknown): boolean {
  return err instanceof GatewayError && err.status === 0 && /is not available to this Sprite/.test(err.message);
}

// ---------------------------------------------------------------------------------------------
// Keyless Store reads for the sommelier (docs/facts/spike-city.md §2): pricing, input schema, minimum cap
// ---------------------------------------------------------------------------------------------

/** One event of a pay-per-event Actor's price list, at the tier we pay. */
export interface EventPrice {
  name: string;
  usd: number;
  primary: boolean;
}
/** A Store listing with what the sommelier scores on. Third-party text (title, description) is only regex-matched. */
export interface StoreCandidate {
  fullName: string;
  title: string;
  description: string;
  isVerified: boolean;
  /** Store notice ("NONE" when clean). */
  notice: string;
  users30d: number;
  rating: number | null;
  reviews: number;
  pricingModel: string;
  /** Pay-per-event prices at `tier`; empty for other models. */
  events: EventPrice[];
  /** Property names of the Actor's input schema (the Store embeds names and types only). */
  inputProps: string[];
}
/** The keyless /v2/acts/{id} read: the minimum cap a run may set, and the default memory. */
export interface ActorDetails {
  minimalMaxTotalChargeUsd: number | null;
  defaultMemoryMbytes: number | null;
  isDeprecated: boolean;
}

interface RawPricing {
  pricingModel?: string;
  startedAt?: string;
  minimalMaxTotalChargeUsd?: number;
  pricingPerEvent?: { actorChargeEvents?: Record<string, { eventPriceUsd?: number; isPrimaryEvent?: boolean; eventTieredPricingUsd?: Record<string, { tieredEventPriceUsd?: number }> }> };
}
interface RawCandidate extends RawStoreItem {
  notice?: string;
  stats?: RawStoreItem["stats"] & { actorReviewCount?: number };
  currentPricingInfo?: RawPricing;
  inputSchema?: { properties?: Record<string, unknown> };
}

/**
 * Store search with pricing and input schema, keyless. `includeInputSchema` caps `limit` at 10 (Apify answers 400
 * otherwise, MEASURED). Search by text, or list one developer's Actors with `username`.
 */
export async function storeCandidates(params: { search?: string; username?: string }, opts: { tier?: string; actor?: string } = {}): Promise<StoreCandidate[]> {
  const shown = params.search ? `"${params.search.slice(0, 60)}"` : `username=${params.username}`;
  const r = await callUrl<{ data?: { items?: RawCandidate[] } }>(PROVIDER, PUBLIC_STORE_URL, {
    query: { ...params, limit: 10, includeInputSchema: true },
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: `store candidates (public, no token) ${shown}`,
    summarize: (p) => `Apify Store: ${((p as { data?: { items?: unknown[] } }).data?.items ?? []).length} Actor(s) for ${shown}`,
  });
  const tier = opts.tier ?? "FREE";
  return (r.data.data?.items ?? []).map((raw) => {
    const p = raw.currentPricingInfo;
    const events = Object.entries(p?.pricingPerEvent?.actorChargeEvents ?? {}).map(([name, e]) => ({
      name,
      usd: e.eventTieredPricingUsd?.[tier]?.tieredEventPriceUsd ?? e.eventPriceUsd ?? 0,
      primary: e.isPrimaryEvent === true,
    }));
    return {
      fullName: `${raw.username ?? ""}/${raw.name ?? ""}`,
      title: String(raw.title ?? raw.name ?? ""),
      description: String(raw.description ?? ""),
      isVerified: raw.isVerified === true,
      notice: String(raw.notice ?? "NONE"),
      users30d: Number(raw.stats?.totalUsers30Days ?? 0),
      rating: typeof raw.stats?.actorReviewRating === "number" ? raw.stats.actorReviewRating : null,
      reviews: Number(raw.stats?.actorReviewCount ?? 0),
      pricingModel: String(p?.pricingModel ?? "UNKNOWN"),
      events,
      inputProps: Object.keys(raw.inputSchema?.properties ?? {}),
    };
  });
}

/** Keyless GET https://api.apify.com/v2/acts/<user>~<name>: the current pricing's minimum cap. null if unreadable. */
export async function actorDetails(fullName: string, opts: { actor?: string; now?: () => Date } = {}): Promise<ActorDetails | null> {
  try {
    const r = await callUrl<{ data?: { defaultRunOptions?: { memoryMbytes?: number }; pricingInfos?: RawPricing[]; isDeprecated?: boolean } }>(PROVIDER, `https://api.apify.com/v2/acts/${actorPathId(fullName)}`, {
      actor: opts.actor ?? DEFAULT_ACTOR,
      label: `actor details (public, no token) ${fullName}`,
      summarize: () => `Apify Actor details for ${fullName}`,
    });
    const d = r.data.data;
    const now = (opts.now ?? (() => new Date()))().getTime();
    const current = (d?.pricingInfos ?? []).filter((p) => !p.startedAt || Date.parse(p.startedAt) <= now).pop();
    return {
      minimalMaxTotalChargeUsd: typeof current?.minimalMaxTotalChargeUsd === "number" ? current.minimalMaxTotalChargeUsd : null,
      defaultMemoryMbytes: d?.defaultRunOptions?.memoryMbytes ?? null,
      isDeprecated: d?.isDeprecated === true,
    };
  } catch {
    return null;
  }
}
