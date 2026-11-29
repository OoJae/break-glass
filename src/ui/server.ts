/**
 * Live dashboard served from the Sprite (https://<sprite>-<org>.sprites.app).
 *
 *   GET  /               → the app page (src/ui/public/index.html)
 *   GET  /events         → Server-Sent Events: every ledger row as it happens (+ app events)
 *   GET  /api/ledger     → recent ledger rows (safe summaries only — no secrets, no raw payloads)
 *   GET  /api/totals     → per-provider calls / cost / bytes that left the VM
 *   GET  /api/verify     → re-derives the ledger hash chain
 *
 * Champion-specific routes are mounted via `extraRoutes`. Everything here must be safe to make
 * public: summaries are written to be shown, and nothing echoes env, files, or tokens.
 */
import { ledger, type LedgerRow } from "../core/ledger.ts";
import { EventEmitter } from "node:events";

export const appBus = new EventEmitter(); // app-level events (e.g. "phase", "vote") for the UI
appBus.setMaxListeners(1000);

type Handler = (req: Request, url: URL) => Response | Promise<Response> | undefined | Promise<Response | undefined>;

const PUBLIC_DIR = new URL("./public/", import.meta.url).pathname;

function publicRow(r: LedgerRow) {
  // Strip hash internals down to short ids; never ship `data` blobs wholesale unless marked public.
  const data = (r.data && typeof r.data === "object" && (r.data as Record<string, unknown>).public) ?? null;
  return {
    id: r.id,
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

export function startServer({ port = Number(process.env.PORT ?? 8080), extraRoutes = [] as Handler[] } = {}) {
  const L = ledger();
  const server = Bun.serve({
    port,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      for (const h of extraRoutes) {
        const res = await h(req, url);
        if (res) return res;
      }
      if (url.pathname === "/events") return sse(req);
      if (url.pathname === "/api/ledger") {
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 300), 2000);
        return Response.json(L.recent(limit).map(publicRow));
      }
      if (url.pathname === "/api/totals") return Response.json(L.totals(url.searchParams.get("since") ?? undefined));
      if (url.pathname === "/api/verify") return Response.json(L.verifyChain());
      // static files (no directory traversal)
      const path = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (!/^[\w./-]+$/.test(path) || path.includes("..")) return new Response("not found", { status: 404 });
      const file = Bun.file(PUBLIC_DIR + path);
      if (await file.exists()) return new Response(file);
      return new Response("not found", { status: 404 });
    },
  });

  function sse(req: Request): Response {
    let cleanup = () => {};
    const stream = new ReadableStream({
      start(ctrl) {
        const enc = new TextEncoder();
        const send = (event: string, data: unknown) => {
          try {
            ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            cleanup();
          }
        };
        const onRow = (r: LedgerRow) => send("row", publicRow(r));
        const onApp = (e: { type: string; [k: string]: unknown }) => send(e.type, e);
        L.on("row", onRow);
        appBus.on("event", onApp);
        const ping = setInterval(() => send("ping", { t: Date.now() }), 15_000);
        send("hello", { totals: L.totals() });
        cleanup = () => {
          clearInterval(ping);
          L.off("row", onRow);
          appBus.off("event", onApp);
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
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  }

  return server;
}

/** Emit an app-level event to every connected dashboard. */
export function emit(type: string, payload: Record<string, unknown> = {}) {
  appBus.emit("event", { type, ...payload, t: Date.now() });
}
