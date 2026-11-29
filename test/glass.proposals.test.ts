/**
 * Proposals (src/glass/proposals.ts, through the loop): copy-proof candidates, I-32 (approval needs a ticked version
 * made by someone other than the agent), parsing W6's demo proposal, applying it to the verified record with its
 * verbatim source copy, and drafting a new proposal from a new medical version with the model ready. SYNTHETIC data.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { createFakeBox } from "../src/demo/fakebox.ts";
import { startGlass, type GlassHandle } from "../src/glass/main.ts";
import type { GlassModel } from "../src/glass/model.ts";
import { applyProposal, candidateSchema, foundWordForWord, idCandidates, nextProposalId, parseProposal, proposalApproved, renderProposal, strengthCandidates, type MedicalDraft } from "../src/glass/proposals.ts";
import type { Shelf, ShelfOptions } from "../src/glass/shelf.ts";
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import { parseRecordMd, type BoxEntry, type BoxPort, type FakeBoxSeed, type IncidentFile } from "../src/shared/contracts.ts";
import { loadIncident, loadSeed } from "./fixtures/glass/fixtures.ts";
import { memoryBox } from "./fixtures/glass/memory-box.ts";

const OPENED = Date.parse(loadIncident().opened_at);
const demoSeed = (): FakeBoxSeed => JSON.parse(readFileSync(join(import.meta.dir, "..", "demo", "binder.seed.json"), "utf8")) as FakeBoxSeed;
const latest = (seed: FakeBoxSeed, path: string) => seed.files.find((f) => f.path === path)!.versions.at(-1)!.content;
const entry = (by: string | null, version = 2): BoxEntry => ({ type: "file", id: "1", name: "P-0004-dad.md", etag: "2", sha1: null, size: 1, version_number: version, modified_at: "2026-11-29T04:20:00Z", modified_by: by ? { id: by, name: by } : null });
const handles: GlassHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()));
});

describe("copy-proof candidates", () => {
  test("IDs and strengths are offered only as strings found in the file; schema keys are alphabetical", () => {
    const text = latest(demoSeed(), "medical/dad.md");
    expect(idCandidates(text)).toContain("0MX4-KD2-PL19");
    expect(strengthCandidates(text)).toEqual(expect.arrayContaining(["5 mg", "500 mg", "40 mg", "0.4 mg", "10 mg"]));
    const schema = candidateSchema(text) as { properties: Record<string, { items: { enum?: string[]; properties?: Record<string, { enum?: string[] }> } }> };
    expect(Object.keys(schema.properties)).toEqual(["allergies", "conditions", "doctors", "insurance_member_ids", "medications"]);
    expect(schema.properties.insurance_member_ids!.items.enum!.every((id) => text.includes(id))).toBe(true);
    expect(Object.keys(schema.properties.medications!.items.properties!)).toEqual(["name", "strength"]);
    expect(schema.properties.medications!.items.properties!.strength!.enum!.every((s) => s === "" || text.includes(s))).toBe(true);
  });
});

describe("I-32: approval needs a ticked version made by someone other than the agent", () => {
  const ticked = "## Approve\n- [x] Approve\n";
  test("ticked by a person → approved; ticked by the agent, unticked, or by nobody known → not", () => {
    expect(proposalApproved(entry("u-ben"), ticked, "u-agent")).toBe(true);
    expect(proposalApproved(entry("u-ben"), "## Approve\n- [X] Approve\n", "u-agent")).toBe(true);
    expect(proposalApproved(entry("u-agent"), ticked, "u-agent")).toBe(false);
    expect(proposalApproved(entry("u-ben"), "## Approve\n- [ ] Approve\n", "u-agent")).toBe(false);
    expect(proposalApproved(entry(null), ticked, "u-agent")).toBe(false);
    expect(proposalApproved(entry("u-ben"), ticked, null)).toBe(false);
  });
});

describe("W6's demo proposal, parsed and applied", () => {
  test("P-0004 names medical/dad.md v3 and adds lisinopril; applied, the record says who verified it against which source", () => {
    const seed = demoSeed();
    const p = parseProposal("Proposals/P-0004-dad.md", latest(seed, "Proposals/P-0004-dad.md"))!;
    expect(p).toEqual({ id: "P-0004", person: "dad", source: { path: "medical/dad.md", version: 3 }, add: { Medications: ["- lisinopril | dose: 10 mg | schedule: once daily | for: blood pressure"] } });
    const medical = latest(seed, "medical/dad.md");
    const next = applyProposal(latest(seed, "records/dad.record.md"), p, { text: medical, version: 3 }, "Ben", "2026-11-28")!;
    const rec = parseRecordMd(next).record!;
    expect(rec.meta).toMatchObject({ verified_by: "Ben", verified_at: "2026-11-28", source_version: 3, proposal: "P-0004", source_sha1: createHash("sha1").update(medical).digest("hex") });
    expect(rec.sections.Medications!.map((e) => e.head)).toEqual(["apixaban", "metformin", "atorvastatin", "tamsulosin", "lisinopril"]);
    expect(rec.sections.Allergies!.length).toBe(2);
  });

  test("a proposal without a source version, or for another path, is not a proposal", () => {
    expect(parseProposal("Proposals/P-0004-dad.md", "## Add to Medications\n- x\n")).toBeNull();
    expect(parseProposal("plan.md", "`medical/dad.md` v3")).toBeNull();
    expect(nextProposalId(["Proposals/P-0004-dad.md", "Proposals/P-0011-mom.md", "plan.md"])).toBe("P-0012");
  });

  test("V2P2S-09: a proposal's source is its own person's medical file; naming another person's file makes it no proposal", () => {
    const add = "\n\n## Add to Medications\n- lisinopril | dose: 10 mg\n\n## Approve\n- [x] Approve\n";
    expect(parseProposal("Proposals/P-0009-dad.md", `from \`medical/mom.md\` v1 (Mom)${add}`)).toBeNull();
    expect(parseProposal("Proposals/P-0009-dad.md", `from \`medical/dad.md\` v3, see also \`medical/mom.md\` v1${add}`)).toBeNull();
    expect(parseProposal("Proposals/P-0009-dad.md", `from \`medical/dad.md\` v3 (Mom)${add}`)?.source).toEqual({ path: "medical/dad.md", version: 3 });
  });
});

describe("renderProposal: only what the file says verbatim, and only what the record lacks", () => {
  test("V2P2S-11: 'found word for word' means a whole phrase: no name inside a longer word, no strength or ID inside a longer one", () => {
    const medical = "## Medicines\n- Lisinopril 25 mg once a day. (Mom)\n- Ferrous sulfate for low iron, 65 mg.\n\n## Insurance\n- Member 0MX4-KD2-PL19\n\n## Home\n- Keep the environment calm.\n";
    expect(foundWordForWord(medical, "iron", true)).toBe(true);
    expect(foundWordForWord(medical, "environ", true)).toBe(false);
    expect(foundWordForWord(medical, "5 mg")).toBe(false);
    expect(foundWordForWord(medical, "0MX4-KD2-PL1")).toBe(false);
    expect(foundWordForWord(medical, "0MX4-KD2-PL19")).toBe(true);
    const draft: MedicalDraft = {
      allergies: [],
      conditions: ["environ", "low iron"],
      doctors: [],
      insurance_member_ids: ["0MX4-KD2-PL1", "0MX4-KD2-PL19"],
      medications: [
        { name: "Lisinopril", strength: "5 mg" },
        { name: "lisinopril", strength: "25 mg" },
        { name: "sulfa", strength: "" },
      ],
    };
    const text = renderProposal({ id: "P-0006", incident: loadIncident(), person: "dad", medical: { text: medical, entry: entry("u-mom", 4) }, record: null, draft })!;
    expect(parseProposal("Proposals/P-0006-dad.md", text)!.add).toEqual({
      Medications: ["- lisinopril | dose: 25 mg"],
      Conditions: ["- low iron"],
      Insurance: ["- member ID | member_id: 0MX4-KD2-PL19"],
    });
  });


  test("a retyped ID, a strength not in the file, and a name not in the file are dropped; known entries are not re-proposed", () => {
    const seed = demoSeed();
    const medical = latest(seed, "medical/dad.md");
    const draft: MedicalDraft = {
      allergies: ["Penicillin", "latex"],
      conditions: ["Atrial fibrillation"],
      doctors: [],
      insurance_member_ids: ["0MX4-KD2-PL19", "0MX4-KD2-PL18"],
      medications: [
        { name: "Lisinopril", strength: "10 mg" },
        { name: "Apixaban", strength: "5 mg" },
        { name: "Warfarin", strength: "5 mg" },
        { name: "Metoprolol", strength: "25 mg" },
      ],
    };
    const text = renderProposal({ id: "P-0005", incident: loadIncident(), person: "dad", medical: { text: medical, entry: { ...entry("u-mom", 3), modified_at: "2026-11-28T23:40:00Z" } }, record: parseRecordMd(latest(seed, "records/dad.record.md")).record, draft })!;
    expect(text).toContain("drafted this from `medical/dad.md` v3 (Mom, 2026-11-28)");
    const p = parseProposal("Proposals/P-0005-dad.md", text)!;
    expect(p.add).toEqual({ Medications: ["- Lisinopril | dose: 10 mg"] });
    expect(text).toContain("- [ ] Approve");
    expect(text).not.toContain("PL18");
    expect(text).not.toContain("Metoprolol");
  });
});

/** A ready stub model whose medical draft is fixed. */
const draftingModel = (draft: MedicalDraft): GlassModel => ({
  id: "qwen3:4b-instruct",
  compilePlan: async () => ({ notes: "", weekday: [], weekend: [] }),
  answer: async () => ({ answer: "", cites: [] }),
  draft: async <T,>() => draft as T,
});
const readyShelf = (model: GlassModel | null) => (_o: ShelfOptions): Shelf => ({ state: model ? "ready" : "off", model, pull: async () => {}, receive: async () => {}, warm: async () => {}, stop: async () => {} });

async function glassOver(box: BoxPort, model: GlassModel | null, incident: IncidentFile = loadIncident()) {
  const shm = mkdtempSync(join(tmpdir(), "glass-prop-shm-"));
  mkdirSync(join(shm, "in"), { recursive: true });
  writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(incident));
  const glass = await startGlass({
    shm,
    root: mkdtempSync(join(tmpdir(), "glass-prop-root-")),
    box,
    resolves: async () => false,
    now: () => new Date(OPENED + 5_000),
    pollMs: 20,
    binderPollMs: 100,
    hold: () => ({ release: async () => {} }),
    ledger: new Ledger(join(mkdtempSync(join(tmpdir(), "glass-prop-ledger-")), "ledger.db")),
    shelf: readyShelf(model),
  });
  handles.push(glass);
  const inbox = await createOutbox({ fs: nodeFs(), dir: join(shm, "in"), direction: "glass_in" });
  return { shm, glass, inbox };
}
async function until<T>(get: () => T | undefined | null | false, timeoutMs = 4_000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - t0 > timeoutMs) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("proposals in the loop", () => {
  test("ben_approves_proposal on W6's fake Box → the record (v3, proposal P-0004, verified by Ben) and its verbatim source copy", async () => {
    const seed = demoSeed();
    const box = createFakeBox({ seed, persistDir: null, clock: () => new Date(OPENED + 5_000) });
    const g = await glassOver(box, null);
    await until(() => box.snapshot().files.find((f) => f.path === "Incidents/920001/er-sheet.md"));
    await g.inbox.write("fake_edit", "920001", { edit_id: "ben_approves_proposal" });
    const record = await until(() => {
      const f = box.snapshot().files.find((x) => x.path === "records/dad.record.md")!;
      return f.versions.length === 3 ? f.versions.at(-1)! : null;
    });
    expect(record.by).toBe("u-agent");
    expect(parseRecordMd(record.content).record!.meta).toMatchObject({ verified_by: "Ben", source_version: 3, proposal: "P-0004" });
    expect(box.snapshot().files.find((x) => x.path === "records/sources/dad.source.md")!.versions.at(-1)!.content).toBe(latest(seed, "medical/dad.md"));
    await Bun.sleep(400); // later polls do not apply it twice
    expect(box.snapshot().files.find((x) => x.path === "records/dad.record.md")!.versions.length).toBe(3);
  });

  test("a proposal a person ticked while no glass existed is applied when the loop starts", async () => {
    const seed = demoSeed();
    const ticked = seed.edits.find((e) => e.edit_id === "ben_approves_proposal")!;
    seed.files.find((f) => f.path === ticked.path)!.versions.push({ content: ticked.content, by: ticked.by, at: "2026-11-29T01:00:00Z" });
    const box = createFakeBox({ seed, persistDir: null, clock: () => new Date(OPENED + 5_000) });
    await glassOver(box, null, { ...loadIncident(), fake_edits: [] });
    const record = await until(() => box.snapshot().files.find((x) => x.path === "records/dad.record.md")!.versions[2]);
    expect(parseRecordMd(record.content).record!.meta).toMatchObject({ verified_by: "Ben", proposal: "P-0004", source_version: 3 });
  });

  test("a tick the agent made itself is not an approval: the record is untouched", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const g = await glassOver(box, null);
    await until(() => box.paths().includes("Incidents/920001/er-sheet.md"));
    const before = box.versionsOf("records/dad.record.md").length;
    const root = (await box.findRoot("Demo Family"))!;
    const folder = await box.ensureFolder(root.id, "Proposals");
    const medicalV = box.versionsOf("medical/dad.md").length;
    await box.writeText(folder, "P-0009-dad.md", `# Proposal P-0009 · dad\n\nfrom \`medical/dad.md\` v${medicalV} (Mom)\n\n## Add to Medications\n- lisinopril | dose: 10 mg\n\n## Approve\n- [x] Approve\n`);
    await Bun.sleep(500);
    expect(box.versionsOf("records/dad.record.md").length).toBe(before);
    void g;
  });

  test("V2P2S-09: a person-ticked P-0009-dad.md whose source is medical/mom.md writes neither Dad's record nor his source copy", async () => {
    const box = memoryBox(demoSeed(), () => new Date(OPENED + 5_000)); // W6's seed has medical/mom.md
    const g = await glassOver(box, null, { ...loadIncident(), fake_edits: [] });
    await until(() => box.paths().includes("Incidents/920001/er-sheet.md"));
    const before = { record: box.versionsOf("records/dad.record.md").length, source: box.versionsOf("records/sources/dad.source.md").length };
    const momV = box.versionsOf("medical/mom.md").length;
    expect(momV).toBeGreaterThan(0);
    const text = `# Proposal P-0009 · dad\n\nfrom \`medical/mom.md\` v${momV} (Mom)\n\n## Add to Medications\n- lisinopril | dose: 10 mg\n\n## Approve\n- [x] Approve\n`;
    box.humanWrite("Proposals/P-0009-dad.md", text, "u-ben"); // a person's tick, so only the source rule can refuse it
    await until(() => box.paths().includes("Proposals/P-0009-dad.md"));
    await Bun.sleep(600); // several 100 ms binder polls
    expect({ record: box.versionsOf("records/dad.record.md").length, source: box.versionsOf("records/sources/dad.source.md").length }).toEqual(before);
    void g;
  });

  test("a new medical version with the model ready → a copy-proof draft in Proposals/ (once per version)", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    // Metformin is already verified; atorvastatin is new; the ID is retyped (not in the file), so it is dropped.
    const draft: MedicalDraft = { allergies: [], conditions: [], doctors: [], insurance_member_ids: ["999-RETYPED-1"], medications: [{ name: "Metformin", strength: "500 mg" }, { name: "Atorvastatin", strength: "40 mg" }] };
    const g = await glassOver(box, draftingModel(draft));
    await until(() => box.paths().includes("Incidents/920001/er-sheet.md"));
    box.humanWrite("medical/dad.md", `${box.versionsOf("medical/dad.md").at(-1)!.content}- Atorvastatin 40 mg at bedtime, since Nov 28. (Mom)\n`, "u-mom");
    const path = await until(() => box.paths().find((p) => /^Proposals\/P-\d{4}-dad\.md$/.test(p) && p !== "Proposals/P-0004-dad.md"));
    expect(path).toBe("Proposals/P-0005-dad.md");
    const text = box.versionsOf(path)[0]!.content;
    expect(parseProposal(path, text)!.add).toEqual({ Medications: ["- Atorvastatin | dose: 40 mg"] });
    expect(text).not.toContain("RETYPED");
    await Bun.sleep(400);
    expect(box.paths().filter((p) => p.startsWith("Proposals/"))).toEqual(["Proposals/P-0004-dad.md", "Proposals/P-0005-dad.md"]);
    void g;
  });
});
