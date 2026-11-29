/**
 * src/shared/airlock-io.ts: the one airlock writer and reader. A listing is always a gapless prefix of the writer's
 * sequence, a restarted writer's files sort after the old ones, a reader stops at a gap (and skips it only after a
 * timeout), and bad files are returned as rejects so the courier can quarantine them.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AirlockWriteError, createInbox, createOutbox, memFs, nodeFs, pruneOutbox } from "../src/shared/airlock-io.ts";
import { envelopeFileName, newEpoch, type BodiesByDirection, type SpriteFs } from "../src/shared/contracts.ts";

const DIR = "/dev/shm/bg/out";
const AT = new Date("2026-11-29T08:07:16Z");
const status: BodiesByDirection["glass_out"]["status"] = {
  phase: "er_sheet",
  egress_ok: true,
  binder: { files: 9, bytes: 18_234, skipped: 0 },
  box: { reads: 12, writes: 3, bytes_out: 4096, er_sheet_file_id: "1234567890123" },
  provider_bytes_out: 0,
  model: "off",
  model_id: null,
  timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
  error: null,
};
const roster: BodiesByDirection["glass_out"]["roster"] = { on_call: ["child_b", "child_a"], plan_version: 5, changed_by: "human", source: "initial", edited_by: null };
const E1 = newEpoch(Date.UTC(2026, 10, 29, 8, 0, 0), () => 0.5);
const E2 = newEpoch(Date.UTC(2026, 10, 29, 9, 0, 0), () => 0.5);

/** Wrap a SpriteFs so every write and rename takes a random 0-8 ms (concurrent writes would interleave without the chain). */
function jittery(fs: SpriteFs): SpriteFs {
  const wait = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 8)));
  return { ...fs, write: async (p, d, o) => (await wait(), fs.write(p, d, o)), rename: async (a, b) => (await wait(), fs.rename(a, b)) };
}

describe("airlock-io writer", () => {
  test("round trip: what the outbox writes, the inbox reads in order with sha256 and a passing parse", async () => {
    const fs = memFs(() => AT);
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1, now: () => AT });
    expect(await out.write("status", "1207", status)).toEqual({ name: envelopeFileName(E1, 1, "status"), seq: 1, bytes: expect.any(Number) });
    await out.write("roster", "1207", roster);
    const inbox = createInbox({ fs, dir: DIR, direction: "glass_out" });
    const { items, gaps } = await inbox.poll();
    expect(gaps).toEqual([]);
    expect(items.map((i) => [i.seq, i.kind, i.result.ok])).toEqual([
      [1, "status", true],
      [2, "roster", true],
    ]);
    expect(items[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    const env = items[0]!.result.ok ? items[0]!.result.value : null;
    expect(env).toMatchObject({ v: 1, epoch: E1, seq: 1, kind: "status", incident_id: "1207", from: "glass", at: AT.toISOString() });
    expect(inbox.cursor()).toEqual({ epoch: E1, seq: 2 });
    expect((await inbox.poll()).items).toEqual([]);
    expect(out.written).toBe(2);
    expect(out.seq).toBe(2);
  });

  test("the writer refuses an invalid body and leaves nothing behind, not even a .tmp", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    const leak = { ...roster, note: "Dad takes warfarin" } as unknown as typeof roster;
    await expect(out.write("roster", "1207", leak)).rejects.toBeInstanceOf(AirlockWriteError);
    await out.write("roster", "1207", roster).catch(() => undefined);
    expect([...fs.files.keys()]).toEqual([`${DIR}/${envelopeFileName(E1, 1, "roster")}`]);
    expect(out.seq).toBe(1);
  });

  test("concurrent writes are serialized: 25 writes with jittery latency publish seq 1..25 in call order", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs: jittery(fs), dir: DIR, direction: "glass_out", epoch: E1 });
    const kinds = Array.from({ length: 25 }, (_, i) => (i % 2 ? "roster" : "status") as "roster" | "status");
    const results = await Promise.all(kinds.map((k) => (k === "status" ? out.write("status", "1207", status) : out.write("roster", "1207", roster))));
    expect(results.map((r) => r.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    const { items } = await createInbox({ fs, dir: DIR, direction: "glass_out" }).poll();
    expect(items.map((i) => i.kind)).toEqual(kinds);
    expect([...fs.files.keys()].some((k) => k.endsWith(".tmp"))).toBe(false);
  });

  test("a writer restarted with the same epoch continues after its highest seq", async () => {
    const fs = memFs();
    const a = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    await a.write("status", "1207", status);
    await a.write("status", "1207", status);
    const b = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    expect((await b.write("roster", "1207", roster)).seq).toBe(3);
  });
});

describe("airlock-io reader", () => {
  test("a restarted writer (new epoch, seq from 1) is read after the old one: a golden restore never strands the cursor", async () => {
    const fs = memFs();
    const old = await createOutbox({ fs, dir: "/home/sprite/bg-desk/out", direction: "desk_out", epoch: E1 });
    const dial = { steps: [{ step: "notify_relative" as const, n: 70, k: 68, drill_n: 2, drill_k: 2, graduated_at: null }] };
    for (let i = 0; i < 3; i++) await old.write("dial_state", null, dial);
    const inbox = createInbox({ fs, dir: "/home/sprite/bg-desk/out", direction: "desk_out" });
    expect((await inbox.poll()).items.length).toBe(3);
    const fresh = await createOutbox({ fs, dir: "/home/sprite/bg-desk/out", direction: "desk_out", epoch: E2 });
    await fresh.write("dial_state", null, dial);
    await fresh.write("dial_state", null, dial);
    const { items } = await inbox.poll();
    expect(items.map((i) => [i.epoch, i.seq])).toEqual([
      [E2, 1],
      [E2, 2],
    ]);
    // A reader starting from scratch sees both epochs, old first.
    const all = await createInbox({ fs, dir: "/home/sprite/bg-desk/out", direction: "desk_out" }).poll();
    expect(all.items.map((i) => `${i.epoch === E1 ? "old" : "new"}:${i.seq}`)).toEqual(["old:1", "old:2", "old:3", "new:1", "new:2"]);
  });

  test("the reader stops at a gap and skips it only after the timeout, reporting it", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    for (let i = 0; i < 3; i++) await out.write("status", "1207", status);
    fs.files.delete(`${DIR}/${envelopeFileName(E1, 2, "status")}`);
    let now = 1_000_000;
    const inbox = createInbox({ fs, dir: DIR, direction: "glass_out", gapTimeoutMs: 10_000, nowMs: () => now });
    expect((await inbox.poll()).items.map((i) => i.seq)).toEqual([1]);
    now += 5_000;
    expect((await inbox.poll()).items).toEqual([]);
    now += 6_000;
    const late = await inbox.poll();
    expect(late.items.map((i) => i.seq)).toEqual([3]);
    expect(late.gaps).toEqual([{ epoch: E1, seq: 2, reason: "timeout" }]);
  });

  test("a gap that fills in before the timeout is read in order", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    for (let i = 0; i < 3; i++) await out.write("status", "1207", status);
    const name2 = `${DIR}/${envelopeFileName(E1, 2, "status")}`;
    const held = fs.files.get(name2)!;
    fs.files.delete(name2);
    const inbox = createInbox({ fs, dir: DIR, direction: "glass_out" });
    expect((await inbox.poll()).items.map((i) => i.seq)).toEqual([1]);
    fs.files.set(name2, held);
    expect((await inbox.poll()).items.map((i) => i.seq)).toEqual([2, 3]);
  });

  test("corrupt, misnamed and .tmp files: rejects advance the cursor (quarantine); stray names are ignored", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    await out.write("status", "1207", status);
    await fs.write(`${DIR}/${envelopeFileName(E1, 2, "status")}`, "{not json");
    await fs.write(`${DIR}/${envelopeFileName(E1, 3, "status")}.tmp`, "{}");
    await fs.write(`${DIR}/notes.txt`, "Dad takes warfarin");
    const { items } = await createInbox({ fs, dir: DIR, direction: "glass_out" }).poll();
    expect(items.map((i) => [i.seq, i.result.ok])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(items[1]!.result.issues[0]).toContain("not UTF-8 JSON");
  });

  test("a file that vanishes between list and read is reported, and the reader moves on", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    await out.write("status", "1207", status);
    await out.write("status", "1207", status);
    const flaky: SpriteFs = { ...fs, read: async (p) => (p.includes("-000001-") ? null : fs.read(p)) };
    const r = await createInbox({ fs: flaky, dir: DIR, direction: "glass_out" }).poll();
    expect(r.gaps).toEqual([{ epoch: E1, seq: 1, reason: "vanished" }]);
    expect(r.items.map((i) => i.seq)).toEqual([2]);
  });

  test("maxPerPoll bounds one poll; a resumed cursor continues where it stopped; the reader never deletes", async () => {
    const fs = memFs();
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    for (let i = 0; i < 7; i++) await out.write("status", "1207", status);
    const a = createInbox({ fs, dir: DIR, direction: "glass_out", maxPerPoll: 3 });
    expect((await a.poll()).items.map((i) => i.seq)).toEqual([1, 2, 3]);
    const b = createInbox({ fs, dir: DIR, direction: "glass_out", cursor: a.cursor() });
    expect((await b.poll()).items.map((i) => i.seq)).toEqual([4, 5, 6, 7]);
    expect(fs.files.size).toBe(7);
  });
});

describe("airlock-io filesystems", () => {
  test("nodeFs: write, rename, list, read and remove on the local disk; a missing directory lists as empty", async () => {
    const root = mkdtempSync(join(tmpdir(), "bg-airlock-"));
    try {
      const fs = nodeFs();
      expect(await fs.list(join(root, "nope"))).toEqual([]);
      expect(await fs.read(join(root, "nope.json"))).toBeNull();
      const out = await createOutbox({ fs, dir: join(root, "out"), direction: "glass_out", epoch: E1 });
      await out.write("status", "1207", status);
      await out.write("roster", "1207", roster);
      const listed = await fs.list(join(root, "out"));
      expect(listed.map((e) => e.name)).toEqual([envelopeFileName(E1, 1, "status"), envelopeFileName(E1, 2, "roster")]);
      const { items } = await createInbox({ fs, dir: join(root, "out"), direction: "glass_out" }).poll();
      expect(items.every((i) => i.result.ok)).toBe(true);
      expect(await pruneOutbox(fs, join(root, "out"), 60_000, Date.now() + 3_600_000)).toBe(2);
      expect(await fs.list(join(root, "out"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pruneOutbox keeps recent files and never touches other names", async () => {
    let clock = new Date("2026-11-29T08:00:00Z");
    const fs = memFs(() => clock);
    const out = await createOutbox({ fs, dir: DIR, direction: "glass_out", epoch: E1 });
    await out.write("status", "1207", status);
    clock = new Date("2026-11-30T09:00:00Z");
    await out.write("status", "1207", status);
    await fs.write(`${DIR}/keep.txt`, "x");
    expect(await pruneOutbox(fs, DIR, 24 * 3600_000, Date.parse("2026-11-30T09:00:00Z"))).toBe(1);
    expect([...fs.files.keys()].sort()).toEqual([`${DIR}/${envelopeFileName(E1, 2, "status")}`, `${DIR}/keep.txt`]);
  });
});
