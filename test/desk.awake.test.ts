/** The serving desk's keep-awake and stall detector (src/desk/awake.ts). */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOLD_AFTER_MS, STALL_LOG_MS, awakeHold, ioFullReader, stallOf, stallRows, stallSummary, startLagMonitor } from "../src/desk/awake.ts";
import { DeskStore } from "../src/desk/judgments.ts";
import { defaultHold } from "../src/desk/main.ts";

describe("the desk holds the Sprite awake only while it has work", () => {
  test("work starts one hold; it lasts HOLD_AFTER_MS after the last work, then is released once; new work holds again", async () => {
    const events: string[] = [];
    let n = 0;
    const start = () => {
      const id = ++n;
      events.push(`hold ${id}`);
      return async () => void events.push(`release ${id}`);
    };
    const logs: string[] = [];
    const a = awakeHold(start, (s) => logs.push(s));
    a.update(0, false);
    expect([events, a.held()]).toEqual([[], false]);
    a.update(1_000, true);
    a.update(1_500, true);
    a.update(2_000, false);
    expect([events, a.held()]).toEqual([["hold 1"], true]);
    a.update(1_500 + HOLD_AFTER_MS - 1, false);
    expect(a.held()).toBe(true);
    a.update(1_500 + HOLD_AFTER_MS, false);
    a.update(1_500 + HOLD_AFTER_MS + 500, false);
    await Bun.sleep(0);
    expect([events, a.held()]).toEqual([["hold 1", "release 1"], false]);
    a.update(2 * HOLD_AFTER_MS, true);
    await a.release();
    await a.release();
    expect(events).toEqual(["hold 1", "release 1", "hold 2", "release 2"]);
    expect(logs).toEqual(["desk holds bg-desk awake while it has work", "desk released bg-desk: idle for 10 min", "desk holds bg-desk awake while it has work"]);
  });

  test("a release that fails is swallowed: the 5-minute expiry ends the hold anyway", async () => {
    const a = awakeHold(() => () => Promise.reject(new Error("socket gone")), () => undefined);
    a.update(0, true);
    await expect(a.release()).resolves.toBeUndefined();
  });

  test("only the deployed desk holds: not off a Sprite, and never for another root (a builder's serve test)", () => {
    expect(defaultHold(tmpdir())).toBeNull();
    expect(defaultHold("/home/sprite/bg-desk-test")).toBeNull();
  });
});

describe("a timer that fired late is a stall", () => {
  test("logged when either clock overran by STALL_LOG_MS or more", () => {
    expect(stallOf(500, 500 + STALL_LOG_MS - 1, 510, 0)).toBeNull();
    expect(stallOf(500, 6_190.4, 6_188, 2)).toEqual({ asked_ms: 500, wall_ms: 6_190, mono_ms: 6_188, io_full_ms: null, jobs: 2 });
    // A paused VM whose monotonic clock did not advance still shows on the wall clock, and the reverse.
    expect(stallOf(500, 15_500, 520, 0)?.wall_ms).toBe(15_500);
    expect(stallOf(500, 520, 15_500, 0)?.mono_ms).toBe(15_500);
  });

  test("the I/O stall in the same window says whether it was the disk or the process not running", () => {
    const disk = stallOf(500, 6_190, 6_188, 1, 5_702.6)!;
    expect(stallSummary(disk, false)).toBe("desk stalled: a 500 ms timer fired after 6190 ms (monotonic 6188 ms; I/O-stalled 5703 ms (PSI full); 1 job(s) in flight; not held)");
    expect(stallSummary(stallOf(500, 15_500, 15_498, 0, 0)!, true)).toBe("desk stalled: a 500 ms timer fired after 15500 ms (monotonic 15498 ms; I/O-stalled 0 ms (PSI full); 0 job(s) in flight; held awake)");
    expect(stallSummary(stallOf(500, 3_000, 3_000, 0)!, false)).toContain("no I/O pressure data");
  });

  test("the lag monitor sees a freeze inside a tick (the event loop blocked), not only between ticks", async () => {
    const seen: Array<{ wall_ms: number; jobs: number; io_full_ms: number | null }> = [];
    let io = 1_000;
    const stop = startLagMonitor((s) => seen.push(s), { everyMs: 50, thresholdMs: 200, jobs: () => 2, ioFull: () => (io += 300) });
    await Bun.sleep(120);
    expect(seen).toEqual([]);
    const until = performance.now() + 450;
    while (performance.now() < until) {
      /* a synchronous section, as the fixtures judge's 0.97 s at 14:02 */
    }
    await Bun.sleep(80);
    stop();
    expect(seen.length).toBe(1);
    expect(seen[0]!.wall_ms).toBeGreaterThanOrEqual(450);
    expect([seen[0]!.jobs, seen[0]!.io_full_ms]).toEqual([2, 300]);
  });

  test("at most one stall row per 30 s, and the next one counts the stalls in between", () => {
    const rows = stallRows();
    expect([0, 3_000, 9_000, 29_999, 30_000, 31_000, 70_000].map((t) => rows(t))).toEqual([
      { write: true, more: 0 },
      { write: false, more: 0 },
      { write: false, more: 0 },
      { write: false, more: 0 },
      { write: true, more: 3 },
      { write: false, more: 0 },
      { write: true, more: 1 },
    ]);
    expect(stallSummary(stallOf(500, 3_000, 3_000, 0, 0)!, false, 3)).toEndWith("; 3 more since the last row");
  });

  test("PSI is read as ms of 'full' stall; without PSI the reader says null and stops trying", () => {
    const psi = "some avg10=0.34 avg60=1.40 avg300=0.81 total=2073950955\nfull avg10=0.30 avg60=1.32 avg300=0.77 total=2020869457\n";
    expect(ioFullReader(() => psi)()).toBe(2_020_869.457);
    let reads = 0;
    const none = ioFullReader(() => {
      reads++;
      throw new Error("ENOENT: /proc/pressure/io");
    });
    expect([none(), none(), reads]).toEqual([null, null, 1]);
    expect(ioFullReader(() => "garbage")()).toBeNull();
  });
});

describe("desk.db commits do not wait for an fsync", () => {
  test("WAL with synchronous NORMAL", () => {
    const db = new DeskStore(join(mkdtempSync(join(tmpdir(), "desk-sync-")), "desk.db"));
    expect([db.db.query("PRAGMA journal_mode").get(), db.db.query("PRAGMA synchronous").get()]).toEqual([{ journal_mode: "wal" }, { synchronous: 1 }]);
    db.close();
  });
});
