/**
 * The gateway Box adapter (src/glass/box-gateway.ts over src/partners/box.ts). No network: fetch is replaced by a Box
 * API v2 emulator backed by the in-test BoxPort. Every request must go to /v1/gateway/box/<connection_id>/…, and the
 * adapter never calls discovery (/v1/gateway/list). A whole glass run over it gives the same sheet as `render`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATEWAY_ROOT } from "../src/core/gateway.ts";
import { createGatewayBox, GLASS_BOX_LIMITS, type GatewayBoxLimits } from "../src/glass/box-gateway.ts";
import { binderFromSeed } from "../src/glass/boxmount.ts";
import { erSheetInputFrom, renderErSheet } from "../src/glass/ersheet.ts";
import { startGlass } from "../src/glass/main.ts";
import { proofBoxDelete } from "../src/glass/proof.ts";
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import { BoxNotFoundError, parseEnvelope, type BoxEntry } from "../src/shared/contracts.ts";
import { loadIncident, loadSeed, withVersion } from "./fixtures/glass/fixtures.ts";
import { memoryBox, type MemoryBox } from "./fixtures/glass/memory-box.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "glass-gateway-agent-"));
const CONN = "conn-demo-0001";
const BASE = `${GATEWAY_ROOT}/box/${CONN}`;
const realFetch = globalThis.fetch;
const urls: string[] = [];
let store: MemoryBox;
/** What the emulated connector answers to a DELETE (403 is its refusal). */
let deleteStatus = 403;
/** users/me's body, when a test replaces it. */
let meBody: unknown = null;
/** A file download that never answers ("headers"), or whose body never ends ("body"); "list" stalls a folder listing's JSON body. */
let stall: "none" | "headers" | "body" | "list" | "huge" = "none";
let downloads = 0;
/** A body that sends a few bytes and then nothing, until the request is aborted. */
const endless = (signal: AbortSignal | null | undefined) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("SYNTHETIC "));
      signal?.addEventListener("abort", () => c.error(new DOMException("The operation was aborted.", "AbortError")));
    },
  });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const raw = (e: BoxEntry, parent?: string) => ({
  type: e.type,
  id: e.id,
  name: e.name,
  etag: e.etag,
  sha1: e.sha1,
  size: e.size,
  ...(e.type === "file" ? { file_version: { id: `${e.id}${e.version_number}`, sha1: e.sha1 }, version_number: String(e.version_number) } : {}),
  modified_at: e.modified_at,
  modified_by: e.modified_by,
  ...(parent ? { parent: { id: parent } } : {}),
});
/** Box API v2 as the connector forwards it, over the in-test store. DELETE is refused like the connector does. */
async function emulate(req: Request, signal?: AbortSignal | null): Promise<Response> {
  const u = new URL(req.url);
  if (!u.href.startsWith(`${BASE}/`)) return json({ error: `unexpected URL ${u.href}` }, 418);
  const path = u.pathname.slice(new URL(BASE).pathname.length);
  let m: RegExpExecArray | null;
  if (path === "/2.0/users/me") return json(meBody ?? { ...(await store.whoami()), login: "agent@example.com", space_amount: 1, space_used: 0, max_upload_size: 1 });
  if (stall === "list" && /^\/2\.0\/folders\/\d+\/items$/.test(path)) return new Response(endless(signal), { status: 200, headers: { "content-type": "application/json" } });
  if (/^\/2\.0\/files\/\d+\/content$/.test(path) && stall !== "none" && stall !== "list") {
    downloads++;
    if (stall === "body") return new Response(endless(signal), { status: 200 });
    if (stall === "huge") {
      // 65 MiB with no content-length (a chunked answer), so only the reader can see it is over the connector's cap.
      const mib = new Uint8Array(1024 * 1024);
      let sent = 0;
      return new Response(new ReadableStream<Uint8Array>({ pull: (c) => (sent++ < 65 ? c.enqueue(mib) : c.close()) }), { status: 200 });
    }
    return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));
  }
  if ((m = /^\/2\.0\/folders\/(\d+)\/items$/.exec(path))) {
    const id = m[1] === "0" ? "0" : m[1]!;
    const entries = id === "0" ? [raw((await store.findRoot("Demo Family"))!)] : (await store.list(id)).map((e) => raw(e));
    return json({ total_count: entries.length, entries, offset: 0, limit: 1000 });
  }
  if (path === "/2.0/folders" && req.method === "POST") {
    const body = (await req.json()) as { name: string; parent: { id: string } };
    const id = await store.ensureFolder(body.parent.id, body.name);
    return json({ type: "folder", id, name: body.name, etag: "0" }, 201);
  }
  if ((m = /^\/upload\/files(?:\/(\d+))?\/content$/.exec(path))) {
    const form = await req.formData();
    const attrs = JSON.parse(String(form.get("attributes"))) as { name: string; parent?: { id: string } };
    const text = await (form.get("file") as File).text();
    const folder = m[1] ? store.parentOf(m[1])! : attrs.parent!.id;
    const { entry } = await store.writeText(folder, attrs.name, text);
    return json({ total_count: 1, entries: [raw(entry, folder)] }, 201);
  }
  if ((m = /^\/2\.0\/files\/(\d+)\/content$/.exec(path))) return new Response(await store.readText(m[1]!), { status: 200 });
  if ((m = /^\/2\.0\/files\/(\d+)$/.exec(path)) && req.method === "GET") return json(raw(await store.info(m[1]!), store.parentOf(m[1]!)));
  if (/^\/2\.0\/files\/\d+$/.test(path) && req.method === "DELETE") return deleteStatus === 204 ? new Response(null, { status: 204 }) : json({ error: "endpoint not allowed by the box connector" }, deleteStatus);
  return json({ error: `no route for ${req.method} ${path}` }, 404);
}

beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    urls.push(`${req.method} ${req.url}`);
    return emulate(req, init?.signal).catch((err: { status?: number; message: string }) => json({ type: "error", status: err.status ?? 500, message: err.message }, err.status ?? 500));
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  urls.length = 0;
  deleteStatus = 403;
  meBody = null;
  stall = "none";
  downloads = 0;
  store = memoryBox(loadSeed());
});

describe("createGatewayBox", () => {
  test("calls /v1/gateway/box/<connection_id>/… directly and never discovery", async () => {
    const box = createGatewayBox({ connectionId: CONN });
    expect((await box.whoami()).id).toBe("u-agent");
    const root = (await box.findRoot("Demo Family"))!;
    expect(root.type).toBe("folder");
    expect(await box.findRoot("Family Binder")).toBeNull();
    const medical = (await box.list(root.id)).find((e) => e.name === "medical")!;
    const dad = (await box.list(medical.id)).find((e) => e.name === "dad.md")!;
    expect(dad).toMatchObject({ type: "file", version_number: 2, modified_by: { id: "u-mom", name: "Mom" } });
    expect(await box.readText(dad.id)).toContain("Started lisinopril");
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.split(" ")[1]!.startsWith(`${BASE}/`))).toBe(true);
    expect(urls.some((u) => u.includes("/v1/gateway/list"))).toBe(false);
  });

  test("a rewrite is a new version of the same file; a DELETE is refused, reported, and never retried", async () => {
    const box = createGatewayBox({ connectionId: CONN });
    const root = (await box.findRoot("Demo Family"))!;
    const folder = await box.ensureFolder(root.id, "Incidents/920001");
    const a = await box.writeText(folder, "er-sheet.md", "one");
    const b = await box.writeText(folder, "er-sheet.md", "two");
    expect([a.created, b.created, a.entry.id === b.entry.id, b.entry.version_number]).toEqual([true, false, true, 2]);
    urls.length = 0;
    expect(await box.tryDelete(b.entry.id)).toEqual({ status: 403, refused: true });
    expect(urls).toEqual([`DELETE ${BASE}/2.0/files/${b.entry.id}`]);
    expect(store.versionsOf("Incidents/920001/er-sheet.md").length).toBe(2);
  });

  test("only 401, 403 and 405 count as a refusal: a 404, 429 or 5xx throws (untried), and a 2xx is a delete", async () => {
    const box = createGatewayBox({ connectionId: CONN });
    const id = store.idOf("plan.md")!;
    for (const status of [401, 405]) {
      deleteStatus = status;
      expect(await box.tryDelete(id)).toEqual({ status, refused: true });
    }
    for (const status of [404, 429, 500, 503]) {
      deleteStatus = status;
      await expect(box.tryDelete(id)).rejects.toThrow(`could not be tried (${status})`);
    }
    deleteStatus = 204;
    expect(await box.tryDelete(id)).toEqual({ status: 204, refused: false });
  });

  test("a 404 from Box surfaces as the shared BoxNotFoundError", async () => {
    const box = createGatewayBox({ connectionId: CONN });
    await expect(box.readText("999999")).rejects.toBeInstanceOf(BoxNotFoundError);
    await expect(box.info("999999")).rejects.toBeInstanceOf(BoxNotFoundError);
  });

  test("a malformed connection id is refused before any request", () => {
    expect(() => createGatewayBox({ connectionId: "../list" })).toThrow("Not a connection id");
    expect(urls).toEqual([]);
  });
});

describe("createGatewayBox: users/me and the bounds on every call", () => {
  /** GLASS_BOX_LIMITS scaled down so a test can wait them out. */
  const SMALL: GatewayBoxLimits = { call: { readTimeoutMs: 150, readRetries: 1, writeTimeoutMs: 300, bodyTimeoutMs: 200 }, readDeadlineMs: 1_500, writeDeadlineMs: 2_000 };

  test("users/me answering 200 with no usable id is an error, never an empty id", async () => {
    for (const body of [{ type: "user" }, { type: "user", id: "" }, { type: "user", id: 42 }, { type: "user", id: "not an id!" }]) {
      meBody = body;
      await expect(createGatewayBox({ connectionId: CONN }).whoami()).rejects.toThrow("Box users/me answered without a usable user id");
    }
  });

  test("a download whose body never ends is cancelled at the body deadline", async () => {
    stall = "body";
    const t0 = performance.now();
    await expect(createGatewayBox({ connectionId: CONN, limits: SMALL }).readText(store.idOf("medical/dad.md")!)).rejects.toThrow("the download did not finish within 0.2 s");
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  test("a chunked download over 64 MiB is cancelled as it streams, not buffered whole", async () => {
    stall = "huge";
    await expect(createGatewayBox({ connectionId: CONN, limits: { ...SMALL, call: { ...SMALL.call, bodyTimeoutMs: 10_000 }, readDeadlineMs: 15_000 } }).readText(store.idOf("medical/dad.md")!)).rejects.toThrow("is over 64 MiB");
  });

  test("a read whose headers never come is tried twice, then fails inside its deadline", async () => {
    stall = "headers";
    const t0 = performance.now();
    await expect(createGatewayBox({ connectionId: CONN, limits: SMALL }).readText(store.idOf("medical/dad.md")!)).rejects.toThrow();
    expect(downloads).toBe(2);
    expect(performance.now() - t0).toBeLessThan(SMALL.readDeadlineMs);
  });

  test("a listing whose JSON body never ends is abandoned at the read deadline (core reads JSON bodies with no timer)", async () => {
    stall = "list";
    const t0 = performance.now();
    await expect(createGatewayBox({ connectionId: CONN, limits: SMALL }).list("7000")).rejects.toThrow("Box folder 7000: no answer from Box within 1.5 s");
    expect(performance.now() - t0).toBeLessThan(2_500);
  });

  test("the glass's bounds give up on a read well inside the 30 s mount alert", () => {
    const { call, readDeadlineMs } = GLASS_BOX_LIMITS;
    expect((call.readRetries + 1) * call.readTimeoutMs + call.bodyTimeoutMs).toBeLessThanOrEqual(readDeadlineMs);
    expect(readDeadlineMs).toBeLessThan(30_000);
  });
});

describe("a glass over the gateway adapter", () => {
  test("I-32: with users/me giving no id, an agent-ticked proposal is not applied (nothing counts as a person's tick)", async () => {
    meBody = { type: "user" };
    const ticked =
      "# Proposal P-0009 · dad\n\nBreak Glass drafted this from `medical/dad.md` v2 (Mom, 2026-11-28).\n\n" +
      "## Add to Medications\n- lisinopril | dose: 10 mg | schedule: once daily | for: blood pressure\n\n## Approve\n- [x] Approve\n";
    store = memoryBox(withVersion(loadSeed(), "Proposals/P-0009-dad.md", ticked, "u-agent", "2026-11-29T01:30:00Z"));
    const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
    mkdirSync(join(shm, "in"));
    const incident = { ...loadIncident(), box: { backend: "gateway" as const, root: "Demo Family" as const, connection_id: CONN }, fake_edits: [] };
    writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(incident));
    const glass = await startGlass({ shm, resolves: async () => false, now: () => new Date(Date.parse(incident.opened_at) + 3_000), pollMs: 20, binderPollMs: 100, hold: () => ({ release: async () => {} }) });
    const roster = () => (existsSync(join(shm, "out")) ? readdirSync(join(shm, "out")).find((n) => n.includes("roster")) : undefined);
    const t0 = performance.now();
    while (!roster() && performance.now() - t0 < 4_000) await Bun.sleep(10);
    await Bun.sleep(500); // a few binder polls
    await glass.stop();
    expect(roster()).toBeDefined();
    expect(store.versionsOf("records/dad.record.md").length).toBe(1);
  });


  test("reaches er_sheet, and its sheet equals `render` on the same binder (versions and authors carried through)", async () => {
    const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
    mkdirSync(join(shm, "in"));
    const incident = { ...loadIncident(), box: { backend: "gateway" as const, root: "Demo Family" as const, connection_id: CONN }, fake_edits: [] };
    writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(incident));
    const glass = await startGlass({ shm, resolves: async () => false, now: () => new Date(Date.parse(incident.opened_at) + 3_000), pollMs: 20, hold: () => ({ release: async () => {} }) });
    const t0 = performance.now();
    while (!(existsSync(join(shm, "out")) && readdirSync(join(shm, "out")).length >= 3) && performance.now() - t0 < 4_000) await Bun.sleep(10);
    // The first timeline event, as the door pushes it at birth: the proof below aims at its file, never the sheet.
    await (await createOutbox({ fs: nodeFs(), dir: join(shm, "in"), direction: "glass_in" })).write("event", "920001", { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" });
    while (store.versionsOf("Incidents/920001/001-incident-opened.md").length === 0 && performance.now() - t0 < 6_000) await Bun.sleep(10);
    await glass.stop();
    const first = readdirSync(join(shm, "out")).sort()[0]!;
    const status = parseEnvelope("glass_out", readFileSync(join(shm, "out", first)), first);
    expect(status.ok && status.value.kind === "status" && status.value.body).toMatchObject({ phase: "er_sheet", error: null });
    expect(store.versionsOf("Incidents/920001/er-sheet.md")[0]!.content).toBe(renderErSheet(erSheetInputFrom(binderFromSeed(loadSeed()), incident, incident.opened_at)));
    expect(urls.every((u) => u.split(" ")[1]!.startsWith(`${BASE}/`))).toBe(true);
    expect(urls.some((u) => u.includes("/v1/gateway/list"))).toBe(false);

    // proof box-delete through the same connection: the connector's refusal is reported, not simulated.
    urls.length = 0;
    const proof = await proofBoxDelete({ shm, boxFor: () => createGatewayBox({ connectionId: CONN }) });
    expect(proof).toEqual({ line: { refused: true, status: 403 }, code: 0 });
    expect(urls.filter((u) => u.startsWith("DELETE "))).toEqual([`DELETE ${BASE}/2.0/files/${store.idOf("Incidents/920001/001-incident-opened.md")}`]);
    expect(store.versionsOf("Incidents/920001/er-sheet.md").length).toBe(1);
    expect(store.versionsOf("Incidents/920001/001-incident-opened.md").length).toBe(1);

    // A gateway that answers 503 proves nothing: the proof says untried (exit 2), never refused.
    deleteStatus = 503;
    expect(await proofBoxDelete({ shm, boxFor: () => createGatewayBox({ connectionId: CONN }) })).toEqual({ line: { refused: null, status: null, error: "box_unreachable" }, code: 2 });
  });
});
