/**
 * The reaper with a fake clock (src/door/reaper.ts, I-12, I-13): own incidents past max age, closed incidents'
 * leftovers and earlier attempts; strays only after 30 minutes; never test ids, another door's id range, or a glass
 * whose age is unknown. Every deletion is a reap ledger row.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import { openIncident, transition } from "../src/door/incidents.ts";
import { openOps } from "../src/door/opslog.ts";
import { STRAY_MIN_AGE_MS, reapOnce, reapPlan, startReaper, type ReapAction } from "../src/door/reaper.ts";
import { validateLedgerData, type SpriteInfo } from "../src/shared/contracts.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-reaper-ledger-"));
const T0 = new Date("2026-11-29T08:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const g = (name: string, createdMs: number | null): SpriteInfo => ({ name, status: "running", created_at: createdMs === null ? "" : at(createdMs).toISOString(), url: null });
const opsAt = () => openOps(join(mkdtempSync(join(tmpdir(), "bg-reaper-")), "ops.db"));

describe("reapPlan", () => {
  test("own incidents: past max age, closed with a leftover glass, and an earlier attempt once birth is over", () => {
    const ops = opsAt();
    const old = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    transition(ops, old.incident_id, "paging", { glass: `bgx-glass-d-${old.incident_id}` });
    const closed = openIncident(ops, { mode: "drill", familyId: "fam-test01", situation: "er_visit", kind: "dev", now: T0 });
    transition(ops, closed.incident_id, "failed");
    const retried = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: at(60_000) });
    for (const s of ["paging", "birthing", "live"] as const) transition(ops, retried.incident_id, s, { glass: `bgx-glass-d-${retried.incident_id}-2` });
    const now = at(601_000);
    const plan = reapPlan(
      [
        g(`bgx-glass-d-${old.incident_id}`, 0),
        g(`bgx-glass-r-${closed.incident_id}`, 0),
        g(`bgx-glass-d-${retried.incident_id}`, 60_000),
        g(`bgx-glass-d-${retried.incident_id}-2`, 61_000),
      ],
      ops,
      "dev",
      now,
    );
    expect(plan.map((p) => [p.sprite, p.reason])).toEqual([
      [`bgx-glass-d-${old.incident_id}`, "max_age"],
      [`bgx-glass-r-${closed.incident_id}`, "resolved"],
      [`bgx-glass-d-${retried.incident_id}`, "orphan"],
    ]);
  });

  test("a glass being born is never an orphan; one within its max age stays", () => {
    const ops = opsAt();
    const r = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    transition(ops, r.incident_id, "paging");
    transition(ops, r.incident_id, "birthing");
    expect(reapPlan([g(`bgx-glass-d-${r.incident_id}-2`, 1000)], ops, "dev", at(5000))).toEqual([]);
  });

  test("strays: only after 30 minutes, only in this door's id range; never test ids or an unknown age", () => {
    const ops = opsAt();
    const late = STRAY_MIN_AGE_MS + 1;
    const glasses = [
      g("bgx-glass-r-spike1", 0),
      g("bgx-glass-d-800001", 0),
      g("bgx-glass-d-800002", late - 120_000),
      g("bgx-glass-r-1300", 0),
      g("bgx-glass-d-910001", 0),
      g("bgx-glass-d-920001-2", 0),
      g("bgx-glass-d-800003", null),
      g("bgx-glass-x", null),
    ];
    expect(reapPlan(glasses, ops, "dev", at(late)).map((p) => [p.sprite, p.reason])).toEqual([
      ["bgx-glass-r-spike1", "stray"],
      ["bgx-glass-d-800001", "stray"],
    ]);
    expect(reapPlan(glasses, ops, "prod", at(late)).map((p) => p.sprite)).toEqual(["bgx-glass-r-spike1", "bgx-glass-r-1300"]);
    // A throwaway door (the selftest) reaps no strays: its new ops.db knows no other door's incidents.
    expect(reapPlan(glasses, ops, "dev", at(late), false)).toEqual([]);
  });
});

describe("reapOnce", () => {
  test("deletes what the plan lists, confirms the 404, and writes reap rows scoped by mode", async () => {
    const ops = opsAt();
    const drill = openIncident(ops, { mode: "drill", familyId: "fam-test01", situation: "er_visit", kind: "dev", now: T0 });
    transition(ops, drill.incident_id, "failed");
    const fake = fakeFleet({ now: () => T0 });
    await fake.fleet.create(`bgx-glass-r-${drill.incident_id}`);
    await fake.fleet.create("bgx-glass-d-910001");
    const actions = await reapOnce({ fleet: fake.fleet, ops, idKind: "dev", now: () => at(60_000) });
    expect(actions).toEqual([{ sprite: `bgx-glass-r-${drill.incident_id}`, reason: "resolved", age_s: 60, incident_id: drill.incident_id, confirmed404: true }]);
    expect([...fake.sprites.keys()]).toEqual(["bgx-glass-d-910001"]);
    const row = ledger().recent(20, "reap").at(-1)!;
    expect(Object.keys(row.data as object)).toEqual(["family"]);
    expect(validateLedgerData("reap", row.data)).toEqual([]);
  });
});

describe("startReaper", () => {
  test("passes repeat while any glass exists and stop when none is left", async () => {
    const ops = opsAt();
    let now = T0.getTime();
    const fake = fakeFleet({ now: () => new Date(now) });
    for (const name of ["bgx-glass-r-spike7", "bgx-glass-d-910009"]) fake.sprites.set(name, { info: g(name, 0), files: new Map(), policies: {}, services: new Map() });
    now += STRAY_MIN_AGE_MS + 1;
    const reaped: ReapAction[] = [];
    const r = startReaper({ fleet: fake.fleet, ops, idKind: "dev", now: () => new Date(now), intervalMs: 5, onReap: (a) => reaped.push(...a), onError: (e) => { throw e; } });
    await Bun.sleep(40);
    expect(reaped.map((a) => a.sprite)).toEqual(["bgx-glass-r-spike7"]);
    await fake.fleet.destroy("bgx-glass-d-910009");
    await Bun.sleep(20);
    const lists = fake.calls.filter((c) => c.op === "list").length;
    await Bun.sleep(30);
    expect(fake.calls.filter((c) => c.op === "list").length).toBe(lists);
    r.stop();
  });

  test("V2S-03: poke(0) runs a pass now even with one due later (a leftover holds the slot); passes never overlap", async () => {
    const ops = opsAt();
    const fake = fakeFleet({ now: () => T0 });
    let inFlight = 0;
    let maxInFlight = 0;
    let lists = 0;
    const fleet = { ...fake.fleet, list: async (prefix?: string) => { inFlight++; lists++; maxInFlight = Math.max(maxInFlight, inFlight); await Bun.sleep(15); inFlight--; return fake.fleet.list(prefix); } };
    const r = startReaper({ fleet, ops, idKind: "dev", now: () => T0, intervalMs: 60_000, onReap: () => undefined, onError: (e) => { throw e; } });
    await Bun.sleep(80); // the first pass: no glass, so nothing is scheduled after it
    const afterFirst = lists;
    r.poke(); // after a birth: within the interval (60 s), not now
    await Bun.sleep(40);
    expect(lists).toBe(afterFirst);
    r.poke(0);
    r.poke(0);
    await Bun.sleep(5);
    r.poke(0); // while that pass runs: it follows it
    await Bun.sleep(200);
    expect(lists).toBeGreaterThanOrEqual(afterFirst + 3); // two passes (the first one, followed, skips its glass check)
    expect(maxInFlight).toBe(1);
    r.stop();
  });
});
