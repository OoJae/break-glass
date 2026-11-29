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
import { createGatewayBox } from "../src/glass/box-gateway.ts";
import { binderFromSeed } from "../src/glass/boxmount.ts";
import { erSheetInputFrom, renderErSheet } from "../src/glass/ersheet.ts";
import { startGlass } from "../src/glass/main.ts";
import { proofBoxDelete } from "../src/glass/proof.ts";
import { BoxNotFoundError, parseEnvelope, type BoxEntry } from "../src/shared/contracts.ts";
import { loadIncident, loadSeed } from "./fixtures/glass/fixtures.ts";
import { memoryBox, type MemoryBox } from "./fixtures/glass/memory-box.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "glass-gateway-agent-"));
const CONN = "conn-demo-0001";
const BASE = `${GATEWAY_ROOT}/box/${CONN}`;
const realFetch = globalThis.fetch;
const urls: string[] = [];
let store: MemoryBox;
/** What the emulated connector answers to a DELETE (403 is its refusal). */
let deleteStatus = 403;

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
async function emulate(req: Request): Promise<Response> {
  const u = new URL(req.url);
  if (!u.href.startsWith(`${BASE}/`)) return json({ error: `unexpected URL ${u.href}` }, 418);
  const path = u.pathname.slice(new URL(BASE).pathname.length);
  let m: RegExpExecArray | null;
  if (path === "/2.0/users/me") return json({ ...(await store.whoami()), login: "agent@example.com", space_amount: 1, space_used: 0, max_upload_size: 1 });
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
    return emulate(req).catch((err: { status?: number; message: string }) => json({ type: "error", status: err.status ?? 500, message: err.message }, err.status ?? 500));
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  urls.length = 0;
  deleteStatus = 403;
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

describe("a glass over the gateway adapter", () => {
  test("reaches er_sheet, and its sheet equals `render` on the same binder (versions and authors carried through)", async () => {
    const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
    mkdirSync(join(shm, "in"));
    const incident = { ...loadIncident(), box: { backend: "gateway" as const, root: "Demo Family" as const, connection_id: CONN }, fake_edits: [] };
    writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(incident));
    const glass = await startGlass({ shm, resolves: async () => false, now: () => new Date(Date.parse(incident.opened_at) + 3_000), pollMs: 20, hold: () => ({ release: async () => {} }) });
    const t0 = performance.now();
    while (!(existsSync(join(shm, "out")) && readdirSync(join(shm, "out")).length >= 3) && performance.now() - t0 < 4_000) await Bun.sleep(10);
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
    expect(urls.filter((u) => u.startsWith("DELETE "))).toEqual([`DELETE ${BASE}/2.0/files/${store.idOf("Incidents/920001/er-sheet.md")}`]);
    expect(store.versionsOf("Incidents/920001/er-sheet.md").length).toBe(1);

    // A gateway that answers 503 proves nothing: the proof says untried (exit 2), never refused.
    deleteStatus = 503;
    expect(await proofBoxDelete({ shm, boxFor: () => createGatewayBox({ connectionId: CONN }) })).toEqual({ line: { refused: null, status: null, error: "box_unreachable" }, code: 2 });
  });
});
