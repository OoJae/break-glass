/**
 * Regression tests for the door's pass-2 fixes (W1), each named by its defect id: the T2 action pages (V2S-04, R2,
 * V2R-06), the first-status deadline (V2-03), the glass slot (V2S-06), unconfirmed deletes (V2S-03), the per-incident
 * limits on proofs and edits (V2S-07), registry-phase and the Box (V2S-09), the cached ledger_ok (V2S-08), and a door
 * restarted mid-incident, live or resolving (V2-05, V2R-07).
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetFs } from "../src/core/fleet.ts";
import { ledger } from "../src/core/ledger.ts";
import { MAX_EDITS, MAX_PROOFS } from "../src/door/api.ts";
import { transition } from "../src/door/incidents.ts";
import { startDoor } from "../src/door/main.ts";
import { openOps } from "../src/door/opslog.ts";
import { createPager } from "../src/door/pager/index.ts";
import { createInbox, createOutbox } from "../src/shared/airlock-io.ts";
import { DOOR_DECISION_SEQ_MIN, FIXED_COMMANDS, PATHS, newEpoch, validateEnvelope, type DecisionRecord, type Fleet } from "../src/shared/contracts.ts";
import { TEST_CAPABILITY, TEST_PIN, demoFamily, testFamily } from "./fixtures/door/families.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";
import { T0, setup, status } from "./fixtures/door/runtime.ts";

type Door = ReturnType<typeof setup>;

/** A drill scan whose glass has sent its ER sheet. */
async function liveDrill(s: Door) {
  const r = await s.request("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
  const id = r.body.incident_id as string;
  await s.runtime.pending();
  const out = await s.glassOut(`bgx-glass-r-${id}`);
  await out.write("status", id, status("er_sheet"));
  await s.courier.pollGlass(s.ops.incident(id)!);
  return { id, token: r.body.token as string, out };
}
const askFor = (id: string, n: number, step: "pet_care" | "overnight_bag", onYes: DecisionRecord["on_yes"]): DecisionRecord =>
  ({ decision_id: `d-${id}-00${n}`, step, tier: "T2", p: 0.5, decision: "ask", reason: "unsure_band", template_id: "ask_yes_no", slots: { step }, to: ["child_b"], on_yes: onYes, stats: null, judgment: null, query_id: null, lesson_ids: [] }) as DecisionRecord;
async function fromDesk(s: Door, id: string, decisions: DecisionRecord[], r = 0.6): Promise<void> {
  const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => r) });
  await desk.write("decisions", id, { decisions });
  await s.courier.pollDesk();
}
async function deskRecords(s: Door) {
  await s.courier.deskIdle();
  return (await createInbox({ fs: s.deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll()).items.map((i) => (i.result.ok ? i.result.value : null));
}
const banners = (s: Door, id: string) => s.events.filter((e) => e.type === "banner" && e.audience === `incident:${id}`).map((e) => e.payload.text as string);

describe("T2 action pages (V2S-04, R2, V2R-06)", () => {
  test("a yes to a pet_care ASK pages the helper with yes/no links under a door id; the helper's yes is kept once, after its own ask_sent; the desk gets one verdict", async () => {
    const errors = spyOn(console, "error");
    const s = setup();
    const { id } = await liveDrill(s);
    await fromDesk(s, id, [askFor(id, 1, "pet_care", { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_a"] })]);
    const yes = await s.request(`/q/${s.tokens.issue("verdict", { i: id, d: `d-${id}-001`, r: "child_b" })}`, { v: "yes" });
    expect(yes.status).toBe(200);
    const action = s.pager.views(id).find((v) => v.template_id === "pet_care");
    expect(action).toMatchObject({ role: "child_a", decision_id: `d-${id}-${DOOR_DECISION_SEQ_MIN + 1}` });
    const helper = s.tokens.issue("verdict", { i: id, d: action!.decision_id!, r: "child_a" });
    expect((await s.request(`/q/${helper}`, { v: "yes" })).status).toBe(200);
    expect((await s.request(`/q/${helper}`, { v: "no" })).status).toBe(409);
    const asks = s.ops.events(id).filter((e) => e.type === "ask_sent" || e.type === "ask_answered").map((e) => `${e.type}:${e.step}:${e.role}${e.verdict ? `:${e.verdict}` : ""}`);
    expect(asks).toEqual(["ask_sent:pet_care:child_b", "ask_answered:pet_care:child_b:yes", "ask_sent:pet_care:child_a", "ask_answered:pet_care:child_a:yes"]);
    const verdicts = (await deskRecords(s)).filter((e) => e?.kind === "verdict").map((e) => (e!.body as { decision_id: string }).decision_id);
    expect(verdicts).toEqual([`d-${id}-001`]);
    expect(errors.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("was not made"))).toEqual([]);
    errors.mockRestore();
  });

  test("an AUTO overnight_bag pages each recipient under its own door id, then decision_auto", async () => {
    const s = setup();
    const { id } = await liveDrill(s);
    const auto = { decision_id: `d-${id}-002`, step: "overnight_bag", tier: "T2", p: 0.95, decision: "auto", reason: "graduated", template_id: "overnight_bag", slots: { place: "hosp_02" }, to: ["child_a", "spouse"], on_yes: null, stats: null, judgment: null, query_id: null, lesson_ids: [] } as unknown as DecisionRecord;
    await s.runtime.handlers.onDesk({ kind: "decisions", incident_id: id, body: { decisions: [auto] } } as never, s.ops.incident(id)!, [auto]);
    expect(s.pager.views(id).filter((v) => v.template_id === "overnight_bag").map((v) => `${v.role}:${v.decision_id}`)).toEqual([`child_a:d-${id}-901`, `spouse:d-${id}-902`]);
    expect(s.ops.events(id).at(-1)?.type).toBe("decision_auto");
  });

  test("a plan edit with a new #1 re-sends the open desk ASK, never the helper's action page; ops_lessons stays valid", async () => {
    const s = setup();
    const { id, out, token } = await liveDrill(s);
    await fromDesk(s, id, [askFor(id, 1, "pet_care", { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_a"] }), askFor(id, 2, "overnight_bag", { template_id: "overnight_bag", slots: { place: "hosp_02" }, to: ["child_a"] })]);
    await s.request(`/q/${s.tokens.issue("verdict", { i: id, d: `d-${id}-001`, r: "child_b" })}`, { v: "yes" });
    s.tick(2_500);
    await out.write("roster", id, { on_call: ["child_a", "child_b", "spouse"], plan_version: 7, changed_by: "human", source: "plan_edit", edited_by: "child_a" });
    await s.courier.pollGlass(s.ops.incident(id)!);
    const toAda = s.pager.views(id).filter((v) => v.role === "child_a" && v.template_id === "ask_yes_no").map((v) => v.decision_id);
    expect(toAda).toEqual([`d-${id}-002`]);
    const resolving = s.runtime.resolve(s.ops.incident(id)!, "resolved", "child_b");
    const glassIn = async () => (await createInbox({ fs: fleetFs(s.fake.fleet, `bgx-glass-r-${id}`), dir: PATHS.glass.in, direction: "glass_in" }).poll()).items.map((i) => i.kind);
    for (let i = 0; i < 200 && (await glassIn()).at(-1) !== "resolve"; i++) await Bun.sleep(5);
    // The glass reads nothing after its resolve: a question now is refused, not lost.
    expect((await s.request(`/api/incidents/${id}/ask`, { token, question: "Is the dog fed?" })).status).toBe(409);
    s.tick(2_000);
    await out.write("postmortem_ready", id, { ok: true, files: ["postmortem", "review"], box_writes_total: 4, box_writes_outside_window: 0, error: null });
    await s.courier.pollGlass(s.ops.incident(id)!);
    await resolving;
    const lessons = (await deskRecords(s)).find((e) => e?.kind === "ops_lessons");
    expect(lessons && validateEnvelope("desk_in", lessons).ok).toBe(true);
  });
});

describe("the birth path", () => {
  test("V2-03: a glass that never reports fails at the first-status deadline (row, banner, glass deleted); one that reports in time stays live", async () => {
    const s = setup();
    const before = ledger().recent(1).at(-1)?.id ?? 0;
    const r = await s.request("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN });
    const id = r.body.incident_id as string;
    await s.runtime.pending();
    const glass = `bgx-glass-r-${id}`;
    s.tick(59_000);
    await s.courier.pollGlass(s.ops.incident(id)!);
    expect(s.ops.incident(id)!.state).toBe("birthing");
    s.tick(2_000);
    await s.courier.pollGlass(s.ops.incident(id)!);
    await s.runtime.pending();
    expect(s.ops.incident(id)!.state).toBe("failed");
    expect(s.fake.sprites.has(glass)).toBe(false);
    expect(banners(s, id).some((t) => t.includes("sent no status"))).toBe(true);
    const rows = ledger().recent(500, "birth").filter((row) => row.id > before).map((row) => (row.data as { family?: { incident_id: string; step: string; error: string | null } }).family).filter((d) => d?.incident_id === id && d.step === "first_status");
    expect(rows.map((d) => d!.error)).toEqual(["timeout"]);

    const t = setup();
    const r2 = await t.request("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN });
    const id2 = r2.body.incident_id as string;
    await t.runtime.pending();
    t.tick(55_000);
    await (await t.glassOut(`bgx-glass-r-${id2}`)).write("status", id2, status("er_sheet"));
    await t.courier.pollGlass(t.ops.incident(id2)!);
    t.tick(120_000);
    await t.courier.pollGlass(t.ops.incident(id2)!);
    expect(t.ops.incident(id2)!.state).toBe("live");
  });

  test("V2S-06: a glass list that fails is a busy slot, tried again: the real incident still gets its glass", async () => {
    let failLists = 1;
    const s = setup({ wrap: (f) => ({ ...f, list: async (prefix?: string) => (failLists-- > 0 ? Promise.reject(new Error("GET /v1/sprites: no answer within 3000 ms")) : f.list(prefix)) }) });
    const r = await s.request("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN });
    const id = r.body.incident_id as string;
    await s.runtime.pending();
    expect(s.ops.incident(id)).toMatchObject({ state: "birthing", glass: `bgx-glass-r-${id}` });
  }, 10_000);

  test("V2S-03: an attempt whose delete is not confirmed gets a banner and has the reaper run now", async () => {
    const s = setup();
    s.fake.on((c) => {
      if (c.op === "fs_write" && c.sprite?.startsWith("bgx-glass-") && c.path === PATHS.glass.bundle) throw new Error("PUT fs/write: no answer within 3000 ms");
      if (c.op === "destroy") throw new Error("DELETE: no answer within 3000 ms");
      return undefined;
    });
    const r = await s.request("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    const id = r.body.incident_id as string;
    await s.runtime.pending();
    expect(s.ops.incident(id)!.state).toBe("failed");
    expect(banners(s, id)).toContain(`glass bgx-glass-r-${id} is not confirmed deleted; the reaper will retry`);
    expect(s.reaperPokes).toContain(0);
    expect(s.fake.calls.filter((c) => c.op === "create")).toHaveLength(1);
  });

  test("V2S-09: registry-phase needs the fake Box or a demo connection of its own; with one gateway connection the demo gets no shelf", async () => {
    const one = setup({ shelf: "registry-phase", cfg: { backends: { box: "gateway" }, boxConnections: { binder: "boxconn-one-1234", demo: "boxconn-one-1234" } } });
    const d1 = await one.request("/api/demo", { demo_pin: "4242" });
    await one.runtime.pending();
    const installs = (s: Door) => s.fake.calls.filter((c) => c.op === "exec" && c.argv?.join(" ") === FIXED_COMMANDS.install_ollama.argv.join(" ")).length;
    expect(installs(one)).toBe(0);
    const incident = JSON.parse(one.fake.file(`bgx-glass-d-${d1.body.incident_id as string}`, PATHS.glass.incident)!);
    expect(incident.shelf.backend).toBe("off");
    const fake = setup({ shelf: "registry-phase" });
    await fake.request("/api/demo", { demo_pin: "4242" });
    await fake.runtime.pending();
    expect(installs(fake)).toBe(1);
  });
});

describe("resolve", () => {
  test("a postmortem that came before in/resolve's write returned (its answer stalled) is not waited for again", async () => {
    const live: { id: string; out: Awaited<ReturnType<Door["glassOut"]>> | null } = { id: "", out: null };
    const s: Door = setup({
      wrap: (f): Fleet => ({
        ...f,
        rename: async (name, from, to) => {
          await f.rename(name, from, to);
          // The glass read in/resolve and answered while the door's call was still out.
          if (to.endsWith("-resolve.json") && live.out) {
            s.tick(2_000);
            await live.out.write("postmortem_ready", live.id, { ok: true, files: ["postmortem", "review"], box_writes_total: 4, box_writes_outside_window: 0, error: null });
            await s.courier.pollGlass(s.ops.incident(live.id)!);
          }
        },
      }),
    });
    Object.assign(live, await liveDrill(s));
    const t0 = Date.now();
    expect(await s.runtime.resolve(s.ops.incident(live.id)!, "resolved", "child_b")).toMatchObject({ postmortem: true, confirmed404: true });
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
});

describe("limits", () => {
  test("V2S-07: one proof per check in flight (409); at most MAX_PROOFS per incident (429); at most MAX_EDITS edits", async () => {
    let release: (() => void) | null = null;
    let hold = false;
    const s = setup({ wrap: (f): Fleet => ({ ...f, exec: async (name, cmd, o) => (hold && name.startsWith("bgx-glass-") ? (await new Promise<void>((r) => (release = r)), f.exec(name, cmd, o)) : f.exec(name, cmd, o)) }) });
    const r = await s.request("/api/demo", { demo_pin: "4242" });
    const id = r.body.incident_id as string;
    const token = r.body.token as string;
    await s.runtime.pending();
    await (await s.glassOut(`bgx-glass-d-${id}`)).write("status", id, status("er_sheet"));
    await s.courier.pollGlass(s.ops.incident(id)!);
    await s.runtime.pending();
    hold = true;
    expect((await s.request(`/api/incidents/${id}/proof`, { token, check: "env_keys" })).status).toBe(202);
    expect((await s.request(`/api/incidents/${id}/proof`, { token, check: "env_keys" })).status).toBe(409);
    hold = false;
    (release as (() => void) | null)?.();
    const proofs: number[] = [];
    for (let i = 0; i < MAX_PROOFS + 2; i++) {
      proofs.push((await s.request(`/api/incidents/${id}/proof`, { token, check: "dns_example" })).status);
      await Bun.sleep(1);
    }
    expect(proofs.filter((c) => c === 429).length).toBeGreaterThan(0);
    expect(proofs.filter((c) => c === 202).length).toBe(MAX_PROOFS - 1);
    const edits: number[] = [];
    for (let i = 0; i < MAX_EDITS + 2; i++) {
      edits.push((await s.request(`/api/incidents/${id}/edit`, { token, edit_id: "ada_first_tonight" })).status);
      await Bun.sleep(2);
    }
    expect(edits.filter((c) => c === 202).length).toBe(MAX_EDITS);
    expect(edits.at(-1)).toBe(429);
  });

  test("V2S-08: /health reads a cached ledger_ok (no chain scan per request)", async () => {
    const s = setup();
    const scans = spyOn(ledger(), "verifyChain");
    for (let i = 0; i < 20; i++) expect((await s.request("/health")).body.ledger_ok).toBe(true);
    expect(scans).toHaveBeenCalledTimes(0);
    scans.mockRestore();
  });
});

describe("a door restarted mid-incident (V2-05, V2R-07)", () => {
  function home() {
    const dir = mkdtempSync(join(tmpdir(), "bg-restart-"));
    writeFileSync(join(dir, "family.json"), JSON.stringify(testFamily()));
    writeFileSync(join(dir, "family.demo.json"), JSON.stringify(demoFamily()));
    const env = { BG_MODE: "dev", BG_DOOR_HOME: join(dir, "home"), BG_FAMILY: join(dir, "family.json"), BG_DEMO_FAMILY: join(dir, "family.demo.json"), BG_DESK: `local:${join(dir, "desk")}`, BG_DOOR_URL: "http://door.test" };
    const fake = fakeFleet();
    const start = () => startDoor({ env, fleet: fake.fleet, port: 0, reapStrays: false, bundle: () => new TextEncoder().encode("// glass"), fakeSeed: () => new TextEncoder().encode("{}"), pager: (d) => createPager("webphones", d) });
    return { env, fake, start };
  }
  const post = async (url: string, path: string, body: unknown) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const state = async (url: string, id: string) => ((await (await fetch(`${url}/api/incidents/${id}`)).json()) as { state: string }).state;
  async function until(what: string, ms: number, ok: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`${what}: not within ${ms} ms`);
      await Bun.sleep(20);
    }
  }
  const glassIn = async (h: ReturnType<typeof home>, glass: string) => (await createInbox({ fs: fleetFs(h.fake.fleet, glass), dir: PATHS.glass.in, direction: "glass_in" }).poll()).items.map((i) => i.kind);
  /** A live demo on a first door, which then stops. */
  async function liveDemo(h: ReturnType<typeof home>) {
    const door = await h.start();
    const demo = await post(door.url, "/api/demo", { demo_pin: "4242" });
    const id = demo.body.incident_id as string;
    const glass = `bgx-glass-d-${id}`;
    await until("the glass service", 5_000, () => h.fake.sprites.get(glass)?.services.has("glass") ?? false);
    const out = await createOutbox({ fs: fleetFs(h.fake.fleet, glass), dir: PATHS.glass.out, direction: "glass_out" });
    await out.write("status", id, status("er_sheet"));
    await until("live", 5_000, async () => (await state(door.url, id)) === "live");
    await door.stop();
    return { id, token: demo.body.token as string, glass, out };
  }

  test("V2R-05: startDoor checks the first-status deadline on its courier polls (a silent glass fails without waiting for the timer)", async () => {
    const h = home();
    let nowMs = Date.now();
    const door = await startDoor({ env: h.env, fleet: h.fake.fleet, port: 0, now: () => new Date(nowMs), reapStrays: false, bundle: () => new TextEncoder().encode("// glass"), fakeSeed: () => new TextEncoder().encode("{}"), pager: (d) => createPager("webphones", d) });
    try {
      const id = (await post(door.url, "/api/demo", { demo_pin: "4242" })).body.incident_id as string;
      await until("the glass service", 5_000, () => h.fake.sprites.get(`bgx-glass-d-${id}`)?.services.has("glass") ?? false);
      nowMs += 91_000; // past the deadline on the door's clock; the deadline's own timer is still ~60 s of real time away
      await until("failed", 5_000, async () => (await state(door.url, id)) === "failed");
    } finally {
      await door.stop();
    }
  }, 20_000);

  test("live: /ask and /edit reach the glass; resolve writes in/resolve, waits for the postmortem and deletes the glass", async () => {
    const h = home();
    const { id, token, glass, out } = await liveDemo(h);
    const door = await h.start();
    try {
      expect((await post(door.url, `/api/incidents/${id}/ask`, { token, question: "Is the dog fed?" })).status).toBe(202);
      expect((await post(door.url, `/api/incidents/${id}/edit`, { token, edit_id: "ada_first_tonight" })).status).toBe(202);
      await until("question and fake_edit on the glass", 5_000, async () => {
        const kinds = await glassIn(h, glass);
        return kinds.includes("question") && kinds.includes("fake_edit");
      });
      expect((await post(door.url, `/api/incidents/${id}/resolve`, { token })).status).toBe(202);
      await until("in/resolve", 5_000, async () => (await glassIn(h, glass)).at(-1) === "resolve");
      await out.write("postmortem_ready", id, { ok: true, files: ["postmortem", "review"], box_writes_total: 5, box_writes_outside_window: 0, error: null });
      await until("resolved", 10_000, async () => (await state(door.url, id)) === "resolved");
      expect(h.fake.sprites.has(glass)).toBe(false);
    } finally {
      await door.stop();
    }
  }, 30_000);

  test("resolving (the old door died mid-resolve): the new door sends in/resolve again, takes the postmortem and deletes the glass", async () => {
    const h = home();
    const { id, glass, out } = await liveDemo(h);
    const ops = openOps(join(h.env.BG_DOOR_HOME, "state", "ops.db"));
    transition(ops, id, "resolving");
    ops.close();
    const door = await h.start();
    try {
      await until("in/resolve", 5_000, async () => (await glassIn(h, glass)).at(-1) === "resolve");
      await out.write("postmortem_ready", id, { ok: true, files: ["postmortem", "review"], box_writes_total: 5, box_writes_outside_window: 0, error: null });
      await until("resolved", 10_000, async () => (await state(door.url, id)) === "resolved");
      expect(h.fake.sprites.has(glass)).toBe(false);
    } finally {
      await door.stop();
    }
  }, 30_000);
});
