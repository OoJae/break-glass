/**
 * The door's state (src/door/opslog.ts, incidents.ts, lock.ts): ops.db, incident ids that never repeat, the state
 * machine, the glass slot (a real scan preempts a demo, I-20), door.lock and the desk lease (I-34).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncidentStateError, liveIncidents, openIncident, planSlot, transition } from "../src/door/incidents.ts";
import { LEASE_VALID_MS, acquireDoorLock, procIdentity, takeLease } from "../src/door/lock.ts";
import { openOps } from "../src/door/opslog.ts";
import { memFs } from "../src/shared/airlock-io.ts";
import { DEV_INCIDENT_RE, PATHS, PATTERNS, TEST_INCIDENT_RE, type DecisionRecord, type SpriteInfo } from "../src/shared/contracts.ts";

const T0 = new Date("2026-11-29T08:07:16Z");
const HAS_PROC = existsSync("/proc/self/stat");
const opsAt =() => openOps(join(mkdtempSync(join(tmpdir(), "bg-door-ops-")), "ops.db"));
const glass = (name: string): SpriteInfo => ({ name, status: "running", created_at: T0.toISOString(), url: null });

describe("ops.db", () => {
  test("incidents, cursors, glass_out counts, page ids and the first-answer-wins ASK", () => {
    const ops = opsAt();
    const row = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    ops.updateIncident(row.incident_id, { glass: `bgx-glass-d-${row.incident_id}`, t_er_sheet_ms: 6100 });
    expect(ops.incident(row.incident_id)).toMatchObject({ mode: "demo", state: "opening", glass: `bgx-glass-d-${row.incident_id}`, t_er_sheet_ms: 6100, max_age_s: 600 });
    ops.setCursor("glass:1207", { epoch: "00miqx1k0abc", seq: 4 });
    expect(ops.cursor("glass:1207")).toEqual({ epoch: "00miqx1k0abc", seq: 4 });
    expect(ops.cursor("desk")).toBeNull();
    expect(ops.glassOut("1207", "status")).toEqual({ n: 0, lastMs: null });
    ops.acceptGlassOut("1207", "status", 1000);
    ops.acceptGlassOut("1207", "status", 3000);
    expect(ops.glassOut("1207", "status")).toEqual({ n: 2, lastMs: 3000 });
    expect(ops.glassOut("1207", "needs")).toEqual({ n: 0, lastMs: null });
    expect([ops.nextPageId("1207"), ops.nextPageId("1207"), ops.nextPageId(null)]).toEqual(["p-1207-001", "p-1207-002", "p-sys-001"]);
    for (const id of ["p-1207-001", "p-sys-001"]) expect(id).toMatch(new RegExp(PATTERNS.pageId));
    const decision = { decision_id: "d-1207-001", step: "pet_care" } as DecisionRecord;
    ops.putAsk({ decision_id: "d-1207-001", incident_id: "1207", step: "pet_care", to_role: "child_b", page_id: "p-1207-003", verdict: null, decision });
    expect(ops.openAsks("1207").map((a) => a.decision_id)).toEqual(["d-1207-001"]);
    ops.readdressAsk("d-1207-001", "child_a", "p-1207-004");
    expect(ops.ask("d-1207-001")).toMatchObject({ to_role: "child_a", page_id: "p-1207-004" });
    expect(ops.answerAsk("d-1207-001", "yes")).toBe(true);
    expect(ops.answerAsk("d-1207-001", "no")).toBe(false);
    expect(ops.ask("d-1207-001")?.verdict).toBe("yes");
    expect(ops.openAsks("1207")).toEqual([]);
    const pending = { on_call: ["child_a", "child_b"] as const, plan_version: 6, edited_by: "child_a" as const, confirm_id: "d-1207-901" };
    ops.putRoster({ incident_id: "1207", on_call: ["child_b", "child_a"], plan_version: 5, pending: { ...pending, on_call: [...pending.on_call] } });
    expect(ops.roster("1207")).toEqual({ incident_id: "1207", on_call: ["child_b", "child_a"], plan_version: 5, pending: { ...pending, on_call: ["child_a", "child_b"] } });
  });
});

describe("incident ids never repeat (nextIncidentId)", () => {
  test("a dev door uses the 800000 floor, counts up, and a fresh ops.db in a later minute never reuses an id", () => {
    const ops = opsAt();
    const a = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 }).incident_id;
    const b = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 }).incident_id;
    expect(a).toMatch(DEV_INCIDENT_RE);
    expect(Number(b)).toBe(Number(a) + 1);
    const fresh = openIncident(opsAt(), { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: new Date(T0.getTime() + 120_000) }).incident_id;
    expect(Number(fresh)).toBeGreaterThan(Number(b));
    expect(TEST_INCIDENT_RE.test(a)).toBe(false);
  });

  test("a prod door uses the 1001 + minutes floor", () => {
    const id = openIncident(opsAt(), { mode: "real", familyId: "fam-test01", situation: "er_visit", kind: "prod", now: T0 }).incident_id;
    expect(id).toBe(String(1001 + 8 * 60 + 7));
  });
});

describe("the incident state machine", () => {
  test("opening → paging → birthing → live → resolving → resolved; a closed incident cannot go live again", () => {
    const ops = opsAt();
    const id = openIncident(ops, { mode: "drill", familyId: "fam-test01", situation: "er_visit", kind: "dev", now: T0 }).incident_id;
    for (const s of ["paging", "birthing", "live", "resolving", "resolved"] as const) transition(ops, id, s);
    expect(ops.incident(id)?.state).toBe("resolved");
    expect(() => transition(ops, id, "live")).toThrow(IncidentStateError);
    expect(liveIncidents(ops)).toEqual([]);
  });

  test("a failed incident can only be closed", () => {
    const ops = opsAt();
    const id = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 }).incident_id;
    transition(ops, id, "failed");
    expect(() => transition(ops, id, "birthing")).toThrow(IncidentStateError);
    expect(transition(ops, id, "resolved").state).toBe("resolved");
  });
});

describe("the glass slot (BG_MAX_GLASSES, I-20)", () => {
  test("free below the cap; a real or drill scan preempts this door's live demo glass; a demo waits", () => {
    const ops = opsAt();
    const demo = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    const name = `bgx-glass-d-${demo.incident_id}`;
    transition(ops, demo.incident_id, "paging", { glass: name });
    expect(planSlot(ops, "real", [], 1)).toEqual({ kind: "free" });
    expect(planSlot(ops, "real", [glass(name)], 1)).toEqual({ kind: "preempt", incident_id: demo.incident_id, glass: name });
    expect(planSlot(ops, "drill", [glass(name)], 1)).toEqual({ kind: "preempt", incident_id: demo.incident_id, glass: name });
    expect(planSlot(ops, "demo", [glass(name)], 1)).toEqual({ kind: "busy", glasses: [name] });
  });

  test("a real scan also preempts this door's drill glass; a drill never preempts a drill", () => {
    const ops = opsAt();
    const drill = openIncident(ops, { mode: "drill", familyId: "fam-test01", situation: "er_visit", kind: "dev", now: T0 });
    const name = `bgx-glass-r-${drill.incident_id}`;
    transition(ops, drill.incident_id, "paging", { glass: name });
    expect(planSlot(ops, "real", [glass(name)], 1)).toEqual({ kind: "preempt", incident_id: drill.incident_id, glass: name });
    expect(planSlot(ops, "drill", [glass(name)], 1).kind).toBe("busy");
  });

  test("a glass this door did not make is never preempted (another door's, or a builder's test glass)", () => {
    const ops = opsAt();
    expect(planSlot(ops, "real", [glass("bgx-glass-d-920001")], 1)).toEqual({ kind: "busy", glasses: ["bgx-glass-d-920001"] });
    expect(planSlot(ops, "real", [glass("bgx-glass-r-1300")], 1).kind).toBe("busy");
  });
});

describe("one door per home and per desk (I-34)", () => {
  test("door.lock: a live holder stops a second door; a stale one is replaced; release frees it", () => {
    const path = join(mkdtempSync(join(tmpdir(), "bg-door-lock-")), "state", "door.lock");
    const lock = acquireDoorLock(path, T0);
    expect(() => acquireDoorLock(path, T0)).toThrow(/another door/);
    lock.release();
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started_at: T0.toISOString() }));
    expect(() => acquireDoorLock(path, T0)).toThrow(/another door/);
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, started_at: T0.toISOString() }));
    acquireDoorLock(path, T0).release();
  });

  // Linux only (/proc): the lock names its process by boot id and start time, so a reused PID is not the old door.
  test.skipIf(!HAS_PROC)("door.lock on Linux: a reused PID or another boot is stale; the holder's own identity, or none, holds", () => {
    const path = join(mkdtempSync(join(tmpdir(), "bg-door-lock-")), "door.lock");
    const parent = procIdentity(process.ppid)!;
    expect(parent.boot_id).toMatch(/^[0-9a-f-]{36}$/);
    const write = (h: Record<string, unknown>) => writeFileSync(path, JSON.stringify({ started_at: T0.toISOString(), ...h }));
    write({ pid: process.ppid, ...parent });
    expect(() => acquireDoorLock(path, T0)).toThrow(/another door/);
    write({ pid: process.ppid });
    expect(() => acquireDoorLock(path, T0)).toThrow(/another door/);
    write({ pid: process.ppid, ...parent, proc_start: String(Number(parent.proc_start) + 1) });
    acquireDoorLock(path, T0).release();
    write({ pid: process.ppid, ...parent, boot_id: "00000000-0000-0000-0000-000000000000" });
    acquireDoorLock(path, T0).release();
    // This door's own PID left by an earlier process (an unclean stop, then PID reuse): replaced, not refused.
    write({ pid: process.pid, ...procIdentity(process.pid)!, proc_start: "1" });
    const lock = acquireDoorLock(path, T0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid, ...procIdentity(process.pid)! });
    expect(() => acquireDoorLock(path, T0)).toThrow(/another door/);
    lock.release();
  });

  test("desk lease: a second door refuses a live lease, takes an expired one, and a restarted door takes over its own", async () => {
    const fs = memFs(() => T0);
    const path = PATHS.desk.lease;
    expect((await takeLease(fs, path, { door: "bg-door", epoch: "e1" }, T0)).ok).toBe(true);
    const second = await takeLease(fs, path, { door: "laptop:mac:/home/x", epoch: "e2" }, new Date(T0.getTime() + 1000));
    expect(second).toMatchObject({ ok: false, holder: { door: "bg-door", epoch: "e1" } });
    expect((await takeLease(fs, path, { door: "bg-door", epoch: "e3" }, new Date(T0.getTime() + 2000))).ok).toBe(true);
    expect((await takeLease(fs, path, { door: "laptop:mac:/home/x", epoch: "e2" }, new Date(T0.getTime() + 2000 + LEASE_VALID_MS + 1))).ok).toBe(true);
  });
});
