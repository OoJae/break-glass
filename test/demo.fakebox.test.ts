/**
 * The fake Box passes the BUILD_SPEC §4.3 semantics table (W2 tests its gateway adapter against the same table):
 * versions and etags, stale ifMatch, refused deletes, findRoot never creating, modified_by, history and persistence.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contracts from "../src/shared/contracts.ts";
import { PATTERNS, V, type BoxEntry, type FakeBoxPort, type FakeBoxSeed } from "../src/shared/contracts.ts";
import { BoxConflictError, BoxNotFoundError, BoxStaleWriteError, FAKE_STATE_FILE, FAKE_VERSION_CAP, createFakeBox, fakeSeedIssues } from "../src/demo/fakebox.ts";

const AGENT = { id: "u-agent", name: "Break Glass agent" };
const BEN = { id: "u-ben", name: "Ben Demo" };
const ADA = { id: "u-ada", name: "Ada Demo" };
const SEED: FakeBoxSeed = {
  v: 1,
  root: "Demo Family",
  agent: AGENT,
  users: [BEN, ADA],
  files: [
    {
      path: "plan.md",
      versions: [
        { content: "## On call\n1. Ben — child_b\n", by: "u-ben", at: "2026-11-22T20:00:00Z" },
        { content: "## On call\n1. Ben — child_b\n2. Ada — child_a\n", by: "u-ada", at: "2026-11-25T03:40:00Z" },
      ],
    },
    { path: "medical/dad.md", versions: [{ content: "- Apixaban 5 mg\n", by: "u-ben", at: "2026-11-22T20:30:00Z" }] },
  ],
  edits: [{ edit_id: "ada_first_tonight", path: "plan.md", content: "## On call\n1. Ada — child_a\n2. Ben — child_b\n", by: "u-ada" }],
};

function clockAt(iso: string): { now: () => Date; advance: (s: number) => void } {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (s) => void (t += s * 1000) };
}
const fresh = (extra: Partial<Parameters<typeof createFakeBox>[0]> = {}) =>
  createFakeBox({ seed: SEED, clock: clockAt("2026-11-29T08:07:16Z").now, ...extra });
async function rootOf(box: FakeBoxPort): Promise<BoxEntry> {
  const root = await box.findRoot("Demo Family");
  if (!root) throw new Error("no root");
  return root;
}
async function fileNamed(box: FakeBoxPort, folderId: string, name: string): Promise<BoxEntry> {
  const hit = (await box.list(folderId)).find((e) => e.name === name);
  if (!hit) throw new Error(`no ${name}`);
  return hit;
}

describe("fake Box: the §4.3 semantics table", () => {
  test("a same-named write makes a new version: version_number + 1 and a new etag, history kept", async () => {
    const box = fresh();
    const root = await rootOf(box);
    const before = await fileNamed(box, root.id, "plan.md");
    expect(before.version_number).toBe(2);
    const r = await box.writeText(root.id, "plan.md", "## On call\n1. Mom — spouse\n");
    expect(r.created).toBe(false);
    expect(r.entry.id).toBe(before.id);
    expect(r.entry.version_number).toBe(3);
    expect(r.entry.etag).not.toBe(before.etag);
    expect(await box.readText(before.id)).toBe("## On call\n1. Mom — spouse\n");
    const { versions, history_available } = await box.versions(before.id);
    expect(history_available).toBe(true);
    expect(versions.map((v) => v.current)).toEqual([true, false, false]);
    expect(versions.map((v) => v.modified_by?.id)).toEqual(["u-agent", "u-ada", "u-ben"]);
    expect(new Set(versions.map((v) => v.id)).size).toBe(3);
  });

  test("a new name makes a new file (created: true) with version 1", async () => {
    const box = fresh();
    const folder = await box.ensureFolder((await rootOf(box)).id, "Incidents/1207");
    const r = await box.writeText(folder, "er-sheet.md", "# ER SHEET\n");
    expect(r.created).toBe(true);
    expect(r.entry.version_number).toBe(1);
    expect(r.entry.id).toMatch(new RegExp(PATTERNS.boxFileId));
    expect(r.entry.modified_by).toEqual(AGENT);
  });

  test("a stale ifMatch throws BoxStaleWriteError and writes nothing; the current etag goes through", async () => {
    const box = fresh();
    const root = await rootOf(box);
    const plan = await fileNamed(box, root.id, "plan.md");
    await box.humanWrite("plan.md", "## On call\n1. Ada — child_a\n", "u-ada");
    const err = await box.writeText(root.id, "plan.md", "agent overwrite", { ifMatch: plan.etag! }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BoxStaleWriteError);
    expect((err as Error).name).toBe("BoxStaleWriteError");
    const after = await box.info(plan.id);
    expect(err).toMatchObject({ status: 412, fileId: plan.id, expectedEtag: plan.etag, currentEtag: after.etag });
    expect(after.version_number).toBe(3);
    expect(await box.readText(plan.id)).toBe("## On call\n1. Ada — child_a\n");
    const ok = await box.writeText(root.id, "plan.md", "agent write", { ifMatch: after.etag! });
    expect(ok.entry.version_number).toBe(4);
  });

  test("tryDelete is refused with 403, and the file is still there", async () => {
    const box = fresh();
    const plan = await fileNamed(box, (await rootOf(box)).id, "plan.md");
    expect(await box.tryDelete(plan.id)).toEqual({ status: 403, refused: true });
    expect((await box.info(plan.id)).version_number).toBe(2);
  });

  test("findRoot returns only the shared root and never creates one", async () => {
    const box = fresh();
    const before = JSON.stringify(box.snapshot());
    expect(await box.findRoot("Family Binder")).toBeNull();
    const root = await rootOf(box);
    expect(root.type).toBe("folder");
    expect(root.name).toBe("Demo Family");
    expect(await box.findRoot("Family Binder")).toBeNull();
    expect(JSON.stringify(box.snapshot())).toBe(before);
  });

  test("modified_by is the agent for agent writes, and the human for humanWrite and applyEdit", async () => {
    const box = fresh();
    const root = await rootOf(box);
    expect((await box.writeText(root.id, "notes.md", "x")).entry.modified_by).toEqual(AGENT);
    expect((await box.humanWrite("medical/dad.md", "- Apixaban 5 mg\n- Lisinopril 10 mg\n", "u-ben")).modified_by).toEqual(BEN);
    const edited = await box.applyEdit("ada_first_tonight");
    expect(edited.modified_by).toEqual(ADA);
    expect(await box.readText(edited.id)).toBe(SEED.edits[0]!.content);
    expect(await box.whoami()).toEqual(AGENT);
  });

  test("applyEdit is idempotent; an unknown edit or a non-human author throws", async () => {
    const box = fresh();
    const first = await box.applyEdit("ada_first_tonight");
    const again = await box.applyEdit("ada_first_tonight");
    expect(again.version_number).toBe(first.version_number);
    await expect(box.applyEdit("mom_new_med_note")).rejects.toThrow("no scripted edit mom_new_med_note");
    await expect(box.humanWrite("plan.md", "x", "u-agent")).rejects.toThrow("not a human user");
    await expect(box.humanWrite("plan.md", "x", "u-nobody")).rejects.toThrow("not a human user");
  });

  test("state persists under persistDir: a second fake on the same directory sees every write, with the same ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fakebox-"));
    const a = fresh({ persistDir: dir });
    const folder = await a.ensureFolder((await rootOf(a)).id, "Incidents/1207");
    const sheet = await a.writeText(folder, "er-sheet.md", "# ER SHEET\n");
    await a.applyEdit("ada_first_tonight");
    const b = fresh({ persistDir: dir });
    expect(b.snapshot()).toEqual(a.snapshot());
    expect((await b.info(sheet.entry.id)).name).toBe("er-sheet.md");
    const next = await b.writeText(folder, "001-incident-opened.md", "x");
    expect(Number(next.entry.id)).toBeGreaterThan(Number(sheet.entry.id));
    expect(JSON.parse(readFileSync(join(dir, FAKE_STATE_FILE), "utf8")).root).toBe("Demo Family");
    expect(() => createFakeBox({ seed: { ...SEED, root: "Family Binder" }, persistDir: dir })).toThrow('is for "Demo Family"');
  });

  test("ensureFolder creates nested folders once, matches names case-insensitively, and refuses a file in the way", async () => {
    const box = fresh();
    const root = await rootOf(box);
    const a = await box.ensureFolder(root.id, "Incidents/1207/answers");
    expect(await box.ensureFolder(root.id, "incidents/1207/answers")).toBe(a);
    expect(await box.ensureFolder(root.id, "")).toBe(root.id);
    await expect(box.ensureFolder(root.id, "plan.md/x")).rejects.toBeInstanceOf(BoxConflictError);
    await expect(box.writeText(root.id, "Incidents", "x")).rejects.toBeInstanceOf(BoxConflictError);
    await expect(box.writeText(root.id, "a/b.md", "x")).rejects.toThrow("not a valid Box item name");
  });

  test("the errors are the contracts' own classes (D42), so instanceof works across both Box backends", () => {
    expect([BoxStaleWriteError, BoxNotFoundError, BoxConflictError]).toEqual([contracts.BoxStaleWriteError, contracts.BoxNotFoundError, contracts.BoxConflictError]);
  });

  test("unknown ids are 404s; folders list folders first, then files, by name", async () => {
    const box = fresh();
    const root = await rootOf(box);
    await expect(box.info("999")).rejects.toBeInstanceOf(BoxNotFoundError);
    await expect(box.readText(root.id)).rejects.toBeInstanceOf(BoxNotFoundError);
    await expect(box.list("999")).rejects.toBeInstanceOf(BoxNotFoundError);
    expect((await box.list(root.id)).map((e) => `${e.type}:${e.name}`)).toEqual(["folder:medical", "file:plan.md"]);
  });

  test("snapshot is a valid seed that rebuilds the same box", async () => {
    const box = fresh();
    const folder = await box.ensureFolder((await rootOf(box)).id, "Incidents/1207");
    await box.writeText(folder, "er-sheet.md", "# ER SHEET\n");
    const snap = box.snapshot();
    expect(V.fakeBoxSeed.check(snap).issues).toEqual([]);
    expect(fakeSeedIssues(snap)).toEqual([]);
    expect(snap.files.map((f) => f.path)).toEqual(["Incidents/1207/er-sheet.md", "medical/dad.md", "plan.md"]);
    expect(createFakeBox({ seed: snap }).snapshot()).toEqual(snap);
  });

  test("history is capped at the seed limit while version_number keeps counting", async () => {
    const box = fresh();
    const root = await rootOf(box);
    let last: BoxEntry | null = null;
    for (let i = 0; i < FAKE_VERSION_CAP + 5; i++) last = (await box.writeText(root.id, "log.md", `v${i + 1}`)).entry;
    expect(last!.version_number).toBe(FAKE_VERSION_CAP + 5);
    expect((await box.versions(last!.id)).versions.length).toBe(FAKE_VERSION_CAP);
    expect(V.fakeBoxSeed.check(box.snapshot()).issues).toEqual([]);
  });

  test("timestamps come from the clock, at Box's one-second precision", async () => {
    const clock = clockAt("2026-11-29T08:07:16.789Z");
    const box = createFakeBox({ seed: SEED, clock: clock.now });
    const r = await box.writeText((await rootOf(box)).id, "x.md", "x");
    expect(r.entry.modified_at).toBe("2026-11-29T08:07:16Z");
  });

  test("simulated latency applies to every call", async () => {
    const box = fresh({ latencyMs: 30 });
    const t0 = performance.now();
    await box.whoami();
    expect(performance.now() - t0).toBeGreaterThanOrEqual(25);
  });

  test("a seed with unknown authors, duplicate paths or a file in a folder's place is refused", () => {
    const bad: FakeBoxSeed = {
      ...SEED,
      files: [
        { path: "plan.md", versions: [{ content: "x", by: "u-nobody", at: "2026-11-22T20:00:00Z" }] },
        { path: "Plan.md", versions: [{ content: "x", by: "u-ben", at: "2026-11-22T20:00:00Z" }] },
        { path: "plan.md/x.md", versions: [{ content: "x", by: "u-ben", at: "2026-11-22T20:00:00Z" }] },
      ],
    };
    const issues = fakeSeedIssues(bad);
    expect(issues).toContain("plan.md v1: unknown author u-nobody");
    expect(issues).toContain("Plan.md: listed twice");
    expect(issues).toContain("plan.md: is both a file and a folder");
    expect(() => createFakeBox({ seed: bad })).toThrow("fake Box seed");
  });
});
