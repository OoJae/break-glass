/**
 * The door's HTTP front (W4): static pages, the SSE streams and the ledger routes. The door (W1) mounts its JSON
 * routes through `extraRoutes` and says who is watching a stream through `viewer` (it verifies the tokens).
 *
 *   GET /                     the scan page (index.html) when present, else a redirect to /drill
 *   GET /drill /phone/:token /label/:token /a/:token /q/:token /i/:token   static pages. A GET never changes state (I-33)
 *   GET /events               SSE: public UiEvents and public ledger rows; ?token= adds that incident (viewer hook)
 *   GET /phone/:token/events  SSE: only audience phone:<id>
 *   GET /api/ledger           the newest ?limit= public rows, filtered before the limit (I-27)
 *   GET /api/totals           per-provider calls, cost and bytes out, over public rows only (I-27)
 *   GET /api/verify           whether the ledger's hash chain held at the last check: {ok} only (a row count would count
 *                             {family} rows). verifyChain() reads every row on the event loop, so no request runs it
 *                             (SEC-03): the chain is checked when the server starts, then again at most once a minute,
 *                             after an answer that found the last check stale.
 * The API and the streams answer GET only; HEAD is for the static files.
 *
 * A public ledger row is one whose payload is scoped {public: …} and not {family: …} (ledgerData, isPublicRow). A row
 * with no scope never leaves ledger.db either: a gateway call whose caller passed no data (a Pushover page, a receipt
 * poll, a refused or failed call) cannot be told from a family's, so a module that forgets to scope its rows leaks
 * nothing (I-27, SEC-01).
 *
 * emit(type, payload, audience = "public") validates the event (validateUiEvent) and delivers it only to the streams
 * where audienceReaches(audience, viewer). An invalid event is dropped, so a page copy that carries a link (PageView.text
 * rejects "://", I-26) never reaches a stream.
 *
 * An anonymous client can neither fill the door's memory with streams nor take every stream (SEC-07):
 *   - an event, or a public ledger row, is serialized and encoded once, however many streams it goes to;
 *   - a stream with more than SSE_MAX_QUEUED_BYTES its client has not taken yet is dropped instead of queueing more
 *     (EventSource reconnects after `retry`, and the drill page then reloads its snapshot);
 *   - SSE_LIMITS: at most `total` open streams per server, and `perClient` from one client, keyed the way the door keys
 *     its demo limit (streamClient: the last X-Forwarded-For entry, the nearest proxy's). Over the client's limit a
 *     stream is 429 rate_limited, over the total 503 not_available. A request with no X-Forwarded-For ("direct": the
 *     laptop door, where every client is the same key) counts toward the total only;
 *   - a request that is not a stream gets the short idle limit (IDLE_TIMEOUT_S.request); a stream keeps the long one.
 * A stream opened with a token ends once the viewer hook no longer vouches for it (the token expired: SEC-21). The
 * hook is asked again with every ping; EventSource then reconnects as whoever the request is now.
 *
 * No error shows Bun's development page, which names the door's paths and source lines (SEC-06): a Host that is not a
 * URL authority is 400 bad_request, and anything that throws is 500 internal.
 */
import type { Server } from "bun";
import { fileURLToPath } from "node:url";
import { ledger, type Ledger, type LedgerRow } from "../core/ledger.ts";
import { audienceReaches, validateUiEvent, type ApiErrorCode, type UiAudience, type UiEventType, type UiViewer } from "../shared/contracts.ts";

type Handler = (req: Request, url: URL) => Response | undefined | Promise<Response | undefined>;
/** Resolves who is asking from the request (the door verifies ?token= or the phone token in the path). null = the public. */
export type ViewerHook = (req: Request, url: URL) => UiViewer | null | Promise<UiViewer | null>;
export interface ServerOptions {
  port?: number;
  extraRoutes?: Handler[];
  viewer?: ViewerHook;
  /** Stream limits (default SSE_LIMITS). */
  streamLimits?: Partial<StreamLimits>;
  /** Seconds a request that is not a stream may sit idle (default IDLE_TIMEOUT_S.request). */
  idleTimeoutS?: number;
  /** How often a stream is pinged and its viewer asked again (default SSE_PING_MS). */
  pingMs?: number;
}
export interface StreamLimits {
  /** Open streams per server. */
  total: number;
  /** Open streams per client (streamClient), when the request names one. */
  perClient: number;
}

/** The static files' directory as a filesystem path: a URL pathname would keep %20 for a space in the checkout path. */
export function publicDir(moduleUrl: string): string {
  return fileURLToPath(new URL("./public/", moduleUrl));
}
const PUBLIC_DIR = publicDir(import.meta.url);
const SSE_PING_MS = 15_000;
/** /api/verify re-derives the hash chain at most this often (see the header). */
export const VERIFY_EVERY_MS = 60_000;
/**
 * Open streams (see the header). A judge's drill page and a phone or two, with a reconnect still closing, fit in
 * perClient; 200 streams that each hold at most SSE_MAX_QUEUED_BYTES (plus one event) is about 50 MiB at worst.
 */
export const SSE_LIMITS: Readonly<StreamLimits> = { total: 200, perClient: 8 };
/** A stream whose client has not taken more than this many bytes yet is dropped. */
export const SSE_MAX_QUEUED_BYTES = 256 * 1024;
/**
 * Idle limits, in seconds. Bun counts a request whose answer is still being worked out as idle, so the short one sits
 * above the door's slowest answer (a scan waits for its Pushover pages, each at most 15 s). A stream keeps the long one.
 */
export const IDLE_TIMEOUT_S = { request: 60, stream: 255 } as const;
/** What a refused stream is told: try again in this many seconds. */
const STREAM_RETRY_S = 30;
/** Refused streams are logged at most once per this long, with their count. */
const REFUSAL_LOG_MS = 60_000;
/** No static file has a path this long (the longest is under 30 characters). */
const MAX_STATIC_PATH = 128;
const AUDIENCE_RE = /^(public|incident:[0-9]{4,6}|phone:ph-[0-9a-z]{4,12})$/;

/** Static pages served by the door (API_ROUTES owner W4). The token stays in the path; the page reads it from location. */
const PAGES: ReadonlyArray<{ re: RegExp; file: string }> = [
  { re: /^\/drill$/, file: "drill.html" },
  { re: /^\/home$/, file: "home.html" },
  { re: /^\/how$/, file: "how.html" },
  { re: /^\/proof$/, file: "proof.html" },
  { re: /^\/brand$/, file: "brand.html" },
  { re: /^\/phone\/[^/]+$/, file: "phone.html" },
  { re: /^\/label\/[^/]+$/, file: "label.html" },
  { re: /^\/a\/[^/]+$/, file: "ack.html" },
  { re: /^\/q\/[^/]+$/, file: "verdict.html" },
  { re: /^\/i\/[^/]+$/, file: "info.html" },
];
const PHONE_EVENTS_RE = /^\/phone\/[^/]+\/events$/;

/** No inline script or style, nothing from another origin. Pages carry tokens in their URL, so no Referer ever leaves. */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/** The page file for a static alias, or null. */
export function pageFor(pathname: string): string | null {
  return PAGES.find((p) => p.re.test(pathname))?.file ?? null;
}

/** One open stream. */
interface Stream {
  who: UiViewer;
  /** The client it counts against (streamClient). */
  client: string;
  /** Queue one encoded frame, or drop the stream when its client is too far behind. */
  push(frame: Uint8Array): void;
}
/** Every open stream in this process, whichever server it belongs to: emit() is one per process, like the ledger. */
const streams = new Set<Stream>();

const enc = new TextEncoder();
/** One SSE frame, serialized and encoded once for every stream it goes to. */
function frameOf(name: string, data: unknown): Uint8Array {
  return enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}
const RETRY_FRAME = enc.encode("retry: 2000\n\n");
const PING_FRAME = enc.encode(": ping\n\n");

/** How many streams are open in this process. */
export function openStreams(): number {
  return streams.size;
}

/**
 * The client a stream counts against: the door's key for its demo limit (src/door/api.ts clientOf), the last
 * X-Forwarded-For entry (the nearest proxy's, which a client cannot forge), else "direct".
 */
export function streamClient(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  return xff ? xff.split(",").at(-1)!.trim() || "direct" : "direct";
}

/** Why one more stream from `client` is refused (SSE_LIMITS), or null. "direct" counts toward the total only. */
function streamRefusal(open: ReadonlySet<Stream>, client: string, limits: StreamLimits): { status: 429 | 503; error: ApiErrorCode; why: string } | null {
  if (open.size >= limits.total) return { status: 503, error: "not_available", why: `${open.size} streams are open` };
  if (client === "direct") return null;
  let mine = 0;
  for (const s of open) if (s.client === client) mine++;
  return mine >= limits.perClient ? { status: 429, error: "rate_limited", why: `one client has ${mine} streams open` } : null;
}

/** The incident or phone a viewer is, or null for the public. */
const viewerKey = (who: UiViewer): string | null => (who.phone_id ? `phone:${who.phone_id}` : who.incident_id ? `incident:${who.incident_id}` : null);

/**
 * Send a UI event (data = {type, t, ...payload}) to every stream its audience reaches. Returns false, and sends nothing,
 * when the event fails validateUiEvent or the audience is malformed.
 */
export function emit(type: UiEventType, payload: Record<string, unknown> = {}, audience: UiAudience = "public"): boolean {
  const t = Date.now();
  const event = Object.assign({ type, t }, payload, { type, t });
  const checked = validateUiEvent(event);
  if (!checked.ok || !AUDIENCE_RE.test(audience)) {
    const why = checked.ok ? `audience ${JSON.stringify(audience)} is malformed` : checked.issues.slice(0, 3).join("; ");
    console.error(`ui: dropped the ${type} event: ${why}`);
    return false;
  }
  let frame: Uint8Array | null = null;
  for (const s of streams) if (audienceReaches(audience, s.who)) s.push((frame ??= frameOf(type, event)));
  return true;
}

/** A row whose payload is scoped to a real or drill incident (ledgerData("family", …)). It never leaves ledger.db (I-27). */
export function isFamilyRow(r: Pick<LedgerRow, "data">): boolean {
  return r.data !== null && typeof r.data === "object" && Object.hasOwn(r.data, "family");
}

/**
 * A row a public route may show: scoped {public: …} (ledgerData("public", …): demos, door, desk and system rows) and not
 * {family: …}. Everything else stays in ledger.db, a row with no scope included (see the header). PUBLIC_SQL is the
 * same test in SQL: json_type() is NULL for a path that is not there, and 'null' for a JSON null.
 */
export function isPublicRow(r: Pick<LedgerRow, "data">): boolean {
  const d = r.data;
  return d !== null && typeof d === "object" && !Array.isArray(d) && Object.hasOwn(d, "public") && (d as { public?: unknown }).public !== undefined && !isFamilyRow(r);
}
const PUBLIC_SQL = "json_type(data, '$.public') IS NOT NULL AND json_type(data, '$.family') IS NULL";

/**
 * What a public route may show of a ledger row: the summary and the `data.public` payload, never other data. No row id:
 * the global autoincrement id would count the {family} rows written between two public rows (I-27). The hash prefix
 * names a row instead.
 */
type PublicFields = Pick<LedgerRow, "ts" | "kind" | "actor" | "provider" | "endpoint" | "status" | "ms" | "bytesOut" | "costUsd" | "summary" | "hash" | "data">;
function publicRow(r: PublicFields) {
  const data = (r.data && typeof r.data === "object" && (r.data as Record<string, unknown>).public) ?? null;
  return {
    ts: r.ts,
    kind: r.kind,
    actor: r.actor,
    provider: r.provider,
    endpoint: r.endpoint,
    status: r.status,
    ms: r.ms,
    bytesOut: r.bytesOut,
    costUsd: r.costUsd,
    summary: r.summary,
    hash: r.hash.slice(0, 12),
    data,
  };
}

/**
 * The newest `limit` public rows, oldest first. The filter runs before the LIMIT: filtering the newest N rows afterwards
 * would return fewer rows when other rows sit among them, and so count them (I-27).
 */
function publicRecent(L: Ledger, limit: number) {
  const rows = L.db
    .query(
      `SELECT ts, kind, actor, provider, endpoint, status, ms, bytes_out, cost_usd, summary, hash, data
       FROM events WHERE ${PUBLIC_SQL} ORDER BY id DESC LIMIT ?`,
    )
    .all(limit) as Array<Record<string, unknown>>;
  return rows.reverse().map((r) =>
    publicRow({
      ts: String(r.ts),
      kind: String(r.kind),
      actor: String(r.actor),
      provider: String(r.provider),
      endpoint: String(r.endpoint),
      status: Number(r.status),
      ms: Number(r.ms),
      bytesOut: Number(r.bytes_out),
      costUsd: Number(r.cost_usd),
      summary: String(r.summary),
      hash: String(r.hash),
      data: JSON.parse(String(r.data ?? "null")),
    }),
  );
}

/**
 * Ledger.totals() over public rows only: the cost and bytes of any other row never reach a public route (I-27), so the
 * totals cannot show that a real or drill incident is running (a Pushover page or receipt poll would add a call).
 */
function publicTotals(L: Ledger, since: string | null) {
  const q = L.db.query(
    `SELECT provider, COUNT(*) AS calls, SUM(cost_usd) AS costUsd, SUM(bytes_out) AS bytesOut, SUM(bytes_in) AS bytesIn, AVG(ms) AS avgMs
     FROM events WHERE kind = 'call' AND ${PUBLIC_SQL}${since ? " AND ts >= ?" : ""}
     GROUP BY provider ORDER BY costUsd DESC`,
  );
  const rows = (since ? q.all(since) : q.all()) as Array<Record<string, number | string | null>>;
  return rows.map((r) => ({
    provider: String(r.provider),
    calls: Number(r.calls),
    costUsd: Number(r.costUsd ?? 0),
    bytesOut: Number(r.bytesOut ?? 0),
    bytesIn: Number(r.bytesIn ?? 0),
    avgMs: Math.round(Number(r.avgMs ?? 0)),
  }));
}

function apiError(status: number, error: ApiErrorCode, extra: { retry_after_s?: number } = {}): Response {
  const headers = extra.retry_after_s === undefined ? SECURITY_HEADERS : { ...SECURITY_HEADERS, "retry-after": String(extra.retry_after_s) };
  return Response.json({ error, ...extra }, { status, headers });
}

function intParam(url: URL, name: string, fallback: number, max: number): number {
  const n = Number(url.searchParams.get(name) ?? fallback);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

/** A file under public/, or null: a path no static file could have, or one the filesystem refuses (SEC-06). */
async function staticFile(path: string, html: boolean): Promise<Response | null> {
  if (path.length > MAX_STATIC_PATH || !/^[\w./-]+$/.test(path) || path.split("/").some((seg) => seg === "" || seg.startsWith("."))) return null;
  try {
    const file = Bun.file(PUBLIC_DIR + path);
    if (!(await file.exists())) return null;
    const headers = { ...SECURITY_HEADERS, "cache-control": html ? "no-store" : "no-cache" };
    return new Response(file, { headers });
  } catch {
    return null;
  }
}

export function startServer({ port = Number(process.env.PORT ?? 8080), extraRoutes = [], viewer, streamLimits = {}, idleTimeoutS = IDLE_TIMEOUT_S.request, pingMs = SSE_PING_MS }: ServerOptions = {}) {
  const L = ledger();
  const limits: StreamLimits = { ...SSE_LIMITS, ...streamLimits };
  /** This server's open streams (SSE_LIMITS count them), and those that take public ledger rows (/events). */
  const open = new Set<Stream>();
  const rowStreams = new Set<Stream>();
  /** Streams refused since the last log line about them. */
  const refusals = { n: 0, loggedAt: 0 };
  /** One ledger listener per server while it has row streams: each public row is serialized once for all of them. */
  const onRow = (r: LedgerRow) => {
    if (!isPublicRow(r)) return;
    let frame: Uint8Array | null = null;
    for (const s of rowStreams) s.push((frame ??= frameOf("row", publicRow(r))));
  };
  /** The last check of the hash chain, and whether the next one is already queued. */
  const chain = { ok: L.verifyChain().ok, at: Date.now(), queued: false };
  function chainOk(): boolean {
    if (!chain.queued && Date.now() - chain.at >= VERIFY_EVERY_MS) {
      chain.queued = true;
      setTimeout(() => Object.assign(chain, { ok: L.verifyChain().ok, at: Date.now(), queued: false }), 0);
    }
    return chain.ok;
  }

  async function viewerOf(req: Request, url: URL): Promise<UiViewer> {
    if (!viewer) return {};
    try {
      return (await viewer(req, url)) ?? {};
    } catch (err) {
      console.error(`ui: viewer hook failed (${(err as Error).name}); serving the public stream`);
      return {};
    }
  }

  /** A stream for `who` (see the header); `rows` adds the public ledger rows. */
  function sse(req: Request, url: URL, server: Server<unknown>, who: UiViewer, rows: boolean): Response {
    const client = streamClient(req);
    const refused = streamRefusal(open, client, limits);
    if (refused) {
      // One log line a minute at most, so a flood of refused streams cannot fill the door's log.
      refusals.n++;
      if (Date.now() - refusals.loggedAt >= REFUSAL_LOG_MS) {
        console.error(`ui: refused ${refusals.n} stream(s) since the last note (latest: ${refused.why})`);
        Object.assign(refusals, { n: 0, loggedAt: Date.now() });
      }
      return apiError(refused.status, refused.error, { retry_after_s: STREAM_RETRY_S });
    }
    server.timeout(req, IDLE_TIMEOUT_S.stream);
    const vouched = viewerKey(who);
    let ended = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let self: Stream | null = null;
    const cleanup = () => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      if (!self) return;
      streams.delete(self);
      open.delete(self);
      if (rowStreams.delete(self) && rowStreams.size === 0) L.off("row", onRow);
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start(ctrl) {
          /** behind: the client fell too far behind, so what waits for it is dropped too (error, not close). */
          const end = (behind: boolean) => {
            cleanup();
            try {
              if (behind) ctrl.error(new Error("the client fell too far behind"));
              else ctrl.close();
            } catch {
              /* already closed */
            }
          };
          self = {
            who,
            client,
            push(frame) {
              if (ended) return;
              // desiredSize is minus the bytes the client has not taken yet (highWaterMark 0, size = byteLength).
              if (-(ctrl.desiredSize ?? 0) > SSE_MAX_QUEUED_BYTES) return end(true);
              try {
                ctrl.enqueue(frame);
              } catch {
                cleanup();
              }
            },
          };
          const s = self;
          streams.add(s);
          open.add(s);
          if (rows) {
            if (rowStreams.size === 0) L.on("row", onRow);
            rowStreams.add(s);
          }
          timer = setInterval(() => {
            s.push(PING_FRAME);
            // A token stream lasts as long as the hook vouches for it: an expired token ends it (SEC-21).
            if (vouched)
              void viewerOf(req, url).then((now) => {
                if (viewerKey(now) !== vouched) end(false);
              });
          }, pingMs);
          s.push(RETRY_FRAME);
          s.push(frameOf("hello", { t: Date.now(), incident_id: who.incident_id ?? null, phone_id: who.phone_id ?? null }));
          req.signal.addEventListener("abort", () => end(false));
        },
        cancel() {
          cleanup();
        },
      },
      { highWaterMark: 0, size: (chunk) => chunk?.byteLength ?? 0 },
    );
    return new Response(body, {
      headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  }

  async function core(req: Request, url: URL, server: Server<unknown>): Promise<Response> {
    const path = url.pathname;
    const isApi = path.startsWith("/api/");
    if (req.method !== "GET" && req.method !== "HEAD") return isApi ? apiError(404, "not_found") : new Response("not found", { status: 404 });
    if (req.method === "HEAD" && (isApi || path === "/events" || PHONE_EVENTS_RE.test(path))) return apiError(404, "not_found");
    if (path === "/events") return sse(req, url, server, await viewerOf(req, url), true);
    if (PHONE_EVENTS_RE.test(path)) {
      const who = await viewerOf(req, url);
      return who.phone_id ? sse(req, url, server, { phone_id: who.phone_id }, false) : apiError(403, "forbidden");
    }
    if (path === "/api/ledger") return Response.json(publicRecent(L, intParam(url, "limit", 300, 2000)), { headers: SECURITY_HEADERS });
    if (path === "/api/totals") return Response.json(publicTotals(L, url.searchParams.get("since")), { headers: SECURITY_HEADERS });
    // Whether the hash chain held at the last check, and nothing else: a row count would say how many {family} rows exist (I-27).
    if (path === "/api/verify") return Response.json({ ok: chainOk() }, { headers: SECURITY_HEADERS });
    if (isApi) return apiError(404, "not_found");
    // The fridge card's QR opens the door's root with the capability in the fragment (/#c=…): the scan page, once it exists.
    if (path === "/") return (await staticFile("index.html", true)) ?? new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, location: "/drill" } });
    const page = pageFor(path);
    const res = page ? await staticFile(page, true) : await staticFile(path.slice(1), path.endsWith(".html"));
    return res ?? new Response("not found", { status: 404, headers: SECURITY_HEADERS });
  }

  return Bun.serve({
    port,
    idleTimeout: idleTimeoutS,
    // Never Bun's development error page (cwd, install paths, source lines), whatever NODE_ENV says (SEC-06).
    development: false,
    async fetch(req, server) {
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        return apiError(400, "bad_request");
      }
      try {
        for (const h of extraRoutes) {
          const res = await h(req, url);
          if (res) return res;
        }
        return await core(req, url, server);
      } catch (err) {
        // The error's name only: its message can carry a path or a token.
        console.error(`ui: a ${req.method} request failed (${(err as Error)?.name ?? "error"})`);
        return apiError(500, "internal");
      }
    },
    error(err) {
      console.error(`ui: a request failed (${err?.name ?? "error"})`);
      return apiError(500, "internal");
    },
  });
}
