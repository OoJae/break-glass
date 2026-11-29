/** The serving desk's keep-awake and stall detector (src/desk/awake.ts). */
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { HOLD_AFTER_MS, STALL_LOG_MS, awakeHold, stallOf } from "../src/desk/awake.ts";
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

describe("a sleep that overran is a stall", () => {
  test("logged when either clock overran by STALL_LOG_MS or more", () => {
    expect(stallOf(500, 500 + STALL_LOG_MS - 1, 510, 0)).toBeNull();
    expect(stallOf(500, 6_190.4, 6_188, 2)).toEqual({ asked_ms: 500, wall_ms: 6_190, mono_ms: 6_188, jobs: 2 });
    // A paused VM whose monotonic clock did not advance still shows on the wall clock, and the reverse.
    expect(stallOf(500, 15_500, 520, 0)?.wall_ms).toBe(15_500);
    expect(stallOf(500, 520, 15_500, 0)?.mono_ms).toBe(15_500);
  });
});
