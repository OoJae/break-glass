/**
 * The ER sheet (src/glass/ersheet.ts): golden files, the removed-anticoagulant case, determinism, property tests over
 * generated medical files, the cases with no record or no verified copy, I-18 (no model text), and the render CLI.
 * All fixtures are SYNTHETIC.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prng } from "../src/core/util.ts";
import { binderFromSeed } from "../src/glass/boxmount.ts";
import { erSheetInputFrom, renderErSheet } from "../src/glass/ersheet.ts";
import type { FakeBoxSeed, IncidentFile } from "../src/shared/contracts.ts";
import { current, FIXTURES, INCIDENT_PATH, loadIncident, loadSeed, SEED_PATH, seedWithWarfarinRemoved, WARFARIN_LINE, withVersion } from "./fixtures/glass/fixtures.ts";

const sheet = (seed: FakeBoxSeed, incident: IncidentFile = loadIncident(), at = incident.opened_at) =>
  renderErSheet(erSheetInputFrom(binderFromSeed(seed), incident, at));
const golden = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
/** The lines of one "## " section, heading excluded. */
function section(text: string, heading: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

describe("ER sheet: golden", () => {
  test("the fixture binder renders the reviewed golden sheet byte for byte", () => {
    expect(sheet(loadSeed())).toBe(golden("er-sheet.golden.md"));
  });

  test("a removed anticoagulant line is quoted under Removed while the verified record still lists it", () => {
    const text = sheet(seedWithWarfarinRemoved());
    expect(text).toBe(golden("er-sheet.removed.golden.md"));
    const changed = section(text, "## Changed since verification (quoted verbatim, not verified)");
    const removedAt = changed.indexOf("### Removed (still listed above as verified; ask before relying on it)");
    expect(removedAt).toBeGreaterThan(-1);
    expect(changed.slice(removedAt)).toContain(`> ${WARFARIN_LINE}`);
    expect(section(text, "## Medications")).toContain("- warfarin — dose: 5 mg; schedule: nightly; for: atrial fibrillation; **flag: anticoagulant**");
    expect(text).toContain("> **medical/dad.md changed since it was verified (v3 by Mom, 2026-11-28).**");
  });

  test("front matter: incident, subject, generated_at, the glass, and the record's version and verifier", () => {
    const head = sheet(loadSeed()).split("---\n")[1]!;
    expect(head).toBe(
      'sheet: er-v1\nincident: "920001"\nsubject: dad\ngenerated_at: 2026-11-29T04:07:00Z\n' +
        "generated_by: bgx-glass-d-920001 · deterministic renderer · no model\nrecords: dad.record.md v1 · verified by Ben · 2026-11-28\n",
    );
  });
});

describe("ER sheet: editors are named as the family names them", () => {
  test("on W6's demo seed the Box account 'Linda Demo' (u-mom) is 'Mom' from incident.json's roster, as on the rest of the sheet", () => {
    const demo = JSON.parse(readFileSync(join(import.meta.dir, "..", "demo", "binder.seed.json"), "utf8")) as FakeBoxSeed;
    const text = sheet(demo);
    expect(text).toContain("> **medical/dad.md changed since it was verified (v3 by Mom, 2026-11-28).**");
    expect(text).toContain("> **Mom · 2026-11-28 · medical/dad.md v3** (their words, not yet verified)");
    expect(text).not.toContain("Linda Demo");
  });

  test("an editor with no roster entry keeps the Box account's name", () => {
    const seed = structuredClone(loadSeed());
    seed.users.push({ id: "u-nurse", name: "Visiting Nurse" });
    const text = sheet(withVersion(seed, "medical/dad.md", `${current(seed, "medical/dad.md")}- Checked his feet.\n`, "u-nurse", "2026-11-29T03:00:00Z"));
    expect(text).toContain("by Visiting Nurse, 2026-11-28");
  });
});

describe("ER sheet: deterministic", () => {
  test("the same input renders the same bytes, and seed file order does not matter", () => {
    const seed = loadSeed();
    const shuffled = { ...seed, files: [...seed.files].reverse() };
    expect(sheet(seed)).toBe(sheet(seed));
    expect(sheet(shuffled)).toBe(sheet(seed));
  });

  test("generated_at is the only thing --now changes", () => {
    const a = sheet(loadSeed());
    const b = sheet(loadSeed(), loadIncident(), "2026-11-29T05:00:00Z");
    expect(b).toBe(a.replace("generated_at: 2026-11-29T04:07:00Z", "generated_at: 2026-11-29T05:00:00Z"));
  });

  test("I-18: the model's state never reaches the sheet (shelf off, push, registry-phase render alike)", () => {
    const base = loadIncident();
    const off = sheet(loadSeed(), base);
    for (const backend of ["push", "registry-phase"] as const) {
      expect(sheet(loadSeed(), { ...base, shelf: { ...base.shelf, backend } })).toBe(off);
    }
  });
});

describe("ER sheet: properties over generated medical files (300 cases)", () => {
  test("every added and removed line is quoted verbatim in its block; no changes means no banner", () => {
    const rand = prng(29);
    const words = ["Warfarin 5 mg", "nightly", "stopped", "insulin glargine", "10 units", "lisinopril", "since Nov 27", "**bold**", "> quoted", "# heading-like", "x | y"];
    // Lines may be indented, or end in spaces or tabs, and either file may use CRLF: a quote keeps leading whitespace and
    // inner spacing exactly as written. Trailing whitespace is ignored for matching, so a line is generated with at most
    // one trailing form (otherwise "x" and "x " would be one line to the diff and two to this test).
    const indents = ["", "", "", "  ", "\t", "    "];
    const tails = ["", "", "", " ", "\t", "  "];
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
    const body = () => `- ${Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(words)).join(rand() > 0.8 ? "  " : " ")}`;
    const tailOf = new Map<string, string>();
    const line = () => {
      const core = `${pick(indents)}${body()}`;
      if (!tailOf.has(core)) tailOf.set(core, pick(tails));
      return `${core}${tailOf.get(core)}`;
    };
    for (let i = 0; i < 300; i++) {
      const verified = Array.from({ length: 1 + Math.floor(rand() * 8) }, line);
      const now = [...verified.filter(() => rand() > 0.25), ...Array.from({ length: Math.floor(rand() * 3) }, line)];
      const eol = () => (rand() > 0.7 ? "\r\n" : "\n");
      let seed = withVersion(loadSeed(), "records/sources/dad.source.md", `${verified.join(eol())}${eol()}`, "u-agent", "2026-11-28T20:00:00Z");
      seed = withVersion(seed, "medical/dad.md", `${now.join(eol())}${eol()}`, "u-mom", "2026-11-29T03:30:00Z");
      const text = sheet(seed);
      const changed = section(text, "## Changed since verification (quoted verbatim, not verified)");
      const addedAt = changed.indexOf("### Added");
      const removedAt = changed.indexOf("### Removed (still listed above as verified; ask before relying on it)");
      const added = now.filter((l) => !verified.includes(l));
      const removed = verified.filter((l) => !now.includes(l));
      // Exactly "> " + the line as written (its own whitespace included), with only the terminator dropped.
      for (const l of added) expect(changed.slice(addedAt, removedAt < 0 ? undefined : removedAt)).toContain(`> ${l}`);
      for (const l of removed) expect(changed.slice(removedAt)).toContain(`> ${l}`);
      const banner = text.includes("> **medical/dad.md changed since it was verified");
      const anyChange = removedAt >= 0 || addedAt >= 0;
      expect(banner).toBe(anyChange);
      if (!anyChange) expect(changed).toContain("medical/dad.md: no changes since it was verified.");
      expect(renderErSheet(erSheetInputFrom(binderFromSeed(seed), loadIncident(), loadIncident().opened_at))).toBe(text);
    }
  });
});

describe("ER sheet: what it says when something is missing", () => {
  const without = (seed: FakeBoxSeed, ...paths: string[]) => ({ ...seed, files: seed.files.filter((f) => !paths.includes(f.path)) });

  test("no verified copy: the section says so and quotes nothing", () => {
    const text = sheet(without(loadSeed(), "records/sources/dad.source.md"));
    expect(text).toContain("> **medical/dad.md has no verified copy**, so changes to it cannot be shown. Read it in Box.");
    expect(text).toContain("medical/dad.md: no verified copy to compare against. Read it in Box.");
    expect(text).not.toContain("### Added");
    expect(text).not.toContain("### Removed");
  });

  test("no record: nothing is presented as verified, and on-call and changes still show", () => {
    const text = sheet(without(loadSeed(), "records/dad.record.md"));
    expect(text).toContain("# ER SHEET · Dad\n");
    expect(text).toContain("> **Call 911 first.** Assembled by code. No AI wrote this page.");
    expect(text).toContain("> **No verified record for Dad yet**, so nothing on this page is verified.");
    expect(text).toContain("records: none\n");
    expect(text).not.toContain("## Medications");
    expect(section(text, "## On call tonight")).toEqual(["1. Ben (child_b)", "2. Ada (child_a)", "3. Mom (spouse)", ""]);
  });

  test("a record that fails its grammar, or names another person, is not shown as verified", () => {
    const broken = withVersion(loadSeed(), "records/dad.record.md", "---\nrecord: v1\n---\nnot a record\n", "u-agent", "2026-11-29T01:00:00Z");
    const other = withVersion(loadSeed(), "records/dad.record.md", current(loadSeed(), "records/dad.record.md").replace("person: dad", "person: mom"), "u-agent", "2026-11-29T01:00:00Z");
    for (const seed of [broken, other]) {
      const text = sheet(seed);
      expect(text).toContain("> **records/dad.record.md could not be read**, so nothing on this page is verified.");
      expect(text).toContain("records: dad.record.md v2 · could not be read\n");
      expect(text).not.toContain("## Allergies");
    }
  });

  test("no plan.md: the on-call order is the family roster's", () => {
    const text = sheet(without(loadSeed(), "plan.md"));
    expect(section(text, "## On call tonight")).toEqual(["1. Ben (child_b)", "2. Ada (child_a)", "3. Mom (spouse)", ""]);
    expect(text).not.toContain("plan.md v");
  });

  test("plan.md's order wins over the roster's, with the roster's names", () => {
    const plan = current(loadSeed(), "plan.md").replace("1. Ben — child_b\n2. Ada — child_a", "1. Ada (her cell first) — child_a\n2. Ben — child_b");
    const text = sheet(withVersion(loadSeed(), "plan.md", plan, "u-ada", "2026-11-29T04:10:00Z"));
    expect(section(text, "## On call tonight")).toEqual(["1. Ada (child_a)", "2. Ben (child_b)", "3. Mom (spouse)", ""]);
  });
});

describe("render CLI", () => {
  const run = (...args: string[]) => Bun.spawnSync(["bun", "run", "src/glass/main.ts", "render", ...args], { cwd: join(import.meta.dir, "..") });

  test("two runs print byte-identical sheets, equal to the golden file", () => {
    const a = run("--seed", SEED_PATH, "--incident", INCIDENT_PATH);
    const b = run("--seed", SEED_PATH, "--incident", INCIDENT_PATH);
    expect(a.exitCode).toBe(0);
    expect(Buffer.compare(a.stdout, b.stdout)).toBe(0);
    expect(a.stdout.toString()).toBe(golden("er-sheet.golden.md"));
  });

  test("--now sets generated_at; bad input exits 2 with a reason", () => {
    const at = run("--seed", SEED_PATH, "--incident", INCIDENT_PATH, "--now", "2026-11-29T05:00:00Z");
    expect(at.stdout.toString()).toContain("generated_at: 2026-11-29T05:00:00Z\n");
    const dir = mkdtempSync(join(tmpdir(), "glass-render-"));
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ ...loadIncident(), sprite: "bgx-glass-r-920001" }));
    const bad = run("--seed", SEED_PATH, "--incident", join(dir, "bad.json"));
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr.toString()).toContain("a demo incident runs on a bgx-glass-d- glass");
    expect(run("--seed", SEED_PATH, "--incident", INCIDENT_PATH, "--now", "tomorrow").exitCode).toBe(2);
    expect(run("--seed", SEED_PATH).exitCode).toBe(2);
  });

  test("a missing seed, a seed that is not JSON, or a missing incident exits 2 with the path, not a stack trace", () => {
    const dir = mkdtempSync(join(tmpdir(), "glass-render-"));
    writeFileSync(join(dir, "bad-seed.json"), "{bad");
    for (const [args, path] of [
      [["--seed", join(dir, "missing.json"), "--incident", INCIDENT_PATH], join(dir, "missing.json")],
      [["--seed", join(dir, "bad-seed.json"), "--incident", INCIDENT_PATH], join(dir, "bad-seed.json")],
      [["--seed", SEED_PATH, "--incident", join(dir, "missing-incident.json")], join(dir, "missing-incident.json")],
    ] as const) {
      const r = run(...args);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toStartWith(`glass: ${path}: `);
      expect(r.stderr.toString()).toContain("usage: glass serve");
    }
  });
});
