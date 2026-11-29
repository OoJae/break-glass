/**
 * The real-family kit: demo/real-family-template/ parses as it stands, a filled-in copy passes check-real against its
 * family.json, and check-real names the mistakes a family is likely to make in plain words (BUILD_SPEC §3.6).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { V, familyIssues, parsePlanMd, parseRecordMd, type FamilyConfig } from "../src/shared/contracts.ts";
import { TEMPLATE_MARK, checkRealBinder, checkRealCli, lineChanges } from "../src/demo/realcheck.ts";
import { DEMO_DIR } from "../src/demo/seed.ts";

const KIT = join(DEMO_DIR, "real-family-template");
const DEMO = V.family.parse(JSON.parse(readFileSync(join(DEMO_DIR, "family.demo.json"), "utf8")));
/** A real family's family.json, as W5's init would write it (one hospital, the kit's roles). */
const FAMILY: FamilyConfig = {
  ...DEMO,
  family_id: "fam-test1",
  label: "Test Family",
  box_root: "Family Binder",
  auth: { ...DEMO.auth, demo_pin: null },
  places: [
    { id: "hosp_01", kind: "hosp", name: "Example Hospital ER", lat: 41.9, lon: -87.6 },
    { id: "home", kind: "home", name: "Home", lat: null, lon: null },
  ],
};
const sha1 = (t: string) => createHash("sha1").update(t).digest("hex");
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf8");
const dropLine = (text: string, mark: string) =>
  text
    .split("\n")
    .filter((l) => !l.includes(mark))
    .join("\n")
    .replace(/^\n+/, "");

/** What SETUP.md asks a family to do: copy, rename to `dad`, delete the SYNTHETIC lines, keep the verified copy. */
function filledIn(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "w6-real-")), "family-binder");
  cpSync(KIT, dir, { recursive: true });
  rmSync(join(dir, "SETUP.md"));
  renameSync(join(dir, "medical/person.md"), join(dir, "medical/dad.md"));
  renameSync(join(dir, "records/person.record.md"), join(dir, "records/dad.record.md"));
  rmSync(join(dir, "records/sources/person.source.md"));
  for (const rel of ["README.md", "plan.md", "medical/dad.md", "records/dad.record.md"]) writeFileSync(join(dir, rel), dropLine(read(dir, rel), TEMPLATE_MARK));
  const medical = read(dir, "medical/dad.md");
  writeFileSync(join(dir, "records/sources/dad.source.md"), medical);
  writeFileSync(join(dir, "records/dad.record.md"), read(dir, "records/dad.record.md").replace("person: person", "person: dad").replace(/source_sha1: [0-9a-f]{40}/, `source_sha1: ${sha1(medical)}`));
  return dir;
}

/** A binder folder holding exactly these files. */
function binder(files: Record<string, string | Uint8Array>): string {
  const dir = mkdtempSync(join(tmpdir(), "w6-binder-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
const GOOD_PLAN = read(filledIn(), "plan.md");
const GOOD_RECORD = "---\nrecord: v1\nperson: dad\ndisplay_name: Example Name\nverified_by: Ada\nverified_at: 2026-11-28\n---\n## Allergies\n- penicillin | reaction: hives | severity: moderate\n";

describe("demo/real-family-template", () => {
  test("as it stands, plan.md and the record parse with no issues; only its SYNTHETIC lines are problems", () => {
    expect(parsePlanMd(read(KIT, "plan.md"))).toMatchObject({ issues: [], on_call: [{ rank: 1, role: "child_a" }, { rank: 2, role: "child_b" }, { rank: 3, role: "spouse" }] });
    expect(parseRecordMd(read(KIT, "records/person.record.md")).issues).toEqual([]);
    expect(read(KIT, "records/sources/person.source.md")).toBe(read(KIT, "medical/person.md"));
    expect(parseRecordMd(read(KIT, "records/person.record.md")).record!.meta.source_sha1).toBe(sha1(read(KIT, "medical/person.md")));
    const r = checkRealBinder(KIT);
    expect(r.read).toEqual(["README.md", "medical/person.md", "plan.md", "records/person.record.md", "records/sources/person.source.md"]);
    expect(r.problems.length).toBe(5);
    for (const p of r.problems) expect(p).toContain(TEMPLATE_MARK);
    expect(r.notes).toContain("SETUP.md: the glass never reads this file (fine for notes meant only for people).");
  });

  test("a copy filled in the way SETUP.md says passes against the family's family.json", () => {
    expect(familyIssues(FAMILY)).toEqual([]);
    const dir = filledIn();
    const r = checkRealBinder(dir, FAMILY);
    expect(r.problems).toEqual([]);
    expect(r.read).toEqual(["README.md", "medical/dad.md", "plan.md", "records/dad.record.md", "records/sources/dad.source.md"]);
    const familyFile = join(dir, "..", "family.json");
    writeFileSync(familyFile, JSON.stringify(FAMILY));
    const lines: string[] = [];
    expect(checkRealCli([dir, "--family", familyFile], (l) => void lines.push(l))).toBe(0);
    expect(lines.at(-1)).toBe("ok: nothing here would stop the glass.");
  });

  test("SETUP.md names every kit file, the folder, and the check command", () => {
    const setup = read(KIT, "SETUP.md");
    for (const s of ["**Family Binder**", "plan.md", "medical/<person>.md", "records/<person>.record.md", "records/sources/<person>.source.md", "bun run src/demo/seed.ts check-real", "Never upload `records/` or `Proposals/` yourself"]) expect(setup).toContain(s);
  });
});

describe("check-real names the likely mistakes in plain words", () => {
  test("file names the glass would never read", () => {
    const r = checkRealBinder(binder({ "Plan.md": GOOD_PLAN, "medical/Dad.md": "x\n", "medical/dad.txt": "x\n", "notes.txt": "x\n", ".DS_Store": "x" }));
    expect(r.problems).toEqual([
      "Plan.md is not read by the glass: names are case-sensitive. Rename it plan.md.",
      "medical/Dad.md is not read by the glass: names are case-sensitive. Rename it medical/dad.md.",
      expect.stringContaining("medical/dad.txt is not read by the glass. It reads plan.md, medical/<person>.md"),
      "There is no plan.md, so the glass falls back to family.json's order and no plan edit can page a new #1.",
    ]);
    expect(r.notes).toEqual(["notes.txt: the glass never reads this file (fine for notes meant only for people)."]);
  });

  test("plan.md: parsePlanMd's issues with the allowed words, an empty On call, and gaps in the numbering", () => {
    const plan = ["## On call", "1. Ben", "2. Ada — kid", "3. Mom — spouse", "## Places", "- hospital: hosp_01", "## Agent may do alone", "- book_hotel"].join("\n");
    const r = checkRealBinder(binder({ "plan.md": plan }));
    expect(r.problems).toEqual([
      'plan.md line 2: on-call entry needs a role id ("1. Ada — child_a").',
      expect.stringMatching(/^plan\.md line 3: unknown role "kid"\. Role ids are: self, spouse, .*caregiver\.$/),
      expect.stringMatching(/^plan\.md line 6: unknown place key "hospital"\. Place keys are: er, pharmacy, school, work, vet, home\.$/),
      expect.stringMatching(/^plan\.md line 8: unknown step "book_hotel"\. Step ids are: page_on_call, .*hotel_for_relative\.$/),
      'plan.md "## On call" is numbered 3; number it 1, 2, 3 … with no gaps or repeats.',
    ]);
    expect(checkRealBinder(binder({ "plan.md": "# Plan\nBen goes first.\n" })).problems).toEqual(['plan.md has no entries under "## On call" like "1. Ada — child_a", so a change to the order cannot page the new #1.']);
  });

  test("records: parseRecordMd's issues, a record of another person, a stale source_sha1, and what changed since", () => {
    const bad = GOOD_RECORD.replace("person: dad", "person: mom").replace("severity: moderate", "severity: bad") + "## Meds\n- x\n";
    const r = checkRealBinder(binder({ "plan.md": GOOD_PLAN, "records/dad.record.md": bad }));
    expect(r.problems).toEqual([
      'records/dad.record.md line 9: severity "bad" is not one of mild, moderate, severe, anaphylaxis.',
      "records/dad.record.md line 10: unknown section \"Meds\" (allowed: Identifiers, Allergies, Medications, Conditions, Devices, Directives, Care team, Insurance, Emergency contacts, Notes).",
      "records/dad.record.md line 11: text outside a section.",
    ]);
    const medical = "Apixaban 5 mg twice a day.\n";
    const changed = `${medical}2026-11-28: started lisinopril 10 mg. (Mom)\n`;
    const stale = GOOD_RECORD.replace("---\n## Allergies", `source_sha1: ${sha1("another copy")}\n---\n## Allergies`);
    const s = checkRealBinder(binder({ "plan.md": GOOD_PLAN, "records/dad.record.md": stale, "records/sources/dad.source.md": medical, "medical/dad.md": changed }));
    expect(s.problems).toEqual(["records/dad.record.md was verified against a different copy: its source_sha1 is not the sha1 of records/sources/dad.source.md."]);
    expect(s.notes).toContain("medical/dad.md changed since it was verified (1 line(s) added, 0 removed). The ER sheet quotes them as not verified.");
    const other = checkRealBinder(binder({ "plan.md": GOOD_PLAN, "records/dad.record.md": GOOD_RECORD.replace("person: dad", "person: mom") }));
    expect(other.problems).toEqual(["records/dad.record.md says person: mom; it must say person: dad, like its file name."]);
    expect(other.notes).toContain("There is no records/sources/dad.source.md, so the ER sheet cannot show what changed in medical/dad.md since it was verified.");
  });

  test("files too big for the glass, and files that are not plain text", () => {
    const r = checkRealBinder(binder({ "plan.md": GOOD_PLAN, "medical/dad.md": "x".repeat(1024 * 1024 + 1), "medical/mom.md": new Uint8Array([0xff, 0xfe, 0x00, 0x41]) }));
    expect(r.problems).toEqual(["medical/dad.md is 1048577 bytes; the glass copies files up to 1048576 bytes.", "medical/mom.md is not plain text (UTF-8). Save it as plain text."]);
  });

  test("with family.json: roles, places, notify and steps the family does not have, and the subject's missing record", () => {
    const plan = GOOD_PLAN.replace("3. Third person — spouse", "3. Third person — uncle").replace("- er: hosp_01", "- er: hosp_09").replace("## Notify\n- aunt", "## Notify\n- cousin").replace("- pharmacy_lookup", "- parking_info");
    const family = { ...FAMILY, roster: FAMILY.roster.map((m) => (m.role === "child_a" ? { ...m, box_user_id: null } : m)) };
    const r = checkRealBinder(binder({ "plan.md": plan }), family);
    expect(r.problems).toEqual([
      "There is no records/dad.record.md for Dad (family.json subject), so the ER sheet would list nothing as verified.",
      "plan.md puts Third person (uncle) on call, but family.json has no uncle.",
      'plan.md "## Notify" lists cousin, but family.json has no cousin.',
      "plan.md places er at hosp_09, but family.json has no place hosp_09 (it has hosp_01, home).",
    ]);
    expect(r.notes).toEqual(
      expect.arrayContaining([
        "There is no medical/dad.md for Dad.",
        "Ada (child_a) has no box_user_id in family.json, so the glass cannot say when they edited plan.md.",
        "plan.md lets Break Glass do parking_info alone, but family.json does not, so it will still ask first.",
      ]),
    );
    expect(checkRealBinder(binder({ "plan.md": GOOD_PLAN }), { ...FAMILY, box_root: "Demo Family" }).problems).toContain('family.json box_root is "Demo Family"; a real family\'s folder in Box is "Family Binder".');
  });

  test("lineChanges counts added and removed lines as multisets, ignoring blank lines", () => {
    expect(lineChanges("a\nb\nb\n\nc\n", "a\nb\nc\nd\n\n")).toEqual({ added: ["d"], removed: ["b"] });
  });

  test("the CLI: usage errors exit 2, a missing folder or a bad family.json exit 1, and seed.ts dispatches check-real", async () => {
    const lines: string[] = [];
    const print = (l: string) => void lines.push(l);
    expect(checkRealCli([], print)).toBe(2);
    expect(checkRealCli([KIT, "--families", "x"], print)).toBe(2);
    expect(checkRealCli([KIT, "--family"], print)).toBe(2);
    expect(checkRealCli(["/nonexistent/w6"], print)).toBe(1);
    const bad = join(mkdtempSync(join(tmpdir(), "w6-fam-")), "family.json");
    writeFileSync(bad, JSON.stringify({ ...FAMILY, owner: 7 }));
    expect(checkRealCli([KIT, "--family", bad], print)).toBe(1);
    expect(lines.some((l) => l.startsWith(`problem: ${bad} is not a valid family.json:`))).toBe(true);
    writeFileSync(bad, "{");
    expect(checkRealCli([KIT, "--family", bad], print)).toBe(1);
    const p = Bun.spawnSync(["bun", "run", join(import.meta.dir, "../src/demo/seed.ts"), "check-real", KIT], { stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(1);
    expect(p.stdout.toString()).toContain("5 problem(s). Fix them and run this again.");
  });
});
