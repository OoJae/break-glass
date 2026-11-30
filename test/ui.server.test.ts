/**
 * src/ui/server.ts: audience routing (I-27), {family} ledger rows never served, invalid events dropped (I-26), the
 * static aliases and the security headers.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callUrl } from "../src/core/gateway.ts";
import { ledger, type LedgerRow } from "../src/core/ledger.ts";
import { clientOf } from "../src/door/api.ts";
import { ledgerData, type AccessRow, type LedgerPublicPayloads, type PageView, type UiAudience } from "../src/shared/contracts.ts";
import { IDLE_TIMEOUT_S, SSE_LIMITS, SSE_MAX_QUEUED_BYTES, VERIFY_EVERY_MS, emit, isFamilyRow, isPublicRow, openStreams, pageFor, publicDir, startServer, streamClient } from "../src/ui/server.ts";
import { openStream, waitFor, type Stream } from "./ui.helpers.test.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-ui-server-"));

const INCIDENT_TOKEN = "aaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PHONE_TOKEN = "cccccccc.ddddddddddddddddddddddddddddddddddddddddddd";

function accessRow(incident_id: string | null, body: string): AccessRow {
  return { incident_id, caller: "desk", sprite: "hg-dev", phase: "before", status: 403, body, at: "2026-11-29T08:07:16Z" };
}

function page(text: string): PageView {
  return {
    page_id: "p-800123-001",
    incident_id: "800123",
    role: "child_b",
    template_id: "incident_open",
    text,
    backend: "webphones",
    priority: 0,
    drill: true,
    sent_at: "2026-11-29T08:07:16Z",
    acked_at: null,
    escalated: false,
  };
}

let server: ReturnType<typeof startServer>;
let base = "";
const streams: Stream[] = [];

beforeAll(() => {
  server = startServer({
    port: 0,
    viewer: (_req, url) => {
      if (url.pathname === `/phone/${PHONE_TOKEN}/events`) return { phone_id: "ph-aunt01" };
      if (url.searchParams.get("token") === INCIDENT_TOKEN) return { incident_id: "1207" };
      return null;
    },
  });
  base = `http://localhost:${server.port}`;
});
afterAll(() => {
  for (const s of streams) s.close();
  server.stop(true);
});

async function open(path: string): Promise<Stream> {
  const s = await openStream(base + path);
  streams.push(s);
  await waitFor(() => s.events.some((e) => e.event === "hello"));
  return s;
}

const accessBodies = (s: Stream) => s.events.filter((e) => e.event === "access").map((e) => (e.data as { row: AccessRow }).row.body);

describe("audience routing (I-27)", () => {
  test("public, incident and phone streams each get only what audienceReaches allows", async () => {
    const pub = await open("/events");
    const fam = await open(`/events?token=${INCIDENT_TOKEN}`);
    const phone = await open(`/phone/${PHONE_TOKEN}/events`);
    const sends: Array<[UiAudience, string]> = [
      ["public", "to the public"],
      ["incident:1207", "to incident 1207"],
      ["incident:1208", "to incident 1208"],
      ["phone:ph-aunt01", "to the aunt's phone"],
      ["phone:ph-other1", "to another phone"],
    ];
    for (const [audience, body] of sends) expect(emit("access", { row: accessRow(null, body) }, audience)).toBe(true);
    emit("access", { row: accessRow(null, "default audience") });
    await waitFor(() => accessBodies(pub).length >= 2 && accessBodies(fam).length >= 3 && accessBodies(phone).length >= 1);
    await Bun.sleep(50);
    expect(accessBodies(pub)).toEqual(["to the public", "default audience"]);
    expect(accessBodies(fam)).toEqual(["to the public", "to incident 1207", "default audience"]);
    expect(accessBodies(phone)).toEqual(["to the aunt's phone"]);
    expect(fam.events.find((e) => e.event === "hello")?.data).toMatchObject({ incident_id: "1207", phone_id: null });
  });

  test("an incident emit never reaches a public subscriber, whatever the token", async () => {
    const pub = await open("/events");
    const forged = await open("/events?token=forged.token");
    emit("access", { row: accessRow("1207", "family only") }, "incident:1207");
    emit("access", { row: accessRow(null, "marker") });
    await waitFor(() => accessBodies(pub).includes("marker") && accessBodies(forged).includes("marker"));
    expect(accessBodies(pub)).not.toContain("family only");
    expect(accessBodies(forged)).not.toContain("family only");
  });

  test("a phone stream needs a phone viewer", async () => {
    const res = await fetch(`${base}/phone/not-a-phone/events`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  test("a malformed audience is dropped", () => {
    expect(emit("access", { row: accessRow(null, "x") }, "incident:undefined" as UiAudience)).toBe(false);
  });
});

describe("validation at the stream (I-26)", () => {
  test("a page copy that carries a link never reaches a stream", async () => {
    const pub = await open("/events");
    expect(emit("page", { page: page("DRILL · Dad → ER. Ack: https://bg-door.example/a/tok") })).toBe(false);
    expect(emit("page", { page: page("DRILL · Dad → ER. Ack: [link]") })).toBe(true);
    await waitFor(() => pub.events.some((e) => e.event === "page"));
    const texts = pub.events.filter((e) => e.event === "page").map((e) => (e.data as { page: PageView }).page.text);
    expect(texts).toEqual(["DRILL · Dad → ER. Ack: [link]"]);
    expect(pub.raw()).not.toContain("://");
  });

  test("type and t are set by emit, not by the payload", async () => {
    const pub = await open("/events");
    emit("banner", { type: "page", t: 1, text: "hello", level: "info" });
    await waitFor(() => pub.events.some((e) => e.event === "banner"));
    const ev = pub.events.find((e) => e.event === "banner")!.data as { type: string; t: number };
    expect(ev.type).toBe("banner");
    expect(ev.t).toBeGreaterThan(1_700_000_000_000);
  });
});

describe("ledger rows", () => {
  const payload: LedgerPublicPayloads["incident"] = { incident_id: "1207", mode: "drill", event: "opened", situation: "er_visit", t_ms: 0 };

  test("a {family} row never reaches /events or /api/ledger; a {public} row does", async () => {
    const pub = await open("/events");
    const fam = await open(`/events?token=${INCIDENT_TOKEN}`);
    ledger().record({ kind: "incident", actor: "door", summary: "family incident opened", data: ledgerData("family", payload) });
    ledger().record({ kind: "incident", actor: "door", summary: "demo opened", data: ledgerData("public", { ...payload, mode: "demo" }) });
    await waitFor(() => pub.events.some((e) => e.event === "row") && fam.events.some((e) => e.event === "row"));
    await Bun.sleep(50);
    for (const s of [pub, fam]) {
      const summaries = s.events.filter((e) => e.event === "row").map((e) => (e.data as { summary: string }).summary);
      expect(summaries).toEqual(["demo opened"]);
    }
    const rows = (await (await fetch(`${base}/api/ledger?limit=50`)).json()) as Array<{ summary: string; data: unknown }>;
    expect(rows.map((r) => r.summary)).toContain("demo opened");
    expect(rows.map((r) => r.summary)).not.toContain("family incident opened");
    expect(JSON.stringify(rows)).not.toContain('"family"');
  });

  test("/api/totals counts public call rows only: not a {family} row, not a row with no scope", async () => {
    ledger().record({ kind: "call", actor: "door", summary: "family call", provider: "w4-test", costUsd: 0.5, bytesOut: 100, data: { family: { incident_id: "1207" } } });
    ledger().record({ kind: "call", actor: "door", summary: "public call", provider: "w4-test", costUsd: 0.25, bytesOut: 40, data: { public: { incident_id: "800123" } } });
    ledger().record({ kind: "call", actor: "door", summary: "plain call", provider: "w4-test", costUsd: 0.25, bytesOut: 10 });
    const totals = (await (await fetch(`${base}/api/totals`)).json()) as Array<{ provider: string; calls: number; costUsd: number; bytesOut: number }>;
    expect(totals.find((t) => t.provider === "w4-test")).toMatchObject({ calls: 1, costUsd: 0.25, bytesOut: 40 });
    const later = (await (await fetch(`${base}/api/totals?since=2999-01-01T00:00:00Z`)).json()) as unknown[];
    expect(later).toEqual([]);
  });

  test("isPublicRow: {public} and not {family}, own keys only; no scope is not public", () => {
    expect(isPublicRow({ data: { public: { incident_id: "800123" } } })).toBe(true);
    expect(isPublicRow({ data: { public: null } })).toBe(true);
    for (const data of [null, undefined, "public", [], [{ public: 1 }], {}, { providers: ["pushover"] }, { family: {} }, { public: {}, family: {} }, { public: undefined }, Object.create({ public: 1 })]) {
      expect(isPublicRow({ data })).toBe(false);
    }
  });

  test("phone streams carry no ledger rows", async () => {
    const phone = await open(`/phone/${PHONE_TOKEN}/events`);
    ledger().record({ kind: "system", actor: "door", summary: "boot" });
    emit("access", { row: accessRow(null, "after boot") }, "phone:ph-aunt01");
    await waitFor(() => accessBodies(phone).includes("after boot"));
    expect(phone.events.some((e) => e.event === "row")).toBe(false);
  });

  test("isFamilyRow looks at own keys only", () => {
    expect(isFamilyRow({ data: { family: null } })).toBe(true);
    expect(isFamilyRow({ data: { public: {} } })).toBe(false);
    expect(isFamilyRow({ data: null })).toBe(false);
    expect(isFamilyRow({ data: Object.create({ family: 1 }) })).toBe(false);
  });

  test("?limit=N gives the newest N public rows, whatever other rows sit among them, so the count says nothing (I-27)", async () => {
    for (let i = 1; i <= 5; i++) ledger().record({ kind: "system", actor: "door", summary: `limit check ${i}`, data: { public: {} } });
    ledger().record({ kind: "incident", actor: "door", summary: "limit family 1", data: ledgerData("family", payload) });
    ledger().record({ kind: "incident", actor: "door", summary: "limit family 2", data: { family: null } });
    ledger().record({ kind: "call", actor: "door", summary: "limit no scope", provider: "pushover" });
    ledger().record({ kind: "incident", actor: "door", summary: "limit family 3", data: ledgerData("family", payload) });
    const summaries = async (n: number) => ((await (await fetch(`${base}/api/ledger?limit=${n}`)).json()) as Array<{ summary: string }>).map((r) => r.summary);
    expect(await summaries(1)).toEqual(["limit check 5"]);
    expect(await summaries(5)).toEqual(["limit check 1", "limit check 2", "limit check 3", "limit check 4", "limit check 5"]);
  });

  test("a bad ?limit falls back to the default", async () => {
    const res = await fetch(`${base}/api/ledger?limit=abc`);
    expect(res.status).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
  });
});

describe("rows with no scope never leave ledger.db (SEC-01, I-27)", () => {
  /** Every ledger row written while `run` runs. */
  async function recorded(run: () => Promise<void>): Promise<LedgerRow[]> {
    const rows: LedgerRow[] = [];
    const on = (r: LedgerRow) => void rows.push(r);
    ledger().on("row", on);
    try {
      await run();
    } finally {
      ledger().off("row", on);
    }
    return rows;
  }
  const pushoverCalls = async () => ((await (await fetch(`${base}/api/totals`)).json()) as Array<{ provider: string; calls: number }>).find((t) => t.provider === "pushover")?.calls ?? 0;

  // A stand-in Pushover connector on 127.0.0.1. callUrl() is the core call every gateway client goes through. Given no
  // `data`, it records an unscoped row, as the pager and the door's Box probe did on bg-door before SEC-01, and as a call
  // that never got an answer still is: such a row says nothing about whose incident it served.
  test("a family's page, receipt poll, refused call and unanswered call reach no anonymous stream or route", async () => {
    const receipt = `rcpt${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
    const gateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/1/messages.json") return Response.json({ status: 1, request: "req1", receipt });
        if (path.startsWith("/1/receipts/")) return Response.json({ status: 1, acknowledged: 0, request: "req2" });
        return Response.json({ error: "sprite is missing required labels: bg-desk" }, { status: 403 });
      },
    });
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const nowhere = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    const gw = `http://127.0.0.1:${gateway.port}`;
    const pub = await open("/events");
    const fam = await open(`/events?token=${INCIDENT_TOKEN}`);
    // Every test file shares the process ledger (src/core/ledger.ts), and other files write public rows of their own,
    // some for provider pushover (test/contracts.test.ts's public caller). Only what streams after this marker, and only
    // the rows /api/ledger did not list before it, are this test's.
    const mark = `sentinel before the calls ${crypto.randomUUID()}`;
    ledger().record({ kind: "system", actor: "door", summary: mark, data: { public: {} } });
    await waitFor(() => pub.raw().includes(mark) && fam.raw().includes(mark));
    const ledgerRoute = async () => (await (await fetch(`${base}/api/ledger?limit=2000`)).json()) as Array<{ hash: string }>;
    const listedBefore = new Set((await ledgerRoute()).map((row) => row.hash));
    const before = await pushoverCalls();
    try {
      const rows = await recorded(async () => {
        await callUrl("pushover", `${gw}/1/messages.json`, { method: "POST", json: { user: "u".repeat(30), message: "Dad → ER" }, retries: 0, actor: "door" });
        await callUrl("pushover", `${gw}/1/receipts/${receipt}.json`, { retries: 0, actor: "door" });
        await callUrl("pushover", `${gw}/2.0/users/me`, { retries: 0, actor: "door" }).catch(() => undefined);
        await callUrl("pushover", `${nowhere}/1/messages.json`, { method: "POST", json: {}, retries: 0, actor: "door" }).catch(() => undefined);
      });
      expect(rows.map((r) => [r.kind, r.endpoint, r.status])).toEqual([
        ["call", "/1/messages.json", 200],
        ["call", `/1/receipts/${receipt}.json`, 200],
        ["call", "/2.0/users/me", 403],
        ["call", "/1/messages.json", 0],
      ]);
      expect(rows.filter((r) => isFamilyRow(r) || isPublicRow(r))).toEqual([]);
      // A public row written after them: once it has streamed, any of theirs would have streamed before it.
      ledger().record({ kind: "system", actor: "door", summary: "sentinel after the calls", data: { public: {} } });
      await waitFor(() => pub.raw().includes("sentinel after the calls") && fam.raw().includes("sentinel after the calls"));
      for (const s of [pub, fam]) {
        expect(s.raw()).not.toContain(receipt);
        const since = s.raw().slice(s.raw().indexOf(mark));
        expect(since).toContain("sentinel after the calls");
        expect(since).not.toContain("/1/messages.json");
        expect(since).not.toContain('"provider":"pushover"');
      }
      const listedAll = await ledgerRoute();
      expect(JSON.stringify(listedAll)).not.toContain(receipt);
      const listed = JSON.stringify(listedAll.filter((row) => !listedBefore.has(row.hash)));
      expect(listed).toContain("sentinel after the calls");
      expect(listed).not.toContain('"provider":"pushover"');
      expect(await pushoverCalls()).toBe(before);
    } finally {
      gateway.stop(true);
    }
  });
});

describe("routes", () => {
  test("static aliases map to their pages", () => {
    expect(pageFor("/drill")).toBe("drill.html");
    expect(pageFor(`/phone/${PHONE_TOKEN}`)).toBe("phone.html");
    expect(pageFor(`/label/${PHONE_TOKEN}`)).toBe("label.html");
    expect(pageFor(`/a/${PHONE_TOKEN}`)).toBe("ack.html");
    expect(pageFor(`/q/${PHONE_TOKEN}`)).toBe("verdict.html");
    expect(pageFor(`/i/${PHONE_TOKEN}`)).toBe("info.html");
    expect(pageFor(`/phone/${PHONE_TOKEN}/events`)).toBeNull();
    expect(pageFor("/drill/x")).toBeNull();
  });

  test("/ is the scan page the fridge card opens (/#c=…)", async () => {
    const res = await fetch(`${base}/`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain('href="tel:911"');
  });

  test("the static directory is a filesystem path, even with a space in the checkout path (D4)", () => {
    expect(publicDir("file:///Users/judge/My%20Projects/break-glass/src/ui/server.ts")).toBe("/Users/judge/My Projects/break-glass/src/ui/public/");
    expect(publicDir("file:///home/sprite/bg-door/app/door.js")).toBe("/home/sprite/bg-door/app/public/");
  });

  test("public ledger rows carry no row id, so ids cannot count the {family} rows between them", async () => {
    ledger().record({ kind: "system", actor: "door", summary: "id check", data: { public: {} } });
    const rows = (await (await fetch(`${base}/api/ledger?limit=5`)).json()) as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(Object.keys(r)).not.toContain("id");
  });

  test("a POST to a page or a stream changes nothing and finds nothing (I-33)", async () => {
    for (const path of [`/a/${PHONE_TOKEN}`, `/q/${PHONE_TOKEN}`, "/events"]) {
      const res = await fetch(base + path, { method: "POST", body: "{}" });
      expect(res.status).toBe(404);
    }
    const api = await fetch(`${base}/api/nothing-here`);
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: "not_found" });
  });

  test("no dotfiles and no traversal", async () => {
    for (const path of ["/.env", "/js/.hidden", "/..%2fserver.ts", "/js//render.js"]) {
      expect((await fetch(base + path)).status).toBe(404);
    }
  });

  test("streams send no-referrer and a strict CSP", async () => {
    const res = await fetch(`${base}/phone/not-a-phone/events`);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  test("a viewer hook that throws gives the public stream; /api/verify says only whether the chain holds", async () => {
    const s = startServer({
      port: 0,
      viewer: () => {
        throw new Error("token store down");
      },
    });
    const url = `http://localhost:${s.port}`;
    const stream = await openStream(`${url}/events?token=${INCIDENT_TOKEN}`);
    try {
      await waitFor(() => stream.events.some((e) => e.event === "hello"));
      expect(stream.events.find((e) => e.event === "hello")?.data).toMatchObject({ incident_id: null, phone_id: null });
      emit("access", { row: accessRow("1207", "family only, hook down") }, "incident:1207");
      emit("access", { row: accessRow(null, "public, hook down") });
      await waitFor(() => accessBodies(stream).includes("public, hook down"));
      expect(accessBodies(stream)).not.toContain("family only, hook down");
      expect((await fetch(`${url}/phone/${PHONE_TOKEN}/events`)).status).toBe(403);
      expect(await (await fetch(`${url}/api/verify`)).json()).toEqual({ ok: true });
    } finally {
      stream.close();
      s.stop(true);
    }
  });

  test("/api/verify answers from the last check: requests re-derive nothing, and a check older than a minute is redone once, after the answer (SEC-03)", async () => {
    const s = startServer({ port: 0 });
    const url = `http://localhost:${s.port}/api/verify`;
    const scans = spyOn(ledger(), "verifyChain");
    try {
      for (let i = 0; i < 30; i++) expect(await (await fetch(url)).json()).toEqual({ ok: true });
      expect(scans).toHaveBeenCalledTimes(0);
      // A row changed behind the ledger's back: the next check, a minute on, finds it.
      const last = ledger().record({ kind: "system", actor: "door", summary: "verify check", data: { public: {} } });
      ledger().db.query("UPDATE events SET summary = ? WHERE id = ?").run("verify check (edited)", last.id);
      try {
        setSystemTime(new Date(Date.now() + VERIFY_EVERY_MS));
        expect(await (await fetch(url)).json()).toEqual({ ok: true });
        await waitFor(() => scans.mock.calls.length === 1, 3000, "the queued check");
        await Bun.sleep(20);
        expect(scans).toHaveBeenCalledTimes(1);
        for (let i = 0; i < 5; i++) expect(await (await fetch(url)).json()).toEqual({ ok: false });
        expect(scans).toHaveBeenCalledTimes(1);
      } finally {
        ledger().db.query("UPDATE events SET summary = ? WHERE id = ?").run("verify check", last.id);
        setSystemTime();
      }
    } finally {
      scans.mockRestore();
      s.stop(true);
    }
    expect(ledger().verifyChain().ok).toBe(true);
  });

  test("the API and the streams answer GET only; HEAD is for the static files (SEC-03)", async () => {
    for (const path of ["/api/verify", "/api/ledger", "/api/totals", "/events", `/phone/${PHONE_TOKEN}/events`]) {
      expect((await fetch(base + path, { method: "HEAD" })).status).toBe(404);
    }
    expect((await fetch(`${base}/drill`, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(`${base}/js/render.js`, { method: "HEAD" })).status).toBe(200);
  });

  test("extraRoutes run first", async () => {
    const s = startServer({ port: 0, extraRoutes: [(req, url) => (url.pathname === "/health" ? Response.json({ ok: true }) : undefined)] });
    try {
      expect(await (await fetch(`http://localhost:${s.port}/health`)).json()).toEqual({ ok: true });
    } finally {
      s.stop(true);
    }
  });
});

/** One raw HTTP/1.1 exchange on its own connection (the request should say Connection: close): status, head and body. */
function rawHttp(port: number, request: string): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(port, "127.0.0.1", () => sock.write(request));
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => (buf += d));
    sock.on("error", reject);
    sock.on("close", () => {
      const at = buf.indexOf("\r\n\r\n");
      const head = at < 0 ? buf : buf.slice(0, at);
      resolve({ status: Number(head.split(" ")[1]), head, body: at < 0 ? "" : buf.slice(at + 4) });
    });
    setTimeout(() => sock.destroy(), 3000);
  });
}

/** A client that sends one stream request and then never reads a byte. */
function stalledClient(port: number, path: string, headers: Record<string, string> = {}) {
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  const sock = createConnection(port, "127.0.0.1", () => {
    sock.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n${extra}\r\n`);
    sock.pause();
  });
  return sock;
}

describe("streams cannot fill the door's memory or take every slot (SEC-07)", () => {
  const from = (ip: string) => ({ "x-forwarded-for": `198.51.100.250, ${ip}` });

  test("the limits: 200 streams per server, 8 from one client, 256 KiB waiting per stream; 60 s idle for a request, 255 s for a stream", () => {
    expect(SSE_LIMITS).toEqual({ total: 200, perClient: 8 });
    expect(SSE_MAX_QUEUED_BYTES).toBe(256 * 1024);
    expect(IDLE_TIMEOUT_S).toEqual({ request: 60, stream: 255 });
  });

  test("a stream counts against the client the door's demo limit counts (clientOf); no X-Forwarded-For is 'direct'", () => {
    const cases: Array<Record<string, string>> = [{}, from("203.0.113.5"), { "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-for": " 10.0.0.1 ,  203.0.113.7 " }, { "x-forwarded-for": "203.0.113.9, " }, { "x-forwarded-for": "" }];
    for (const headers of cases) {
      const req = new Request("http://localhost/events", { headers });
      expect({ headers, key: streamClient(req) }).toEqual({ headers, key: clientOf(req) });
    }
    expect(streamClient(new Request("http://localhost/events"))).toBe("direct");
  });

  test("an event or a public ledger row is serialized once, however many streams it goes to", async () => {
    const open8 = await Promise.all(Array.from({ length: 8 }, () => open("/events")));
    const stringify = spyOn(JSON, "stringify");
    try {
      expect(emit("banner", { text: "serialized once", level: "info" })).toBe(true);
      ledger().record({ kind: "system", actor: "door", summary: "row serialized once", data: { public: {} } });
      await waitFor(() => open8.every((s) => s.raw().includes("serialized once") && s.raw().includes("row serialized once")));
      const calls = (key: string, value: string) => stringify.mock.calls.filter(([v]) => v !== null && typeof v === "object" && (v as Record<string, unknown>)[key] === value).length;
      expect(calls("text", "serialized once")).toBe(1);
      expect(calls("summary", "row serialized once")).toBe(1);
    } finally {
      stringify.mockRestore();
    }
  });

  test(
    "a client that stops reading is dropped once more than SSE_MAX_QUEUED_BYTES waits for it; a client that reads goes on",
    async () => {
      const s = startServer({ port: 0, viewer: (_req, url) => (url.pathname.startsWith("/phone/") ? { phone_id: "ph-slow01" } : null) });
      const url = `http://127.0.0.1:${s.port}`;
      const reader = await openStream(`${url}/phone/${PHONE_TOKEN}/events`);
      const before = openStreams();
      const stalled = stalledClient(s.port!, `/phone/${PHONE_TOKEN}/events`);
      try {
        await waitFor(() => openStreams() === before + 1, 3000, "the stalled stream");
        // Events to the phone (about 330 B each) until the kernel's buffers are full and the stream's own queue passes
        // the bound, or 32 MiB have gone out.
        let sent = 0;
        for (let i = 0; openStreams() > before && sent < 32 * 1024 * 1024; i++) {
          for (let j = 0; j < 200; j++) sent += emit("access", { row: accessRow(null, `flood ${i}.${j} ${"x".repeat(120)}`) }, "phone:ph-slow01") ? 330 : 0;
          await Bun.sleep(2);
        }
        expect(openStreams()).toBe(before);
        emit("access", { row: accessRow(null, "after the drop") }, "phone:ph-slow01");
        await waitFor(() => accessBodies(reader).includes("after the drop"), 3000, "the reading client's event");
      } finally {
        stalled.destroy();
        reader.close();
        s.stop(true);
      }
    },
    30_000,
  );

  test("over the per-client limit a stream is 429 rate_limited, phone streams included; another client and a direct connection still get one", async () => {
    const s = startServer({ port: 0, streamLimits: { total: 10, perClient: 2 }, viewer: (_req, url) => (url.pathname.startsWith("/phone/") ? { phone_id: "ph-aunt01" } : url.searchParams.get("token") === INCIDENT_TOKEN ? { incident_id: "1207" } : null) });
    const url = `http://127.0.0.1:${s.port}`;
    const held: AbortController[] = [];
    const stream = async (path: string, headers: Record<string, string> = {}) => {
      const ctrl = new AbortController();
      held.push(ctrl);
      return fetch(url + path, { headers, signal: ctrl.signal });
    };
    try {
      expect((await stream("/events", from("203.0.113.5"))).status).toBe(200);
      expect((await stream(`/events?token=${INCIDENT_TOKEN}`, from("203.0.113.5"))).status).toBe(200);
      for (const path of ["/events", `/phone/${PHONE_TOKEN}/events`, `/events?token=${INCIDENT_TOKEN}`]) {
        const refused = await stream(path, from("203.0.113.5"));
        expect({ path, status: refused.status }).toEqual({ path, status: 429 });
        expect(await refused.json()).toEqual({ error: "rate_limited", retry_after_s: 30 });
      }
      expect((await stream("/events", from("203.0.113.6"))).status).toBe(200);
      expect((await stream("/events")).status).toBe(200);
      expect((await stream("/events")).status).toBe(200);
      expect((await stream("/events")).status).toBe(200);
    } finally {
      for (const c of held) c.abort();
      s.stop(true);
    }
  });

  test("a flood of refused streams writes one log line, not one per request", async () => {
    const s = startServer({ port: 0, streamLimits: { total: 1, perClient: 1 } });
    const url = `http://127.0.0.1:${s.port}`;
    const held = await openStream(`${url}/events`);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 40; i++) expect((await fetch(`${url}/events`, { headers: from(`203.0.113.${i}`) })).status).toBe(503);
      const lines = errors.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("ui: refused"));
      expect(lines.length).toBe(1);
    } finally {
      errors.mockRestore();
      held.close();
      s.stop(true);
    }
  });

  test("over the total a stream is 503 not_available for anyone; a closed stream frees its slot", async () => {
    const s = startServer({ port: 0, streamLimits: { total: 3, perClient: 2 } });
    const url = `http://127.0.0.1:${s.port}`;
    const held: Stream[] = [];
    try {
      for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) {
        const r = await openStream(`${url}/events`);
        held.push(r);
        expect(r.status).toBe(200);
        void ip;
      }
      const refused = await fetch(`${url}/events`, { headers: from("203.0.113.4") });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: "not_available", retry_after_s: 30 });
      const before = openStreams();
      held.shift()!.close();
      await waitFor(() => openStreams() === before - 1, 3000, "the closed stream to free its slot");
      const again = await openStream(`${url}/events`);
      held.push(again);
      expect(again.status).toBe(200);
    } finally {
      for (const h of held) h.close();
      s.stop(true);
    }
  });

  test(
    "a request that is not a stream gets the short idle limit; a stream keeps the long one",
    async () => {
      const s = startServer({ port: 0, idleTimeoutS: 1 });
      const pub = await openStream(`http://127.0.0.1:${s.port}/events`);
      let closedAt = 0;
      const t0 = Date.now();
      // One request on a kept-alive connection, then nothing.
      const idle = createConnection(s.port!, "127.0.0.1", () => idle.write("GET /favicon.svg HTTP/1.1\r\nHost: localhost\r\n\r\n"));
      idle.on("data", () => {});
      idle.on("close", () => (closedAt = Date.now()));
      try {
        await waitFor(() => closedAt > 0, 12_000, "the idle connection to close");
        expect(closedAt - t0).toBeLessThan(12_000);
        await Bun.sleep(1500);
        emit("access", { row: accessRow(null, "still streaming") });
        await waitFor(() => accessBodies(pub).includes("still streaming"), 3000, "the stream's event");
      } finally {
        idle.destroy();
        pub.close();
        s.stop(true);
      }
    },
    30_000,
  );
});

describe("a stream opened with a token lasts only as long as the token (SEC-21)", () => {
  test("once the viewer hook stops vouching for it (the token expired), the stream ends and sends that incident or phone nothing more", async () => {
    let valid = true;
    const s = startServer({
      port: 0,
      pingMs: 50,
      viewer: (_req, url) => {
        if (!valid) return null;
        if (url.pathname === `/phone/${PHONE_TOKEN}/events`) return { phone_id: "ph-aunt01" };
        return url.searchParams.get("token") === INCIDENT_TOKEN ? { incident_id: "1207" } : null;
      },
    });
    const url = `http://127.0.0.1:${s.port}`;
    const before = openStreams();
    const fam = await openStream(`${url}/events?token=${INCIDENT_TOKEN}`);
    const phone = await openStream(`${url}/phone/${PHONE_TOKEN}/events`);
    const pub = await openStream(`${url}/events`);
    try {
      await waitFor(() => [fam, phone, pub].every((x) => x.events.some((e) => e.event === "hello")) && openStreams() === before + 3);
      emit("access", { row: accessRow("1207", "while the token holds") }, "incident:1207");
      emit("access", { row: accessRow(null, "while the phone token holds") }, "phone:ph-aunt01");
      await waitFor(() => accessBodies(fam).includes("while the token holds") && accessBodies(phone).includes("while the phone token holds"));
      await Bun.sleep(200);
      expect(openStreams()).toBe(before + 3);
      valid = false;
      await waitFor(() => openStreams() === before + 1, 3000, "the expired streams to end");
      emit("access", { row: accessRow("1207", "after the token expired") }, "incident:1207");
      emit("access", { row: accessRow(null, "after the phone token expired") }, "phone:ph-aunt01");
      emit("access", { row: accessRow(null, "public marker") });
      await waitFor(() => accessBodies(pub).includes("public marker"));
      expect(accessBodies(fam)).not.toContain("after the token expired");
      expect(accessBodies(phone)).not.toContain("after the phone token expired");
    } finally {
      for (const x of [fam, phone, pub]) x.close();
      s.stop(true);
    }
  });
});

describe("no error shows Bun's development page (SEC-06)", () => {
  const leaks = (text: string) => /__bunfallback|server\.ts|node_modules|ENAMETOOLONG|\/Users\/|\/home\//.test(text);

  test("a Host that is not a URL authority is 400 bad_request in JSON", async () => {
    for (const host of ["localhost:99999999", "[", "a b", "user@x"]) {
      for (const path of ["/drill", "/api/ledger", "/events"]) {
        const r = await rawHttp(server.port!, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        expect({ host, path, status: r.status }).toEqual({ host, path, status: 400 });
        expect(r.head.toLowerCase()).toContain("content-type: application/json");
        expect(JSON.parse(r.body)).toEqual({ error: "bad_request" });
      }
    }
  });

  test("a long path is a plain 404; a route that throws is 500 internal in JSON; neither names a file", async () => {
    const s = startServer({
      port: 0,
      extraRoutes: [
        (_req, url) => {
          if (url.pathname === "/boom") throw new Error(`failed at ${import.meta.path}`);
          return undefined;
        },
      ],
    });
    const url = `http://127.0.0.1:${s.port}`;
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const path of [`/${"a".repeat(1100)}`, `/js/${"a".repeat(1100)}`, `/${"a".repeat(300)}.html`]) {
        const res = await fetch(url + path);
        const text = await res.text();
        expect({ path: path.slice(0, 12), status: res.status }).toEqual({ path: path.slice(0, 12), status: 404 });
        expect(leaks(text)).toBe(false);
      }
      const boom = await fetch(`${url}/boom`);
      expect(boom.status).toBe(500);
      expect(boom.headers.get("content-type")).toContain("application/json");
      const body = await boom.text();
      expect(JSON.parse(body)).toEqual({ error: "internal" });
      expect(leaks(body)).toBe(false);
      expect(errors.mock.calls.flat().join(" ")).not.toContain(import.meta.path);
      expect((await fetch(`${url}/drill`)).status).toBe(200);
    } finally {
      errors.mockRestore();
      s.stop(true);
    }
  });
});
