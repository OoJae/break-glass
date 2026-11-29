import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { copyDoorLedger } from "../src/cli/door-ledger.ts";
import { DOOR_ENV_FILE } from "../src/cli/door.ts";
import { labelLinkArgs, labelLinksOnDoor } from "../src/cli/labels.ts";
import { main } from "../src/cli/main.ts";
import { GONE_WAIT_MS, PHASE_TIMEOUT_MS, runSoak, SLOT_HOLD_MAX_MS, summarize, takeSlot, type DoorHttp } from "../src/cli/soak.ts";
import { pushUsage, startOfDay, usageSnapshot } from "../src/cli/usage.ts";
import { verifyAccess } from "../src/cli/verify.ts";
import { readLedger, rowsOf } from "../src/cli/ledger-rows.ts";
import { ledgerData, PATHS, V, type AccessRow } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, memIo, sprite, type FakeFleet } from "./fixtures/cli/fakes.ts";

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

/** A fake clock: sleep moves it, and every sleep is recorded with whether the slot lock existed meanwhile. */
function clock(lock: string) {
  const c = { t: NOW.getTime(), sleeps: [] as Array<{ ms: number; locked: boolean }> };
  return { c, sleep: async (ms: number) => void (c.sleeps.push({ ms, locked: existsSync(lock) }), (c.t += ms)), now: () => new Date(c.t) };
}

/**
 * A laptop door over a fake fleet: one demo per client per 5 minutes (429 rate_limited, as src/door/api.ts), live after
 * `liveMs`, resolved after `resolvedMs`, its glass deleted at resolve unless `glassStays`; `failBirth` never goes live.
 * `postThrows`: POST /api/demo throws, either refused before it reaches the door or timing out after the door opened
 * the incident and started its glass.
 */
function fakeDoor(fleet: FakeFleet, c: { t: number }, o: { liveMs?: number; resolvedMs?: number; glassStays?: boolean; failBirth?: boolean; postThrows?: "refused" | "timeout" } = {}) {
  let last: number | null = null;
  let n = 0;
  const incidents = new Map<string, { state: string; since: number; opened: number }>();
  const calls: string[] = [];
  const http: DoorHttp = {
    async post(path, body) {
      calls.push(`POST ${path} ${JSON.stringify(body)}`);
      if (path === "/api/demo") {
        if (o.postThrows === "refused") throw Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" });
        if (last !== null && c.t - last < 300_000) return { status: 429, json: { error: "rate_limited", retry_after_s: Math.ceil((300_000 - (c.t - last)) / 1000) } };
        last = c.t;
        const id = String(800600 + ++n);
        incidents.set(id, { state: "birthing", since: c.t, opened: c.t });
        fleet.sprites.set(`bgx-glass-d-${id}`, sprite(`bgx-glass-d-${id}`));
        if (o.postThrows === "timeout") throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError", code: 23 });
        return { status: 200, json: { incident_id: id, token: "tok.sig", queue_position: 0 } };
      }
      const id = path.split("/")[3]!;
      incidents.set(id, { ...incidents.get(id)!, state: "resolving", since: c.t });
      return { status: 202, json: { ok: true } };
    },
    async get(path) {
      calls.push(`GET ${path}`);
      if (path === "/api/incidents") return { status: 200, json: [...incidents].map(([id, inc]) => ({ incident_id: id, mode: "demo", state: inc.state, opened_at: new Date(inc.opened).toISOString() })) };
      const id = /\/api\/incidents\/(\d+)/.exec(path)![1]!;
      const inc = incidents.get(id)!;
      if (inc.state === "birthing" && c.t - inc.since >= (o.liveMs ?? 40_000)) inc.state = o.failBirth ? "failed" : "live";
      if (inc.state === "resolving" && c.t - inc.since >= (o.resolvedMs ?? 20_000)) {
        inc.state = "resolved";
        if (!o.glassStays) fleet.sprites.delete(`bgx-glass-d-${id}`);
      }
      return { status: 200, json: { state: inc.state } };
    },
  };
  return { http, calls };
}

describe("soak", () => {
  test("the slot lock is a directory we made, with an owner file; a second taker is refused; release removes it", () => {
    const lock = join(tmp(), "A");
    const release = takeSlot(lock, "W5 soak", NOW);
    expect(readFileSync(join(lock, "owner"), "utf8")).toContain("W5 soak pid");
    expect(() => takeSlot(lock, "someone else", NOW)).toThrow("slot A is taken (W5 soak pid");
    release();
    expect(existsSync(lock)).toBe(false);
  });

  test("4 births against the door's 5-minute limit: one birth per hold, the waits unlocked, every hold under 15 minutes", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c);
    const run = await runSoak({ http: door.http, fleet, sleep, now, log: () => {}, lock }, "4242", 4);
    expect(run).toMatchObject({ ids: ["800601", "800602", "800603", "800604"], ok: 4, stuck: [], stopped: null });
    // the old single hold ran past 15 minutes here; each hold is now one birth (live 40 s, resolved 20 s later)
    expect(c.t - NOW.getTime()).toBeGreaterThan(SLOT_HOLD_MAX_MS);
    expect(run.longestHoldMs).toBeLessThan(2 * 60_000);
    const waits = c.sleeps.filter((s) => s.ms >= 60_000);
    expect(waits.length).toBe(3);
    expect(waits.every((s) => !s.locked)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(door.calls[0]).toBe('POST /api/demo {"demo_pin":"4242"}');
    expect(door.calls).toContain('POST /api/incidents/800601/resolve {"token":"tok.sig"}');
  });

  test("a glass that is not ours, or the lock held by someone else, is waited for before any POST", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [sprite("bgx-glass-d-912345")] });
    const { sleep, now } = clock(lock);
    const door = fakeDoor(fleet, { t: 0 });
    const lines: string[] = [];
    const run = await runSoak({ http: door.http, fleet, sleep, now, log: (l) => lines.push(l), lock }, "4242", 1);
    expect(run.stopped).toContain("slot A stayed busy for 15 min (a glass is alive: bgx-glass-d-912345)");
    expect(door.calls).toEqual([]);
    expect(existsSync(lock)).toBe(false);
    const release = takeSlot(lock, "W1 test glass", NOW);
    const busy = await runSoak({ http: door.http, fleet: fakeFleet({ sprites: [] }), sleep, now, log: () => {}, lock }, "4242", 1);
    expect(busy.stopped).toContain("slot A stayed busy for 15 min (slot A is taken (W1 test glass pid");
    expect(existsSync(lock)).toBe(true);
    release();
  });

  test("a failed birth whose glass stays alive: soak waits for it, destroys it, and releases only after the 404", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c, { failBirth: true });
    const lockedAtDestroy: boolean[] = [];
    const watched = { ...fleet, destroy: async (name: string) => (lockedAtDestroy.push(existsSync(lock)), fleet.destroy(name)) };
    const lines: string[] = [];
    const run = await runSoak({ http: door.http, fleet: watched, sleep, now, log: (l) => lines.push(l), lock }, "4242", 3);
    expect(run).toMatchObject({ ids: ["800601"], ok: 0, stuck: [], stopped: "birth 1 failed" });
    expect(lines).toContain("birth 1/3: incident 800601: FAILED (never live (failed))");
    expect(lines).toContain(`  bgx-glass-d-800601: still alive after ${GONE_WAIT_MS / 1000} s, destroyed by soak: 404 confirmed`);
    expect(lockedAtDestroy).toEqual([true]);
    expect(fleet.sprites.size).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("a glass whose 404 cannot be confirmed keeps the lock, and soak names it", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c, { glassStays: true });
    const stalled = { ...fleet, destroy: async () => ({ status: 0, confirmed404: false, ms: 3000 }) };
    const run = await runSoak({ http: door.http, fleet: stalled, sleep, now, log: () => {}, lock }, "4242", 2);
    expect(run.ok).toBe(0); // resolved, but the glass was still there
    expect(run.stuck).toEqual(["bgx-glass-d-800601"]);
    expect(run.stopped).toBe(`bgx-glass-d-800601 not confirmed gone: slot A stays taken (${lock})`);
    expect(existsSync(lock)).toBe(true);
    expect(run.longestHoldMs).toBeLessThan(SLOT_HOLD_MAX_MS);
  });

  test("a list that stalls while soak waits for the glass, and a destroy not confirmed once, are tried again; then the lock goes back", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c);
    // lists 1-2 are the hold's and the resolve's; 3 and 4 (the first ones of the wait for the glass) stall
    let lists = 0;
    const flaky = {
      ...fleet,
      list: async (prefix?: string) => {
        if (++lists === 3 || lists === 4) throw new Error("GET /v1/sprites: no answer within 3000 ms (2 attempts)");
        return fleet.list(prefix);
      },
    };
    const run = await runSoak({ http: door.http, fleet: flaky, sleep, now, log: () => {}, lock }, "4242", 1);
    expect(run).toMatchObject({ ids: ["800601"], ok: 1, stuck: [], stopped: null });
    expect(lists).toBe(5);
    expect(existsSync(lock)).toBe(false);
    // the glass stays after the resolve, and the first destroy cannot confirm its 404
    const lock2 = join(tmp(), "A");
    const fleet2 = fakeFleet({ sprites: [] });
    const t2 = clock(lock2);
    const door2 = fakeDoor(fleet2, t2.c, { glassStays: true });
    let destroys = 0;
    const once = { ...fleet2, destroy: async (name: string) => (++destroys === 1 ? { status: 0, confirmed404: false, ms: 3000 } : fleet2.destroy(name)) };
    const run2 = await runSoak({ http: door2.http, fleet: once, sleep: t2.sleep, now: t2.now, log: () => {}, lock: lock2 }, "4242", 1);
    expect(run2.stuck).toEqual([]);
    expect(destroys).toBe(2);
    expect(fleet2.sprites.size).toBe(0);
    expect(existsSync(lock2)).toBe(false);
  });

  test("a POST /api/demo that times out after the door opened the incident: its birth is waited for and its glass confirmed gone before the lock goes back", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c, { postThrows: "timeout" });
    const lockedAtDestroy: boolean[] = [];
    const watched = { ...fleet, destroy: async (name: string) => (lockedAtDestroy.push(existsSync(lock)), fleet.destroy(name)) };
    const lines: string[] = [];
    const run = await runSoak({ http: door.http, fleet: watched, sleep, now, log: (l) => lines.push(l), lock }, "4242", 2);
    expect(run).toMatchObject({ ids: ["800601"], ok: 0, stuck: [], stopped: "birth 1 failed" });
    expect(lines).toContain("  POST /api/demo threw, but the door opened incident 800601 in this hold: waiting for its birth to end");
    expect(door.calls).toContain("GET /api/incidents/800601?token=");
    expect(lockedAtDestroy).toEqual([true]);
    expect(fleet.sprites.size).toBe(0);
    expect(existsSync(lock)).toBe(false);
    expect(run.longestHoldMs).toBeLessThan(SLOT_HOLD_MAX_MS);
    // a refused connection never reached the door: no list is read, and the lock goes back at once
    const lock2 = join(tmp(), "A");
    const fleet2 = fakeFleet({ sprites: [] });
    const t2 = clock(lock2);
    const refusedDoor = fakeDoor(fleet2, t2.c, { postThrows: "refused" });
    const run2 = await runSoak({ http: refusedDoor.http, fleet: fleet2, sleep: t2.sleep, now: t2.now, log: () => {}, lock: lock2 }, "4242", 1);
    expect(run2).toMatchObject({ ids: [], stuck: [], stopped: "birth 1 failed" });
    expect(refusedDoor.calls.filter((l) => l.startsWith("GET"))).toEqual([]);
    expect(existsSync(lock2)).toBe(false);
    // neither the door's list nor the fleet's can be read: the lock stays taken
    const lock3 = join(tmp(), "A");
    const fleet3 = fakeFleet({ sprites: [] });
    const t3 = clock(lock3);
    const silent = fakeDoor(fleet3, t3.c, { postThrows: "timeout" });
    let lists = 0;
    const blind = { ...fleet3, list: async (prefix?: string) => (++lists > 1 ? Promise.reject(new Error("stalled")) : fleet3.list(prefix)) };
    const http = { ...silent.http, get: async () => Promise.reject(new Error("The operation timed out.")) };
    const run3 = await runSoak({ http, fleet: blind, sleep: t3.sleep, now: t3.now, log: () => {}, lock: lock3 }, "4242", 1);
    expect(run3.stuck).toEqual(["an incident the failed POST /api/demo may have opened (neither the door nor the fleet could be listed)"]);
    expect(existsSync(lock3)).toBe(true);
  });

  test("a glass list that stalls while soak takes the slot is tried again, and the soak goes on (MEASURED 15:14 UTC: it ended one)", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c);
    // the first hold's list stalls on both tries, the second hold's once: neither ends the soak
    const stalls = new Set([1, 2, 6]);
    let lists = 0;
    const flaky = { ...fleet, list: async (prefix?: string) => (stalls.has(++lists) ? Promise.reject(new Error("GET /v1/sprites: no answer within 3000 ms")) : fleet.list(prefix)) };
    const lines: string[] = [];
    const run = await runSoak({ http: door.http, fleet: flaky, sleep, now, log: (l) => lines.push(l), lock }, "4242", 2);
    expect(run).toMatchObject({ ids: ["800601", "800602"], ok: 2, stuck: [], stopped: null });
    expect(lines).toContain("  slot A is busy (the glass list did not answer twice (GET /v1/sprites: no answer within 3000 ms)); trying again in 30 s");
    expect(c.sleeps.filter((s) => s.ms === 30_000).every((s) => !s.locked)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test("the longest hold, with every phase timing out, stays under 15 minutes", async () => {
    const lock = join(tmp(), "A");
    const fleet = fakeFleet({ sprites: [] });
    const { c, sleep, now } = clock(lock);
    const door = fakeDoor(fleet, c, { liveMs: 10 * PHASE_TIMEOUT_MS });
    const run = await runSoak({ http: door.http, fleet, sleep, now, log: () => {}, lock }, "4242", 1);
    expect(run.ok).toBe(0);
    expect(run.longestHoldMs).toBeGreaterThan(PHASE_TIMEOUT_MS + GONE_WAIT_MS - 1);
    expect(run.longestHoldMs).toBeLessThan(SLOT_HOLD_MAX_MS);
    expect(existsSync(lock)).toBe(false);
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
