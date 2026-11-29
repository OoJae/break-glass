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
 */
import { fileURLToPath } from "node:url";
import { ledger, type Ledger, type LedgerRow } from "../core/ledger.ts";
import { audienceReaches, validateUiEvent, type UiAudience, type UiEventType, type UiViewer } from "../shared/contracts.ts";

type Handler = (req: Request, url: URL) => Response | undefined | Promise<Response | undefined>;
/** Resolves who is asking from the request (the door verifies ?token= or the phone token in the path). null = the public. */
export type ViewerHook = (req: Request, url: URL) => UiViewer | null | Promise<UiViewer | null>;
export interface ServerOptions {
  port?: number;
  extraRoutes?: Handler[];
  viewer?: ViewerHook;
}

/** The static files' directory as a filesystem path: a URL pathname would keep %20 for a space in the checkout path. */
export function publicDir(moduleUrl: string): string {
  return fileURLToPath(new URL("./public/", moduleUrl));
}
const PUBLIC_DIR = publicDir(import.meta.url);
const SSE_PING_MS = 15_000;
/** /api/verify re-derives the hash chain at most this often (see the header). */
export const VERIFY_EVERY_MS = 60_000;
const AUDIENCE_RE = /^(public|incident:[0-9]{4,6}|phone:ph-[0-9a-z]{4,12})$/;

/** Static pages served by the door (API_ROUTES owner W4). The token stays in the path; the page reads it from location. */
const PAGES: ReadonlyArray<{ re: RegExp; file: string }> = [
  { re: /^\/drill$/, file: "drill.html" },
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

interface Delivery {
  audience: UiAudience;
  event: { type: UiEventType; t: number } & Record<string, unknown>;
}
const subscribers = new Set<(d: Delivery) => void>();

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
  for (const deliver of subscribers) deliver({ audience, event });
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

function apiError(status: number, error: "not_found" | "forbidden"): Response {
  return Response.json({ error }, { status, headers: SECURITY_HEADERS });
}

function intParam(url: URL, name: string, fallback: number, max: number): number {
  const n = Number(url.searchParams.get(name) ?? fallback);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

async function staticFile(path: string, html: boolean): Promise<Response | null> {
  if (!/^[\w./-]+$/.test(path) || path.split("/").some((seg) => seg === "" || seg.startsWith("."))) return null;
  const file = Bun.file(PUBLIC_DIR + path);
  if (!(await file.exists())) return null;
  const headers = { ...SECURITY_HEADERS, "cache-control": html ? "no-store" : "no-cache" };
  return new Response(file, { headers });
}

export function startServer({ port = Number(process.env.PORT ?? 8080), extraRoutes = [], viewer }: ServerOptions = {}) {
  const L = ledger();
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

  function sse(req: Request, who: UiViewer, ledgerRows: boolean): Response {
    const enc = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const write = (chunk: string) => {
          try {
            ctrl.enqueue(enc.encode(chunk));
          } catch {
            cleanup();
          }
        };
        const send = (name: string, data: unknown) => write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        const onEvent = ({ audience, event }: Delivery) => {
          if (audienceReaches(audience, who)) send(event.type, event);
        };
        const onRow = (r: LedgerRow) => {
          if (isPublicRow(r)) send("row", publicRow(r));
        };
        subscribers.add(onEvent);
        if (ledgerRows) L.on("row", onRow);
        const ping = setInterval(() => write(": ping\n\n"), SSE_PING_MS);
        write("retry: 2000\n\n");
        send("hello", { t: Date.now(), incident_id: who.incident_id ?? null, phone_id: who.phone_id ?? null });
        cleanup = () => {
          clearInterval(ping);
          subscribers.delete(onEvent);
          L.off("row", onRow);
        };
        req.signal.addEventListener("abort", () => {
          cleanup();
          try {
            ctrl.close();
          } catch {
            /* already closed */
          }
        });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  }

  async function core(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const isApi = path.startsWith("/api/");
    if (req.method !== "GET" && req.method !== "HEAD") return isApi ? apiError(404, "not_found") : new Response("not found", { status: 404 });
    if (req.method === "HEAD" && (isApi || path === "/events" || PHONE_EVENTS_RE.test(path))) return apiError(404, "not_found");
    if (path === "/events") return sse(req, await viewerOf(req, url), true);
    if (PHONE_EVENTS_RE.test(path)) {
      const who = await viewerOf(req, url);
      return who.phone_id ? sse(req, { phone_id: who.phone_id }, false) : apiError(403, "forbidden");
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
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      for (const h of extraRoutes) {
        const res = await h(req, url);
        if (res) return res;
      }
      return core(req, url);
    },
  });
}
