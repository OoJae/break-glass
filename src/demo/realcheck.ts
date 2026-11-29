/**
 * check-real: read a local copy of a real family's binder before anyone uploads it to Box, and say in plain words what
 * the glass would misread or never see (BUILD_SPEC §3.6, contracts §10). It never touches Box or the network.
 *   bun run src/demo/seed.ts check-real <dir> [--family <family.json>]
 * Problems would stop the glass from using something the family relies on; notes are worth knowing but not wrong.
 * Exit 0 with no problems, 1 with problems, 2 for a bad command.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import {
  MIRROR_FILE_MAX_BYTES,
  PLAN_PLACE_KEYS,
  ROLE_IDS,
  SHM_BUDGET_BYTES,
  STEP_IDS,
  V,
  binderPathMounted,
  classifyBinderPath,
  familyIssues,
  parsePlanMd,
  parseRecordMd,
  type FamilyConfig,
  type PlanParse,
} from "../shared/contracts.ts";

export interface RealCheck {
  problems: string[];
  notes: string[];
  /** The files the glass would copy into RAM and read. */
  read: string[];
}

/** The first line every template file carries; a real binder must not keep it. */
export const TEMPLATE_MARK = "SYNTHETIC: fictional people.";
const NAMING = "medical/<person>.md, records/<person>.record.md and records/sources/<person>.source.md, where <person> is 2 to 16 lowercase letters, digits or _ and starts with a letter (like dad)";

/** Every regular, non-hidden file under `dir`, as a binder path with "/". */
function binderFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((rel) => !rel.split(sep).some((part) => part.startsWith(".")) && statSync(join(dir, rel)).isFile())
    .map((rel) => rel.split(sep).join("/"))
    .sort();
}

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/** Lines added to and removed from `before` (as multisets), the way the ER sheet quotes them. */
export function lineChanges(before: string, after: string): { added: string[]; removed: string[] } {
  const minus = (from: string[], take: string[]) => {
    const pool = [...take];
    return from.filter((line) => {
      const i = pool.indexOf(line);
      if (i >= 0) pool.splice(i, 1);
      return i < 0 && line.trim() !== "";
    });
  };
  const a = before.replace(/\r\n?/g, "\n").split("\n");
  const b = after.replace(/\r\n?/g, "\n").split("\n");
  return { added: minus(b, a), removed: minus(a, b) };
}

/** A parsePlanMd or parseRecordMd issue, with the allowed words when the issue is an unknown one. */
function explain(file: string, issue: string): string {
  const hint = /unknown role/.test(issue)
    ? ` Role ids are: ${ROLE_IDS.join(", ")}.`
    : /unknown step/.test(issue)
      ? ` Step ids are: ${STEP_IDS.join(", ")}.`
      : /unknown place key/.test(issue)
        ? ` Place keys are: ${PLAN_PLACE_KEYS.join(", ")}.`
        : "";
  return `${file} ${issue}.${hint}`;
}

/** What a file name says to the glass: read, ignored, or a near miss that the family meant to be read. */
function pathFindings(rel: string, out: RealCheck): void {
  if (binderPathMounted(rel)) {
    out.read.push(rel);
    return;
  }
  const info = classifyBinderPath(rel);
  if (info.owner === "agent") out.notes.push(`${rel}: Break Glass writes this during an incident and never reads it back.`);
  else if (binderPathMounted(rel.toLowerCase())) out.problems.push(`${rel} is not read by the glass: names are case-sensitive. Rename it ${rel.toLowerCase()}.`);
  else if (/^(medical|records)\//i.test(rel) || /^plan\./i.test(rel)) out.problems.push(`${rel} is not read by the glass. It reads plan.md, ${NAMING}.`);
  else out.notes.push(`${rel}: the glass never reads this file (fine for notes meant only for people).`);
}

/** A file the glass reads: plain text, small enough, and not still the template. Returns its text, or null. */
function fileFindings(dir: string, rel: string, out: RealCheck): string | null {
  const bytes = readFileSync(join(dir, rel));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    out.problems.push(`${rel} is not plain text (UTF-8). Save it as plain text.`);
    return null;
  }
  if (bytes.byteLength > MIRROR_FILE_MAX_BYTES) out.problems.push(`${rel} is ${bytes.byteLength} bytes; the glass copies files up to ${MIRROR_FILE_MAX_BYTES} bytes.`);
  if (text.includes(TEMPLATE_MARK)) out.problems.push(`${rel} still has the template's "${TEMPLATE_MARK}" line. Delete it: this binder is about real people.`);
  return text;
}

function planFindings(plan: PlanParse, out: RealCheck): void {
  for (const issue of plan.issues) out.problems.push(explain("plan.md", issue));
  if (!plan.on_call.length) {
    out.problems.push('plan.md has no entries under "## On call" like "1. Ada — child_a", so a change to the order cannot page the new #1.');
    return;
  }
  const ranks = plan.on_call.map((o) => o.rank);
  if (ranks.some((r, i) => r !== i + 1)) out.problems.push(`plan.md "## On call" is numbered ${ranks.join(", ")}; number it 1, 2, 3 … with no gaps or repeats.`);
  out.notes.push(`plan.md on call: ${plan.on_call.map((o) => `${o.rank}. ${o.display_name} (${o.role})`).join(", ")}.`);
}

function recordFindings(texts: ReadonlyMap<string, string>, person: string, out: RealCheck): void {
  const recordPath = `records/${person}.record.md`;
  const sourcePath = `records/sources/${person}.source.md`;
  const medicalPath = `medical/${person}.md`;
  const { record, issues } = parseRecordMd(texts.get(recordPath)!);
  for (const issue of issues) out.problems.push(explain(recordPath, issue));
  if (record && record.meta.person !== person) out.problems.push(`${recordPath} says person: ${record.meta.person}; it must say person: ${person}, like its file name.`);
  const source = texts.get(sourcePath);
  const medical = texts.get(medicalPath);
  if (source === undefined) out.notes.push(`There is no ${sourcePath}, so the ER sheet cannot show what changed in ${medicalPath} since it was verified.`);
  else if (record?.meta.source_sha1 && record.meta.source_sha1 !== sha1(source)) out.problems.push(`${recordPath} was verified against a different copy: its source_sha1 is not the sha1 of ${sourcePath}.`);
  if (medical === undefined) out.notes.push(`There is no ${medicalPath} next to ${recordPath}.`);
  else if (source !== undefined) {
    const { added, removed } = lineChanges(source, medical);
    if (added.length || removed.length) out.notes.push(`${medicalPath} changed since it was verified (${added.length} line(s) added, ${removed.length} removed). The ER sheet quotes them as not verified.`);
  }
}

/** Cross-checks against the family's family.json: the roles, places and steps plan.md uses, and the subject's files. */
function familyFindings(family: FamilyConfig, plan: PlanParse | null, texts: ReadonlyMap<string, string>, out: RealCheck): void {
  for (const issue of familyIssues(family)) out.problems.push(`family.json: ${issue}.`);
  if (family.box_root !== "Family Binder") out.problems.push(`family.json box_root is "${family.box_root}"; a real family's folder in Box is "Family Binder".`);
  const person = family.subject.person;
  if (!texts.has(`records/${person}.record.md`)) out.problems.push(`There is no records/${person}.record.md for ${family.subject.label} (family.json subject), so the ER sheet would list nothing as verified.`);
  if (!texts.has(`medical/${person}.md`)) out.notes.push(`There is no medical/${person}.md for ${family.subject.label}.`);
  const member = new Map(family.roster.map((m) => [m.role, m]));
  if (!plan) return;
  for (const o of plan.on_call) {
    const m = member.get(o.role);
    if (!m) out.problems.push(`plan.md puts ${o.display_name} (${o.role}) on call, but family.json has no ${o.role}.`);
    else if (m.box_user_id === null) out.notes.push(`${m.display_name} (${o.role}) has no box_user_id in family.json, so the glass cannot say when they edited plan.md.`);
  }
  for (const role of plan.notify) if (!member.has(role)) out.problems.push(`plan.md "## Notify" lists ${role}, but family.json has no ${role}.`);
  const places = new Set(family.places.map((p) => p.id));
  for (const [key, id] of Object.entries(plan.places)) if (!places.has(id)) out.problems.push(`plan.md places ${key} at ${id}, but family.json has no place ${id} (it has ${[...places].join(", ")}).`);
  for (const step of plan.allow_auto) if (!family.allow_auto.includes(step)) out.notes.push(`plan.md lets Break Glass do ${step} alone, but family.json does not, so it will still ask first.`);
}

/** Check a local binder folder (and, if given, the family's family.json). */
export function checkRealBinder(dir: string, family: FamilyConfig | null = null): RealCheck {
  const out: RealCheck = { problems: [], notes: [], read: [] };
  const texts = new Map<string, string>();
  for (const rel of binderFiles(dir)) {
    pathFindings(rel, out);
    if (!binderPathMounted(rel)) continue;
    const text = fileFindings(dir, rel, out);
    if (text !== null) texts.set(rel, text);
  }
  const total = out.read.reduce((n, rel) => n + statSync(join(dir, rel)).size, 0);
  if (total > SHM_BUDGET_BYTES) out.problems.push(`The files the glass reads add up to ${total} bytes; its RAM budget is ${SHM_BUDGET_BYTES}.`);
  const planText = texts.get("plan.md");
  const plan = planText === undefined ? null : parsePlanMd(planText);
  if (plan) planFindings(plan, out);
  else out.problems.push("There is no plan.md, so the glass falls back to family.json's order and no plan edit can page a new #1.");
  for (const rel of texts.keys()) {
    const info = classifyBinderPath(rel);
    if (info.kind === "record") recordFindings(texts, info.person!, out);
  }
  if (family) familyFindings(family, plan, texts, out);
  return out;
}

/** The CLI: prints every problem and note, then a one-line verdict. Returns the exit code. */
export function checkRealCli(args: readonly string[], print: (line: string) => void = console.log): number {
  const usage = "usage: bun run src/demo/seed.ts check-real <dir> [--family <family.json>]";
  const [dir, flag, familyPath, ...rest] = args;
  if (!dir || rest.length || (flag !== undefined && (flag !== "--family" || !familyPath))) {
    print(usage);
    return 2;
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    print(`problem: ${dir} is not a folder.`);
    return 1;
  }
  let family: FamilyConfig | null = null;
  if (familyPath) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(familyPath, "utf8"));
    } catch (err) {
      print(`problem: ${familyPath} could not be read as JSON: ${(err as Error).message}`);
      return 1;
    }
    const checked = V.family.check(raw);
    if (!checked.ok) {
      for (const issue of checked.issues) print(`problem: ${familyPath} is not a valid family.json: ${issue}.`);
      return 1;
    }
    family = checked.value;
  }
  const r = checkRealBinder(dir, family);
  print(`The glass reads ${r.read.length} file(s): ${r.read.join(", ") || "none"}.`);
  for (const p of r.problems) print(`problem: ${p}`);
  for (const n of r.notes) print(`note: ${n}`);
  print(r.problems.length ? `${r.problems.length} problem(s). Fix them and run this again.` : "ok: nothing here would stop the glass.");
  return r.problems.length ? 1 : 0;
}
