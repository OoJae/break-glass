/**
 * The courier over memFs (src/door/courier.ts): pass, forward (needs → desk_in), quarantine (bad files, foreign roles
 * or places, another incident's id), GLASS_OUT_CAPS and the status rate (I-28), gaps, splitDecisions dropping only the
 * bad decision, desk polling only when needed, cursors kept across a restart, and audiences (I-27).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import { createCourier, DESK_AFTER_WRITE_MS, GLASS_OUT_REJECTS_MAX, type CourierHandlers } from "../src/door/courier.ts";
import { openIncident, transition } from "../src/door/incidents.ts";
import { openOps, type IncidentRow } from "../src/door/opslog.ts";
import { createInbox, createOutbox, memFs } from "../src/shared/airlock-io.ts";
import {
  PATHS,
  envelopeFileName,
  newEpoch,
  validateUiEvent,
  type AnyEnvelope,
  type BodiesByDirection,
  type DecisionRecord,
  type IncidentMode,
  type SpriteFs,
  type UiAudience,
} from "../src/shared/contracts.ts";
import { demoFamily, testFamily } from "./fixtures/door/families.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-courier-ledger-"));
const T0 = new Date("2026-11-29T08:07:16Z");
const OUT = PATHS.glass.out;

const status = (phase: BodiesByDirection["glass_out"]["status"]["phase"] = "er_sheet"): BodiesByDirection["glass_out"]["status"] => ({
  phase,
  egress_ok: true,
  binder: { files: 9, bytes: 18_234, skipped: 0 },
  box: { reads: 12, writes: 3, bytes_out: 4096, er_sheet_file_id: "1234567890123" },
  provider_bytes_out: 0,
  model: "off",
  model_id: null,
  timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
  error: null,
});
const needs: BodiesByDirection["glass_out"]["needs"] = {
  playbook_hint: "er_visit",
  local_time: "02:07",
  weekday: "Sun",
  on_call: ["child_b", "child_a", "spouse"],
  notify: ["aunt"],
  place: "hosp_02",
  needs: { pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: null },
  allow_auto: ["pharmacy_lookup", "parking_info"],
  plan_version: 6,
};
const roster = (on_call: BodiesByDirection["glass_out"]["roster"]["on_call"]): BodiesByDirection["glass_out"]["roster"] => ({ on_call, plan_version: 7, changed_by: "human", source: "plan_edit", edited_by: "child_a" });

function ask(id: string, n: number, to: DecisionRecord["to"]): DecisionRecord {
  return {
    decision_id: `d-${id}-${String(n).padStart(3, "0")}`,
    step: "pet_care",
    tier: "T2",
    p: 0.5,
    decision: "ask",
    reason: "unsure_band",
    template_id: "ask_yes_no",
    slots: { step: "pet_care" },
    to,
    on_yes: { template_id: "pet_care", slots: { time: "07:00" }, to },
    stats: null,
    judgment: { state_hash: "a".repeat(64), spec_hash: "b".repeat(64), model: "fixtures" },
    query_id: null,
    lesson_ids: [],
  };
}
function autoNotify(id: string, n: number): DecisionRecord {
  return {
    decision_id: `d-${id}-${String(n).padStart(3, "0")}`,
    step: "notify_relative",
    tier: "T1",
    p: 0.95,
    decision: "auto",
    reason: "graduated",
    template_id: "notify_relative",
    slots: { place: "hosp_02", with_role: "child_b" },
    to: ["aunt"],
    on_yes: null,
    stats: { n: 70, k: 68, lb95: 0.902, tau: 0.85, drill_n: 0, drill_k: 0 },
    judgment: { state_hash: "a".repeat(64), spec_hash: "b".repeat(64), model: "fixtures" },
    query_id: null,
    lesson_ids: [],
  };
}

function setup(mode: IncidentMode = "demo", o: { deskFs?: SpriteFs | null; onGlass?: CourierHandlers["onGlass"]; wrapGlass?: (fs: SpriteFs) => SpriteFs } = {}) {
  const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-courier-")), "ops.db"));
  const glassFs = memFs(() => T0);
  const doorGlassFs = o.wrapGlass ? o.wrapGlass(glassFs) : glassFs;
  const deskFs = o.deskFs === undefined ? memFs(() => T0) : o.deskFs;
  const family = mode === "demo" ? demoFamily() : testFamily();
  const row = openIncident(ops, { mode, familyId: family.family_id, situation: "er_visit", kind: "dev", now: T0 });
  const glass = `bgx-glass-${mode === "demo" ? "d" : "r"}-${row.incident_id}`;
  for (const s of ["paging", "birthing", "live"] as const) transition(ops, row.incident_id, s, { glass });
  const seen = { glass: [] as AnyEnvelope<"glass_out">[], desk: [] as Array<{ kind: string; decisions: string[] }>, polled: [] as string[], capped: [] as string[] };
  const events: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience }> = [];
  const handlers: CourierHandlers = {
    async onGlass(i, env) {
      seen.glass.push(env);
      await o.onGlass?.(i, env);
    },
    async onDesk(env, _i, decisions) {
      seen.desk.push({ kind: env.kind, decisions: decisions.map((d) => d.decision_id) });
    },
    onPolled: (i) => void seen.polled.push(i.incident_id),
    onRejectCap: (i) => void seen.capped.push(i.incident_id),
  };
  let nowMs = T0.getTime();
  const errors: string[] = [];
  const courier = createCourier({
    ops,
    onError: (where, err) => void errors.push(`${where}: ${(err as Error).message}`),
    families: { real: testFamily(), demo: demoFamily() },
    link: "off",
    glassFs: () => doorGlassFs,
    deskFs,
    emit: (type, payload, audience = "public") => void events.push({ type, payload, audience }),
    handlers,
    now: () => new Date(nowMs),
    nowMs: () => nowMs,
    retryPauseMs: 0,
  });
  const live = () => ops.incident(row.incident_id) as IncidentRow;
  const glassOut = () => createOutbox({ fs: glassFs, dir: OUT, direction: "glass_out", epoch: newEpoch(T0.getTime(), () => 0.1), now: () => new Date(nowMs) });
  const glassIn = async () =>
    (await createInbox({ fs: glassFs, dir: PATHS.glass.in, direction: "glass_in" }).poll()).items.map((i) => {
      const env = i.result.ok ? (i.result.value as { kind: string; body: { n?: number } }) : null;
      return env?.kind === "event" ? `event#${env.body.n}` : (env?.kind ?? "bad");
    });
  return { ops, row, live, courier, glassFs, deskFs: deskFs ?? memFs(() => T0), seen, events, errors, glassOut, glassIn, tick: (ms: number) => (nowMs += ms), setNow: (ms: number) => (nowMs = ms) };
}

const event = (n: number): BodiesByDirection["glass_in"]["event"] => ({ n, type: n === 1 ? "glass_born" : "egress_locked", at: T0.toISOString() });

const verdicts = (events: Array<{ type: string; payload: Record<string, unknown> }>) =>
  events.filter((e) => e.type === "airlock").map((e) => {
    const c = e.payload.crossing as { kind: string; verdict: string };
    return `${c.kind}:${c.verdict}`;
  });

describe("glass_out", () => {
  test("pass: a status reaches the handler; needs is also forwarded to desk_in with the same body", async () => {
    const s = setup();
    const out = await s.glassOut();
    await out.write("status", s.row.incident_id, status());
    await out.write("needs", s.row.incident_id, needs);
    await s.courier.pollGlass(s.live());
    expect(s.seen.glass.map((e) => e.kind)).toEqual(["status", "needs"]);
    expect(s.ops.needs(s.row.incident_id)).toEqual(needs);
    await s.courier.deskIdle();
    const { items } = await createInbox({ fs: s.deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => [i.kind, i.result.ok, i.result.ok ? i.result.value.body : null])).toEqual([["needs", true, needs]]);
    expect(verdicts(s.events)).toEqual(["status:pass", "needs:pass", "needs:pass"]);
    for (const e of s.events) expect(validateUiEvent({ type: e.type, t: 1, ...e.payload }).issues).toEqual([]);
  });

  test("quarantine: a corrupt file, a role that is not the family's, and another incident's id; the cursor moves on", async () => {
    const s = setup();
    const out = await s.glassOut();
    await out.write("roster", s.row.incident_id, roster(["cousin", "child_b"]));
    await out.write("status", "999999", status());
    s.glassFs.files.set(`${OUT}/${envelopeFileName(out.epoch, 3, "status")}`, { data: new TextEncoder().encode("{not json"), modTime: T0.toISOString() });
    await s.courier.pollGlass(s.live());
    expect(s.seen.glass).toEqual([]);
    expect(verdicts(s.events)).toEqual(["roster:reject", "status:reject", "status:reject"]);
    expect(s.events.filter((e) => e.type === "banner").map((e) => e.payload.text)).toEqual(["airlock rejected roster", "airlock rejected status", "airlock rejected status"]);
    expect(s.ops.cursor(`glass:${s.row.incident_id}`)).toEqual({ epoch: out.epoch, seq: 3 });
  });

  test("I-28: per-kind caps (a status flood cannot starve postmortem_ready) and one status per 2 s by the envelope clock", async () => {
    const s = setup();
    const out = await s.glassOut();
    const ready: BodiesByDirection["glass_out"]["postmortem_ready"] = { ok: true, files: ["postmortem"], box_writes_total: 4, box_writes_outside_window: 0, error: null };
    for (let i = 0; i < 3; i++) await out.write("postmortem_ready", s.row.incident_id, ready);
    await out.write("status", s.row.incident_id, status());
    s.tick(1_000);
    await out.write("status", s.row.incident_id, status());
    s.tick(1_500);
    await out.write("status", s.row.incident_id, status());
    await s.courier.pollGlass(s.live());
    expect(verdicts(s.events)).toEqual(["postmortem_ready:pass", "postmortem_ready:pass", "postmortem_ready:reject", "status:pass", "status:reject", "status:pass"]);
  });

  test("I-28: a burst of statuses backdated before the incident opened (or before its writer started) is refused", async () => {
    const s = setup();
    s.setNow(T0.getTime() - 20 * 60_000);
    const out = await createOutbox({ fs: s.glassFs, dir: OUT, direction: "glass_out", epoch: newEpoch(T0.getTime() - 20 * 60_000, () => 0.2), now: () => new Date(T0.getTime() - 20 * 60_000) });
    for (let i = 0; i < 10; i++) {
      await out.write("status", s.row.incident_id, status());
      s.tick(2_000);
    }
    s.setNow(T0.getTime() + 1_000);
    await s.courier.pollGlass(s.live());
    await s.courier.pollGlass(s.live()); // INBOX_MAX_PER_POLL files per poll
    expect(verdicts(s.events)).toEqual(Array.from({ length: 10 }, () => "status:reject"));
    // A writer whose epoch says it started after the envelope's date is refused too.
    const s2 = setup();
    const late = await createOutbox({ fs: s2.glassFs, dir: OUT, direction: "glass_out", epoch: newEpoch(T0.getTime() + 60_000, () => 0.3), now: () => T0 });
    await late.write("status", s2.row.incident_id, status());
    s2.setNow(T0.getTime() + 61_000);
    await s2.courier.pollGlass(s2.live());
    expect(verdicts(s2.events)).toEqual(["status:reject"]);
  });

  test("one item whose handler throws is reported; later items of the same poll still arrive, and the cursor is kept per item", async () => {
    let first = true;
    const s = setup("demo", { deskFs: null, onGlass: async () => { if (first) { first = false; throw new Error("handler broke"); } } });
    const out = await s.glassOut();
    await out.write("needs", s.row.incident_id, needs);
    s.tick(2_100);
    await out.write("roster", s.row.incident_id, roster(["child_a", "child_b", "spouse"]));
    await s.courier.pollGlass(s.live());
    expect(s.seen.glass.map((e) => e.kind)).toEqual(["needs", "roster"]);
    expect(s.errors.some((e) => e.includes("handler broke"))).toBe(true);
    expect(s.errors.filter((e) => e.startsWith("desk_in"))).toHaveLength(1);
    expect(s.events.filter((e) => e.type === "banner").map((e) => e.payload.text)).toContain("the door could not handle needs #1");
    expect(s.ops.cursor(`glass:${s.row.incident_id}`)).toMatchObject({ seq: 2 });
  });

  test("a desk write that fails is kept and sent, in order, on the next poll; writeDesk never throws", async () => {
    const desk = memFs(() => T0);
    let down = true;
    const flaky: SpriteFs = { ...desk, where: "flaky", write: (p, d, o) => (down ? Promise.reject(new Error("desk unreachable")) : desk.write(p, d, o)), list: (d) => (down ? Promise.reject(new Error("desk unreachable")) : desk.list(d)) };
    const s = setup("demo", { deskFs: flaky });
    await s.courier.writeDesk("needs", s.row.incident_id, needs);
    await s.courier.writeDesk("roster", s.row.incident_id, roster(["child_a", "child_b"]));
    await s.courier.deskIdle();
    expect(s.courier.deskBacklog()).toBe(2);
    down = false;
    await s.courier.pollDesk();
    expect(s.courier.deskBacklog()).toBe(0);
    const { items } = await createInbox({ fs: desk, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => i.kind)).toEqual(["needs", "roster"]);
  });

  test("start(): a slow desk listing never holds up a glass's status; stop() waits for the polls in flight", async () => {
    const desk = memFs(() => T0);
    const slowDesk: SpriteFs = { ...desk, where: "slow-desk", list: async (d) => (await Bun.sleep(1_500), desk.list(d)) };
    const s = setup("demo", { deskFs: slowDesk });
    s.setNow(Date.now());
    const out = await createOutbox({ fs: s.glassFs, dir: OUT, direction: "glass_out", epoch: newEpoch(Date.now(), () => 0.4) });
    const loop = s.courier.start();
    await Bun.sleep(600); // the first desk listing is now in flight
    await out.write("status", s.row.incident_id, status());
    const t0 = performance.now();
    while (!s.seen.glass.length && performance.now() - t0 < 1_400) await Bun.sleep(20);
    expect(s.seen.glass.map((e) => e.kind)).toEqual(["status"]);
    await loop.stop();
  });

  test("a desk record the airlock refuses is dropped alone; the records behind it still go", async () => {
    const s = setup();
    await s.courier.writeDesk("verdict", s.row.incident_id, { decision_id: "not-a-decision-id", step: "pet_care", verdict: "yes", by: null, latency_s: 3 });
    await s.courier.writeDesk("roster", s.row.incident_id, roster(["child_a", "child_b"]));
    await s.courier.deskIdle();
    expect(s.courier.deskBacklog()).toBe(0);
    const { items } = await createInbox({ fs: s.deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => i.kind)).toEqual(["roster"]);
    expect(s.errors.some((e) => e.includes("refused by the airlock, dropped"))).toBe(true);
  });

  test("a status dated in the future is refused", async () => {
    const s = setup();
    const out = await s.glassOut();
    s.tick(60_000);
    await out.write("status", s.row.incident_id, status());
    s.setNow(T0.getTime());
    await s.courier.pollGlass(s.live());
    expect(verdicts(s.events)).toEqual(["status:reject"]);
  });

  test("a gap is skipped after its timeout and logged as a reject", async () => {
    const s = setup();
    const out = await s.glassOut();
    await out.write("status", s.row.incident_id, status());
    s.tick(2_000);
    await out.write("status", s.row.incident_id, status());
    s.glassFs.files.delete(`${OUT}/${envelopeFileName(out.epoch, 1, "status")}`);
    await s.courier.pollGlass(s.live());
    expect(verdicts(s.events)).toEqual([]);
    s.tick(11_000);
    await s.courier.pollGlass(s.live());
    expect(verdicts(s.events)).toEqual(["gap:reject", "status:pass"]);
  });

  test("the cursor survives a restart: a new courier on the same ops.db does not deliver twice", async () => {
    const s = setup();
    const out = await s.glassOut();
    await out.write("status", s.row.incident_id, status());
    await s.courier.pollGlass(s.live());
    const again = createCourier({
      ops: s.ops,
      families: { real: testFamily(), demo: demoFamily() },
      link: "off",
      glassFs: () => s.glassFs,
      deskFs: s.deskFs,
      emit: () => undefined,
      handlers: { onGlass: async () => void s.seen.glass.push(), onDesk: async () => undefined },
      now: () => T0,
    });
    await again.pollGlass(s.live());
    expect(s.seen.glass).toHaveLength(1);
  });
});

describe("refused glass files (SEC-13)", () => {
  const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const raw = (s: ReturnType<typeof setup>, epoch: string, seq: number, kind: string, data: string) =>
    s.glassFs.files.set(`${OUT}/${envelopeFileName(epoch, seq, kind)}`, { data: new TextEncoder().encode(data), modTime: T0.toISOString() });

  test("a refused file leaves fixed issue classes and known field paths only: no property name, value, parser text or kind it chose, and no sha256", async () => {
    for (const mode of ["drill", "demo"] as const) {
      const s = setup(mode);
      const id = s.row.incident_id;
      const epoch = newEpoch(T0.getTime(), () => 0.5);
      const env = (seq: number, kind: string, body: unknown) => JSON.stringify({ v: 1, epoch, seq, kind, incident_id: id, from: "glass", at: T0.toISOString(), body });
      raw(s, epoch, 1, "status", env(1, "status", { ...status(), "SYNTHETIC Robert Demo stopped warfarin 5 mg on 2026-11-28": true }));
      raw(s, epoch, 2, "status", '{"a": SYNTHETICwarfarin5mg}');
      raw(s, epoch, 3, "warfarin_five_mg", env(3, "warfarin_five_mg", {}));
      raw(s, epoch, 4, "roster", env(4, "roster", roster(["cousin", "child_b"])));
      const before = ledger().recent(1).at(-1)?.id ?? 0;
      await s.courier.pollGlass(s.live());
      const crossings = s.events.filter((e) => e.type === "airlock").map((e) => e.payload.crossing as { kind: string; verdict: string; sha256: string; issues: string[] });
      expect(crossings.map((c) => [c.kind, c.verdict, c.issues])).toEqual([
        ["status", "reject", ["schema: $.body not allowed"]],
        ["status", "reject", ["schema: not UTF-8 JSON"]],
        ["unknown", "reject", ["name: the kind is not allowed here"]],
        ["roster", "reject", ["domain: $.body.on_call[] is not the family's"]],
      ]);
      expect(crossings.every((c) => c.sha256 === EMPTY_SHA)).toBe(true);
      const rows = JSON.stringify(ledger().recent(50).filter((r) => r.id > before));
      const shown = JSON.stringify(s.events);
      for (const secret of ["SYNTHETIC", "warfarin", "Unexpected", "2026-11-28"]) {
        expect(rows.includes(secret)).toBe(false);
        expect(shown.includes(secret)).toBe(false);
      }
    }
  });

  test(`at ${GLASS_OUT_REJECTS_MAX} refused files the glass is not read again, and the runtime is told once`, async () => {
    const s = setup("demo");
    const epoch = newEpoch(T0.getTime(), () => 0.5);
    for (let seq = 1; seq <= GLASS_OUT_REJECTS_MAX + 5; seq++) raw(s, epoch, seq, "status", "{not json");
    for (let poll = 0; poll < 6; poll++) await s.courier.pollGlass(s.live());
    expect(verdicts(s.events).filter((v) => v.endsWith(":reject"))).toHaveLength(GLASS_OUT_REJECTS_MAX);
    expect(s.seen.capped).toEqual([s.row.incident_id]);
    // A good file after them (same writer, seq 26) is not read either.
    const out = await createOutbox({ fs: s.glassFs, dir: OUT, direction: "glass_out", epoch, now: () => T0 });
    await out.write("status", s.row.incident_id, status());
    await s.courier.pollGlass(s.live());
    expect(s.seen.glass).toEqual([]);
  });
});

describe("glass_in lanes and desk writes", () => {
  test("V2R-01: a plan edit passes waiting events; events and the resolve keep their order; after the resolve nothing else is written", async () => {
    const s = setup();
    const id = s.row.incident_id;
    s.courier.attachGlass(id, `bgx-glass-d-${id}`);
    const writes = [1, 2, 3].map((n) => s.courier.writeGlass(id, "event", event(n)));
    const edit = s.courier.writeGlass(id, "fake_edit", { edit_id: "ada_first_tonight" });
    const resolve = s.courier.writeGlass(id, "resolve", { by: "child_b", reason: "resolved" });
    const late = s.courier.writeGlass(id, "event", event(4));
    const question = s.courier.writeGlass(id, "question", { q_id: "q01", text: "Is the dog fed?", asked_by: "child_b" });
    await expect(question).rejects.toThrow(/resolving/);
    await Promise.all([...writes, edit, resolve, late]);
    // Event 1 was already being written; the edit goes next, the events keep their order and the resolve is last.
    expect(await s.glassIn()).toEqual(["event#1", "fake_edit", "event#2", "event#3", "resolve"]);
    // A resolve that has to be sent again (its first write was lost) still goes.
    await s.courier.writeGlass(id, "resolve", { by: "child_b", reason: "resolved" });
    expect((await s.glassIn()).slice(-2)).toEqual(["resolve", "resolve"]);
  });

  test("V2R-03: an outbox that could not open (its list of in/ failed) opens again; a record written while it was down goes on its next try", async () => {
    let failures = 2;
    const s = setup("demo", {
      wrapGlass: (fs) => ({
        ...fs,
        list: async (dir) => {
          if (dir === PATHS.glass.in && failures > 0) {
            failures--;
            throw new Error("GET /v1/sprites/x/fs/list: no answer within 5000 ms");
          }
          return fs.list(dir);
        },
      }),
    });
    const id = s.row.incident_id;
    s.courier.attachGlass(id, `bgx-glass-d-${id}`);
    await s.courier.writeGlass(id, "event", event(1));
    await s.courier.writeGlass(id, "event", event(2));
    await s.courier.writeGlass(id, "fake_edit", { edit_id: "ada_first_tonight" });
    await s.courier.writeGlass(id, "resolve", { by: null, reason: "resolved" });
    expect(await s.glassIn()).toEqual(["event#1", "event#2", "fake_edit", "resolve"]);
    expect(s.errors.filter((e) => e.includes("sent again"))).toEqual([`glass_in event of ${id} (try 1 of 3, sent again): GET /v1/sprites/x/fs/list: no answer within 5000 ms`]);
  });

  test("an event whose write fails in transit is sent again (3 tries in all) and keeps its place; a fake_edit is sent again too", async () => {
    let failing = 0;
    const s = setup("demo", {
      wrapGlass: (fs) => ({ ...fs, write: async (p, d, o) => (p.startsWith(`${PATHS.glass.in}/`) && failing > 0 ? (failing--, Promise.reject(new Error("PUT …/fs/write: no answer within 3000 ms"))) : fs.write(p, d, o)) }),
    });
    const id = s.row.incident_id;
    s.courier.attachGlass(id, `bgx-glass-d-${id}`);
    await s.courier.writeGlass(id, "event", event(1));
    failing = 2;
    const second = s.courier.writeGlass(id, "event", event(2));
    const third = s.courier.writeGlass(id, "event", event(3));
    await Promise.all([second, third]);
    expect(await s.glassIn()).toEqual(["event#1", "event#2", "event#3"]);
    failing = 1;
    await s.courier.writeGlass(id, "fake_edit", { edit_id: "ada_first_tonight" });
    expect((await s.glassIn()).at(-1)).toBe("fake_edit");
    // Three failed tries in a row: the event is given up (its caller logs it) and the next one still goes.
    failing = 3;
    await expect(s.courier.writeGlass(id, "event", event(4))).rejects.toThrow(/no answer/);
    await s.courier.writeGlass(id, "event", event(5));
    expect((await s.glassIn()).slice(-1)).toEqual(["event#5"]);
  });

  test("a record the airlock refuses is not sent again, and once the resolve is queued a failed event is not retried", async () => {
    let failing = 0;
    const s = setup("demo", {
      wrapGlass: (fs) => ({ ...fs, write: async (p, d, o) => (p.startsWith(`${PATHS.glass.in}/`) && failing > 0 ? (failing--, Promise.reject(new Error("PUT …/fs/write: no answer within 3000 ms"))) : fs.write(p, d, o)) }),
    });
    const id = s.row.incident_id;
    s.courier.attachGlass(id, `bgx-glass-d-${id}`);
    await expect(s.courier.writeGlass(id, "event", { n: 0, type: "glass_born", at: T0.toISOString() })).rejects.toThrow(/refusing to write event/);
    expect(s.errors.filter((e) => e.includes("sent again"))).toEqual([]);
    failing = 1;
    const ev = s.courier.writeGlass(id, "event", event(1)).then(() => "written", (err: unknown) => (err as Error).message);
    const resolve = s.courier.writeGlass(id, "resolve", { by: "child_b", reason: "resolved" });
    expect(await ev).toMatch(/no answer/);
    await resolve;
    expect(await s.glassIn()).toEqual(["resolve"]);
  });

  test("V2R-08: when the glass goes, waiting events are dropped quietly and waiting control records are refused", async () => {
    const s = setup();
    const id = s.row.incident_id;
    s.courier.attachGlass(id, `bgx-glass-d-${id}`);
    const first = s.courier.writeGlass(id, "event", event(1));
    const waitingEvent = s.courier.writeGlass(id, "event", event(2));
    const waitingEdit = s.courier.writeGlass(id, "fake_edit", { edit_id: "ada_first_tonight" }).then(() => "written", (err: unknown) => (err as Error).message);
    s.courier.detachGlass(id);
    await expect(waitingEvent).resolves.toBeUndefined();
    expect(await waitingEdit).toBe(`fake_edit not written: the glass of ${id} is gone`);
    await first;
    expect(s.errors).toContain(`glass_in ${id}: 2 record(s) not written: the glass is gone`);
    expect(s.courier.glassAttached(id)).toBe(false);
    await expect(s.courier.writeGlass(id, "event", event(3))).rejects.toThrow(/no glass outbox/);
    expect(await s.glassIn()).toEqual(["event#1"]);
  });

  test("a glass item never waits on a desk write: a stalled desk rename leaves the glass's needs and roster handled", async () => {
    const desk = memFs(() => T0);
    let release = () => undefined as void;
    const stalled = new Promise<void>((r) => (release = r));
    const s = setup("demo", { deskFs: { ...desk, where: "stalled-desk", rename: async (a, b) => (await stalled, desk.rename(a, b)) } });
    const out = await s.glassOut();
    await out.write("needs", s.row.incident_id, needs);
    s.tick(2_100);
    await out.write("roster", s.row.incident_id, roster(["child_a", "child_b", "spouse"]));
    const polled = await Promise.race([s.courier.pollGlass(s.live()).then(() => "polled"), Bun.sleep(1_000).then(() => "stuck behind the desk")]);
    expect(polled).toBe("polled");
    expect(s.seen.glass.map((e) => e.kind)).toEqual(["needs", "roster"]);
    expect(s.courier.deskBacklog()).toBe(1);
    release();
    await s.courier.deskIdle();
    expect(s.courier.deskBacklog()).toBe(0);
    const { items } = await createInbox({ fs: desk, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => i.kind)).toEqual(["needs"]);
  });

  test("V2S-02: a read that fails mid-poll loses nothing: the next poll reads again from the ops.db cursor", async () => {
    let failRead = 0;
    const s = setup("demo", { wrapGlass: (fs) => ({ ...fs, read: async (p) => (failRead > 0 && p.includes("-000002-") ? (failRead--, Promise.reject(new Error("GET fs/read: no answer within 5000 ms"))) : fs.read(p)) }) });
    const out = await s.glassOut();
    await out.write("status", s.row.incident_id, status());
    s.tick(2_100);
    await out.write("needs", s.row.incident_id, needs);
    failRead = 1;
    await expect(s.courier.pollGlass(s.live())).rejects.toThrow(/no answer/);
    expect(s.seen.glass).toEqual([]);
    await s.courier.pollGlass(s.live());
    expect(s.seen.glass.map((e) => e.kind)).toEqual(["status", "needs"]);
    expect(s.ops.cursor(`glass:${s.row.incident_id}`)).toMatchObject({ seq: 2 });
    // Both polls told the runtime (its first-status deadline is checked there), the failed one too.
    expect(s.seen.polled).toEqual([s.row.incident_id, s.row.incident_id]);
  });
});

const logisticsAnswer = (n: number): BodiesByDirection["desk_out"]["logistics_answer"] => ({
  query_id: `l-0333-${String(n).padStart(3, "0")}`,
  need: "pharmacy_24h",
  place: "hosp_02",
  source: "memory",
  latency_ms: 490,
  cost_usd: 0,
  answer: null,
  actor: null,
  recipe: null,
  kind: "places",
  candidates: [],
});

describe("desk_out batches", () => {
  test("a read that fails now and then costs only its small batch: a 20-file backlog still arrives (with 50 per poll, none ever did)", async () => {
    const desk = memFs(() => T0);
    let reads = 0;
    const flaky: SpriteFs = { ...desk, where: "flaky-desk", read: async (p) => (++reads % 12 === 0 ? Promise.reject(new Error("GET …/hg-dev/fs/read: no answer within 5000 ms")) : desk.read(p)) };
    const s = setup("demo", { deskFs: flaky });
    const out = await createOutbox({ fs: desk, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.6) });
    for (let n = 1; n <= 20; n++) await out.write("logistics_answer", null, logisticsAnswer(n));
    for (let poll = 0; poll < 10 && s.seen.desk.length < 20; poll++) await s.courier.pollDesk().catch(() => undefined);
    expect(s.seen.desk).toHaveLength(20);
    expect(s.ops.cursor("desk")).toEqual({ epoch: out.epoch, seq: 20 });
  });
});

describe("desk_out decisions", () => {
  test("splitDecisions drops only the bad decision (a recipient outside the family), and an AUTO outside allow_auto ∩ needs", async () => {
    const s = setup();
    s.ops.putNeeds(s.row.incident_id, needs);
    const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.2) });
    const id = s.row.incident_id;
    await desk.write("decisions", id, { decisions: [ask(id, 1, ["child_b"]), ask(id, 2, ["self"]), autoNotify(id, 3)] });
    await s.courier.pollDesk();
    expect(s.seen.desk).toEqual([{ kind: "decisions", decisions: [`d-${id}-001`] }]);
    const crossings = s.events.filter((e) => e.type === "airlock").map((e) => e.payload.crossing as { verdict: string; issues: string[] });
    expect(crossings.map((c) => c.verdict)).toEqual(["pass", "reject", "reject"]);
    expect(crossings[1]!.issues[0]).toContain(`d-${id}-002`);
    expect(crossings[2]!.issues[0]).toContain("allow_auto");
  });

  test("decisions for an incident this door does not have live are refused", async () => {
    const s = setup();
    transition(s.ops, s.row.incident_id, "resolving");
    transition(s.ops, s.row.incident_id, "resolved");
    const desk = await createOutbox({ fs: s.deskFs, dir: PATHS.desk.out, direction: "desk_out", epoch: newEpoch(T0.getTime(), () => 0.2) });
    await desk.write("decisions", s.row.incident_id, { decisions: [ask(s.row.incident_id, 1, ["child_b"])] });
    await s.courier.pollDesk();
    expect(s.seen.desk).toEqual([]);
    expect(verdicts(s.events)).toEqual(["decisions:reject"]);
  });

  test("desk polling: on while an incident is live, for 60 s after a desk write, otherwise off", async () => {
    const s = setup();
    expect(s.courier.deskPolling()).toBe(true);
    transition(s.ops, s.row.incident_id, "resolving");
    transition(s.ops, s.row.incident_id, "resolved");
    expect(s.courier.deskPolling()).toBe(false);
    await s.courier.writeDesk("labels", null, { deck_id: "deck-01", by: "child_a", labels: [{ item_id: "i-01-001", label: "yes" }] });
    expect(s.courier.deskPolling()).toBe(true);
    await s.courier.deskIdle();
    s.tick(DESK_AFTER_WRITE_MS + 1);
    expect(s.courier.deskPolling()).toBe(false);
  });
});

describe("audiences (I-27)", () => {
  test("a drill's crossings go to incident:<id> only and its ledger rows are family-scoped", async () => {
    const s = setup("drill");
    const out = await s.glassOut();
    await out.write("status", s.row.incident_id, status());
    const before = ledger().recent(1).at(-1)?.id ?? 0;
    await s.courier.pollGlass(s.live());
    const airlock = s.events.filter((e) => e.type === "airlock");
    expect(airlock.map((e) => e.audience)).toEqual([`incident:${s.row.incident_id}`]);
    const rows = ledger().recent(50, "airlock").filter((r) => r.id > before);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => Object.keys(r.data as object)[0] === "family")).toBe(true);
  });
});
