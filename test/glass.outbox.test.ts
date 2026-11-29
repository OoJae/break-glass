/**
 * The glass outbox (src/glass/outbox.ts): every file through airlock-io, within GLASS_OUT_CAPS, at most one status per
 * STATUS_MIN_INTERVAL_MS, with slots kept for a terminal status. Also the static rule: nothing else in src/glass
 * writes airlock files.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlassOutbox, TERMINAL_RESERVE } from "../src/glass/outbox.ts";
import { memFs, nodeFs } from "../src/shared/airlock-io.ts";
import { GLASS_OUT_CAPS, STATUS_MIN_INTERVAL_MS, parseEnvelope, type GlassStatus, type NeedsBody } from "../src/shared/contracts.ts";

const status = (phase: GlassStatus["phase"], error: GlassStatus["error"] = null): GlassStatus => ({
  phase,
  egress_ok: true,
  binder: { files: 6, bytes: 4000, skipped: 0 },
  box: { reads: 9, writes: 1, bytes_out: 1800, er_sheet_file_id: "7031" },
  provider_bytes_out: 0,
  model: "off",
  model_id: null,
  timings_ms: { self_check: 3, mount: 40, er_sheet: 52, model_ready: null },
  error,
});
const needs: NeedsBody = {
  playbook_hint: "er_visit",
  local_time: "22:07",
  weekday: "Sat",
  on_call: ["child_b", "child_a"],
  notify: ["aunt"],
  place: "hosp_02",
  needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: true, parking: true, hotel_for: null },
  allow_auto: ["notify_relative"],
  plan_version: 2,
};
const SHM = "/dev/shm/bg";
const DIR = `${SHM}/out`;

function envelopes(fs: ReturnType<typeof memFs>) {
  return [...fs.files.entries()]
    .filter(([p]) => p.startsWith(`${DIR}/`))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([p, f]) => {
      const r = parseEnvelope("glass_out", f.data, p.slice(DIR.length + 1));
      if (!r.ok) throw new Error(r.issues.join("; "));
      return r.value;
    });
}

describe("glass outbox", () => {
  test("statuses are spaced at least STATUS_MIN_INTERVAL_MS apart; a burst of one phase costs one file and the newest wins", async () => {
    const fs = memFs();
    const out = await createGlassOutbox({ fs, shm: SHM, incidentId: "920001" });
    const t0 = performance.now();
    out.status(status("er_sheet"));
    out.status({ ...status("steady"), model: "loading" });
    out.status({ ...status("steady"), model: "ready" });
    await out.flush();
    const files = envelopes(fs);
    expect(files.map((e) => (e.kind === "status" ? `${e.body.phase}/${e.body.model}` : e.kind))).toEqual(["er_sheet/off", "steady/ready"]);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(STATUS_MIN_INTERVAL_MS);
    expect(Date.parse(files[1]!.at) - Date.parse(files[0]!.at)).toBeGreaterThanOrEqual(STATUS_MIN_INTERVAL_MS);
    expect(files.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("a waiting status is never replaced by one of another phase: the door acts on er_sheet, so it always arrives", async () => {
    const fs = memFs();
    const out = await createGlassOutbox({ fs, shm: SHM, incidentId: "920001", spacingMs: STATUS_MIN_INTERVAL_MS });
    out.status({ ...status("self_check"), model: "loading" });
    out.status(status("er_sheet"));
    out.status(status("steady"));
    await out.flush();
    expect(envelopes(fs).map((e) => (e.kind === "status" ? e.body.phase : e.kind))).toEqual(["self_check", "er_sheet", "steady"]);
  });

  test("each kind stops at its cap; the caller is told, and nothing is written", async () => {
    const fs = memFs();
    const out = await createGlassOutbox({ fs, shm: SHM, incidentId: "920001" });
    const sent = [];
    for (let i = 0; i < GLASS_OUT_CAPS.needs + 2; i++) sent.push(await out.send("needs", needs));
    expect(sent.filter(Boolean).length).toBe(GLASS_OUT_CAPS.needs);
    expect(out.dropped).toBe(2);
    expect(envelopes(fs).length).toBe(GLASS_OUT_CAPS.needs);
  });

  test("files already in out/ count toward the caps; the last status slots are kept for a terminal status", async () => {
    const fs = memFs();
    // A restarted glass finds the statuses an earlier run for this incident wrote, and counts them.
    for (let i = 1; i <= GLASS_OUT_CAPS.status - TERMINAL_RESERVE; i++) {
      fs.files.set(`${DIR}/0000000000aa-${String(i).padStart(6, "0")}-status.json`, { data: new TextEncoder().encode("{}"), modTime: new Date().toISOString() });
    }
    const out = await createGlassOutbox({ fs, shm: SHM, incidentId: "920001" });
    expect(out.counts.status).toBe(GLASS_OUT_CAPS.status - TERMINAL_RESERVE);
    out.status(status("steady"));
    expect(out.dropped).toBe(1);
    out.status(status("expired"));
    await out.flush();
    expect(out.counts.status).toBe(GLASS_OUT_CAPS.status - TERMINAL_RESERVE + 1);
  });

  test("a queued terminal status is never replaced by a later ordinary one", async () => {
    const fs = memFs();
    const out = await createGlassOutbox({ fs, shm: SHM, incidentId: "920001" });
    out.status(status("er_sheet"));
    out.status(status("failed", "box_write_failed"));
    out.status(status("steady"));
    await out.flush();
    expect(envelopes(fs).map((e) => (e.kind === "status" ? e.body.phase : e.kind))).toEqual(["er_sheet", "failed"]);
    expect(out.dropped).toBe(1);
  });

  test("on disk: names are gapless and every file is a valid glass_out envelope for this incident", async () => {
    const dir = mkdtempSync(join(tmpdir(), "glass-out-"));
    const out = await createGlassOutbox({ fs: nodeFs(), shm: dir, incidentId: "920001" });
    out.status(status("er_sheet"));
    await out.send("needs", needs);
    await out.flush();
    const names = readdirSync(join(dir, "out")).sort();
    expect(names.length).toBe(2);
    for (const [i, name] of names.entries()) {
      const r = parseEnvelope("glass_out", readFileSync(join(dir, "out", name)), name);
      expect(r.ok && r.value.seq === i + 1 && r.value.incident_id === "920001").toBe(true);
    }
  });
});

describe("only the outbox writes airlock files (static)", () => {
  const root = join(import.meta.dir, "..", "src", "glass");
  const sources = () => readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && f !== "outbox.ts");
  test("no other src/glass file imports airlock-io's writer, or names the out/ directory in any way", () => {
    // outbox.ts derives <shm>/out itself; the only other use of OUT_DIR is the wipe's keep-list in main.ts.
    const names = /\bcreateOutbox\b|["'`]out["'`/]|["'`][^"'`]*\/out\b|PATHS\.glass\.out\b/;
    expect(sources().filter((f) => names.test(readFileSync(join(root, f), "utf8")))).toEqual([]);
    const usesOutDir = sources().filter((f) => /\bOUT_DIR\b/.test(readFileSync(join(root, f), "utf8")));
    expect(usesOutDir).toEqual(["main.ts"]);
    expect(readFileSync(join(root, "main.ts"), "utf8").match(/\bOUT_DIR\b/g)!.length).toBe(2); // the import and the keep-list
  });

  test("the rule catches a hand-rolled write to out/ (the patterns are not vacuous)", () => {
    const names = /\bcreateOutbox\b|["'`]out["'`/]|["'`][^"'`]*\/out\b|PATHS\.glass\.out\b/;
    for (const bad of ['await Bun.write(join(shm, "out", "x-status.json"), "{}")', "writeFile(`${shm}/out/x.json`, b)", "fs.write(PATHS.glass.out + '/x', b)", 'join(shm, "out")'])
      expect(names.test(bad)).toBe(true);
  });
});
