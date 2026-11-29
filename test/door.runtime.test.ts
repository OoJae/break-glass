/**
 * The incident flow (src/door/runtime.ts createRuntime, src/door/resolve.ts) over a fake Fleet and W6's webphones pager:
 * a real scan preempts this door's demo glass (I-20), the glass's er_sheet status makes the incident live and pages
 * er_sheet_ready, a desk ASK becomes a page with yes/no links, and resolve writes in/resolve, waits for the
 * postmortem, reads cpu_stat, deletes the glass and confirms the 404.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetFs } from "../src/core/fleet.ts";
import { createDoorApi, createPageSender, type DoorContext } from "../src/door/api.ts";
import { createPhoneRegistry } from "../src/door/computers.ts";
import { createPinGate } from "../src/door/auth.ts";
import { familyFor, type DoorConfig } from "../src/door/config.ts";
import { createCourier } from "../src/door/courier.ts";
import { openIncident, transition } from "../src/door/incidents.ts";
import { attachRuntime, createRuntime, type Runtime } from "../src/door/runtime.ts";
import { openOps } from "../src/door/opslog.ts";
import { createPager } from "../src/door/pager/index.ts";
import { usageUsec } from "../src/door/resolve.ts";
import { createTokens } from "../src/door/tokens.ts";
import { createInbox, createOutbox, memFs } from "../src/shared/airlock-io.ts";
import { validate } from "../src/core/schema.ts";
import { ledger } from "../src/core/ledger.ts";
import { API_SCHEMAS, DEV_PRESET, GLASS_EGRESS, PATHS, newEpoch, validateLedgerData, validateUiEvent, type BodiesByDirection, type DecisionRecord, type UiAudience } from "../src/shared/contracts.ts";
import { TEST_CAPABILITY, TEST_PIN, demoFamily, testFamily } from "./fixtures/door/families.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-runtime-ledger-"));
const T0 = new Date("2026-11-29T08:07:16Z");

const status = (phase: BodiesByDirection["glass_out"]["status"]["phase"]): BodiesByDirection["glass_out"]["status"] => ({
  phase,
  egress_ok: true,
  binder: { files: 9, bytes: 18_234, skipped: 0 },
  box: { reads: 12, writes: 3, bytes_out: 4096, er_sheet_file_id: null },
  provider_bytes_out: 0,
  model: "off",
  model_id: null,
  timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
  error: null,
});

function setup(o: { shelf?: DoorConfig["backends"]["shelf"]; shelfDir?: string; holdAwake?: () => () => Promise<void> } = {}) {
  const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-runtime-")), "ops.db"));
  const families = { real: testFamily(), demo: demoFamily() };
  const cfg: DoorConfig = {
    mode: "dev",
    idKind: "dev",
    backends: { ...DEV_PRESET, shelf: o.shelf ?? "off" },
    doorHome: "/nonexistent",
    doorUrl: "http://door.test",
    doorId: "laptop:test",
    port: 0,
    maxGlasses: 1,
    demoMaxAgeS: 600,
    boxConnections: { binder: null, demo: null },
    familyPath: null,
    demoFamilyPath: "demo/family.demo.json",
  };
  let nowMs = T0.getTime();
  const now = () => new Date(nowMs);
  const events: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience }> = [];
  const emit = (type: string, payload: Record<string, unknown>, audience: UiAudience = "public") => void events.push({ type, payload, audience });
  const fake = fakeFleet({ now, exec: () => ({ stdout: "usage_usec 140927\nuser_usec 33394\n", stderr: "", exitCode: 0, ms: 1 }) });
  const deskFs = memFs(now);
  const tokens = createTokens(new Uint8Array(32).fill(5), now);
  const ctx = { cfg, ops, families, tokens, fleet: fake.fleet, emit, now, phones: createPhoneRegistry() } as DoorContext;
  const ref: { r?: Runtime } = {};
  const pager = createPager("webphones", { emit, family: (m) => familyFor(families, m)!, modeOf: (id) => ops.incident(id)?.mode ?? null, now, escalationPage: (id, to, slots) => createPageSender(ctx).build(ops.incident(id)!, to, "escalation", slots), onEvent: (e) => ref.r?.onPagerEvent(e) });
  const courier = createCourier({ ops, families, link: "off", glassFs: (s) => fleetFs(fake.fleet, s), deskFs, emit, now, handlers: { onGlass: (i, e) => ref.r!.handlers.onGlass(i, e), onDesk: (e, i, d) => ref.r!.handlers.onDesk(e, i, d) } });
  Object.assign(ctx, { pins: createPinGate({ store: ops, onLockout: () => undefined }), pager, courier });
  const probes: string[] = [];
  const probe = async (_f: unknown, c: { incident_id: string | null; caller: "door" | "desk" | "glass"; sprite: string | null; phase: "before" | "during" | "after" }) => {
    probes.push(`${c.phase}:${c.caller}`);
    return { incident_id: c.incident_id, caller: c.caller, sprite: c.sprite, phase: c.phase, status: c.caller === "door" ? 0 : 404, body: c.caller === "door" ? "laptop: not a Sprite" : "no box connection configured for this organization", at: now().toISOString() };
  };
  const reaperPokes: number[] = [];
  const runtime = createRuntime(ctx, { cfg, families, bundle: () => new TextEncoder().encode("// glass"), fakeSeed: () => new TextEncoder().encode("{}"), probe, pokeReaper: () => void reaperPokes.push(nowMs), holdAwake: o.holdAwake, shelfDir: o.shelfDir ?? null });
  ref.r = runtime;
  attachRuntime(ctx, runtime);
  const api = createDoorApi(ctx);
  const get = async (path: string) => {
    const url = new URL(path, "http://door.test");
    return (await (await api.handle(new Request(url), url))!.json()) as Record<string, unknown>;
  };
  const post = async (path: string, body: unknown) => {
    const url = new URL(path, "http://door.test");
    const res = await api.handle(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), url);
    return (await res!.json()) as Record<string, unknown>;
  };
  const glassOut = (glass: string) => createOutbox({ fs: fleetFs(fake.fleet, glass), dir: PATHS.glass.out, direction: "glass_out", epoch: newEpoch(nowMs, () => 0.4), now });
  const deskIn = async () => (await createInbox({ fs: deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll()).items.map((i) => i.kind);
  return { ops, fake, deskFs, courier, runtime, pager, events, probes, reaperPokes, tokens, get, post, glassOut, deskIn, tick: (ms: number) => (nowMs += ms) };
}

describe("the incident flow", () => {
  test("a real scan preempts this door's demo glass, births its own, and goes live on the ER sheet", async () => {
    const s = setup();
    const demo = openIncident(s.ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    const demoGlass = `bgx-glass-d-${demo.incident_id}`;
    await s.fake.fleet.create(demoGlass);
    for (const st of ["paging", "birthing", "live"] as const) transition(s.ops, demo.incident_id, st, { glass: demoGlass });
    s.tick(60_000);
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN });
    const id = r.incident_id as string;
    await s.runtime.pending();
    expect(s.ops.incident(demo.incident_id)).toMatchObject({ state: "resolved" });
    expect(s.fake.sprites.has(demoGlass)).toBe(false);
    const glass = `bgx-glass-r-${id}`;
    expect(s.ops.incident(id)).toMatchObject({ state: "birthing", glass });
    expect(s.fake.sprites.has(glass)).toBe(true);
    s.tick(6_100);
    await (await s.glassOut(glass)).write("status", id, status("er_sheet"));
    await s.courier.pollGlass(s.ops.incident(id)!);
    expect(s.ops.incident(id)).toMatchObject({ state: "live", t_er_sheet_ms: 6_100 });
    expect(s.pager.views(id).map((p) => p.template_id)).toEqual(["incident_open", "incident_open", "incident_open", "er_sheet_ready"]);
    expect(s.events.filter((e) => e.type === "banner").map((e) => e.audience)).toEqual(["public"]);
  });

  test("a desk ASK becomes a page with yes/no links and an open ASK; resolve deletes the glass after the postmortem", async () => {
    const s = setup();
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.incident_id as string;
    await s.runtime.pending();
    const glass = `bgx-glass-r-${id}`;
    const out = await s.glassOut(glass);
    await out.write("status", id, status("er_sheet"));
    await s.courier.pollGlass(s.ops.incident(id)!);
    const ask: DecisionRecord = {
      decision_id: `d-${id}-001`,
      step: "pet_care",
      tier: "T2",
      p: 0.5,
      decision: "ask",
      reason: "unsure_band",
      template_id: "ask_yes_no",
      slots: { step: "pet_care" },
      to: ["child_b"],
      on_yes: { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_b"] },
      stats: null,
      judgment: null,
      query_id: null,
      lesson_ids: [],
    };
    const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.6) });
    await desk.write("decisions", id, { decisions: [ask] });
    await s.courier.pollDesk();
    expect(s.ops.openAsks(id).map((a) => a.decision_id)).toEqual([`d-${id}-001`]);
    expect(s.pager.views(id).at(-1)).toMatchObject({ role: "child_b", template_id: "ask_yes_no", priority: 0, drill: true });
    expect(s.pager.views(id).at(-1)!.text).not.toContain("://");
    const view = await s.get(`/api/incidents/${id}?token=${r.token as string}`);
    expect(validate(API_SCHEMAS.IncidentView, view)).toEqual([]);
    expect((view.timeline as Array<{ event: { type: string } }>).map((t) => t.event.type)).toEqual([
      "incident_opened",
      "page_sent",
      "page_sent",
      "page_sent",
      "glass_born",
      "egress_locked",
      "er_sheet_written",
      "ask_sent",
    ]);
    expect((view.decisions as Array<{ decision_id: string }>).map((d) => d.decision_id)).toEqual([`d-${id}-001`]);
    expect((view.airlock as Array<{ kind: string }>).map((c) => c.kind)).toContain("decisions");
    expect(view.glass_status).toMatchObject({ phase: "er_sheet" });
    const resolving = s.runtime.resolve(s.ops.incident(id)!, "resolved", "child_b");
    await Bun.sleep(5);
    const glassIn = await createInbox({ fs: fleetFs(s.fake.fleet, glass), dir: PATHS.glass.in, direction: "glass_in" }).poll();
    expect(glassIn.items.at(-1)?.kind).toBe("resolve");
    s.tick(2_000);
    await out.write("postmortem_ready", id, { ok: true, files: ["postmortem", "review"], box_writes_total: 9, box_writes_outside_window: 0, error: null });
    await s.courier.pollGlass(s.ops.incident(id)!);
    const done = await resolving;
    expect(done).toMatchObject({ incident_id: id, confirmed404: true, postmortem: true, cpu_usec: 140_927 });
    expect(done.cost_usd).toBeCloseTo((140_927 / 3_600_000_000) * 0.0385, 12);
    expect(s.fake.sprites.has(glass)).toBe(false);
    expect(s.ops.incident(id)).toMatchObject({ state: "resolved" });
    const byId = (views: Array<{ page_id: string; template_id: string; role: string }>) => [...views].sort((a, b) => a.page_id.localeCompare(b.page_id));
    expect(byId(s.pager.views(id)).filter((p) => p.template_id === "resolved").map((p) => p.role)).toEqual(["child_b", "child_a", "spouse"]);
  });

  test("usageUsec reads cpu.stat", () => {
    expect(usageUsec("usage_usec 54945457735\nuser_usec 1\n")).toBe(54_945_457_735);
    expect(usageUsec("nothing")).toBeNull();
  });
});

const ofType = (events: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience }>, type: string) => events.filter((e) => e.type === type);
/** Every UI event a flow emitted passes W4's validateUiEvent (its emit drops one that does not). */
function expectValidEvents(events: Array<{ type: string; payload: Record<string, unknown> }>): void {
  const bad = events.map((e) => ({ type: e.type, issues: validateUiEvent({ ...e.payload, type: e.type, t: 1 }).issues })).filter((e) => e.issues.length);
  expect(bad).toEqual([]);
}
/** The glass row's state changes (a probe re-sends the same state with its can_read). */
const moves = (events: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience }>) =>
  ofType(events, "computer").map((e) => (e.payload.row as { state: string }).state).filter((st, i, all) => st !== all[i - 1]);

describe("pass 2: what the UI, the ledger and the desk see", () => {
  test("a drill: every §3.4 event reaches the timeline on incident:<id> only; the glass row goes born → locked → ready → dying → gone; ledger and desk rows", async () => {
    const s = setup();
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.incident_id as string;
    const token = r.token as string;
    await s.runtime.pending();
    const glass = `bgx-glass-r-${id}`;
    const out = await s.glassOut(glass);
    s.tick(6_000);
    await out.write("status", id, status("er_sheet"));
    await s.courier.pollGlass(s.ops.incident(id)!);
    const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.6) });
    const ask: DecisionRecord = {
      decision_id: `d-${id}-001`, step: "pet_care", tier: "T2", p: 0.5, decision: "ask", reason: "unsure_band", template_id: "ask_yes_no", slots: { step: "pet_care" }, to: ["child_b"],
      on_yes: { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_b"] }, stats: null, judgment: null, query_id: null, lesson_ids: [],
    };
    await desk.write("decisions", id, { decisions: [ask] });
    await s.courier.pollDesk();
    const askPage = s.pager.views(id).find((v) => v.template_id === "ask_yes_no")!;
    expect(askPage.decision_id).toBe(`d-${id}-001`);
    s.tick(30_000);
    const verdict = s.tokens.issue("verdict", { i: id, d: `d-${id}-001`, r: "child_b" });
    expect(await s.post(`/q/${verdict}`, { v: "yes" })).toEqual({ ok: true });
    expect((await s.post(`/api/incidents/${id}/ask`, { token, question: "Is the dog fed?" })).q_id).toBe("q01");
    s.tick(2_100);
    await out.write("answer_ready", id, { q_id: "q01", ok: true, ms: 4200, version: 1, box_file_id: null, model_id: "qwen3:4b-instruct", cited_files: 1, error: null });
    await s.courier.pollGlass(s.ops.incident(id)!);
    const resolving = s.runtime.resolve(s.ops.incident(id)!, "resolved", "child_b");
    await Bun.sleep(5);
    s.tick(2_100);
    await out.write("postmortem_ready", id, { ok: true, files: ["postmortem", "review"], box_writes_total: 9, box_writes_outside_window: 0, error: null });
    await s.courier.pollGlass(s.ops.incident(id)!);
    expect(await resolving).toMatchObject({ confirmed404: true, postmortem: true });

    const types = ofType(s.events, "timeline").map((e) => (e.payload.event as { type: string }).type);
    expect(types).toEqual([
      "incident_opened", "page_sent", "page_sent", "page_sent", "glass_born", "egress_locked", "er_sheet_written", "ask_sent", "ask_answered",
      "question_asked", "question_answered", "resolve_requested", "postmortem_written",
    ]);
    const answered = ofType(s.events, "timeline").find((e) => (e.payload.event as { type: string }).type === "ask_answered")!.payload.event;
    expect(answered).toMatchObject({ role: "child_b", step: "pet_care", verdict: "yes" });
    expect(moves(s.events)).toEqual(["born", "locked", "ready", "dying", "gone"]);
    // (Not toMatchObject with expect.any: Bun writes the matcher into the received object, which hides the real value.)
    const goneRow = ofType(s.events, "computer").at(-1)!.payload.row as { name: string; cost_usd: unknown };
    expect(goneRow.name).toBe(glass);
    expect(typeof goneRow.cost_usd).toBe("number");
    expect(ofType(s.events, "postmortem")).toHaveLength(1);
    // I-27: nothing about the drill reaches the public audience.
    expect(s.events.filter((e) => e.audience === "public" && JSON.stringify(e.payload).includes(id))).toEqual([]);
    expect([...new Set(s.events.filter((e) => ["timeline", "computer", "postmortem", "ack", "phone", "access"].includes(e.type)).map((e) => e.audience as string))]).toEqual([`incident:${id}`]);
    const births = ledger().recent(500, "birth").map((row) => (row.data as { family?: { sprite: string; step: string } }).family).filter((d) => d?.sprite === glass).map((d) => d!.step);
    expect(births).toEqual(expect.arrayContaining(["create", "egress_set", "egress_readback", "push", "service", "first_status", "er_sheet", "delete", "confirm_404"]));
    const resolvedRow = ledger().recent(500, "incident").map((row) => (row.data as { family?: { incident_id: string; event: string } }).family).find((d) => d?.incident_id === id && d.event === "resolved");
    expect(resolvedRow).toMatchObject({ box_writes_outside_window: 0, provider_bytes_out: 0 });
    for (const row of ledger().recent(500, "incident")) expect(validateLedgerData("incident", row.data)).toEqual([]);
    expect(await s.deskIn()).toEqual(["session", "verdict", "ops_lessons"]);
    const view = await s.get(`/api/incidents/${id}?token=${token}`);
    expect(validate(API_SCHEMAS.IncidentView, view)).toEqual([]);
    expect(view).toMatchObject({ tz: "America/Chicago", postmortem: { box_writes_outside_window: 0 }, lessons: null });
    expect(s.probes).toEqual(["before:desk", "before:door", "during:glass", "after:desk", "after:door"]);
    expectValidEvents(s.events);
  });

  test("pager events: page and ack ledger rows, one ack event and page_acked for an ack that covers the role's earlier page; nothing rings after resolve", async () => {
    const s = setup();
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.incident_id as string;
    await s.runtime.pending();
    const out = await s.glassOut(`bgx-glass-r-${id}`);
    await out.write("status", id, status("er_sheet"));
    await s.courier.pollGlass(s.ops.incident(id)!);
    // Ben (#1) has incident_open p-001; a plan edit makes nobody new, so give him a second ack page by an escalation-free path: on_call_changed.
    s.tick(2_100);
    await out.write("roster", id, { on_call: ["child_a", "child_b", "spouse"], plan_version: 7, changed_by: "human", source: "plan_edit", edited_by: "child_a" });
    await s.courier.pollGlass(s.ops.incident(id)!);
    const ada = s.pager.views(id).filter((v) => v.role === "child_a").map((v) => [v.page_id, v.template_id]);
    expect(ada).toEqual([[`p-${id}-002`, "incident_open"], [`p-${id}-005`, "on_call_changed"]]);
    const phoneRows = ofType(s.events, "phone").map((e) => e.payload.row as { role: string; rank: number | null });
    expect(phoneRows.filter((p) => p.role === "child_a").at(-1)?.rank).toBe(1);
    s.tick(20_000);
    const ack = s.tokens.issue("ack", { i: id, p: `p-${id}-005`, r: "child_a" });
    expect(await s.post(`/a/${ack}`, {})).toEqual({ ok: true });
    expect(s.pager.views(id).filter((v) => v.role === "child_a").every((v) => v.acked_at !== null)).toBe(true);
    expect(ofType(s.events, "ack").map((e) => e.payload)).toEqual([{ incident_id: id, page_id: `p-${id}-005`, role: "child_a", latency_s: 20 }]);
    expect(ofType(s.events, "timeline").filter((e) => (e.payload.event as { type: string }).type === "page_acked")).toHaveLength(1);
    const acks = ledger().recent(500, "ack").map((row) => (row.data as { family?: { page_id: string } }).family?.page_id);
    expect(acks).toContain(`p-${id}-005`);
    const pageRows = ledger().recent(500, "page").map((row) => (row.data as { family?: { incident_id: string } }).family).filter((d) => d?.incident_id === id);
    expect(pageRows.length).toBeGreaterThanOrEqual(5);
    for (const row of ledger().recent(500, "page")) expect(validateLedgerData("page", row.data)).toEqual([]);
    // While the drill is live, the pager re-rings its unacked pages (priority 0: the door re-sends every 60 s).
    const beforeRering = ofType(s.events, "page").length;
    s.tick(61_000);
    await s.pager.tick();
    expect(ofType(s.events, "page").length).toBeGreaterThan(beforeRering);
    await s.runtime.resolve(s.ops.incident(id)!, "max_age", null);
    const pagesAfter = ofType(s.events, "page").length;
    for (let i = 0; i < 6; i++) {
      s.tick(60_000);
      await s.pager.tick();
    }
    expect(ofType(s.events, "page").length).toBe(pagesAfter);
    expectValidEvents(s.events);
  });

  test("a failed glass is deleted and its drill stops paging; a create pokes the reaper; the keep-awake is held only while a glass exists", async () => {
    const held: string[] = [];
    const s = setup({ holdAwake: () => (held.push("hold"), async () => void held.push("release")) });
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.incident_id as string;
    await s.runtime.pending();
    expect(s.reaperPokes.length).toBeGreaterThanOrEqual(1);
    expect(held).toEqual(["hold"]);
    const glass = `bgx-glass-r-${id}`;
    await (await s.glassOut(glass)).write("status", id, { ...status("failed"), error: "box_unreachable" });
    await s.courier.pollGlass(s.ops.incident(id)!);
    await s.runtime.pending();
    expect(s.ops.incident(id)).toMatchObject({ state: "failed" });
    expect(s.fake.sprites.has(glass)).toBe(false);
    expect(held).toEqual(["hold", "release"]);
    const pagesAfter = ofType(s.events, "page").length;
    for (let i = 0; i < 3; i++) {
      s.tick(60_000);
      await s.pager.tick();
    }
    expect(ofType(s.events, "page").length).toBe(pagesAfter);
    expectValidEvents(s.events);
  });

  test("a real incident whose glass fails keeps its pages ringing (the emergency is not over); its glass is deleted", async () => {
    const s = setup();
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN });
    const id = r.incident_id as string;
    await s.runtime.pending();
    await (await s.glassOut(`bgx-glass-r-${id}`)).write("status", id, { ...status("failed"), error: "box_unreachable" });
    await s.courier.pollGlass(s.ops.incident(id)!);
    await s.runtime.pending();
    expect(s.ops.incident(id)).toMatchObject({ state: "failed" });
    expect(s.fake.sprites.has(`bgx-glass-r-${id}`)).toBe(false);
    // Priority 2 pages ring through Pushover's own retry; the pager still escalates to the next person after 3 min.
    s.tick(181_000);
    await s.pager.tick();
    expect(s.pager.views(id).some((v) => v.template_id === "escalation")).toBe(true);
  });

  test("registry-phase (demo): egress is locked and read back once the model is loading", async () => {
    const s = setup({ shelf: "registry-phase" });
    const r = await s.post("/api/demo", { demo_pin: "4242" });
    const id = r.incident_id as string;
    await s.runtime.pending();
    const glass = `bgx-glass-d-${id}`;
    expect(s.fake.sprites.get(glass)!.policies.network).toBeUndefined();
    await (await s.glassOut(glass)).write("status", id, { ...status("er_sheet"), model: "loading" });
    await s.courier.pollGlass(s.ops.incident(id)!);
    await Bun.sleep(5);
    expect(s.fake.sprites.get(glass)!.policies.network).toEqual({ rules: GLASS_EGRESS });
    expect(moves(s.events)).toEqual(["born", "locked", "ready"]);
    expect(ofType(s.events, "timeline").map((e) => (e.payload.event as { type: string }).type)).toContain("egress_locked");
    expectValidEvents(s.events);
  });

  test("the desk's lessons_stored after the resolve is shown on the incident; a demo-namespace one with no incident is public", async () => {
    const s = setup();
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.incident_id as string;
    await s.runtime.pending();
    await s.runtime.resolve(s.ops.incident(id)!, "max_age", null);
    const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.7) });
    const stored = { kept: 2, superseded: 1, rejected: 0, namespace: "fam-test01", audit: null };
    await desk.write("lessons_stored", id, stored);
    await desk.write("lessons_stored", null, { ...stored, namespace: "demo" });
    await s.courier.pollDesk();
    expect(s.ops.lessons(id)).toEqual(stored);
    expect(ofType(s.events, "lessons").map((e) => [e.payload.incident_id, e.audience])).toEqual([[id, `incident:${id}`], [null, "public"]]);
    expect(ofType(s.events, "timeline").at(-1)!.payload.event).toMatchObject({ type: "lessons_kept", count: 2 });
    expectValidEvents(s.events);
  });
});

describe("pass 2: one resolve per incident", () => {
  test("a person's resolve and the max age at once delete the glass once and page `resolved` once", async () => {
    const s = setup();
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.incident_id as string;
    await s.runtime.pending();
    const [a, b] = await Promise.all([s.runtime.resolve(s.ops.incident(id)!, "max_age", null), s.runtime.resolve(s.ops.incident(id)!, "max_age", null)]);
    expect(a).toBe(b);
    expect(s.fake.calls.filter((c) => c.op === "destroy" && c.sprite === `bgx-glass-r-${id}`)).toHaveLength(1);
    expect(s.pager.views(id).filter((v) => v.template_id === "resolved")).toHaveLength(3);
  });
});

describe("pass 2: shelf, desk state, access rows", () => {
  test("push: with a shelf manifest on the door, the glass gets the chunks then shelf_ready, with shelf events and a ledger row; without one, incident.json says off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-runtime-shelf-"));
    const blob = new Uint8Array(100).fill(7);
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(join(dir, "models", "blob"), blob);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ v: 1, model_id: "qwen3:4b-instruct", embed_model: null, ollama_version: "0.13.0", files: [{ path: "models/blob", sha256: createHash("sha256").update(blob).digest("hex"), bytes: 100, chunks: 1, mode: "0644" }], total_bytes: 100, created_at: "2026-11-29T09:00:00Z" }));
    const s = setup({ shelf: "push", shelfDir: dir });
    const r = await s.post("/api/demo", { demo_pin: "4242" });
    const id = r.incident_id as string;
    await s.runtime.pending();
    const glass = `bgx-glass-d-${id}`;
    expect(JSON.parse(s.fake.file(glass, PATHS.glass.incident)!).shelf).toMatchObject({ backend: "push" });
    expect(s.fake.file(glass, `${PATHS.glass.shelf}/models/blob.part0000`)).toBe(new TextDecoder().decode(blob));
    const glassIn = await createInbox({ fs: fleetFs(s.fake.fleet, glass), dir: PATHS.glass.in, direction: "glass_in" }).poll();
    expect(glassIn.items.map((i) => i.kind)).toContain("shelf_ready");
    expect(ofType(s.events, "shelf").at(-1)!.payload).toMatchObject({ incident_id: id, chunks_done: 1, chunks_total: 1, bytes: 100 });
    const shelfRow = ledger().recent(200, "shelf").map((row) => (row.data as { public?: { sprite: string } }).public).find((d) => d?.sprite === glass);
    expect(shelfRow).toMatchObject({ backend: "push", chunks_done: 1, chunks_total: 1, bytes: 100 });
    const none = setup({ shelf: "push" });
    const r2 = await none.post("/api/demo", { demo_pin: "4242" });
    await none.runtime.pending();
    expect(JSON.parse(none.fake.file(`bgx-glass-d-${r2.incident_id as string}`, PATHS.glass.incident)!).shelf).toMatchObject({ backend: "off" });
  });

  test("the desk's dial_state is kept per namespace; access probes become ledger rows and UI events in the incident's scope", async () => {
    const s = setup();
    const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.8) });
    await desk.write("dial_state", null, { namespace: "demo", steps: [] });
    s.tick(2_000);
    await s.courier.pollDesk();
    expect(s.ops.dialState("demo")).toEqual({ namespace: "demo", steps: [] });
    const mark = ledger().recent(1)[0]?.id ?? 0;
    const r = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    await s.runtime.pending();
    const id = r.incident_id as string;
    const rows = ledger().recent(200, "access").filter((row) => row.id > mark).reverse().map((row) => row.data as { family?: { incident_id: string; caller: string; phase: string } }).filter((d) => d.family?.incident_id === id);
    expect(rows.map((d) => `${d.family!.phase}:${d.family!.caller}`).sort()).toEqual(["before:desk", "before:door"]);
    for (const row of ledger().recent(200, "access")) expect(validateLedgerData("access", row.data)).toEqual([]);
    expect(ofType(s.events, "access").map((e) => e.audience)).toEqual([`incident:${id}`, `incident:${id}`]);
  });
});
