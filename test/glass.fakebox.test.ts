/**
 * The glass over W6's fake Box and the committed Demo Family seed (demo/binder.seed.json), the way a Setup B glass
 * runs: the door pushes the seed into RAM and incident.json names the fake Box. The sheet the glass uploads must be
 * byte-identical to what `render` prints for the same seed (the acceptance cmp).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeBox } from "../src/demo/fakebox.ts";
import { binderFromSeed } from "../src/glass/boxmount.ts";
import { erSheetInputFrom, renderErSheet } from "../src/glass/ersheet.ts";
import { incidentBox, startGlass, type GlassHandle } from "../src/glass/main.ts";
import { proofBoxDelete } from "../src/glass/proof.ts";
import { parseEnvelope, V, type FakeBoxSeed } from "../src/shared/contracts.ts";
import { loadIncident } from "./fixtures/glass/fixtures.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "glass-fakebox-agent-"));
const DEMO_SEED = join(import.meta.dir, "..", "demo", "binder.seed.json");
const demoSeed = (): FakeBoxSeed => V.fakeBoxSeed.parse(JSON.parse(readFileSync(DEMO_SEED, "utf8")));
const handles: GlassHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()));
});

async function glassOnDemoSeed(withSeed = true) {
  const shm = mkdtempSync(join(tmpdir(), "glass-shm-"));
  mkdirSync(join(shm, "in"));
  writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(loadIncident()));
  if (withSeed) {
    mkdirSync(join(shm, "seed"));
    writeFileSync(join(shm, "seed", "fakebox.seed.json"), readFileSync(DEMO_SEED));
  }
  const at = Date.parse(loadIncident().opened_at) + 4_000;
  const glass = await startGlass({ shm, resolves: async () => false, now: () => new Date(at), pollMs: 20, hold: () => ({ release: async () => {} }) });
  handles.push(glass);
  return { shm, glass };
}
function out(shm: string) {
  if (!existsSync(join(shm, "out"))) return [];
  return readdirSync(join(shm, "out"))
    .sort()
    .map((n) => parseEnvelope("glass_out", readFileSync(join(shm, "out", n)), n))
    .flatMap((r) => (r.ok ? [r.value] : []));
}
async function until(cond: () => boolean, ms = 4_000) {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("glass over W6's fake Box (Setup B)", () => {
  test("the sheet in the fake Box is byte-identical to `render` on the same seed, and the fake Box lives in RAM", async () => {
    const { shm } = await glassOnDemoSeed();
    await until(() => out(shm).length >= 3);
    const [status, needs, roster] = out(shm);
    expect(status!.kind === "status" && status!.body).toMatchObject({ phase: "er_sheet", egress_ok: true, error: null });
    const box = createFakeBox({ seed: demoSeed(), persistDir: join(shm, "fakebox") });
    const root = (await box.findRoot("Demo Family"))!;
    const incidents = (await box.list(root.id)).find((e) => e.name === "Incidents")!;
    const folder = (await box.list(incidents.id)).find((e) => e.name === "920001")!;
    const sheet = (await box.list(folder.id)).find((e) => e.name === "er-sheet.md")!;
    expect(status!.kind === "status" && status!.body.box.er_sheet_file_id).toBe(sheet.id);
    const expected = renderErSheet(erSheetInputFrom(binderFromSeed(demoSeed()), loadIncident(), loadIncident().opened_at));
    expect(await box.readText(sheet.id)).toBe(expected);
    expect(sheet.modified_by?.id).toBe(demoSeed().agent.id);
    expect(needs!.kind).toBe("needs");
    expect(roster!.kind === "roster" && roster!.body).toMatchObject({ source: "initial", changed_by: "human", edited_by: "child_b" });
  });

  test("proof box-delete: the fake Box refuses, the line says simulated, and the sheet is still there", async () => {
    const { shm } = await glassOnDemoSeed();
    const boxFor = (i: Parameters<typeof incidentBox>[0]) => incidentBox(i, shm, () => new Date());
    expect(await proofBoxDelete({ shm, boxFor })).toEqual({ line: { refused: null, status: null, error: "no_er_sheet" }, code: 2 });
    await until(() => out(shm).length >= 1);
    expect(await proofBoxDelete({ shm, boxFor })).toEqual({ line: { refused: true, status: 403, simulated: true }, code: 0 });
    const box = createFakeBox({ seed: demoSeed(), persistDir: join(shm, "fakebox") });
    const root = (await box.findRoot("Demo Family"))!;
    const incidents = (await box.list(root.id)).find((e) => e.name === "Incidents")!;
    const folder = (await box.list(incidents.id)).find((e) => e.name === "920001")!;
    expect((await box.list(folder.id)).map((e) => e.name)).toContain("er-sheet.md");
    expect(await proofBoxDelete({ shm: mkdtempSync(join(tmpdir(), "glass-empty-")), boxFor })).toEqual({ line: { refused: null, status: null, error: "incident_invalid" }, code: 2 });
  });

  test("a fake-Box incident with no seed in RAM → failed/box_unreachable, nothing read", async () => {
    const { shm, glass } = await glassOnDemoSeed(false);
    await glass.done;
    expect(out(shm).map((e) => (e.kind === "status" ? [e.body.phase, e.body.error] : e.kind))).toEqual([["failed", "box_unreachable"]]);
  });
});
