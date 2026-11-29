import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { copyDoorLedger } from "../src/cli/door-ledger.ts";
import { DOOR_ENV_FILE } from "../src/cli/door.ts";
import { labelLinkArgs, labelLinksOnDoor } from "../src/cli/labels.ts";
import { main } from "../src/cli/main.ts";
import { oneBirth, summarize, takeSlot, type DoorHttp } from "../src/cli/soak.ts";
import { pushUsage, startOfDay, usageSnapshot } from "../src/cli/usage.ts";
import { verifyAccess } from "../src/cli/verify.ts";
import { readLedger, rowsOf } from "../src/cli/ledger-rows.ts";
import { ledgerData, PATHS, V, type AccessRow } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, memIo, sprite } from "./fixtures/cli/fakes.ts";

const NOW = new Date("2026-11-29T10:30:00.000Z");
const tmp = () => mkdtempSync(join(tmpdir(), "bg-ops-"));
const refused = `{"error":"sprite name must start with 'bgx-glass-'"}`;
const rowsOfAccess = (db: string) => rowsOf(readLedger(db), "access").map((r) => r.payload.status);

function ledgerWith(rows: Array<{ kind: "access" | "birth"; payload: unknown }>): string {
  const db = join(tmp(), "ledger.db");
  const L = new Ledger(db);
  for (const r of rows) L.record({ kind: r.kind, actor: "door", summary: r.kind, data: ledgerData("public", r.payload as never) });
  L.db.close();
  return db;
}
const access = (incident_id: string, caller: AccessRow["caller"], sprite: string | null, phase: AccessRow["phase"], status: number, body = refused) => ({
  kind: "access" as const,
  payload: { incident_id, caller, sprite, phase, status, body, at: NOW.toISOString() },
});

describe("verify-access", () => {
  test("refused → 200 → refused and the glass gone: I-1 holds; the laptop door's status-0 rows are not judged", async () => {
    const db = ledgerWith([
      access("800500", "door", null, "before", 0, "laptop: not a Sprite"),
      access("800500", "desk", "hg-dev", "before", 403),
      access("800500", "glass", "bgx-glass-d-800500", "during", 200, "Break Glass Agent"),
      access("800500", "desk", "hg-dev", "after", 403),
    ]);
    const v = await verifyAccess(fakeFleet({ sprites: [sprite("hg-dev")] }), db, "800500");
    expect(v.ok).toBe(true);
    expect(v.lines).toContain("  window: refused → 200 → refused (I-1 holds)");
    expect(v.lines.at(-1)).toBe("  glass: gone (no bgx-glass-?-800500 Sprite)");
  });

  test("a glass still alive, or no 200 during, fails", async () => {
    const db = ledgerWith([access("800501", "desk", "hg-dev", "before", 403), access("800501", "glass", "bgx-glass-d-800501", "during", 404), access("800501", "desk", "hg-dev", "after", 403)]);
    const v = await verifyAccess(fakeFleet({ sprites: [sprite("bgx-glass-d-800501")] }), db, "800501");
    expect(v.ok).toBe(false);
    expect(v.lines).toContain("  window: NOT refused → 200 → refused");
    expect(v.lines.at(-1)).toBe("  glass: bgx-glass-d-800501 still exists");
    expect((await verifyAccess(fakeFleet(), db, "999999")).ok).toBe(false);
  });

  test("Setup A copies bg-door's ledger with its WAL through the fleet, folds the WAL in, and reads it read-only", async () => {
    // a live door's ledger: WAL mode, with rows still in ledger.db-wal (no checkpoint yet)
    const live = tmp();
    const L = new Ledger(join(live, "ledger.db"));
    L.db.exec("PRAGMA wal_autocheckpoint=0");
    L.record({ kind: "access", actor: "door", summary: "access", data: ledgerData("public", access("800500", "glass", "bgx-glass-d-800500", "during", 200, "Break Glass Agent").payload as AccessRow) });
    const fleet = fakeFleet({ sprites: [sprite("bg-door")] });
    for (const f of ["ledger.db", "ledger.db-wal", "ledger.db-shm"]) if (existsSync(join(live, f))) fleet.files.set(`bg-door:${PATHS.door.agentHome}/${f}`, new Uint8Array(readFileSync(join(live, f))));
    L.db.close();
    expect(fleet.files.has(`bg-door:${PATHS.door.agentHome}/ledger.db-wal`)).toBe(true);
    const copy = await copyDoorLedger(fleet, tmp());
    expect(rowsOfAccess(copy.path)).toEqual([200]);
    copy.cleanup();
    expect(existsSync(copy.path)).toBe(false);
    expect(fleet.calls.every((c) => c.ctx.path!.startsWith(PATHS.door.root))).toBe(true);
  });
});

describe("usage --push", () => {
  const RAW = { start: "2026-11-29T00:00:00Z", usage: [{ cpu_time_sec: 0.0, storage_byte_sec: 0.0, last_recorded_at: "2026-11-29T10:04:30.000Z" }] };

  test("the snapshot is V.usage, says why the bill is an estimate, and is read back on bg-door", async () => {
    const snap = usageSnapshot(RAW, "2026-11-29T00:00:00Z", NOW);
    expect(V.usage.check(snap).ok).toBe(true);
    expect(snap).toMatchObject({ as_of: "2026-11-29T10:04:30.000Z", cpu_time_sec: 0, storage_byte_sec: 0 });
    expect(snap.note).toContain("estimate");
    const fleet = { ...fakeFleet({ sprites: [sprite("bg-door")] }), usage: async () => RAW };
    const r = await pushUsage(fleet, startOfDay(NOW), NOW);
    expect(r.readBack).toBe(true);
    expect(fleet.calls.map((c) => [c.op, c.ctx.path])).toEqual([
      ["fs_write", PATHS.door.usage],
      ["fs_read", PATHS.door.usage],
    ]);
    expect(usageSnapshot({ usage: [{ cpu_time_sec: 12.5, storage_byte_sec: 3 }] }, "2026-11-29T00:00:00Z", NOW)).toMatchObject({ cpu_time_sec: 12.5, note: null, as_of: NOW.toISOString() });
  });

  test("the command needs --push", async () => {
    expect(await main(["usage"], memIo())).toBe(2);
  });
});

describe("label-links", () => {
  test("on bg-door: door.js label-links in the door's home, with a valid deck and role only", async () => {
    const fleet = fakeFleet({ sprites: [sprite("bg-door")], exec: () => execOk("label link for child_a on deck-01: <signed link>\n") });
    const r = await labelLinksOnDoor(fleet, labelLinkArgs("deck-01", "child_a"));
    expect(r.code).toBe(0);
    const ex = fleet.calls.find((c) => c.op === "exec")!;
    expect(ex.name).toBe("bg-door");
    expect(ex.ctx.argv).toEqual(["bash", "-c", `set -a && . ${DOOR_ENV_FILE} && exec ${PATHS.bun} run ${PATHS.door.bundle} label-links --deck deck-01 --role child_a`]);
    expect(() => labelLinkArgs("deck-1", "child_a")).toThrow("deck id");
    expect(() => labelLinkArgs("deck-01", "uncle_bob")).toThrow("--role must be one of");
  });
});

describe("soak", () => {
  test("the slot lock is a directory we made, with an owner file; a second taker is refused; release removes it", () => {
    const lock = join(tmp(), "A");
    const release = takeSlot(lock, "W5 soak", NOW);
    expect(readFileSync(join(lock, "owner"), "utf8")).toContain("W5 soak pid");
    expect(() => takeSlot(lock, "someone else", NOW)).toThrow("slot A is taken (W5 soak pid");
    release();
    expect(existsSync(lock)).toBe(false);
  });

  test("one birth: POST /api/demo, live, resolve with the demo token, resolved, glass gone; a 429 waits retry_after_s", async () => {
    const fleet = fakeFleet({ sprites: [] });
    let state = "birthing";
    const calls: string[] = [];
    let demos = 0;
    const http: DoorHttp = {
      async post(path, body) {
        calls.push(`POST ${path} ${JSON.stringify(body)}`);
        if (path === "/api/demo") {
          if (demos++ === 0) return { status: 429, json: { error: "queue_full", retry_after_s: 3 } };
          fleet.sprites.set("bgx-glass-d-800600", sprite("bgx-glass-d-800600"));
          return { status: 200, json: { incident_id: "800600", token: "tok.sig", queue_position: 0 } };
        }
        state = "resolving";
        return { status: 202, json: { ok: true } };
      },
      async get(path) {
        calls.push(`GET ${path}`);
        if (state === "birthing") state = "live";
        else if (state === "resolving") {
          state = "resolved";
          fleet.sprites.delete("bgx-glass-d-800600");
        }
        return { status: 200, json: { state } };
      },
    };
    const waits: number[] = [];
    const r = await oneBirth({ http, fleet, sleep: async (ms) => void waits.push(ms), now: () => NOW, log: () => {} }, "4242");
    expect(r).toEqual({ incident_id: "800600", ok: true, detail: "resolved, glass gone" });
    expect(waits[0]).toBe(3000);
    expect(calls).toContain('POST /api/incidents/800600/resolve {"token":"tok.sig"}');
    expect(calls[0]).toBe('POST /api/demo {"demo_pin":"4242"}');
  });

  test("the summary comes from the door's ledger: confirm_404 rows and nearest-rank PIN → ER sheet", async () => {
    const birth = (id: string, step: string, t_ms: number) => ({ kind: "birth" as const, payload: { incident_id: id, sprite: `bgx-glass-d-${id}`, step, attempt: 1, ms: 100, t_ms, ok: true, error: null } });
    const db = ledgerWith([birth("800701", "er_sheet", 6200), birth("800701", "confirm_404", 70000), birth("800702", "er_sheet", 5100), birth("800702", "confirm_404", 69000), birth("800703", "er_sheet", 9400), birth("800703", "confirm_404", 71000), birth("800999", "er_sheet", 1000)]);
    const s = await summarize(fakeFleet({ sprites: [sprite("bgx-glass-d-800999")] }), db, ["800701", "800702", "800703"], 3);
    // er_sheet 5.1, 6.2, 9.4 s → p50 rank 2 = 6.2, p95 rank 3 = 9.4; 800999 is not one of ours
    expect(s).toEqual({ births: 3, ok: 3, confirmed404: 3, erSheetP50: 6.2, erSheetP95: 9.4, glassesLeft: [] });
  });

  test("N is 1..60 and the slot is A", async () => {
    expect(await main(["soak", "--births", "61", "--slot", "A"], memIo())).toBe(2);
    expect(await main(["soak", "--births", "3", "--slot", "B"], memIo())).toBe(2);
  });
});
