/**
 * The incident flow (src/door/main.ts createRuntime, src/door/resolve.ts) over a fake Fleet and W6's webphones pager:
 * a real scan preempts this door's demo glass (I-20), the glass's er_sheet status makes the incident live and pages
 * er_sheet_ready, a desk ASK becomes a page with yes/no links, and resolve writes in/resolve, waits for the
 * postmortem, reads cpu_stat, deletes the glass and confirms the 404.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetFs } from "../src/core/fleet.ts";
import { createDoorApi, createPageSender, type DoorContext } from "../src/door/api.ts";
import { createPhoneRegistry } from "../src/door/computers.ts";
import { createPinGate } from "../src/door/auth.ts";
import { familyFor, type DoorConfig } from "../src/door/config.ts";
import { createCourier } from "../src/door/courier.ts";
import { openIncident, transition } from "../src/door/incidents.ts";
import { createRuntime, type Runtime } from "../src/door/main.ts";
import { openOps } from "../src/door/opslog.ts";
import { createPager } from "../src/door/pager/index.ts";
import { usageUsec } from "../src/door/resolve.ts";
import { createTokens } from "../src/door/tokens.ts";
import { createInbox, createOutbox, memFs } from "../src/shared/airlock-io.ts";
import { validate } from "../src/core/schema.ts";
import { API_SCHEMAS, DEV_PRESET, PATHS, newEpoch, type BodiesByDirection, type DecisionRecord, type UiAudience } from "../src/shared/contracts.ts";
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

function setup() {
  const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-runtime-")), "ops.db"));
  const families = { real: testFamily(), demo: demoFamily() };
  const cfg: DoorConfig = {
    mode: "dev",
    idKind: "dev",
    backends: { ...DEV_PRESET },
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
  const ctx = { cfg, ops, families, tokens: createTokens(new Uint8Array(32).fill(5), now), fleet: fake.fleet, emit, now, phones: createPhoneRegistry() } as DoorContext;
  const pager = createPager("webphones", { emit, family: (m) => familyFor(families, m)!, modeOf: (id) => ops.incident(id)?.mode ?? null, now, escalationPage: (id, to, slots) => createPageSender(ctx).build(ops.incident(id)!, to, "escalation", slots) });
  const ref: { r?: Runtime } = {};
  const courier = createCourier({ ops, families, link: "off", glassFs: (s) => fleetFs(fake.fleet, s), deskFs, emit, now, handlers: { onGlass: (i, e) => ref.r!.handlers.onGlass(i, e), onDesk: (e, i, d) => ref.r!.handlers.onDesk(e, i, d) } });
  Object.assign(ctx, { pins: createPinGate({ store: ops, onLockout: () => undefined }), pager, courier });
  const runtime = createRuntime(ctx, { cfg, families, bundle: () => new TextEncoder().encode("// glass"), fakeSeed: () => new TextEncoder().encode("{}") });
  ref.r = runtime;
  Object.assign(ctx, { startBirth: runtime.startBirth, rosterDeps: runtime.rosterDeps, resolve: runtime.resolve });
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
  return { ops, fake, deskFs, courier, runtime, pager, events, get, post, glassOut, tick: (ms: number) => (nowMs += ms) };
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
    expect(s.pager.views(id).filter((p) => p.template_id === "resolved").map((p) => p.role)).toEqual(["child_b", "child_a", "spouse"]);
  });

  test("usageUsec reads cpu.stat", () => {
    expect(usageUsec("usage_usec 54945457735\nuser_usec 1\n")).toBe(54_945_457_735);
    expect(usageUsec("nothing")).toBeNull();
  });
});
