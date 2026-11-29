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
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import { parseEnvelope, V, type BoxPort, type FakeBoxSeed } from "../src/shared/contracts.ts";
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

  test("proof box-delete aims at the incident's first timeline file, never the ER sheet; the fake Box refuses (simulated) and both stay", async () => {
    const { shm } = await glassOnDemoSeed();
    const tried: string[] = [];
    const boxFor = (i: Parameters<typeof incidentBox>[0]): BoxPort => {
      const b = incidentBox(i, shm, () => new Date());
      return new Proxy(b, {
        get: (t, k) => {
          if (k === "tryDelete") return (id: string) => (tried.push(id), t.tryDelete(id));
          const v = Reflect.get(t, k) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
    };
    const incidentFolder = async () => {
      const box = createFakeBox({ seed: demoSeed(), persistDir: join(shm, "fakebox") });
      const incidents = (await box.list((await box.findRoot("Demo Family"))!.id)).find((e) => e.name === "Incidents")!;
      const folder = (await box.list(incidents.id)).find((e) => e.name === "920001");
      return folder ? box.list(folder.id) : [];
    };
    await until(() => out(shm).length >= 1); // the ER sheet is in Box, and no timeline file yet
    expect(await proofBoxDelete({ shm, boxFor })).toEqual({ line: { refused: null, status: null, error: "no_timeline_file" }, code: 2 });
    const inbox = await createOutbox({ fs: nodeFs(), dir: join(shm, "in"), direction: "glass_in" });
    await inbox.write("event", "920001", { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" });
    const t0 = performance.now();
    while (!(await incidentFolder()).some((e) => e.name === "001-incident-opened.md")) {
      if (performance.now() - t0 > 4_000) throw new Error("timed out");
      await Bun.sleep(20);
    }
    expect(await proofBoxDelete({ shm, boxFor })).toEqual({ line: { refused: true, status: 403, simulated: true }, code: 0 });
    const files = await incidentFolder();
    expect(tried).toEqual([files.find((e) => e.name === "001-incident-opened.md")!.id]);
    expect(files.map((e) => e.name)).toEqual(expect.arrayContaining(["er-sheet.md", "001-incident-opened.md"]));
    expect(await proofBoxDelete({ shm: mkdtempSync(join(tmpdir(), "glass-empty-")), boxFor })).toEqual({ line: { refused: null, status: null, error: "incident_invalid" }, code: 2 });
  });

  test("a fake-Box incident with no seed in RAM → failed/box_unreachable, nothing read", async () => {
    const { shm, glass } = await glassOnDemoSeed(false);
    await glass.done;
    expect(out(shm).map((e) => (e.kind === "status" ? [e.body.phase, e.body.error] : e.kind))).toEqual([["failed", "box_unreachable"]]);
  });
});
