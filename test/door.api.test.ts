/**
 * The door's routes (src/door/api.ts) over in-memory backends and W6's webphones pager: the scan (capability, PIN,
 * lockout → 423 + lockout_alert, every on-call role paged before the birth, I-14), CORS, tokens (forged, expired or
 * wrong action → 403, I-15), link GETs never change state (I-33), real and drill incidents off public routes and
 * streams (I-27), and the question never persisted on the door (I-8).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetFs } from "../src/core/fleet.ts";
import { MAX_SUMMARIES, createDoorApi, createPageSender, routeLabel, type DoorContext } from "../src/door/api.ts";
import { createPhoneRegistry } from "../src/door/computers.ts";
import { lockoutAlertPages, createPinGate } from "../src/door/auth.ts";
import { DEMO_BUDGET_DEFAULTS, familyFor, type DemoBudget, type DoorConfig } from "../src/door/config.ts";
import { createCourier } from "../src/door/courier.ts";
import { openIncident, transition } from "../src/door/incidents.ts";
import { openOps, type IncidentRow } from "../src/door/opslog.ts";
import { createPager } from "../src/door/pager/index.ts";
import { createTokens } from "../src/door/tokens.ts";
import { createInbox, memFs } from "../src/shared/airlock-io.ts";
import { validate } from "../src/core/schema.ts";
import { API_ROUTES, API_SCHEMAS, DEV_PRESET, PATHS, validateReplay, type DecisionRecord, type JevState, type UiAudience } from "../src/shared/contracts.ts";
import { TEST_CAPABILITY, TEST_PIN, demoFamily, testFamily } from "./fixtures/door/families.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";

const home = mkdtempSync(join(tmpdir(), "bg-door-home-"));
process.env.AGENT_HOME ??= join(home, "agent");
const T0 = new Date("2026-11-29T08:07:16Z");
const BASE = "http://door.test";

interface SetupOptions {
  mode?: "dev" | "prod";
  family?: boolean;
  /** ops.db to open (default: a new one), so a test can open the same state again as a restarted door would. */
  opsPath?: string;
  backends?: Partial<DoorConfig["backends"]>;
  budget?: Partial<DemoBudget>;
}

function setup(opts: SetupOptions = {}) {
  const opsPath = opts.opsPath ?? join(mkdtempSync(join(home, "state-")), "ops.db");
  const ops = openOps(opsPath);
  const families = { real: opts.family === false ? null : testFamily(), demo: demoFamily() };
  const cfg: DoorConfig = {
    mode: opts.mode ?? "dev",
    idKind: "dev",
    backends: { ...DEV_PRESET, ...opts.backends },
    doorHome: home,
    doorUrl: BASE,
    doorId: "laptop:test",
    port: 0,
    maxGlasses: 1,
    demoMaxAgeS: 600,
    boxConnections: { binder: null, demo: null },
    familyPath: null,
    demoFamilyPath: "demo/family.demo.json",
    demoBudget: { ...DEMO_BUDGET_DEFAULTS, mintedAtMs: null, ...opts.budget },
  };
  let nowMs = T0.getTime();
  const now = () => new Date(nowMs);
  const tokens = createTokens(new Uint8Array(32).fill(3), now);
  const events: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience }> = [];
  const emit = (type: string, payload: Record<string, unknown>, audience: UiAudience = "public") => void events.push({ type, payload, audience });
  const fake = fakeFleet({ now });
  const deskFs = memFs(now);
  const births: string[] = [];
  const resolved: string[] = [];
  const timeline: string[] = [];
  const ctx = {} as DoorContext;
  const sent: string[] = [];
  const phones = createPhoneRegistry();
  const pager = createPager("webphones", {
    phonesFor: phones.phonesFor,
    emit,
    onEvent: (e) => void (e.kind === "sent" && sent.push(e.page.page_id)),
    family: (mode) => familyFor(families, mode)!,
    modeOf: (id) => ops.incident(id)?.mode ?? null,
    now,
    escalationPage: (id, to, slots) => createPageSender(ctx).build(ops.incident(id)!, to, "escalation", slots),
  });
  const pins = createPinGate({ store: ops, nowMs: () => T0.getTime(), onLockout: (familyId) => void Promise.all(lockoutAlertPages(familyId === "demo" ? families.demo : families.real!, () => ops.nextPageId(null), T0).map((p) => pager.send(p))) });
  const courier = createCourier({ ops, families, link: "off", glassFs: (s) => fleetFs(fake.fleet, s), deskFs, emit, now, handlers: { onGlass: async () => undefined, onDesk: async () => undefined } });
  Object.assign(ctx, {
    cfg,
    ops,
    families,
    tokens,
    pins,
    pager,
    phones,
    fleet: fake.fleet,
    courier,
    emit,
    now,
    startBirth: (row: IncidentRow) => void births.push(`${row.incident_id}:${pager.views(row.incident_id).length} pages`),
    rosterDeps: (row: IncidentRow) => ({ ops, family: familyFor(families, row.mode)!, pages: createPageSender(ctx), writeDesk: (id: string, body: never) => courier.writeDesk("roster", id, body), timeline: () => undefined, onOrder: () => undefined }),
    resolve: async (row: IncidentRow, reason: string) => void resolved.push(`${row.incident_id}:${reason}`),
    timeline: (row: IncidentRow, type: string) => void timeline.push(`${row.incident_id}:${type}`),
    ack: async (pageId: string, at: Date) => (await pager.ack(pageId, at)) !== null,
    views: (id: string) => pager.views(id),
    probe: async () => undefined,
    accessSeen: () => null,
  } satisfies DoorContext);
  const api = createDoorApi(ctx);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const url = new URL(path, BASE);
    const res = await api.handle(new Request(url, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), url);
    return res ? { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown>, headers: res.headers } : null;
  };
  return { ops, opsPath, families, tokens, pager, fake, deskFs, courier, events, births, resolved, timeline, api, call, ctx, sent, tick: (ms: number) => (nowMs += ms) };
}

const scan = (pin = TEST_PIN, extra: Record<string, unknown> = {}) => ({ cap: TEST_CAPABILITY, pin, ...extra });

describe("the scan (I-14)", () => {
  test("health answers in its schema", async () => {
    const s = setup();
    const r = await s.call("GET", "/health");
    expect(r?.status).toBe(200);
    expect(validate(API_SCHEMAS.Health, r?.body)).toEqual([]);
  });

  test("SEC-22: health names a local desk without its directory (no host path on a public route)", async () => {
    const local = await setup({ backends: { desk: "local:/Users/someone/.bg/desk" } }).call("GET", "/health");
    expect(validate(API_SCHEMAS.Health, local?.body)).toEqual([]);
    expect((local?.body.backends as { desk: string }).desk).toBe("local:");
    expect(JSON.stringify(local?.body)).not.toContain("/Users/");
    expect((await setup().call("GET", "/health"))?.body.backends).toEqual({ ...DEV_PRESET });
  });

  test("SEC-24: every JSON answer, a family's incident view and errors included, is no-store and nosniff", async () => {
    const s = setup();
    const drill = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    const id = drill!.body.incident_id as string;
    const view = await s.call("GET", `/api/incidents/${id}?token=${drill!.body.token as string}`);
    expect(view?.status).toBe(200);
    const refused = await s.call("GET", `/api/info/${s.tokens.issue("incident", { i: id })}`);
    expect(refused?.status).toBe(403);
    const url = new URL("/api/scan", BASE);
    const plain = (await s.api.handle(new Request(url, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }), url))!;
    expect(plain.status).toBe(415);
    for (const h of [drill!.headers, view!.headers, refused!.headers, plain.headers]) {
      expect(h.get("cache-control")).toBe("no-store");
      expect(h.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("a bad capability is 401; 4 bad PINs count down; the 5th is 423 and pages lockout_alert (p-sys-NNN)", async () => {
    const s = setup();
    expect((await s.call("POST", "/api/scan", { cap: "x".repeat(22), pin: TEST_PIN }))?.body).toEqual({ error: "bad_capability" });
    for (const left of [4, 3, 2, 1]) expect((await s.call("POST", "/api/scan", scan("0000")))?.body).toEqual({ error: "bad_pin", tries_left: left });
    const locked = await s.call("POST", "/api/scan", scan("0000"));
    expect(locked?.status).toBe(423);
    expect(locked?.body).toMatchObject({ error: "locked", retry_after_s: 3600 });
    await Bun.sleep(5);
    expect(s.sent).toEqual(["p-sys-001", "p-sys-002", "p-sys-003"]);
    expect((await s.call("POST", "/api/scan", scan()))?.status).toBe(423);
  });

  test("a good scan opens a real incident and pages every on-call role before the birth starts", async () => {
    const s = setup();
    const r = await s.call("POST", "/api/scan", scan(TEST_PIN, { situation: "er_visit" }));
    expect(r?.status).toBe(200);
    expect(validate(API_SCHEMAS.ScanResponse, r?.body)).toEqual([]);
    const id = r!.body.incident_id as string;
    expect(s.births).toEqual([`${id}:3 pages`]);
    expect(s.pager.views(id).map((p) => [p.role, p.template_id, p.priority])).toEqual([
      ["child_b", "incident_open", 2],
      ["child_a", "incident_open", 2],
      ["spouse", "incident_open", 2],
    ]);
    const again = await s.call("POST", "/api/scan", scan());
    expect(again?.body.incident_id).toBe(id);
    expect(s.births).toHaveLength(1);
  });

  test("R1: a drill scan sent again while its drill is live joins it (no second drill, no second round of pages)", async () => {
    const s = setup();
    const first = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    const id = first!.body.incident_id as string;
    const again = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    expect(again?.status).toBe(200);
    expect(again?.body.incident_id).toBe(id);
    expect(s.births).toEqual([`${id}:3 pages`]);
    expect(s.pager.views(id).filter((p) => p.template_id === "incident_open")).toHaveLength(3);
  });

  test("no real family configured → 503 not_available", async () => {
    expect((await setup({ family: false }).call("POST", "/api/scan", scan()))?.status).toBe(503);
  });

  test("CORS: family.cors_origins in prod, * in dev", async () => {
    const prod = setup({ mode: "prod" });
    expect((await prod.call("POST", "/api/scan", scan("0000"), { origin: "https://oojae.github.io" }))?.headers.get("access-control-allow-origin")).toBe("https://oojae.github.io");
    expect((await prod.call("POST", "/api/scan", scan("0000"), { origin: "https://evil.example" }))?.headers.get("access-control-allow-origin")).toBeNull();
    expect((await setup().call("POST", "/api/scan", scan("0000"), { origin: "http://192.168.1.5:8080" }))?.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("links (I-15, I-33)", () => {
  async function opened() {
    const s = setup();
    const r = await s.call("POST", "/api/scan", scan());
    const id = r!.body.incident_id as string;
    return { s, id, page: s.pager.views(id)[0]! };
  }

  test("a forged, expired or wrong-action token is 403; a valid ack link acks its page", async () => {
    const { s, id, page } = await opened();
    const good = s.tokens.issue("ack", { i: id, p: page.page_id, r: "child_b" });
    const forged = createTokens(new Uint8Array(32).fill(4), () => T0).issue("ack", { i: id, p: page.page_id, r: "child_b" });
    const expired = createTokens(new Uint8Array(32).fill(3), () => new Date(T0.getTime() - 3 * 3600_000)).issue("ack", { i: id, p: page.page_id, r: "child_b" });
    const wrong = s.tokens.issue("incident", { i: id });
    expect((await s.call("POST", `/a/${forged}`))?.body).toEqual({ error: "forbidden" });
    expect((await s.call("POST", `/a/${expired}`))?.body).toEqual({ error: "expired" });
    expect((await s.call("POST", `/a/${wrong}`))?.status).toBe(403);
    expect(s.pager.views(id)[0]!.acked_at).toBeNull();
    expect((await s.call("POST", `/a/${good}`))?.status).toBe(200);
    expect(s.pager.views(id)[0]!.acked_at).not.toBeNull();
  });

  test("GET /a/:token and GET /q/:token are not state changes: the door does not handle them, and nothing changes", async () => {
    const { s, id, page } = await opened();
    const decision = { decision_id: `d-${id}-001`, step: "pet_care", on_yes: null } as unknown as DecisionRecord;
    s.ops.putAsk({ decision_id: decision.decision_id, incident_id: id, step: "pet_care", to_role: "child_b", page_id: page.page_id, verdict: null, decision });
    const ack = s.tokens.issue("ack", { i: id, p: page.page_id, r: "child_b" });
    const verdict = s.tokens.issue("verdict", { i: id, d: decision.decision_id, r: "child_b" });
    expect(await s.call("GET", `/a/${ack}`)).toBeNull();
    expect(await s.call("GET", `/q/${verdict}?v=yes`)).toBeNull();
    expect(s.pager.views(id)[0]!.acked_at).toBeNull();
    expect(s.ops.ask(decision.decision_id)?.verdict).toBeNull();
    expect((await s.call("POST", `/q/${verdict}`, { v: "yes" }))?.status).toBe(200);
    expect(s.ops.ask(decision.decision_id)?.verdict).toBe("yes");
    expect((await s.call("POST", `/q/${verdict}`, { v: "no" }))?.body).toEqual({ error: "busy" });
  });
});

describe("audiences (I-27)", () => {
  test("a drill never reaches a public route or stream; its token shows it; a demo is public", async () => {
    const s = setup();
    const r = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    const id = r!.body.incident_id as string;
    const token = r!.body.token as string;
    const demo = openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: new Date(T0.getTime() + 60_000) });
    expect(((await s.call("GET", "/api/incidents"))?.body as unknown as Array<{ incident_id: string }>).map((x) => x.incident_id)).toEqual([demo.incident_id]);
    expect((await s.call("GET", `/api/incidents/${id}`))?.status).toBe(404);
    expect(((await s.call("GET", `/api/incidents?token=${token}`))?.body as unknown as Array<{ incident_id: string }>).map((x) => x.incident_id)).toEqual([demo.incident_id, id]);
    const view = await s.call("GET", `/api/incidents/${id}?token=${token}`);
    expect(validate(API_SCHEMAS.IncidentView, view?.body)).toEqual([]);
    const forDrill = s.events.filter((e) => JSON.stringify(e.payload).includes(`"${id}"`));
    expect(forDrill.length).toBeGreaterThan(0);
    expect(forDrill.every((e) => e.audience === `incident:${id}`)).toBe(true);
    expect(s.api.viewer(new Request(`${BASE}/events?token=${token}`), new URL(`${BASE}/events?token=${token}`))).toEqual({ incident_id: id });
    expect(s.api.viewer(new Request(`${BASE}/events`), new URL(`${BASE}/events`))).toBeNull();
  });
});

describe("the question is never persisted on the door (I-8)", () => {
  test("ask writes the question only to the glass's /dev/shm; ledger.db, its WAL, ops.db and BG_DOOR_HOME never hold it", async () => {
    const s = setup();
    const r = await s.call("POST", "/api/scan", scan());
    const id = r!.body.incident_id as string;
    const glass = `bgx-glass-r-${id}`;
    await s.fake.fleet.create(glass);
    for (const st of ["birthing", "live"] as const) transition(s.ops, id, st, { glass });
    s.courier.attachGlass(id, glass);
    const question = "Is Dad still taking warfarin zq-7781 at night?";
    const asked = await s.call("POST", `/api/incidents/${id}/ask`, { token: r!.body.token, question });
    expect(asked).toMatchObject({ status: 202, body: { q_id: "q01" } });
    const onGlass = [...s.fake.sprites.get(glass)!.files.entries()].filter(([, f]) => new TextDecoder().decode(f.data).includes("zq-7781"));
    expect(onGlass.map(([p]) => p.startsWith(`${PATHS.glass.in}/`))).toEqual([true]);
    const needle = Buffer.from("zq-7781");
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
    const files = [...walk(home), ...[process.env.AGENT_HOME!].flatMap((d) => (existsSync(d) ? walk(d) : []))];
    expect(files.some((f) => f.endsWith("ops.db"))).toBe(true);
    expect(files.filter((f) => readFileSync(f).includes(needle))).toEqual([]);
    expect((await s.call("POST", `/api/incidents/${id}/ask`, { token: s.tokens.issue("incident", { i: "1234" }), question }))?.status).toBe(403);
  });
});

describe("demos and session routes", () => {
  test("POST /api/demo: a wrong demo PIN is 401; one demo at a time (429 queue_full); one per client per 5 min (429 rate_limited)", async () => {
    const s = setup();
    expect((await s.call("POST", "/api/demo", { demo_pin: "0000" }))?.status).toBe(401);
    const ok = await s.call("POST", "/api/demo", { demo_pin: "4242" }, { "x-forwarded-for": "203.0.113.9, 198.51.100.7" });
    expect(ok?.status).toBe(200);
    expect(validate(API_SCHEMAS.DemoResponse, ok?.body)).toEqual([]);
    const id = ok!.body.incident_id as string;
    expect(s.pager.views(id).map((p) => [p.template_id, p.priority, p.drill])).toEqual([
      ["incident_open", 0, true],
      ["incident_open", 0, true],
      ["incident_open", 0, true],
    ]);
    expect(s.births).toEqual([`${id}:3 pages`]);
    const second = await s.call("POST", "/api/demo", { demo_pin: "4242" }, { "x-forwarded-for": "198.51.100.8" });
    expect(second?.status).toBe(429);
    expect(second?.body).toMatchObject({ error: "queue_full", retry_after_s: 600 });
    const again = await s.call("POST", "/api/demo", { demo_pin: "4242" }, { "x-forwarded-for": "10.0.0.1, 198.51.100.7" });
    expect(again?.body).toMatchObject({ error: "rate_limited" });
  });

  test("resolve needs that incident's token (202), on-page acks need the demo token, edits need a demo on the fake Box", async () => {
    const s = setup();
    const demo = await s.call("POST", "/api/demo", { demo_pin: "4242" });
    const id = demo!.body.incident_id as string;
    const token = demo!.body.token as string;
    const other = s.tokens.issue("demo", { i: "800999" });
    expect((await s.call("POST", `/api/incidents/${id}/resolve`, { token: other }))?.status).toBe(403);
    expect((await s.call("POST", `/api/incidents/${id}/resolve`, { token }))?.status).toBe(202);
    expect(s.resolved).toEqual([`${id}:resolved`]);
    const page = s.pager.views(id)[0]!;
    expect((await s.call("POST", `/api/incidents/${id}/ack`, { token, page_id: page.page_id }))?.status).toBe(200);
    expect(s.pager.views(id)[0]!.acked_at).not.toBeNull();
    const real = await s.call("POST", "/api/scan", scan());
    expect((await s.call("POST", `/api/incidents/${real!.body.incident_id}/ack`, { token: real!.body.token, page_id: `p-${real!.body.incident_id}-001` }))?.status).toBe(403);
    expect((await s.call("POST", `/api/incidents/${id}/edit`, { token, edit_id: "ada_first_tonight" }))?.status).toBe(503);
    const glass = `bgx-glass-d-${id}`;
    await s.fake.fleet.create(glass);
    transition(s.ops, id, "birthing", { glass });
    s.courier.attachGlass(id, glass);
    expect((await s.call("POST", `/api/incidents/${id}/edit`, { token, edit_id: "ada_first_tonight" }))?.status).toBe(202);
  });
});

describe("the demo birth budget (SEC-12)", () => {
  /** A demo from `client`, closed at once (as a scripted client resolving each demo would), so the next one may start. */
  const demoFrom = async (s: ReturnType<typeof setup>, client: string) => {
    const r = await s.call("POST", "/api/demo", { demo_pin: "4242" }, { "x-forwarded-for": client });
    if (r?.status === 200) s.ops.updateIncident(r.body.incident_id as string, { state: "resolved", resolved_at: s.ctx.now().toISOString() });
    return r;
  };
  const closeAll = (s: ReturnType<typeof setup>) => {
    for (const r of s.ops.incidents()) s.ops.updateIncident(r.incident_id, { state: "resolved" });
  };

  test("rotating clients get 12 demos per rolling hour door-wide, then 503 not_available with retry_after_s; real and drill scans still open", async () => {
    const s = setup();
    for (let i = 1; i <= 12; i++) {
      expect((await demoFrom(s, `198.51.100.${i}`))?.status).toBe(200);
      s.tick(20_000);
    }
    const refused = await demoFrom(s, "198.51.100.99");
    expect(refused?.status).toBe(503);
    expect(refused?.body).toEqual({ error: "not_available", retry_after_s: 3600 - 12 * 20 });
    expect(validate(API_SCHEMAS.ApiError, refused?.body)).toEqual([]);
    expect(s.births).toHaveLength(12);
    // Real and drill incidents are never limited by the budget.
    const drill = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    expect(drill?.status).toBe(200);
    const real = await s.call("POST", "/api/scan", scan());
    expect(real?.status).toBe(200);
    expect(real?.body.incident_id).not.toBe(drill?.body.incident_id);
    expect(s.births).toHaveLength(14);
    closeAll(s);
    // The first demo leaves the window exactly an hour after it opened.
    s.tick((3600 - 12 * 20 - 1) * 1000);
    expect((await demoFrom(s, "198.51.100.100"))?.body).toEqual({ error: "not_available", retry_after_s: 1 });
    s.tick(1000);
    expect((await demoFrom(s, "198.51.100.101"))?.status).toBe(200);
  });

  test("the budget is kept in ops.db: a restarted door over the same state still refuses", async () => {
    const s = setup();
    for (let i = 1; i <= 12; i++) {
      expect((await demoFrom(s, `198.51.100.${i}`))?.status).toBe(200);
      s.tick(20_000);
    }
    const restarted = setup({ opsPath: s.opsPath });
    restarted.tick(12 * 20_000);
    expect((await demoFrom(restarted, "203.0.113.50"))?.body).toEqual({ error: "not_available", retry_after_s: 3600 - 12 * 20 });
  });

  test("at most BG_DEMO_PER_DAY per UTC day: retry_after_s runs to the next UTC midnight", async () => {
    const s = setup({ budget: { perDay: 3 } });
    for (let i = 1; i <= 3; i++) {
      expect((await demoFrom(s, `198.51.100.${i}`))?.status).toBe(200);
      s.tick(2 * 3600_000);
    }
    const now = s.ctx.now().getTime();
    expect((await demoFrom(s, "198.51.100.9"))?.body).toEqual({ error: "not_available", retry_after_s: Math.ceil((Date.UTC(2026, 10, 30) - now) / 1000) });
    s.tick(Date.UTC(2026, 10, 30) - now);
    expect((await demoFrom(s, "198.51.100.10"))?.status).toBe(200);
    // A budget of 0 stops demos without a retry time.
    const off = setup({ budget: { perHour: 0 } });
    expect((await demoFrom(off, "198.51.100.1"))?.body).toEqual({ error: "not_available" });
  });

  test("with the restricted token, no demo once one more create would leave fewer than the reserve; creates before the mint do not count", async () => {
    const minted = T0.getTime() - 86_400_000;
    const kept = (s: ReturnType<typeof setup>, n: number, atMs: number, tag: string) => {
      for (let i = 0; i < n; i++) s.ops.noteCreation({ sprite: `bgx-glass-r-${tag}${i}`, mode: "real", incident_id: "800001", at_ms: atMs });
    };
    const s = setup({ backends: { transport: "token" }, budget: { mintedAtMs: minted } });
    kept(s, 500, minted - 1, "old"); // the token before this one
    kept(s, 799, minted + 1000, "new"); // 1000 - 799 - 1 = 200: still the reserve
    expect((await demoFrom(s, "198.51.100.1"))?.status).toBe(200);
    kept(s, 1, minted + 2000, "last");
    const refused = await demoFrom(s, "198.51.100.2");
    expect(refused?.status).toBe(503);
    expect(refused?.body).toEqual({ error: "not_available" });
    // The reserve is for real and drill births.
    expect((await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true })))?.status).toBe(200);
    // Over `sprite api` (Setup B) births do not spend the restricted token: only the hour and day budgets apply.
    const cli = setup({ budget: { mintedAtMs: minted } });
    kept(cli, 900, minted + 1000, "cli");
    expect((await demoFrom(cli, "198.51.100.1"))?.status).toBe(200);
  });
});

describe("computers (I-27)", () => {
  test("the door, the desk and demo glasses for everyone; a drill's glass only with its token", async () => {
    const s = setup();
    const drill = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    const id = drill!.body.incident_id as string;
    const glass = `bgx-glass-r-${id}`;
    await s.fake.fleet.create(glass);
    transition(s.ops, id, "birthing", { glass });
    const pub = await s.call("GET", "/api/computers");
    expect(validate(API_SCHEMAS.ComputerRows, pub?.body)).toEqual([]);
    expect((pub?.body as unknown as Array<{ name: string; role: string; state: string }>).map((r) => [r.name, r.role])).toEqual([
      ["laptop", "door"],
      ["hg-dev", "desk"],
    ]);
    const mine = (await s.call("GET", `/api/computers?token=${drill!.body.token}`))?.body as unknown as Array<{ name: string; state: string; can_read: string; box_status: number | null }>;
    expect(mine.at(-1)).toMatchObject({ name: glass, state: "locked", can_read: "nothing", box_status: null });
  });
});

describe("phones", () => {
  test("on-page phones ring; Join as Aunt gets a phone token for a live demo role and acks only its role's pages", async () => {
    const s = setup();
    const demo = await s.call("POST", "/api/demo", { demo_pin: "4242" });
    const id = demo!.body.incident_id as string;
    const rows = (await s.call("GET", "/api/phones"))?.body;
    expect(validate(API_SCHEMAS.PhoneRows, rows)).toEqual([]);
    expect((rows as unknown as Array<{ role: string; state: string }>).map((r) => [r.role, r.state])).toEqual([
      ["child_b", "ringing"],
      ["child_a", "ringing"],
      ["spouse", "ringing"],
      ["aunt", "idle"],
    ]);
    const join = await s.call("POST", "/api/phones/join", { role: "aunt", incident_id: id });
    expect(validate(API_SCHEMAS.JoinPhoneResponse, join?.body)).toEqual([]);
    expect(s.ctx.phones.phonesFor(id, "aunt")).toEqual([join!.body.phone_id as string]);
    const bensPage = s.pager.views(id)[0]!;
    expect((await s.call("POST", `/phone/${join!.body.token}/ack`, { page_id: bensPage.page_id }))?.status).toBe(404);
    expect((await s.call("POST", "/api/phones/join", { role: "uncle", incident_id: id }))?.status).toBe(400);
    const real = await s.call("POST", "/api/scan", scan());
    expect((await s.call("POST", "/api/phones/join", { role: "aunt", incident_id: real!.body.incident_id }))?.status).toBe(409);
  });
});

describe("proof and metrics", () => {
  test("a proof runs one fixed command on the glass and arrives as an SSE proof event; metrics are 404 until a report exists", async () => {
    const s = setup();
    const demo = await s.call("POST", "/api/demo", { demo_pin: "4242" });
    const id = demo!.body.incident_id as string;
    const glass = `bgx-glass-d-${id}`;
    await s.fake.fleet.create(glass);
    transition(s.ops, id, "birthing", { glass });
    s.fake.on((c) => (c.op === "exec" ? { stdout: ";; ->>HEADER<<- opcode: QUERY, status: REFUSED, id: 1\nrc=2\n", stderr: "", exitCode: 0, ms: 3 } : undefined));
    expect((await s.call("POST", `/api/incidents/${id}/proof`, { token: demo!.body.token, check: "dns_example" }))?.status).toBe(202);
    await Bun.sleep(10);
    const proof = s.events.find((e) => e.type === "proof");
    expect(proof?.audience).toBe("public");
    expect(validate(API_SCHEMAS.ProofResult, (proof?.payload as { result: unknown }).result)).toEqual([]);
    expect(s.fake.calls.filter((c) => c.op === "exec").map((c) => c.sprite)).toEqual([glass]);
    expect((await s.call("GET", "/api/metrics"))?.status).toBe(404);
  });
});

describe("logistics, info cards and blind label decks", () => {
  const answer = (query_id: string) => ({
    query_id,
    need: "pharmacy_24h" as const,
    place: "hosp_02",
    source: "memory" as const,
    latency_ms: 490,
    cost_usd: 0,
    answer: { name: "Walgreens (synthetic)", address: null, open_now: true, hours_today: "24 hours", distance_km: 0.6, source_url: "https://example.com/x", run_id: null, dataset_id: null, fetched_at: "2026-11-29T07:00:00Z", valid_to: null },
    actor: null,
    recipe: null,
    kind: "places" as const,
    candidates: [],
  });

  test("a logistics query goes to the desk; its info card opens only with its info token", async () => {
    const s = setup();
    const q = await s.call("POST", "/api/logistics", { token: null, need: "pharmacy_24h", place: "hosp_02", live: true });
    // Incident-less queries are scoped per UTC day ("0" + day of year: 29 Nov is day 333), so the 899 ids never run out.
    expect(q?.body).toEqual({ query_id: "l-0333-001" });
    expect((await s.call("POST", "/api/logistics", { token: null, need: "parking", place: "pharm_01", live: false }))?.status).toBe(400);
    await s.courier.deskIdle();
    const { items } = await createInbox({ fs: s.deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => [i.kind, i.result.ok ? i.result.value.incident_id : "bad"])).toEqual([["logistics_query", null]]);
    // An incident-less query never runs live (SEC-05): the desk answers it from memory.
    expect(items.map((i) => (i.result.ok ? (i.result.value.body as { live_ok: boolean }).live_ok : null))).toEqual([false]);
    s.ops.putAnswer(answer("l-0333-001"));
    const info = s.tokens.issue("info", { i: "0333", q: "l-0333-001" });
    const card = await s.call("GET", `/api/info/${info}`);
    expect(validate(API_SCHEMAS.LogisticsAnswer, card?.body)).toEqual([]);
    expect((await s.call("GET", `/api/info/${s.tokens.issue("incident", { i: "0000" })}`))?.status).toBe(403);
  });

  /** The desk_in logistics queries written so far: [query_id, incident_id, live_ok]. */
  const queriesAtDesk = async (s: ReturnType<typeof setup>) => {
    await s.courier.deskIdle();
    const { items } = await createInbox({ fs: s.deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    return items.flatMap((i) => (i.kind === "logistics_query" && i.result.ok ? [[(i.result.value.body as { query_id: string }).query_id, i.result.value.incident_id, (i.result.value.body as { live_ok: boolean }).live_ok]] : []));
  };
  const anon = (s: ReturnType<typeof setup>, client: string, live = false) => s.call("POST", "/api/logistics", { token: null, need: "parking", place: "hosp_02", live }, { "x-forwarded-for": client });

  test("SEC-04: incident-less queries are 1 per client per 5 s and 30 per minute door-wide (429 rate_limited); a refused one reaches no desk", async () => {
    const s = setup();
    expect((await anon(s, "198.51.100.1"))?.body).toEqual({ query_id: "l-0333-001" });
    expect((await anon(s, "198.51.100.1"))?.body).toEqual({ error: "rate_limited", retry_after_s: 5 });
    s.tick(4_000);
    expect((await anon(s, "198.51.100.1"))?.body).toEqual({ error: "rate_limited", retry_after_s: 1 });
    s.tick(1_000);
    expect((await anon(s, "198.51.100.1"))?.status).toBe(200);
    for (let i = 3; i <= 30; i++) expect((await anon(s, `198.51.100.${i + 10}`))?.status).toBe(200);
    s.tick(10_000);
    const full = await anon(s, "203.0.113.7");
    expect(full?.status).toBe(429);
    // The first of the minute's 30 (at T0) leaves the window at T0 + 60 s.
    expect(full?.body).toEqual({ error: "rate_limited", retry_after_s: 45 });
    expect(validate(API_SCHEMAS.ApiError, full?.body)).toEqual([]);
    expect(await queriesAtDesk(s)).toHaveLength(30);
    s.tick(45_000);
    expect((await anon(s, "203.0.113.7"))?.body).toEqual({ query_id: "l-0333-031" });
    // The family's own queries are not held by the public limits (the beat "logistics answer from memory").
    const drill = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    const id = drill!.body.incident_id as string;
    for (let i = 1; i <= 3; i++) expect((await s.call("POST", "/api/logistics", { token: drill!.body.token, need: "parking", place: "hosp_02", live: false }, { "x-forwarded-for": "203.0.113.7" }))?.body).toEqual({ query_id: `l-${id}-00${i}` });
  });

  test("SEC-04: a demo incident gets at most 20 queries (429 until its max age), so a demo token opens no 899-query scope", async () => {
    const s = setup();
    const demo = await s.call("POST", "/api/demo", { demo_pin: "4242" });
    const id = demo!.body.incident_id as string;
    const ask = () => s.call("POST", "/api/logistics", { token: demo!.body.token, need: "pharmacy_24h", place: "hosp_02", live: false });
    for (let i = 1; i <= 20; i++) expect((await ask())?.body).toEqual({ query_id: `l-${id}-${String(i).padStart(3, "0")}` });
    expect((await ask())?.body).toEqual({ error: "rate_limited", retry_after_s: 600 });
    expect(await queriesAtDesk(s)).toHaveLength(20);
  });

  test("SEC-05: token null never takes the live slot; a demo's live run never delays a family's; a refused query takes no slot", async () => {
    const s = setup();
    // Anonymous live:true is accepted, answered from memory, and leaves the slot free.
    expect((await anon(s, "198.51.100.1", true))?.body).toEqual({ query_id: "l-0333-001" });
    const demo = await s.call("POST", "/api/demo", { demo_pin: "4242" }, { "x-forwarded-for": "198.51.100.2" });
    const demoId = demo!.body.incident_id as string;
    const demoAsk = (live: boolean, token = demo!.body.token) => s.call("POST", "/api/logistics", { token, need: "pharmacy_24h", place: "hosp_02", live });
    for (let i = 1; i <= 20; i++) await demoAsk(false);
    // Over the demo's cap: refused, so it does not take the live slot either.
    expect((await demoAsk(true))?.body).toMatchObject({ error: "rate_limited" });
    s.ops.updateIncident(demoId, { state: "resolved" });
    s.tick(5 * 60_000);
    const demo2 = await s.call("POST", "/api/demo", { demo_pin: "4242" }, { "x-forwarded-for": "198.51.100.3" });
    const demo2Id = demo2!.body.incident_id as string;
    expect((await demoAsk(true, demo2!.body.token))?.body).toEqual({ query_id: `l-${demo2Id}-001` });
    expect((await demoAsk(false, demo2!.body.token))?.status).toBe(200);
    expect((await demoAsk(true, demo2!.body.token))?.body).toEqual({ error: "rate_limited", retry_after_s: 600 });
    // A drill's live query is not refused because a demo ran live; a second one within 10 min is.
    s.ops.updateIncident(demo2Id, { state: "resolved" });
    const drill = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    const drillId = drill!.body.incident_id as string;
    const familyAsk = () => s.call("POST", "/api/logistics", { token: drill!.body.token, need: "parking", place: "hosp_02", live: true });
    expect((await familyAsk())?.body).toEqual({ query_id: `l-${drillId}-001` });
    expect((await familyAsk())?.body).toEqual({ error: "rate_limited", retry_after_s: 600 });
    expect((await queriesAtDesk(s)).filter(([, , live]) => live)).toEqual([
      [`l-${demo2Id}-001`, demo2Id, true],
      [`l-${drillId}-001`, drillId, true],
    ]);
    expect((await queriesAtDesk(s))[0]).toEqual(["l-0333-001", null, false]);
  });

  test("SEC-20: a body not sent as application/json is 415 and changes nothing (no cross-site simple POSTs)", async () => {
    const s = setup();
    const url = new URL("/api/logistics", BASE);
    const send = async (path: string, body: unknown, type: string | null) => {
      const u = new URL(path, BASE);
      const res = await s.api.handle(new Request(u, { method: "POST", headers: type === null ? {} : { "content-type": type }, body: JSON.stringify(body) }), u);
      return { status: res!.status, body: (await res!.json()) as Record<string, unknown> };
    };
    const query = { token: null, need: "parking", place: "hosp_02", live: false };
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", null]) {
      const r = await send(url.pathname, query, type);
      expect(r.status).toBe(415);
      expect(validate(API_SCHEMAS.ApiError, r.body)).toEqual([]);
    }
    expect((await send("/api/demo", { demo_pin: "4242" }, "text/plain")).status).toBe(415);
    expect((await send("/api/phones/join", { role: "aunt", incident_id: null }, "text/plain")).status).toBe(415);
    expect(s.ops.incidents()).toEqual([]);
    expect(await queriesAtDesk(s)).toEqual([]);
    expect((await send(url.pathname, query, "application/json; charset=utf-8")).body).toEqual({ query_id: "l-0333-001" });
  });

  test("a deck is served without p to its labeler; labels go to desk_in.labels", async () => {
    const s = setup();
    const state: JevState = { situation: "er_visit", local_time: "02:07", weekday: "Sun", on_call: ["child_b"], notify: ["aunt"], place: "hosp_02", needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: false, parking: false, hotel_for: null } };
    s.ops.putDeck({ deck_id: "deck-01", purpose: "graduation", items: [{ item_id: "i-01-001", step: "notify_relative", p: 0.91, source: "tabletop", state }] });
    const token = s.tokens.issue("label", { k: "deck-01", r: "child_a" });
    const view = await s.call("GET", `/api/decks/deck-01?token=${token}`);
    expect(validate(API_SCHEMAS.DeckView, view?.body)).toEqual([]);
    expect(JSON.stringify(view?.body)).not.toContain('"p"');
    expect((await s.call("GET", `/api/decks/deck-02?token=${token}`))?.status).toBe(404);
    expect((await s.call("POST", "/api/labels", { token, deck_id: "deck-01", labels: [{ item_id: "i-01-001", label: "yes" }] }))?.status).toBe(200);
    await s.courier.deskIdle();
    const { items } = await createInbox({ fs: s.deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => [i.kind, i.result.ok ? i.result.value.body : null])).toEqual([["labels", { deck_id: "deck-01", by: "child_a", labels: [{ item_id: "i-01-001", label: "yes" }] }]]);
  });
});

describe("route coverage", () => {
  /** Built in a later milestone (M4: the demo replay export). Every other W1 route must have a handler. */
  const LATER = new Set(["GET /api/incidents/:id/replay"]);
  test("every W1 route in API_ROUTES has a handler, and GETs of /a and /q are left to W4's confirm pages", () => {
    const s = setup();
    const sample = (path: string) => path.replace(":token", "abc.def").replace(":id", "800123").replace("/api/decks/800123", "/api/decks/deck-01");
    const missing = API_ROUTES.filter((r) => r.owner === "W1" && !LATER.has(`${r.method} ${r.path}`)).filter((r) => !s.api.routes.some((h) => h.method === r.method && h.re.test(sample(r.path))));
    expect(missing.map((r) => `${r.method} ${r.path}`)).toEqual([]);
    expect(s.api.routes.some((h) => h.method === "GET" && (h.re.test("/a/abc.def") || h.re.test("/q/abc.def")))).toBe(false);
  });
});

describe("the bill", () => {
  test("public call rows only; Sprites cost from usage.json, else the cpu.stat estimates, else unavailable; glass bytes from statuses", async () => {
    const s = setup();
    const first = (await s.call("GET", "/api/bill"))?.body;
    expect(validate(API_SCHEMAS.Bill, first)).toEqual([]);
    expect(first).toMatchObject({ sprites: { source: "unavailable", compute_usd: null }, glass_to_providers_bytes: 0 });
    const demo = openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    const drill = openIncident(s.ops, { mode: "drill", familyId: "fam-test01", situation: "er_visit", kind: "dev", now: new Date(T0.getTime() + 60_000) });
    s.ops.putCost(demo.incident_id, 0.0015);
    s.ops.noteProviderBytes(demo.incident_id, 0);
    s.ops.noteProviderBytes(demo.incident_id, 0);
    // A drill's cost and bytes never reach the public bill (I-27, V1-09): they would say when the family's glass ran.
    s.ops.putCost(drill.incident_id, 0.0123);
    s.ops.noteProviderBytes(drill.incident_id, 777);
    expect((await s.call("GET", "/api/bill"))?.body).toMatchObject({ sprites: { source: "estimate", compute_usd: 0.0015 }, glass_to_providers_bytes: 0 });
    expect(s.ops.totalCost()).toBeCloseTo(0.0138, 10);
    mkdirSync(join(home, "state"), { recursive: true });
    writeFileSync(join(home, "state", "usage.json"), JSON.stringify({ v: 1, as_of: "2026-11-29T08:00:00Z", start: "2026-11-29T00:00:00Z", cpu_time_sec: 3600, storage_byte_sec: 0, note: null }));
    const bill = (await s.call("GET", "/api/bill"))?.body;
    expect(validate(API_SCHEMAS.Bill, bill)).toEqual([]);
    expect(bill).toMatchObject({ sprites: { source: "usage_api", compute_usd: 0.0385, as_of: "2026-11-29T08:00:00Z" } });
  });
});

describe("pass 2: bounded public lists, safe logs, the replay export", () => {
  test("a route's log label never carries its signed token (I-26)", () => {
    expect(routeLabel(/^\/q\/([^/]+)$/)).toBe("/q/:x");
    expect(routeLabel(/^\/phone\/([^/]+)\/ack$/)).toBe("/phone/:x/ack");
    expect(routeLabel(/^\/api\/incidents\/([0-9]{4,6})\/resolve$/)).toBe("/api/incidents/:x/resolve");
  });

  test("/api/computers lists the live demo first even after many closed ones; /api/incidents stops at 200, newest first", async () => {
    const s = setup();
    for (let i = 0; i < 14; i++) {
      const d = openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: new Date(T0.getTime() + i * 60_000) });
      for (const st of ["paging", "resolving", "resolved"] as const) transition(s.ops, d.incident_id, st, { glass: `bgx-glass-d-${d.incident_id}`, resolved_at: new Date(T0.getTime() + i * 60_000 + 30_000).toISOString() });
    }
    const live = openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: new Date(T0.getTime() + 20 * 60_000) });
    const glass = `bgx-glass-d-${live.incident_id}`;
    await s.fake.fleet.create(glass);
    for (const st of ["paging", "birthing", "live"] as const) transition(s.ops, live.incident_id, st, { glass });
    const rows = (await s.call("GET", "/api/computers"))!.body as unknown as Array<{ name: string; state: string }>;
    expect(validate(API_SCHEMAS.ComputerRows, rows)).toEqual([]);
    expect(rows).toHaveLength(16);
    expect(rows[2]).toMatchObject({ name: glass, state: "ready" });
    for (let i = 0; i < MAX_SUMMARIES; i++) openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: new Date(T0.getTime() + (30 + i) * 60_000) });
    const list = (await s.call("GET", "/api/incidents"))!.body as unknown as Array<{ incident_id: string; state: string }>;
    expect(validate(API_SCHEMAS.IncidentSummaries, list)).toEqual([]);
    expect(list).toHaveLength(MAX_SUMMARIES);
    expect(list[0]!.state).not.toBe("resolved");
  });

  test("the replay export is for demos only", async () => {
    const s = setup();
    const r = await s.call("POST", "/api/scan", scan(TEST_PIN, { drill: true }));
    expect((await s.call("GET", `/api/incidents/${r!.body.incident_id}/replay`))?.status).toBe(404);
    const demo = openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    const replay = await s.call("GET", `/api/incidents/${demo.incident_id}/replay`);
    expect(replay?.status).toBe(200);
    expect(validateReplay(replay!.body, (id) => s.ops.incident(id)?.mode === "demo")).toEqual([]);
  });
});
