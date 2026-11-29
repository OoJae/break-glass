/**
 * The committed seeds rebuild byte for byte, and seedBox writes only agent-owned paths (a Box connection authors every
 * write as the agent account, so human files are made by people, following demo/box-human-script.md).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V, agentMayWrite, type FakeBoxSeed } from "../src/shared/contracts.ts";
import { createFakeBox } from "../src/demo/fakebox.ts";
import { DEMO_DIR, SEEDS, SeedError, SeedRefusedError, buildSeed, loadDemoSeed, seedBox, seedJson } from "../src/demo/seed.ts";

const seed = loadDemoSeed();
const agentFiles = seed.files.filter((f) => agentMayWrite(f.path)).map((f) => f.path);
const humanFiles = seed.files.filter((f) => !agentMayWrite(f.path)).map((f) => f.path);
/** The Box after the people ran the human script: only their files, and the agent account invited. */
const humanOnly: FakeBoxSeed = { ...seed, files: seed.files.filter((f) => !agentMayWrite(f.path)) };

describe("seed build | check", () => {
  test("every committed seed is byte-identical to a rebuild from its history", () => {
    for (const s of SEEDS) {
      const committed = readFileSync(join(DEMO_DIR, s.seed));
      expect({ seed: s.seed, same: Buffer.from(seedJson(buildSeed(s.history))).equals(committed) }).toEqual({ seed: s.seed, same: true });
    }
  });

  test("the CLI check exits 0 on the committed seeds", () => {
    const r = Bun.spawnSync([process.execPath, "run", join(DEMO_DIR, "../src/demo/seed.ts"), "check"], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("ok ");
  });

  test("a history whose binder folder disagrees with it is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "demo-"));
    cpSync(DEMO_DIR, dir, { recursive: true });
    writeFileSync(join(dir, "binder/Demo Family/stray.md"), "> SYNTHETIC: fictional people.\n");
    expect(() => buildSeed("binder.history.json", dir)).toThrow("binder/Demo Family/stray.md is not in the history");
    const h = JSON.parse(readFileSync(join(dir, "binder.history.json"), "utf8"));
    h.files[1].versions.reverse();
    mkdirSync(join(dir, "bad"), { recursive: true });
    writeFileSync(join(dir, "bad/history.json"), JSON.stringify(h));
    const err = (() => {
      try {
        buildSeed("bad/history.json", dir);
      } catch (e) {
        return e as SeedError;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(SeedError);
    expect(err!.issues.join("\n")).toContain("plan.md: the last version must come from binder/Demo Family/plan.md");
    expect(() => buildSeed("../outside.json", dir)).toThrow("is outside");
  });

  test("the seeds validate and the demo seed has the expected files", () => {
    for (const s of SEEDS) expect(V.fakeBoxSeed.check(loadDemoSeed(join(DEMO_DIR, s.seed))).issues).toEqual([]);
    expect(agentFiles).toEqual(["records/dad.record.md", "records/sources/dad.source.md", "Proposals/P-0004-dad.md"]);
    expect(humanFiles).toEqual(["README.md", "plan.md", "medical/dad.md", "medical/mom.md"]);
  });
});

describe("seedBox", () => {
  test("writes only the agent-owned files, every version in order, authored by the agent; human files are untouched", async () => {
    const box = createFakeBox({ seed: humanOnly });
    const before = JSON.stringify(box.snapshot().files);
    const r = await seedBox(box, seed);
    expect(r.refused).toEqual(humanFiles);
    expect(r.written).toEqual([
      { path: "records/dad.record.md", versions: 2 },
      { path: "records/sources/dad.source.md", versions: 2 },
      { path: "Proposals/P-0004-dad.md", versions: 1 },
    ]);
    const after = box.snapshot();
    expect(JSON.stringify(after.files.filter((f) => !agentMayWrite(f.path)))).toBe(before);
    for (const path of agentFiles) {
      const got = after.files.find((f) => f.path === path)!;
      const want = seed.files.find((f) => f.path === path)!;
      expect(got.versions.map((v) => v.content)).toEqual(want.versions.map((v) => v.content));
      expect(got.versions.every((v) => v.by === seed.agent.id)).toBe(true);
    }
  });

  test("a second run changes nothing; a changed agent file gets one new version", async () => {
    const box = createFakeBox({ seed: humanOnly });
    await seedBox(box, seed);
    expect((await seedBox(box, seed)).unchanged).toEqual(agentFiles);
    const root = (await box.findRoot("Demo Family"))!;
    const proposals = (await box.list(root.id)).find((e) => e.name === "Proposals")!;
    await box.writeText(proposals.id, "P-0004-dad.md", "changed");
    const r = await seedBox(box, seed);
    expect(r.written).toEqual([{ path: "Proposals/P-0004-dad.md", versions: 1 }]);
    expect(box.snapshot().files.find((f) => f.path === "Proposals/P-0004-dad.md")!.versions.length).toBe(3);
  });

  test("refuses a human path outright and writes nothing", async () => {
    const box = createFakeBox({ seed: humanOnly });
    const before = JSON.stringify(box.snapshot());
    await expect(seedBox(box, seed, { only: ["records/dad.record.md", "plan.md"] })).rejects.toBeInstanceOf(SeedRefusedError);
    await expect(seedBox(box, seed, { only: ["medical/dad.md"] })).rejects.toThrow("refused: medical/dad.md");
    await expect(seedBox(box, seed, { only: ["nope.md"] })).rejects.toThrow("not in the seed");
    expect(JSON.stringify(box.snapshot())).toBe(before);
    expect((await seedBox(box, seed, { only: ["Proposals/P-0004-dad.md"] })).written).toEqual([{ path: "Proposals/P-0004-dad.md", versions: 1 }]);
  });

  test("never creates the binder root", async () => {
    const other = createFakeBox({ seed: { ...humanOnly, root: "Family Binder" } });
    const before = JSON.stringify(other.snapshot());
    await expect(seedBox(other, seed)).rejects.toThrow('no "Demo Family" folder');
    expect(JSON.stringify(other.snapshot())).toBe(before);
  });
});
