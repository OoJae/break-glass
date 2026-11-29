/**
 * The ER sheet (BUILD_SPEC §3.6): Incidents/<id>/er-sheet.md, assembled by code from the verified record, plan.md's
 * on-call order and a verbatim diff of what changed since verification.
 *
 * renderErSheet() is pure and deterministic: no model (I-18), no clock (generated_at is an input), no I/O. The same
 * input always renders the same bytes, so `render` on a laptop and the glass in an incident produce identical sheets.
 * Human text is never paraphrased: changed lines are quoted exactly as written, and marked as not verified.
 */
import {
  RECORD_KEYS,
  parseRecordMd,
  type BoxEntry,
  type IncidentFile,
  type RecordEntry,
  type RecordSection,
  type RoleId,
  type VerifiedRecord,
} from "../shared/contracts.ts";
import { compilePlan, knownBoxUserId, onCallTonight } from "./plan.ts";
import { hasChanges, unverifiedDiff, type UnverifiedDiff } from "./unverified.ts";

export interface ErSheetInput {
  incident: IncidentFile;
  record: VerifiedRecord | null;
  recordVersion: number | null;
  diff: UnverifiedDiff[];
  onCall: Array<{ rank: number; role: RoleId; display_name: string }>;
  generatedAt: string;
  sources: Array<{ path: string; version: number | null }>;
  /** Human files with no verified copy to compare against, so their changes cannot be shown. */
  unverifiable?: string[];
  /** The record file exists but failed parseRecordMd() (or names another person), so nothing on the sheet is verified. */
  recordInvalid?: boolean;
  /**
   * The record's current version was made by someone other than the agent (edited in Box outside the approval flow):
   * it is still shown, but as not verified. Set only when the agent's Box user id was known (V2P2S-10).
   */
  recordChangedBy?: string;
}

/** A mounted binder: binder-relative path → the Box entry and text of its current version. */
export type BinderView = ReadonlyMap<string, { entry: BoxEntry; text: string }>;

/** Record sections in the order an ER reads them. Notes come last, and only when the record has some. */
const SHEET_SECTIONS: readonly RecordSection[] = ["Allergies", "Medications", "Conditions", "Devices", "Directives", "Identifiers", "Care team", "Insurance", "Emergency contacts"];
/** Medication flags shown in bold. */
const BOLD_FLAGS: ReadonlySet<string> = new Set(["anticoagulant", "insulin"]);

export function renderErSheet(input: ErSheetInput): string {
  const { incident, record } = input;
  const out = [
    "---",
    "sheet: er-v1",
    `incident: "${incident.incident_id}"`,
    `subject: ${incident.subject.person}`,
    `generated_at: ${input.generatedAt}`,
    `generated_by: ${incident.sprite} · deterministic renderer · no model`,
    `records: ${recordsLine(input)}`,
    "---",
    `# ER SHEET · ${record ? `${record.meta.display_name} ("${incident.subject.label}")` : incident.subject.label}`,
    "",
    ...quote(banner(input)),
    "",
  ];
  if (record) {
    for (const section of SHEET_SECTIONS) out.push(...recordSection(section, record.sections[section] ?? []));
    if (record.sections.Notes?.length) out.push("## Notes", ...record.sections.Notes.map((e) => `- ${e.head}`), "");
  }
  out.push("## On call tonight", ...input.onCall.map((e) => `${e.rank}. ${e.display_name} (${e.role})`), "");
  out.push(...changedSection(input), `Sources in Box (${incident.box.root}): ${sourcesLine(input.sources)}`, "");
  return out.join("\n");
}

/**
 * Everything renderErSheet() needs, read from the mounted binder. Pure. With the agent's Box user id, the record and its
 * source copy count as verified only if the agent made their current versions (only the glass writes them, after a
 * person's approval): a record someone else changed is shown as not verified, and a source copy someone else changed
 * is not used to show changes. Without the id (users/me did not answer in time), who made them cannot be checked.
 */
export function erSheetInputFrom(binder: BinderView, incident: IncidentFile, generatedAt: string, agentId: string | null = null): ErSheetInput {
  const person = incident.subject.person;
  const paths = { record: `records/${person}.record.md`, source: `records/sources/${person}.source.md`, medical: `medical/${person}.md`, plan: "plan.md" };
  const recordFile = binder.get(paths.record);
  const parsed = recordFile ? parseRecordMd(recordFile.text).record : null;
  const record = parsed?.meta.person === person ? parsed : null;
  const medical = binder.get(paths.medical) ?? null;
  const plan = binder.get(paths.plan);
  const agent = knownBoxUserId(agentId);
  const byOther = (f: { entry: BoxEntry } | undefined) => agent !== null && f !== undefined && f.entry.modified_by?.id !== agent;
  const source = byOther(binder.get(paths.source)) ? undefined : binder.get(paths.source);
  const changer = record && recordFile && byOther(recordFile) ? recordFile.entry.modified_by : undefined;
  return {
    incident,
    record,
    recordVersion: recordFile?.entry.version_number ?? null,
    recordInvalid: recordFile !== undefined && record === null,
    ...(changer !== undefined ? { recordChangedBy: changer ? (rosterNames(incident).get(changer.id) ?? changer.name) : "someone unknown" } : {}),
    diff: source ? [unverifiedDiff(paths.medical, medical, source.text, incident.tz, rosterNames(incident), { version: record?.meta.source_version ?? null, sha1: record?.meta.source_sha1 ?? null })] : [],
    unverifiable: medical && !source ? [paths.medical] : [],
    onCall: onCallTonight(incident, compilePlan(plan ? { text: plan.text, version: plan.entry.version_number, modifiedBy: plan.entry.modified_by } : null)),
    generatedAt,
    sources: Object.values(paths).flatMap((p) => {
      const f = binder.get(p);
      return f ? [{ path: p, version: f.entry.version_number }] : [];
    }),
  };
}

/** box_user_id → the family's display name for that person. */
export function rosterNames(incident: IncidentFile): Map<string, string> {
  return new Map(incident.roster.flatMap((m) => (m.box_user_id ? [[m.box_user_id, m.display_name] as const] : [])));
}

function recordsLine(input: ErSheetInput): string {
  const file = `${input.incident.subject.person}.record.md ${version(input.recordVersion)}`;
  if (input.record && input.recordChangedBy !== undefined) return `${file} · changed by ${input.recordChangedBy} outside the approval flow · not verified`;
  if (input.record) return `${file} · verified by ${input.record.meta.verified_by} · ${input.record.meta.verified_at}`;
  return input.recordInvalid ? `${file} · could not be read` : "none";
}

/** The top-of-page warnings, one paragraph each. */
function banner(input: ErSheetInput): string[] {
  const person = input.incident.subject.person;
  const paragraphs = [
    input.record && input.recordChangedBy === undefined
      ? "**Call 911 first.** Assembled by code from records the family verified. No AI wrote this page."
      : "**Call 911 first.** Assembled by code. No AI wrote this page.",
  ];
  if (input.record && input.recordChangedBy !== undefined)
    paragraphs.push(`**records/${person}.record.md ${version(input.recordVersion)} was changed by ${input.recordChangedBy} outside the approval flow**, so nothing on this page is verified. Check it against medical/${person}.md in Box.`);
  if (input.recordInvalid) paragraphs.push(`**records/${person}.record.md could not be read**, so nothing on this page is verified. Read medical/${person}.md in Box.`);
  else if (!input.record) paragraphs.push(`**No verified record for ${input.incident.subject.label} yet**, so nothing on this page is verified. Read medical/${person}.md in Box.`);
  for (const d of input.diff) {
    if (hasChanges(d)) paragraphs.push(`**${d.path} changed since it was verified (${describe(d)}).** Read "Changed since verification" below.`);
    else if (d.edited) paragraphs.push(`**${d.path} was edited after verification (${describe(d)}).** Read it in Box before relying on this page.`);
  }
  for (const p of input.unverifiable ?? []) paragraphs.push(`**${p} has no verified copy**, so changes to it cannot be shown. Read it in Box.`);
  return paragraphs;
}

function recordSection(section: RecordSection, entries: readonly RecordEntry[]): string[] {
  return [`## ${section}`, ...(entries.length ? entries.map((e) => entryLine(section, e)) : ["- none recorded"]), ""];
}

/** "- apixaban — dose: 5 mg; schedule: twice daily; **flag: anticoagulant**", keys in the record grammar's order. */
function entryLine(section: RecordSection, e: RecordEntry): string {
  const fields = RECORD_KEYS[section].flatMap((k) => {
    const v = e.fields[k];
    if (v === undefined) return [];
    return [k === "flag" && BOLD_FLAGS.has(v) ? `**flag: ${v}**` : `${k}: ${v}`];
  });
  return `- ${e.head}${fields.length ? ` — ${fields.join("; ")}` : ""}`;
}

function changedSection(input: ErSheetInput): string[] {
  const out = ["## Changed since verification (quoted verbatim, not verified)"];
  for (const d of input.diff) {
    if (!hasChanges(d)) {
      out.push(d.edited ? `${d.path} was edited after verification (${describe(d)}), but no line was added or removed. Read it in Box.` : `${d.path}: no changes since it was verified.`, "");
      continue;
    }
    if (d.added.length) {
      const by = [d.author, d.date, `${d.path} ${version(d.version)}`].filter(Boolean).join(" · ");
      out.push("### Added", ...quote([`**${by}** (their words, not yet verified)`, ...d.added]), "");
    }
    if (d.removed.length) out.push("### Removed (still listed above as verified; ask before relying on it)", ...quote(d.removed), "");
  }
  for (const p of input.unverifiable ?? []) out.push(`${p}: no verified copy to compare against. Read it in Box.`, "");
  if (!input.diff.length && !input.unverifiable?.length) out.push("None found.", "");
  return out;
}

/** "v7 by Mom, 2026-11-28" */
function describe(d: UnverifiedDiff): string {
  return `${version(d.version)}${d.author ? ` by ${d.author}` : ""}${d.date ? `, ${d.date}` : ""}`;
}

function sourcesLine(sources: ErSheetInput["sources"]): string {
  return sources.length ? sources.map((s) => `${s.path} ${version(s.version)}`).join(" · ") : "none";
}

function version(v: number | null): string {
  return v === null ? "(version unknown)" : `v${v}`;
}

/** Blockquote paragraphs, each line verbatim after "> ", separated by ">" so a renderer keeps them apart. */
function quote(paragraphs: readonly string[]): string[] {
  return paragraphs.flatMap((p, i) => (i === 0 ? [`> ${p}`] : [">", `> ${p}`]));
}
