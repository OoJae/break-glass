/**
 * The demo birth budget's inputs (SEC-12, src/door/budget.ts): its env vars and defaults, every create the runtime
 * sends kept in ops.db (any mode, one per attempt), and the creates the door's ledger recorded before ops.db kept them.
 * The route's behaviour (12 per hour, 100 per UTC day, the reserve, real and drill never limited) is in door.api.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { importLedgerCreations } from "../src/door/budget.ts";
import { DEMO_BUDGET_DEFAULTS, demoBudgetFromEnv, doorConfigFromEnv } from "../src/door/config.ts";
import { openIncident } from "../src/door/incidents.ts";
import { openOps } from "../src/door/opslog.ts";
import { ledgerData, type LedgerPublicPayloads } from "../src/shared/contracts.ts";
import { TEST_CAPABILITY, TEST_PIN } from "./fixtures/door/families.ts";
import { T0, setup } from "./fixtures/door/runtime.ts";

describe("the demo budget's env vars", () => {
  test("defaults 12 per hour, 100 per UTC day, a reserve of 200 of 1000 creations; each is overridable and checked", () => {
    expect(doorConfigFromEnv({ BG_MODE: "dev" }).demoBudget).toEqual({ ...DEMO_BUDGET_DEFAULTS, mintedAtMs: null });
    expect(DEMO_BUDGET_DEFAULTS).toEqual({ perHour: 12, perDay: 100, reserve: 200, tokenCreations: 1000 });
    const env = { BG_DEMO_PER_HOUR: "4", BG_DEMO_PER_DAY: "30", BG_DEMO_RESERVE: "300", BG_TOKEN_CREATIONS: "990", BG_TOKEN_MINTED_AT: "2026-11-29T06:24:26Z" };
    expect(demoBudgetFromEnv(env, { transport: "cli" })).toEqual({ perHour: 4, perDay: 30, reserve: 300, tokenCreations: 990, mintedAtMs: Date.parse("2026-11-29T06:24:26Z") });
    expect(() => demoBudgetFromEnv({ BG_DEMO_PER_HOUR: "-1" }, { transport: "cli" })).toThrow("BG_DEMO_PER_HOUR=-1");
    expect(() => demoBudgetFromEnv({ BG_TOKEN_CREATIONS: "0" }, { transport: "cli" })).toThrow("BG_TOKEN_CREATIONS=0");
    expect(() => demoBudgetFromEnv({ BG_TOKEN_MINTED_AT: "yesterday" }, { transport: "cli" })).toThrow("BG_TOKEN_MINTED_AT=yesterday");
  });

  test("with the restricted token the mint time defaults to the token file's mtime (it is never read)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-budget-token-"));
    const file = join(dir, "token");
    writeFileSync(file, "not a token");
    const minted = new Date("2026-11-29T06:24:26Z");
    utimesSync(file, minted, minted);
    expect(demoBudgetFromEnv({ BG_TOKEN_FILE: file }, { transport: "token" }).mintedAtMs).toBe(minted.getTime());
    expect(demoBudgetFromEnv({ BG_TOKEN_FILE: join(dir, "missing") }, { transport: "token" }).mintedAtMs).toBeNull();
    expect(demoBudgetFromEnv({ BG_TOKEN_FILE: file }, { transport: "cli" }).mintedAtMs).toBeNull();
  });
});

describe("creates kept in ops.db", () => {
  test("every create the runtime sends is kept, whatever its mode or answer: a 503'd attempt and its retry, a demo and a drill", async () => {
    const s = setup();
    let failed = false;
    s.fake.on((c) => {
      if (c.op === "create" && !failed) {
        failed = true;
        throw Object.assign(new Error("HTTP 503"), { status: 503 });
      }
      return undefined;
    });
    const demo = await s.post("/api/demo", { demo_pin: "4242" });
    await s.runtime.pending();
    const id = demo.incident_id as string;
    expect(s.ops.incident(id)?.glass).toBe(`bgx-glass-d-${id}-2`);
    expect(s.ops.creationsSince(0)).toBe(2);
    // Kept by name: the same create is never counted twice.
    expect(s.ops.noteCreation({ sprite: `bgx-glass-d-${id}`, mode: "demo", incident_id: id, at_ms: T0.getTime() })).toBe(false);
    expect(s.ops.noteCreation({ sprite: `bgx-glass-d-${id}-2`, mode: "demo", incident_id: id, at_ms: T0.getTime() })).toBe(false);
    s.tick(60_000);
    const drill = await s.post("/api/scan", { cap: TEST_CAPABILITY, pin: TEST_PIN, drill: true });
    await s.runtime.pending();
    expect(s.ops.noteCreation({ sprite: `bgx-glass-r-${drill.incident_id as string}`, mode: "drill", incident_id: drill.incident_id as string, at_ms: 0 })).toBe(false);
    expect(s.ops.creationsSince(0)).toBe(3);
    expect(s.ops.creationsSince(T0.getTime() + 1)).toBe(1);
  });

  test("the creates the ledger recorded before ops.db kept them are imported once (both scopes, create rows only)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-budget-ledger-"));
    const ledger = new Ledger(join(dir, "ledger.db"));
    const ops = openOps(join(dir, "ops.db"));
    const drill = openIncident(ops, { mode: "drill", familyId: "fam-test01", situation: "er_visit", kind: "dev", now: T0 });
    const row = (incident_id: string, sprite: string, step: LedgerPublicPayloads["birth"]["step"]): LedgerPublicPayloads["birth"] => ({ incident_id, sprite, step, attempt: 1, ms: 300, t_ms: 300, ok: true, error: null });
    ledger.record({ kind: "birth", actor: "door", summary: "birth create", data: ledgerData("public", row("800101", "bgx-glass-d-800101", "create")) });
    ledger.record({ kind: "birth", actor: "door", summary: "birth egress_set", data: ledgerData("public", row("800101", "bgx-glass-d-800101", "egress_set")) });
    ledger.record({ kind: "birth", actor: "door", summary: "birth create", data: ledgerData("family", row(drill.incident_id, `bgx-glass-r-${drill.incident_id}`, "create")) });
    ledger.record({ kind: "birth", actor: "door", summary: "birth create", data: ledgerData("family", row(drill.incident_id, `bgx-glass-r-${drill.incident_id}-2`, "create")) });
    ledger.record({ kind: "page", actor: "door", summary: "not a birth", data: null });
    expect(importLedgerCreations(ops, ledger.db)).toBe(3);
    expect(ops.creationsSince(0)).toBe(3);
    expect(importLedgerCreations(ops, ledger.db)).toBe(0);
    expect(ops.creationsSince(0)).toBe(3);
  });
});
