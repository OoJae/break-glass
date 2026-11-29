/**
 * The glass end to end (startGlass in src/glass/main.ts) over the in-test BoxPort, offline: incident check, the binder
 * gate (I-3), the RAM mount (I-16), the ER sheet in Box (I-17, I-18), needs and roster, provider bytes (I-19) and
 * self-expiry with a fake clock (I-31). SYNTHETIC fixtures; every glass runs in its own temp dirs.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { binderFromSeed } from "../src/glass/boxmount.ts";
import { erSheetInputFrom, renderErSheet } from "../src/glass/ersheet.ts";
import { glassDirs, providerBytesOut, startGlass, type GlassHandle, type GlassOptions } from "../src/glass/main.ts";
import type { Shelf } from "../src/glass/shelf.ts";
import { awaitEgressLock } from "../src/glass/selfcheck.ts";
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import { ENV, parseEnvelope, PATHS, SHM_BUDGET_BYTES, STATUS_MIN_INTERVAL_MS, type AnyEnvelope, type FakeBoxSeed, type GlassStatus, type IncidentFile } from "../src/shared/contracts.ts";
import { current, loadIncident, loadSeed, withVersion } from "./fixtures/glass/fixtures.ts";
import { memoryBox, type MemoryBox } from "./fixtures/glass/memory-box.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "glass-serve-agent-"));

const OPENED = Date.parse(loadIncident().opened_at);
const handles: GlassHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()));
});

interface Rig {
  shm: string;
  root: string;
  box: MemoryBox;
  hold: { released: number };
  clock: { ms: number };
  glass: GlassHandle;
  /** This glass's own ledger (other test files fill the process-wide one with partner calls). */
  ledger: Ledger;
}
const freshLedger = () => new Ledger(join(mkdtempSync(join(tmpdir(), "glass-ledger-")), "ledger.db"));
async function rig(
  opts: { seed?: FakeBoxSeed; incident?: unknown; resolves?: (h: string) => Promise<boolean>; clockMs?: number; ledger?: Ledger; bundlePath?: string; shelf?: GlassOptions["shelf"] } = {},
): Promise<Rig> {
  const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
  const root = mkdtempSync(join(tmpdir(), "glass-root-"));
  mkdirSync(join(shm, "in"), { recursive: true });
  const incident = opts.incident ?? loadIncident();
  writeFileSync(join(shm, "in", "incident.json"), typeof incident === "string" ? incident : JSON.stringify(incident));
  const box = memoryBox(opts.seed ?? loadSeed());
  const hold = { released: 0 };
  const clock = { ms: opts.clockMs ?? OPENED + 5_000 };
  const ledger = opts.ledger ?? freshLedger();
  const glass = await startGlass({
    root,
    shm,
    box,
    resolves: opts.resolves ?? (async () => false),
    now: () => new Date(clock.ms),
    pollMs: 20,
    hold: () => ({ release: async () => void hold.released++ }),
    ledger,
    ...(opts.bundlePath ? { bundlePath: opts.bundlePath } : {}),
    ...(opts.shelf ? { shelf: opts.shelf } : {}),
  });
  handles.push(glass);
  return { shm, root, box, hold, clock, glass, ledger };
}

function outbox(shm: string): AnyEnvelope<"glass_out">[] {
  const dir = join(shm, "out");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => {
      const r = parseEnvelope("glass_out", readFileSync(join(dir, n)), n);
      if (!r.ok) throw new Error(`${n}: ${r.issues.join("; ")}`);
      return r.value;
    });
}
const statuses = (shm: string): GlassStatus[] => outbox(shm).flatMap((e) => (e.kind === "status" ? [e.body] : []));
async function until<T>(get: () => T | undefined | null | false, timeoutMs = 4_000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - t0 > timeoutMs) throw new Error("timed out");
    await Bun.sleep(10);
  }
}
const kinds = (shm: string) => outbox(shm).map((e) => (e.kind === "status" ? `status:${e.body.phase}` : e.kind));

describe("glass: incident to ER sheet", () => {
  test("first status is er_sheet with the Box file id; the sheet in Box is byte-identical to `render`; needs and roster follow", async () => {
    const r = await rig();
    await until(() => outbox(r.shm).length >= 3);
    expect(kinds(r.shm)).toEqual(["status:er_sheet", "needs", "roster"]);
    const st = statuses(r.shm)[0]!;
    expect(st).toMatchObject({ phase: "er_sheet", egress_ok: true, error: null, model: "off", model_id: null, provider_bytes_out: 0, binder: { files: 6, skipped: 0 } });
    expect(st.box.er_sheet_file_id).toBe(r.box.idOf("Incidents/920001/er-sheet.md")!);
    expect(st.box.writes).toBe(1);
    expect(st.timings_ms.self_check).not.toBeNull();
    expect(st.timings_ms.er_sheet!).toBeGreaterThanOrEqual(st.timings_ms.mount!);
    const inBox = r.box.versionsOf("Incidents/920001/er-sheet.md");
    expect(inBox.length).toBe(1);
    expect(inBox[0]!.content).toBe(renderErSheet(erSheetInputFrom(binderFromSeed(loadSeed()), loadIncident(), loadIncident().opened_at)));
    const [, needs, roster] = outbox(r.shm);
    expect(needs!.kind === "needs" && needs!.body).toMatchObject({ on_call: ["child_b", "child_a", "spouse"], allow_auto: ["notify_relative", "pharmacy_lookup"], plan_version: 2, local_time: "22:07" });
    expect(roster!.kind === "roster" && roster!.body).toEqual({ on_call: ["child_b", "child_a", "spouse"], plan_version: 2, changed_by: "human", source: "initial", edited_by: "child_b" });
    expect(outbox(r.shm).every((e) => e.incident_id === "920001" && e.from === "glass")).toBe(true);
  });

  test("steady follows er_sheet, needs and roster, no sooner than the status spacing (real file times)", async () => {
    const r = await rig();
    await until(() => statuses(r.shm).some((s) => s.phase === "steady"), 5_000);
    expect(outbox(r.shm).map((e) => [e.seq, e.kind === "status" ? e.body.phase : e.kind])).toEqual([
      [1, "er_sheet"],
      [2, "needs"],
      [3, "roster"],
      [4, "steady"],
    ]);
    const [first, , , last] = readdirSync(join(r.shm, "out")).sort().map((n) => statSync(join(r.shm, "out", n)).mtimeMs);
    expect(last! - first!).toBeGreaterThanOrEqual(STATUS_MIN_INTERVAL_MS);
    expect(r.glass.phase).toBe("steady");
  });
});

describe("I-3: the binder gate", () => {
  test("a public name that resolves → failed/egress_unlocked, and Box is never called", async () => {
    const r = await rig({ resolves: async (h) => h === "registry.ollama.ai" });
    await r.glass.done;
    expect(statuses(r.shm)).toEqual([expect.objectContaining({ phase: "failed", error: "egress_unlocked", egress_ok: false })]);
    expect(r.box.calls).toEqual([]);
    expect(r.hold.released).toBe(1);
  });

  test("a resolver that errors counts as resolving (fail closed)", async () => {
    const r = await rig({ resolves: async () => Promise.reject(new Error("resolver crashed")) });
    await r.glass.done;
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "failed", error: "egress_unlocked" });
    expect(r.box.calls).toEqual([]);
  });
});

describe("I-3 in registry-phase (demo only): pull first, then the gate waits for the door's lock", () => {
  /** A shelf that records when it pulled, and ends the pull in `loading` as a real one does. */
  const pulling = (log: string[]): GlassOptions["shelf"] => (o) => {
    let state: Shelf["state"] = "waiting";
    return {
      get state() {
        return state;
      },
      model: null,
      pull: async () => {
        log.push("pull");
        state = "loading";
        o.onChange?.(state);
      },
      receive: async () => {},
      warm: async () => void log.push("warm"),
      stop: async () => {},
    };
  };

  test("the model is pulled before any Box call; one status (self_check, model loading) tells the door to lock; the binder is read after", async () => {
    let locked = false;
    const log: string[] = [];
    const r = await rig({ incident: { ...loadIncident(), shelf: { ...loadIncident().shelf, backend: "registry-phase" } }, resolves: async () => !locked, shelf: pulling(log) });
    await until(() => statuses(r.shm).length);
    expect(statuses(r.shm)).toEqual([expect.objectContaining({ phase: "self_check", egress_ok: null, model: "loading", model_id: "qwen3:4b-instruct" })]);
    expect(log).toEqual(["pull", "warm"]);
    await Bun.sleep(1_500);
    expect(r.box.calls).toEqual([]);
    expect(r.glass.phase).toBe("self_check");
    locked = true;
    await until(() => statuses(r.shm).length >= 2, 6_000);
    expect(statuses(r.shm)[1]).toMatchObject({ phase: "er_sheet", egress_ok: true });
    expect(statuses(r.shm)[1]!.timings_ms.self_check!).toBeGreaterThanOrEqual(1_000);
    expect(r.box.calls.slice(0, 2)).toEqual(["whoami", "findRoot"]); // users/me runs beside the mount
  }, 10_000);

  test("awaitEgressLock gives up after waitMs and reports what still resolves", async () => {
    const t0 = performance.now();
    const r = await awaitEgressLock(async (h) => h === "example.com", { waitMs: 120, intervalMs: 40, stopped: () => false });
    expect(r).toMatchObject({ ok: false, resolved: ["example.com"] });
    expect(performance.now() - t0).toBeLessThan(400);
  });
});

describe("incident.json", () => {
  test("a bad incident.json is refused: failed/incident_invalid, Box never called", async () => {
    for (const bad of [{ ...loadIncident(), sprite: "bgx-glass-r-920001" }, { ...loadIncident(), shelf: { ...loadIncident().shelf, backend: "registry-phase" }, mode: "drill", sprite: "bgx-glass-r-920001" }, { ...loadIncident(), roster: [] }]) {
      const r = await rig({ incident: bad });
      await r.glass.done;
      expect(statuses(r.shm)).toEqual([expect.objectContaining({ phase: "failed", error: "incident_invalid", egress_ok: null })]);
      expect(r.box.calls).toEqual([]);
    }
  });

  test("an incident.json with no usable id: nothing can be reported, the glass stops, and it never held the Sprite awake", async () => {
    const r = await rig({ incident: "{ not json" });
    await r.glass.done;
    expect(outbox(r.shm)).toEqual([]);
    expect(r.box.calls).toEqual([]);
    expect(r.hold.released).toBe(0);
  });
});

describe("a glass the service manager starts again (V2P2-07, V2P2S-08): no hold, no binder", () => {
  /** A second `serve` on the same RAM root, as the service manager starts it after the glass exited. */
  const restart = async (shm: string, box: MemoryBox, opts: { incidentWaitMs?: number } = {}) => {
    const holds = { taken: 0 };
    const calls = box.calls.length;
    const files = existsSync(join(shm, "out")) ? readdirSync(join(shm, "out")).sort() : [];
    const t0 = performance.now();
    const glass = await startGlass({ shm, root: mkdtempSync(join(tmpdir(), "glass-root-")), box, resolves: async () => false, now: () => new Date(OPENED + 5_000), pollMs: 20, restartIdleMs: 100, ...opts, hold: () => (holds.taken++, { release: async () => {} }), ledger: freshLedger() });
    handles.push(glass);
    await glass.done;
    return { holds: holds.taken, newCalls: box.calls.slice(calls), sameOut: JSON.stringify(existsSync(join(shm, "out")) ? readdirSync(join(shm, "out")).sort() : []) === JSON.stringify(files), ms: performance.now() - t0, phase: glass.phase };
  };

  test("after failed (I-3) or expired: the incident is over, so nothing is held, read or written", async () => {
    const failed = await rig({ resolves: async () => true });
    await failed.glass.done;
    mkdirSync(join(failed.shm, "in"), { recursive: true });
    writeFileSync(join(failed.shm, "in", "incident.json"), JSON.stringify(loadIncident())); // even if incident.json were back
    expect(await restart(failed.shm, failed.box)).toMatchObject({ holds: 0, newCalls: [], sameOut: true, phase: "failed" });
    const expired = await rig({ clockMs: OPENED + loadIncident().limits.max_age_s * 1000 + 1 });
    await expired.glass.done;
    expect(await restart(expired.shm, expired.box)).toMatchObject({ holds: 0, newCalls: [], sameOut: true, phase: "expired" });
  });

  test("after resolve and its wipe (the restart W2 measured on bgx-glass-d-920002): no hold, and it ends after the idle pause", async () => {
    const r = await rig();
    await until(() => outbox(r.shm).length >= 3);
    const inbox = await createOutbox({ fs: nodeFs(), dir: join(r.shm, "in"), direction: "glass_in", now: () => new Date(r.clock.ms) });
    await inbox.write("resolve", "920001", { by: "child_b", reason: "resolved" });
    await r.glass.done;
    expect([r.glass.phase, readdirSync(r.shm), r.hold.released]).toEqual(["resolved", ["out"], 1]);
    const again = await restart(r.shm, r.box);
    expect(again).toMatchObject({ holds: 0, newCalls: [], sameOut: true, phase: "resolved" });
    expect(again.ms).toBeLessThan(2_000);
  }, 20_000);

  test("on a wiped RAM root (no out/, no incident.json) it waits for incident.json without holding the Sprite awake", async () => {
    const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
    const again = await restart(shm, memoryBox(loadSeed()), { incidentWaitMs: 200 });
    expect(again).toMatchObject({ holds: 0, newCalls: [], phase: "booting" });
    expect(again.ms).toBeGreaterThanOrEqual(200);
  });
});

describe("I-16: the binder lives in RAM, include-list only", () => {
  test("the mirror is under shm/binder, holds only mounted kinds, and never lists Incidents/, Drills/ or other folders", async () => {
    const r = await rig();
    await until(() => outbox(r.shm).length >= 3);
    const mirror = (readdirSync(join(r.shm, "binder"), { recursive: true }) as string[]).filter((p) => p.endsWith(".md")).sort();
    expect(mirror).toEqual(["Proposals/P-0004-dad.md", "README.md", "medical/dad.md", "plan.md", "records/dad.record.md", "records/sources/dad.source.md"]);
    expect(readFileSync(join(r.shm, "binder", "medical", "dad.md"), "utf8")).toContain("Started lisinopril");
    expect(new Set(r.box.listed)).toEqual(new Set(["", "medical", "records", "records/sources", "Proposals"]));
    expect(readdirSync(join(r.shm, "binder"))).not.toContain("Incidents");
    expect(readdirSync(join(r.shm, "binder"))).not.toContain("Drills");
    expect(readdirSync(join(r.shm, "binder"))).not.toContain("photos");
    expect(readdirSync(r.root)).toEqual([]);
  });

  test("inside the folders it walks, files that are not mounted kinds are neither mirrored nor downloaded", async () => {
    const r = await rig();
    await until(() => outbox(r.shm).length >= 3);
    // Compare exact names: the laptop's filesystem ignores case, so existsSync("medical/Dad.md") would find dad.md.
    const mirror = (readdirSync(join(r.shm, "binder"), { recursive: true }) as string[]).map((p) => p.replaceAll("\\", "/"));
    for (const p of ["Taxes 2025.md", "medical/Dad.md", "records/notes.md"]) {
      expect(r.box.idOf(p)).toBeDefined();
      expect(mirror).not.toContain(p);
    }
    expect(r.box.calls.filter((c) => c === "readText").length).toBe(statuses(r.shm)[0]!.binder.files);
  });

  test("the default RAM root is /dev/shm/bg", () => {
    expect(PATHS.glass.shm).toBe("/dev/shm/bg");
    expect(PATHS.glass.binder.startsWith(`${PATHS.glass.shm}/`)).toBe(true);
  });

  test("a large other file is skipped and counted; an essential file that does not fit fails binder_too_large", async () => {
    const big = "x".repeat(1024 * 1024 + 1);
    const r = await rig({ seed: withVersion(loadSeed(), "medical/mom.md", big, "u-mom", "2026-11-29T03:00:00Z") });
    await until(() => statuses(r.shm).length);
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "er_sheet", binder: { files: 6, skipped: 1 } });
    const r2 = await rig({ seed: withVersion(loadSeed(), "medical/dad.md", big, "u-mom", "2026-11-29T03:00:00Z") });
    await r2.glass.done;
    expect(statuses(r2.shm)[0]).toMatchObject({ phase: "failed", error: "binder_too_large" });
    expect(r2.box.paths()).not.toContain("Incidents/920001/er-sheet.md");
  });

  test("within the incident's budget: essential files first, then others while they fit", async () => {
    const seed = loadSeed();
    const bytes = (path: string) => new TextEncoder().encode(seed.files.find((f) => f.path === path)!.versions.at(-1)!.content).byteLength;
    const essential = ["plan.md", "medical/dad.md", "records/dad.record.md", "records/sources/dad.source.md"].reduce((n, p) => n + bytes(p), 0);
    const budget = essential + bytes("README.md");
    const r = await rig({ seed, incident: { ...loadIncident(), limits: { ...loadIncident().limits, shm_budget_bytes: budget } } });
    await until(() => statuses(r.shm).length);
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "er_sheet", binder: { files: 5, bytes: budget, skipped: 1 } });
    const r2 = await rig({ seed, incident: { ...loadIncident(), limits: { ...loadIncident().limits, shm_budget_bytes: essential - 1 } } });
    await r2.glass.done;
    expect(statuses(r2.shm)[0]).toMatchObject({ phase: "failed", error: "binder_too_large" });
  });

  test("V2P2-05: an incident budget of 64 MiB is clamped to /dev/shm's 32 MiB: a 34 MB binder mounts at most 32 MiB", async () => {
    // 34 other medical files of 1,000,000 B each (each under the 1 MiB file cap): 34 MB in all, over 32 MiB.
    let seed = loadSeed();
    for (let i = 1; i <= 34; i++) seed = withVersion(seed, `medical/p${String(i).padStart(2, "0")}.md`, "x".repeat(1_000_000), "u-mom", "2026-11-29T03:00:00Z");
    const r = await rig({ seed, incident: { ...loadIncident(), limits: { ...loadIncident().limits, shm_budget_bytes: 64 * 1024 * 1024 } } });
    const st = await until(() => statuses(r.shm)[0], 20_000);
    expect(st.phase).toBe("er_sheet");
    expect(st.binder.bytes).toBeLessThanOrEqual(SHM_BUDGET_BYTES);
    expect(st.binder.skipped).toBe(1); // 33 fit beside the essential files; the 34th would pass 32 MiB
  }, 30_000);

  test("V2P2-05: glassDirs: BG_GLASS_ROOT=<d> gives <d> and <d>/shm; unset, PATHS.glass.root and .shm", () => {
    expect(glassDirs({ BG_GLASS_ROOT: "/tmp/g1" })).toEqual({ root: "/tmp/g1", shm: "/tmp/g1/shm" });
    expect(glassDirs({})).toEqual({ root: PATHS.glass.root, shm: PATHS.glass.shm });
    expect(ENV.glassRoot).toBe("BG_GLASS_ROOT");
  });

  test("a binder root the glass cannot see → failed/binder_root_missing", async () => {
    const r = await rig({ seed: { ...loadSeed(), root: "Family Binder" } });
    await r.glass.done;
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "failed", error: "binder_root_missing" });
  });
});

describe("I-17: human files keep their versions", () => {
  test("after a run, the only new Box file is this incident's ER sheet; every human file has its versions unchanged", async () => {
    const seed = loadSeed();
    const r = await rig({ seed });
    await until(() => outbox(r.shm).length >= 3);
    const before = new Set(seed.files.map((f) => f.path));
    expect(r.box.paths().filter((p) => !before.has(p))).toEqual(["Incidents/920001/er-sheet.md"]);
    for (const f of seed.files) expect(r.box.versionsOf(f.path)).toEqual(f.versions.map((v) => ({ content: v.content, by: v.by })));
  });

  test("V2P2S-10: the glass checks the record's author with its own users/me; a record Ada changed is not called verified", async () => {
    const seed = withVersion(loadSeed(), "records/dad.record.md", current(loadSeed(), "records/dad.record.md"), "u-ada", "2026-11-29T01:00:00Z");
    const r = await rig({ seed });
    await until(() => statuses(r.shm).length);
    const text = r.box.versionsOf("Incidents/920001/er-sheet.md")[0]!.content;
    expect(text).toContain("records: dad.record.md v2 · changed by Ada outside the approval flow · not verified\n");
    expect(text).not.toContain("records the family verified");
    // users/me down: the sheet does not wait for it, and cannot tell who made the record.
    const box = memoryBox(seed);
    box.failNext("whoami", new Error("users/me timed out"));
    const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
    mkdirSync(join(shm, "in"));
    writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(loadIncident()));
    const glass = await startGlass({ shm, box, resolves: async () => false, now: () => new Date(OPENED + 5_000), pollMs: 20, hold: () => ({ release: async () => {} }), ledger: freshLedger() });
    handles.push(glass);
    await until(() => box.paths().includes("Incidents/920001/er-sheet.md"));
    expect(box.versionsOf("Incidents/920001/er-sheet.md")[0]!.content).toContain("verified by Ben");
  });

  test("a failed upload → failed/box_write_failed, and the RAM binder is wiped", async () => {
    const box = memoryBox(loadSeed());
    box.failNext("writeText", new Error("503 from the gateway"));
    const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
    mkdirSync(join(shm, "in"));
    writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(loadIncident()));
    const glass = await startGlass({ shm, box, resolves: async () => false, now: () => new Date(OPENED + 5_000), pollMs: 20, hold: () => ({ release: async () => {} }) });
    await glass.done;
    expect(statuses(shm)[0]).toMatchObject({ phase: "failed", error: "box_write_failed" });
    expect(readdirSync(shm)).toEqual(["out"]);
  });
});

describe("I-18 and I-19", () => {
  test("the sheet in Box is the same with the model on and off", async () => {
    const off = await rig();
    const on = await rig({ incident: { ...loadIncident(), shelf: { ...loadIncident().shelf, backend: "push" } } satisfies IncidentFile });
    await until(() => outbox(off.shm).length >= 3 && outbox(on.shm).length >= 3);
    expect(statuses(on.shm)[0]).toMatchObject({ model: "waiting", model_id: "qwen3:4b-instruct" });
    expect(on.box.versionsOf("Incidents/920001/er-sheet.md")).toEqual(off.box.versionsOf("Incidents/920001/er-sheet.md"));
  });

  test("the status reads provider_bytes_out from the glass's own ledger: a planted provider call shows up", async () => {
    const ledger = freshLedger();
    ledger.record({ kind: "call", actor: "glass", provider: "anthropic", summary: "a leak this test plants", bytesOut: 77 });
    const r = await rig({ ledger });
    await until(() => statuses(r.shm).length);
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "er_sheet", provider_bytes_out: 77 });
  });

  test("provider_bytes_out is measured from the ledger: 0 for Box and loopback calls, counted for anything else", () => {
    const l = new Ledger(join(mkdtempSync(join(tmpdir(), "glass-ledger-")), "ledger.db"));
    l.record({ kind: "call", actor: "glass", provider: "box", summary: "upload er-sheet.md", bytesOut: 2_000 });
    l.record({ kind: "call", actor: "glass", provider: "ollama-local", summary: "local chat", bytesOut: 0 });
    expect(providerBytesOut(l)).toBe(0);
    l.record({ kind: "call", actor: "glass", provider: "anthropic", summary: "a leak this test plants", bytesOut: 123 });
    expect(providerBytesOut(l)).toBe(123);
  });
});

describe("the bundle self-check (incident.bundle_sha256)", () => {
  test("a running bundle whose sha256 differs → failed/incident_invalid before any Box call; the right one reaches er_sheet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "glass-bundle-"));
    const bundlePath = join(dir, "glass.js");
    writeFileSync(bundlePath, "// a glass bundle (test bytes)\n");
    const sha = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
    const wrong = await rig({ bundlePath, incident: { ...loadIncident(), bundle_sha256: "f".repeat(64) } });
    await wrong.glass.done;
    expect(statuses(wrong.shm)).toEqual([expect.objectContaining({ phase: "failed", error: "incident_invalid" })]);
    expect(wrong.box.calls).toEqual([]);
    const right = await rig({ bundlePath, incident: { ...loadIncident(), bundle_sha256: sha } });
    await until(() => statuses(right.shm).length);
    expect(statuses(right.shm)[0]).toMatchObject({ phase: "er_sheet", error: null });
  });
});

describe("I-31: self-expiry with a fake clock", () => {
  test("past max age at start: status expired, /dev/shm/bg wiped except out/, hold released, done", async () => {
    const r = await rig({ clockMs: OPENED + loadIncident().limits.max_age_s * 1000 + 1 });
    await r.glass.done;
    expect(statuses(r.shm).at(-1)).toMatchObject({ phase: "expired", error: null });
    expect(readdirSync(r.shm)).toEqual(["out"]);
    expect(r.hold.released).toBe(1);
  });

  test("the clock passes max age after the sheet: expired follows er_sheet, and the binder is gone", async () => {
    const r = await rig();
    await until(() => outbox(r.shm).length >= 3);
    expect(existsSync(join(r.shm, "binder", "medical", "dad.md"))).toBe(true);
    // 1 ms before the deadline, over many expiry ticks (pollMs 20): still up, no expired status.
    r.clock.ms = OPENED + loadIncident().limits.max_age_s * 1000 - 1;
    await Bun.sleep(200);
    expect(r.glass.phase).not.toBe("expired");
    expect(statuses(r.shm).some((s) => s.phase === "expired")).toBe(false);
    expect(existsSync(join(r.shm, "binder", "medical", "dad.md"))).toBe(true);
    r.clock.ms = OPENED + loadIncident().limits.max_age_s * 1000;
    await r.glass.done;
    expect(statuses(r.shm).map((s) => s.phase).at(-1)).toBe("expired");
    expect(statuses(r.shm)[0]!.phase).toBe("er_sheet");
    expect(outbox(r.shm).at(-1)!.kind).toBe("status"); // nothing after the expired status
    expect(readdirSync(r.shm)).toEqual(["out"]);
    expect(r.glass.phase).toBe("expired");
  });
});
