/**
 * Sprites connector gateway: self-discovery + one metered, retrying HTTP client.
 *
 * The agent never holds a provider key. It asks the platform which connectors this
 * Sprite may use (`GET /v1/gateway/list`), then calls
 *   https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>
 * with NO Authorization header; the gateway authenticates the Sprite by its platform
 * identity and injects the real credential server-side.
 *
 * Every call is recorded in the ledger with latency, bytes that left the VM, and a cost estimate.
 */
import { ledger } from "./ledger.ts";

export const GATEWAY_ROOT = process.env.SPRITES_GATEWAY_ROOT ?? "https://api.sprites.dev/v1/gateway";

export interface Connection {
  id: string;
  provider: string;
  displayName: string;
  baseUrl: string; // gateway_base_url
  accessPolicy: unknown;
  connectionType: string;
}

export interface Discovery {
  connections: Connection[];
  available: string[]; // providers that could be connected but are not
  fetchedAt: string;
}

let cache: Discovery | null = null;

/** Ask the platform what this Sprite can reach. Cached for the process lifetime. */
export async function discover(force = false): Promise<Discovery> {
  if (cache && !force) return cache;
  const t0 = performance.now();
  const { res, text } = await fetchTextWithRetry(`${GATEWAY_ROOT}/list`, { method: "GET" }, { retries: 4, timeoutMs: 20_000 });
  const body = JSON.parse(text) as {
    available?: Array<{ provider: string }>;
    connections?: Array<Record<string, unknown>>;
  };
  const connections: Connection[] = (body.connections ?? []).map((c) => ({
    id: String(c.id),
    provider: String(c.provider),
    displayName: String(c.display_name ?? c.provider),
    baseUrl: String(c.gateway_base_url),
    accessPolicy: c.access_policy,
    connectionType: String(c.connection_type ?? ""),
  }));
  const connected = new Set(connections.map((c) => c.provider));
  cache = {
    connections,
    available: (body.available ?? []).map((a) => a.provider).filter((p) => !connected.has(p)),
    fetchedAt: new Date().toISOString(),
  };
  ledger().record({
    kind: "system",
    actor: "gateway",
    provider: "sprites",
    endpoint: "/v1/gateway/list",
    status: res.status,
    ms: performance.now() - t0,
    summary: `Discovered ${connections.length} connectors: ${connections.map((c) => c.provider).join(", ") || "none"}`,
    data: { providers: connections.map((c) => c.provider) },
  });
  return cache;
}

export async function hasProvider(provider: string): Promise<boolean> {
  return (await discover()).connections.some((c) => c.provider === provider);
}

/** Base URL for a provider (first matching connection). Throws a clear error if not connected. */
export async function baseUrl(provider: string): Promise<string> {
  const env = process.env[`GATEWAY_${provider.toUpperCase()}_BASE`];
  if (env) return env.replace(/\/$/, "");
  const conn = (await discover()).connections.find((c) => c.provider === provider);
  if (!conn) {
    throw new GatewayError(
      `Connector "${provider}" is not available to this Sprite. Add it in Sprites → Connectors and grant this Sprite access.`,
      0,
      provider,
    );
  }
  return conn.baseUrl.replace(/\/$/, "");
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly provider: string,
    readonly body?: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

export interface CallOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  json?: unknown; // request body (JSON)
  body?: BodyInit; // raw body (e.g. multipart for Box uploads)
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number; // gateway hard limit is 120 s
  retries?: number;
  actor?: string; // who is calling (for the ledger)
  label?: string; // short human label for the ledger line
  /** Estimate USD cost from the parsed response (partner modules supply this). */
  cost?: (parsed: unknown) => number;
  /** Summarize the response for the ledger (never raw dumps / secrets). */
  summarize?: (parsed: unknown, status: number) => string;
  /** Return raw Response instead of parsing (e.g. file downloads). */
  raw?: boolean;
  /** Don't throw on these statuses; return them to the caller. */
  allowStatus?: number[];
  /** Override which HTTP statuses are retried (default: 408,409,425,429,500,502,503,504,529). */
  retryOn?: number[];
  /**
   * Retry after a network error or client-side timeout? Default: true for GET/HEAD, false otherwise,
   * because a POST that timed out may still have been processed (and billed) upstream.
   */
  retryNetwork?: boolean;
  /**
   * Small structured payload for the ledger row (e.g. units consumed). Never secrets. Its top-level `family` or
   * `public` key (contracts ledgerData()) is the row's scope, and every row of the call keeps it: see scopeOf().
   */
  data?: (parsed: unknown) => unknown;
}

/** Where a ledger row goes (contracts LedgerScope): a `{family: …}` row never reaches a public route or stream (I-27). */
type RowScope = "family" | "public";

/**
 * The scope of a call's ledger rows, read from what the caller's `data` returns without the response (the top-level
 * `family` or `public` key that ledgerData() writes). A refused, failed or timed-out call keeps that scope, with no
 * payload, so a real or drill incident's call never turns into a public row because the far end said no (SEC-01,
 * I-27). A `data` that cannot run without the response cannot say where its rows go, so they stay private. No
 * `data`, or a payload with neither key: unscoped, as before.
 */
function scopeOf(opts: CallOptions): RowScope | null {
  if (!opts.data) return null;
  let probe: unknown;
  try {
    probe = opts.data(undefined);
  } catch {
    return "family";
  }
  if (probe === null || typeof probe !== "object") return null;
  return Object.hasOwn(probe, "family") ? "family" : Object.hasOwn(probe, "public") ? "public" : null;
}

/** A row's data when the response is not used: the scope alone (`{family: null}`), never anything the far end sent. */
function scopeOnly(scope: RowScope | null): { family: null } | { public: null } | undefined {
  return scope === "family" ? { family: null } : scope === "public" ? { public: null } : undefined;
}

export interface CallResult<T = unknown> {
  status: number;
  data: T;
  ms: number;
  bytesOut: number;
  bytesIn: number;
  costUsd: number;
  headers: Headers;
}

/** Call a connector through the gateway. */
export async function call<T = unknown>(provider: string, path: string, opts: CallOptions = {}): Promise<CallResult<T>> {
  const base = await baseUrl(provider);
  return callUrl<T>(provider, `${base}${path.startsWith("/") ? path : `/${path}`}`, opts);
}

/** Same metering + retries for a non-gateway URL (e.g. local Ollama, Sprites REST API). */
export async function callUrl<T = unknown>(
  provider: string,
  url: string,
  opts: CallOptions = {},
): Promise<CallResult<T>> {
  const u = new URL(url);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: BodyInit | undefined = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers["content-type"] ??= "application/json";
  }
  const method = opts.method ?? (body !== undefined ? "POST" : "GET");
  // bytesOut = bytes that LEFT THIS VM. Loopback calls (local Ollama, local services) never leave it.
  const isLocal = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname);
  const bytesOut = isLocal
    ? 0
    : estimateBytes(body) + Object.entries(headers).reduce((n, [k, v]) => n + k.length + v.length + 4, 0);
  const scope = scopeOf(opts);
  const retry: RetryOptions = {
    retries: opts.retries ?? 3,
    timeoutMs: opts.timeoutMs ?? 110_000,
    retryOn: opts.retryOn,
    retryNetwork: opts.retryNetwork ?? method === "GET",
  };
  const t0 = performance.now();
  let res: Response;
  let text = "";
  try {
    // A raw caller reads the body itself, under its own deadline; every other body is read here under `timeoutMs`.
    if (opts.raw) res = await fetchWithRetry(u.toString(), { method, headers, body }, retry);
    else ({ res, text } = await fetchTextWithRetry(u.toString(), { method, headers, body }, retry));
  } catch (err) {
    const ms = performance.now() - t0;
    ledger().record({
      kind: "call",
      actor: opts.actor ?? "agent",
      provider,
      endpoint: u.pathname.replace(/\/v1\/gateway\/[^/]+\/[^/]+/, ""),
      status: 0,
      ms,
      bytesOut,
      summary: `${opts.label ?? method} failed: ${(err as Error).message}`.slice(0, 240),
      data: scopeOnly(scope),
    });
    throw new GatewayError(`${provider} ${method} ${u.pathname} failed: ${(err as Error).message}`, 0, provider);
  }
  const ms = performance.now() - t0;
  const endpoint = u.pathname.replace(/\/v1\/gateway\/[^/]+\/[^/]+/, "");

  if (opts.raw) {
    const len = Number(res.headers.get("content-length") ?? 0);
    ledger().record({
      kind: "call",
      actor: opts.actor ?? "agent",
      provider,
      endpoint,
      status: res.status,
      ms,
      bytesOut,
      bytesIn: len,
      summary: `${opts.label ?? `${method} ${endpoint}`} → ${res.status}`,
      data: scopeOnly(scope),
    });
    return { status: res.status, data: res as unknown as T, ms, bytesOut, bytesIn: len, costUsd: 0, headers: res.headers };
  }

  const bytesIn = Buffer.byteLength(text);
  let parsed: unknown = text;
  if ((res.headers.get("content-type") ?? "").includes("json") || /^[\s]*[[{]/.test(text)) {
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep text */
    }
  }
  const ok = res.ok || (opts.allowStatus ?? []).includes(res.status);
  const costUsd = ok && opts.cost ? safe(() => opts.cost!(parsed), 0) : 0;
  const summary = ok
    ? (opts.summarize ? safe(() => opts.summarize!(parsed, res.status), "") : "") ||
      `${opts.label ?? `${method} ${endpoint}`} → ${res.status}`
    : `${opts.label ?? `${method} ${endpoint}`} → ${res.status} ${errorMessage(parsed)}`.slice(0, 240);
  ledger().record({
    kind: "call",
    actor: opts.actor ?? "agent",
    provider,
    endpoint,
    status: res.status,
    ms,
    bytesOut,
    bytesIn,
    costUsd,
    summary,
    // A failed call's row keeps the scope and drops the payload: nothing from an error body lands in data.
    data: ok && opts.data ? (safe(() => opts.data!(parsed), undefined) ?? scopeOnly(scope)) : scopeOnly(scope),
  });
  if (!ok) {
    throw new GatewayError(
      `${provider} ${method} ${endpoint} → ${res.status}: ${errorMessage(parsed)}`,
      res.status,
      provider,
      text.slice(0, 2000),
    );
  }
  return { status: res.status, data: parsed as T, ms, bytesOut, bytesIn, costUsd, headers: res.headers };
}

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export interface RetryOptions {
  retries?: number;
  /** Per attempt. fetchWithRetry: until the headers. fetchTextWithRetry: until the whole body is read. */
  timeoutMs?: number;
  retryOn?: number[];
  retryNetwork?: boolean;
}

/**
 * fetch with timeout, exponential backoff + jitter, and Retry-After support. The timer stops at the headers, so the
 * caller reads the body under a deadline of its own (a large download), or uses fetchTextWithRetry().
 */
export function fetchWithRetry(url: string, init: RequestInit, opts: RetryOptions = {}): Promise<Response> {
  return attempts(url, init, opts, async (res) => res);
}

/**
 * fetchWithRetry, then the whole body as text under the same per-attempt timer: a body that stalls after the headers
 * ends at `timeoutMs` too, instead of never (MEASURED by W2's verifier: a stalled body was still pending after 330 s).
 * A body that times out is a network error, so it is retried only where one is (`retryNetwork`).
 */
export function fetchTextWithRetry(url: string, init: RequestInit, opts: RetryOptions = {}): Promise<{ res: Response; text: string }> {
  return attempts(url, init, opts, async (res, signal) => ({ res, text: await Promise.race([res.text(), abortOf(signal)]) }));
}

/** The retry loop. `read` runs while the attempt's timer is still armed; a retried answer's body is discarded. */
async function attempts<T>(
  url: string,
  init: RequestInit,
  { retries = 3, timeoutMs = 110_000, retryOn, retryNetwork = true }: RetryOptions,
  read: (res: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const retrySet = retryOn ? new Set(retryOn) : RETRY_STATUS;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let wait: number;
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      if (!retrySet.has(res.status) || attempt === retries) return await read(res, ctrl.signal);
      res.body?.cancel().catch(() => {});
      const ra = Number(res.headers.get("retry-after"));
      wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : backoff(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt === retries || !retryNetwork) throw err;
      wait = backoff(attempt);
    } finally {
      clearTimeout(timer);
    }
    await sleep(wait);
  }
  throw lastErr instanceof Error ? lastErr : new Error("fetchWithRetry exhausted");
}

/** Rejects when `signal` aborts. A backstop: Bun already ends a pending res.text() on abort (MEASURED, Bun 1.4.5). */
function abortOf(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(signal.reason);
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000) + Math.floor(Math.random() * 250);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function estimateBytes(body: BodyInit | undefined): number {
  if (body === undefined || body === null) return 0;
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof FormData) {
    let n = 0;
    for (const [k, v] of body.entries()) n += k.length + (typeof v === "string" ? Buffer.byteLength(v) : (v as Blob).size);
    return n;
  }
  return 0;
}

function errorMessage(parsed: unknown): string {
  if (typeof parsed === "string") return parsed.slice(0, 200);
  const p = parsed as Record<string, unknown> | null;
  const e = p?.error;
  if (typeof e === "string") return e.slice(0, 200);
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message).slice(0, 200);
  if (p && "message" in p) return String(p.message).slice(0, 200);
  return JSON.stringify(parsed).slice(0, 200);
}

function safe<T>(f: () => T, fallback: T): T {
  try {
    return f();
  } catch {
    return fallback;
  }
}
