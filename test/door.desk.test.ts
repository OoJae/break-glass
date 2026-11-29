/**
 * The desk link (src/door/desk.ts, I-34): the lease is taken at startup and renewed; a renewal that finds another
 * door's live lease turns the link off with the holder named, and the door takes the desk back once that lease lapses.
 * The session body names the namespace by mode (demo for demos, the family's for real and drill).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionBody, startDeskLink } from "../src/door/desk.ts";
import { openIncident } from "../src/door/incidents.ts";
import { openOps } from "../src/door/opslog.ts";
import { memFs } from "../src/shared/airlock-io.ts";
import { demoFamily, testFamily } from "./fixtures/door/families.ts";

const T0 = new Date("2026-11-29T08:07:16Z");
const PATH = "/home/sprite/bg-desk/in/.lease.json";

describe("the desk lease (I-34)", () => {
  test("taken at startup; lost to another door's live lease (link off, holder named); taken back after it lapses", async () => {
    let nowMs = T0.getTime();
    const fs = memFs(() => new Date(nowMs));
    const changes: Array<[boolean, string | null]> = [];
    const link = await startDeskLink({ fs, path: PATH, me: { door: "laptop:a", epoch: "000000001aaa" }, now: () => new Date(nowMs), renewMs: 60_000_000, onChange: (on, h) => void changes.push([on, h?.door ?? null]) });
    expect(link.active()).toBe(true);
    // The laptop slept: another door took the desk.
    await fs.write(PATH, JSON.stringify({ door: "bg-door", epoch: "000000002bbb", until: new Date(nowMs + 90_000).toISOString() }));
    const again = await startDeskLink({ fs, path: PATH, me: { door: "laptop:a", epoch: "000000001aaa" }, now: () => new Date(nowMs), renewMs: 60_000_000, onChange: (on, h) => void changes.push([on, h?.door ?? null]) });
    expect(again.active()).toBe(false);
    nowMs += 91_000;
    const back = await startDeskLink({ fs, path: PATH, me: { door: "laptop:a", epoch: "000000001aaa" }, now: () => new Date(nowMs), renewMs: 60_000_000, onChange: (on, h) => void changes.push([on, h?.door ?? null]) });
    expect(back.active()).toBe(true);
    expect(changes).toEqual([[true, null], [false, "bg-door"], [true, null]]);
    for (const l of [again, link]) await l.stop();
    // Stopping hands the lease back: another door can take the desk at once.
    await back.stop();
    const next = await startDeskLink({ fs, path: PATH, me: { door: "laptop:b", epoch: "000000003ccc" }, now: () => new Date(nowMs), renewMs: 60_000_000, onChange: () => undefined });
    expect(next.active()).toBe(true);
    await next.stop();
  });

  test("renewal notices the loss on its next tick", async () => {
    let nowMs = T0.getTime();
    const fs = memFs(() => new Date(nowMs));
    const changes: boolean[] = [];
    const link = await startDeskLink({ fs, path: PATH, me: { door: "laptop:a", epoch: "000000001aaa" }, now: () => new Date(nowMs), renewMs: 20, onChange: (on) => void changes.push(on) });
    await fs.write(PATH, JSON.stringify({ door: "bg-door", epoch: "000000002bbb", until: new Date(nowMs + 90_000).toISOString() }));
    await Bun.sleep(60);
    expect(link.active()).toBe(false);
    expect(changes).toEqual([true, false]);
    await link.stop();
  });
});

describe("a renewal the desk does not answer (V2-04)", () => {
  test("the link stays on while this door's lease is valid and retries sooner; off once it lapses; on again when the desk answers", async () => {
    let nowMs = T0.getTime();
    const now = () => new Date(nowMs);
    const base = memFs(now);
    let failing = false;
    let reads = 0;
    const fs = { ...base, read: async (p: string) => (reads++, failing ? Promise.reject(new Error("GET /v1/sprites/hg-dev/fs/read: no answer within 5000 ms")) : base.read(p)) };
    const changes: Array<[boolean, string | null]> = [];
    const link = await startDeskLink({ fs, path: PATH, me: { door: "laptop:a", epoch: "000000001aaa" }, now, renewMs: 60, retryMs: 10, onChange: (on, h) => void changes.push([on, h?.door.split(":")[0] ?? null]) });
    try {
      nowMs += 30_000; // the lease written at T0 is valid until T0 + 90 s
      failing = true;
      const before = reads;
      await Bun.sleep(120);
      expect(link.active()).toBe(true);
      expect(reads - before).toBeGreaterThan(2); // retried every 10 ms, not every 60 ms
      nowMs += 61_000; // past the lease's until
      await Bun.sleep(60);
      expect(link.active()).toBe(false);
      failing = false;
      await Bun.sleep(150);
      expect(link.active()).toBe(true);
      expect(changes).toEqual([[true, null], [false, "unreachable"], [true, null]]);
    } finally {
      await link.stop();
    }
  });
});

describe("desk_in.session", () => {
  test("the namespace follows the family: demo for the Demo Family, the family id for real and drill", () => {
    const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-desk-")), "ops.db"));
    const demo = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
    const drill = openIncident(ops, { mode: "drill", familyId: "fam-test01", situation: "unknown", kind: "dev", now: T0 });
    const a = sessionBody(demo, demoFamily(), ["child_b", "child_a"]);
    const b = sessionBody(drill, testFamily(), ["child_b"]);
    expect(a).toEqual({ mode: "demo", situation: "er_visit", opened_at: T0.toISOString(), namespace: "demo", on_call: ["child_b", "child_a"] });
    expect(b.namespace).toBe("fam-test01");
  });
});
