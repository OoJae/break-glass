/**
 * Birth over a fake Fleet (src/door/birth.ts): §6 order with egress set and read back before the first write (I-2),
 * no privileges POST on a glass (measured, docs/facts/w1-token-ops.md §4), every service hardened (I-24), retries
 * under -2 after a read-back mismatch or a create 5xx, registry-phase for demos only (I-30), demos never on -r- or the
 * family's binder (I-20), the 60 s deadline, and birth ledger rows scoped by mode.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import { birth, incidentTemplate, type BirthInput } from "../src/door/birth.ts";
import { openIncident } from "../src/door/incidents.ts";
import { openOps } from "../src/door/opslog.ts";
import { createInbox } from "../src/shared/airlock-io.ts";
import {
  FIXED_COMMANDS,
  GLASS_EGRESS,
  PATHS,
  V,
  incidentIssues,
  isHardened,
  validateLedgerData,
  type IncidentMode,
  type ShelfBackend,
  type TimelineEvent,
} from "../src/shared/contracts.ts";
import { demoFamily, testFamily } from "./fixtures/door/families.ts";
import { fakeFleet, type Call } from "./fixtures/door/fake-fleet.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-birth-ledger-"));
const T0 = new Date("2026-11-29T08:07:16Z");

function setup(mode: IncidentMode, shelf: ShelfBackend = "off") {
  const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-birth-")), "ops.db"));
  const family = mode === "demo" ? demoFamily() : testFamily();
  const row = openIncident(ops, { mode, familyId: family.family_id, situation: "er_visit", kind: "dev", now: T0 });
  let n = 0;
  const ev = (type: TimelineEvent["type"], extra: Partial<TimelineEvent> = {}): TimelineEvent => ({ n: ++n, type, at: T0.toISOString(), ...extra });
  const input: BirthInput = {
    incident: incidentTemplate({ row, family, box: "fake", connectionId: null, shelf }),
    bundle: new TextEncoder().encode("// glass.js stub"),
    fakeSeed: mode === "demo" ? new TextEncoder().encode('{"v":1}') : null,
    queued: [ev("incident_opened"), ev("page_sent", { role: "child_b" })],
    event: (type, at) => ev(type, { at: at.toISOString() }),
    pinAtMs: T0.getTime() - 100,
  };
  return { ops, row, input, fake: fakeFleet({ now: () => T0 }) };
}
const index = (calls: Call[], pred: (c: Call) => boolean) => calls.findIndex(pred);

describe("birth order (§6)", () => {
  test("create → egress set → read-back → writes → hardened service; no privileges POST on a glass", async () => {
    const { row, input, fake } = setup("demo");
    const r = await birth(input, { fleet: fake.fleet, now: () => T0 });
    expect(r.ok).toBe(true);
    const name = `bgx-glass-d-${row.incident_id}`;
    const ops = fake.calls.map((c) => `${c.op}${c.kind ? `:${c.kind}` : ""}`);
    expect(ops[0]).toBe("create");
    const set = index(fake.calls, (c) => c.op === "policy_set" && c.kind === "network");
    const get = index(fake.calls, (c) => c.op === "policy_get" && c.kind === "network");
    const firstWrite = index(fake.calls, (c) => c.op === "fs_write");
    const service = index(fake.calls, (c) => c.op === "service_put");
    expect(0 < set && set < get && get < firstWrite && firstWrite < service).toBe(true);
    expect(fake.calls.filter((c) => c.op === "policy_set" && c.kind === "privileges")).toEqual([]);
    const def = fake.calls[service]!.def!;
    expect(isHardened(def)).toBe(true);
    expect(def.args.slice(-4)).toEqual([PATHS.bun, "run", PATHS.glass.bundle, "serve"]);
    expect(fake.sprites.get(name)!.policies.network).toEqual({ rules: GLASS_EGRESS });
    const incident = JSON.parse(fake.file(name, PATHS.glass.incident)!);
    expect([...V.incident.check(incident).issues, ...incidentIssues(incident)]).toEqual([]);
    expect(incident).toMatchObject({ sprite: name, mode: "demo", box: { backend: "fake", root: "Demo Family", connection_id: null }, fake_edits: ["ada_first_tonight", "mom_new_med_note", "ben_approves_proposal"] });
    expect(fake.file(name, PATHS.glass.bundle)).toBe("// glass.js stub");
    expect(fake.file(name, PATHS.glass.fakeSeed)).toBe('{"v":1}');
    if (r.ok) expect(r.incident.bundle_sha256).toMatch(/^[0-9a-f]{64}$/);
    const { fleetFs } = await import("../src/core/fleet.ts");
    const { items } = await createInbox({ fs: fleetFs(fake.fleet, name), dir: PATHS.glass.in, direction: "glass_in" }).poll();
    expect(items.map((i) => (i.result.ok ? (i.result.value.body as TimelineEvent).type : "reject"))).toEqual(["incident_opened", "page_sent", "glass_born", "egress_locked"]);
  });

  test("a read-back mismatch destroys the glass and retries under -2 (I-2)", async () => {
    const { row, input, fake } = setup("drill");
    let first = true;
    fake.on((c) => (c.op === "policy_get" && first ? ((first = false), { rules: [{ domain: "*", action: "allow" }] }) : undefined));
    const r = await birth(input, { fleet: fake.fleet, now: () => T0 });
    expect(r).toMatchObject({ ok: true, sprite: `bgx-glass-r-${row.incident_id}-2`, attempt: 2 });
    expect(fake.calls.filter((c) => c.op === "destroy").map((c) => c.sprite)).toEqual([`bgx-glass-r-${row.incident_id}`]);
    expect(fake.calls.filter((c) => c.op === "fs_write" && c.sprite === `bgx-glass-r-${row.incident_id}`)).toEqual([]);
  });

  test("a create 5xx moves to the next attempt without a destroy; a 409 destroys first", async () => {
    const a = setup("demo");
    let n = 0;
    a.fake.on((c) => {
      if (c.op === "create" && n++ === 0) throw Object.assign(new Error("HTTP 503"), { status: 503 });
      return undefined;
    });
    const r = await birth(a.input, { fleet: a.fake.fleet, now: () => T0 });
    expect(r).toMatchObject({ ok: true, attempt: 2 });
    expect(a.fake.calls.filter((c) => c.op === "destroy")).toEqual([]);
    const b = setup("demo");
    await b.fake.fleet.create(`bgx-glass-d-${b.row.incident_id}`);
    const r2 = await birth(b.input, { fleet: b.fake.fleet, now: () => T0 });
    expect(r2).toMatchObject({ ok: true, attempt: 2 });
    expect(b.fake.calls.filter((c) => c.op === "destroy").map((c) => c.sprite)).toEqual([`bgx-glass-d-${b.row.incident_id}`]);
  });

  test("past the 60 s deadline the incident fails with its last error", async () => {
    const { input, fake } = setup("demo");
    let t = T0.getTime();
    fake.on((c) => {
      if (c.op === "create") {
        t += 31_000;
        throw Object.assign(new Error("HTTP 502"), { status: 502 });
      }
      return undefined;
    });
    const r = await birth(input, { fleet: fake.fleet, now: () => new Date(t) });
    expect(r).toMatchObject({ ok: false, error: "timeout" });
    expect(fake.calls.filter((c) => c.op === "create").length).toBe(2);
  });
});

describe("modes", () => {
  test("registry-phase: a demo runs install_ollama first and locks egress later; real and drill are refused before create (I-30)", async () => {
    const d = setup("demo", "registry-phase");
    expect((await birth(d.input, { fleet: d.fake.fleet, now: () => T0 })).ok).toBe(true);
    const install = index(d.fake.calls, (c) => c.op === "exec" && c.argv?.join(" ") === FIXED_COMMANDS.install_ollama.argv.join(" "));
    expect(install).toBeGreaterThan(0);
    expect(install).toBeLessThan(index(d.fake.calls, (c) => c.op === "fs_write"));
    expect(d.fake.calls.filter((c) => c.op === "policy_set")).toEqual([]);
    for (const mode of ["real", "drill"] as const) {
      const x = setup(mode, "registry-phase");
      const r = await birth(x.input, { fleet: x.fake.fleet, now: () => T0 });
      expect(r).toMatchObject({ ok: false, error: "other" });
      expect(r.ok ? "" : r.detail).toContain("registry-phase is not allowed");
      expect(x.fake.calls).toEqual([]);
    }
  });

  test("a demo gets a -d- glass and can never get the family's binder (I-20)", async () => {
    const { input, fake } = setup("demo");
    const forged: BirthInput = { ...input, incident: { ...input.incident, box: { ...input.incident.box, root: "Family Binder" } } };
    const r = await birth(forged, { fleet: fake.fleet, now: () => T0 });
    expect(r).toMatchObject({ ok: false, error: "other" });
    expect(fake.calls).toEqual([]);
    const ok = await birth(input, { fleet: fake.fleet, now: () => T0 });
    expect(ok.ok && ok.sprite.startsWith("bgx-glass-d-")).toBe(true);
  });

  test("birth ledger rows: family-scoped for a drill, public for a demo, and valid", async () => {
    const drill = setup("drill");
    await birth(drill.input, { fleet: drill.fake.fleet, now: () => T0 });
    const demo = setup("demo");
    await birth(demo.input, { fleet: demo.fake.fleet, now: () => T0 });
    const rows = ledger().recent(500, "birth");
    const of = (prefix: string) => rows.filter((r) => JSON.stringify(r.data).includes(`"sprite":"${prefix}`));
    const drillRows = of(`bgx-glass-r-${drill.row.incident_id}`);
    const demoRows = of(`bgx-glass-d-${demo.row.incident_id}`);
    expect(drillRows.length).toBeGreaterThan(0);
    expect(drillRows.every((r) => Object.keys(r.data as object)[0] === "family")).toBe(true);
    expect(demoRows.every((r) => Object.keys(r.data as object)[0] === "public")).toBe(true);
    for (const r of [...drillRows, ...demoRows]) expect(validateLedgerData("birth", r.data)).toEqual([]);
    expect(demoRows.slice(-5).map((r) => (r.data as { public: { step: string } }).public.step)).toEqual(["create", "egress_set", "egress_readback", "push", "service"]);
  });
});
