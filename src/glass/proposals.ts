/**
 * Proposals (BUILD_SPEC §3.6 P2): the local model drafts additions to a verified record from the human's medical file;
 * a person approves by ticking "- [x] Approve" in Box; only then does the glass write records/<p>.record.md and its
 * verbatim source copy.
 *
 *   - Copy-proof (MEASURED 30/30 files right, docs/facts/model-bench.md): member IDs and strengths may only be strings
 *     code found in the human's file, offered as JSON-schema enums (candidateSchema), so the model chooses and never
 *     retypes digits. Code checks it again: every kept value must be found word for word in the file (a whole phrase,
 *     not part of a longer word or number: foundWordForWord).
 *   - I-32: a proposal counts as approved only when its current version has the ticked box AND was made by someone
 *     other than the agent (modified_by.id ≠ the agent's Box user id). An agent-made tick is never an approval.
 *   - Only additions are proposed. A line the human removed is shown on the ER sheet under Removed; the glass never
 *     proposes dropping a verified entry from a model's omission.
 * The file format is W6's demo format (Proposals/P-0004-dad.md): "## Add to <Section>" lists in the record grammar,
 * then "## Approve" with the checkbox.
 */
import { createHash } from "node:crypto";
import { RECORD_SECTIONS, parseRecordMd, type BoxEntry, type IncidentFile, type JsonSchema, type RecordSection, type VerifiedRecord } from "../shared/contracts.ts";
import { rosterNames } from "./ersheet.ts";
import { knownBoxUserId } from "./plan.ts";
import { localDate } from "./unverified.ts";

/** The medical-draft prompt the bench measured (scripts/bench-models.ts MEDICAL_SYSTEM). */
export const PROPOSAL_SYSTEM = [
  "You read one family member's medical notes and draft their emergency record. Only include what the notes say is true now.",
  '- medications: every medicine the person takes now. name: the medicine\'s name as written. strength: its strength with the unit, exactly as written, for example "500 mg", "0.4 mg", "18 units" or "0.005%"; "" if none is given. Leave out medicines the notes say were stopped, replaced or never started. If a strength changed, give the new one.',
  "- allergies: what the person is allergic to. Leave out side effects, intolerances and dislikes that the notes say are not allergies. [] if none.",
  "- conditions: the person's current medical conditions.",
  "- doctors: the names of the person's doctors.",
  "- insurance_member_ids: insurance member or subscriber ID numbers (Medicare and Medicaid numbers count), copied exactly. Leave out group numbers, RxBIN, PCN, prescription numbers, hospital record numbers and phone numbers.",
  "Copy names, strengths and ID numbers exactly as they appear. Never guess.",
].join("\n");

export interface MedicalDraft {
  allergies: string[];
  conditions: string[];
  doctors: string[];
  insurance_member_ids: string[];
  medications: Array<{ name: string; strength: string }>;
}

const STRENGTH_RE = /(\d+(?:[.,]\d+)?|[.,]\d+)(?:\s*\/\s*(\d+(?:[.,]\d+)?|[.,]\d+))?\s*(milligrams?|micrograms?|grams?|units?|mcg|µg|ug|mg|iu|ml|g|u|%)(?![a-z])/gi;

/** ID-shaped strings in a note: letters, digits and dashes, 5+ characters, at least 3 digits (bench idCandidates). */
export function idCandidates(text: string): string[] {
  const re = /(?<![A-Za-z0-9-])[A-Za-z0-9](?:[A-Za-z0-9-]{3,})[A-Za-z0-9](?![A-Za-z0-9-])/g;
  const strengthLike = /^\d+(?:\.\d+)?(?:mg|mcg|ug|g|ml|iu|units?)$/i;
  return [...new Set([...text.matchAll(re)].map((m) => m[0]).filter((t) => (t.match(/\d/g)?.length ?? 0) >= 3 && !strengthLike.test(t)))];
}

/** Strength-shaped spans exactly as written ("500 mg", "25/100 mg", "0.005%"). */
export function strengthCandidates(text: string): string[] {
  return [...new Set([...text.matchAll(STRENGTH_RE)].map((m) => m[0].trim()))];
}

/** The draft schema with copy-proof IDs and strengths; properties declared alphabetically (model-bench). */
export function candidateSchema(text: string): JsonSchema {
  const ids = idCandidates(text);
  const strengths = strengthCandidates(text);
  const list: JsonSchema = { type: "array", items: { type: "string" } };
  return {
    type: "object",
    properties: {
      allergies: list,
      conditions: list,
      doctors: list,
      insurance_member_ids: { type: "array", items: ids.length ? { type: "string", enum: ids } : { type: "string" } },
      medications: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" }, strength: strengths.length ? { type: "string", enum: [...strengths, ""] } : { type: "string" } },
          required: ["name", "strength"],
        },
      },
    },
    required: ["allergies", "conditions", "doctors", "insurance_member_ids", "medications"],
  };
}

/**
 * I-32: the current version is ticked, and a person (not the agent) made that version. Fails closed: with no usable
 * Box user id for the agent or for the version's author, nothing is approved.
 */
export function proposalApproved(entry: BoxEntry, text: string, agentId: string | null): boolean {
  const by = knownBoxUserId(entry.modified_by?.id);
  const agent = knownBoxUserId(agentId);
  return /^\s*-\s*\[[xX]\]\s*Approve\s*$/m.test(text) && by !== null && agent !== null && by !== agent;
}

export interface ParsedProposal {
  id: string;
  person: string;
  source: { path: string; version: number };
  /** Record-grammar lines to add, per section. */
  add: Partial<Record<RecordSection, string[]>>;
}

/**
 * Read a proposal file: its id and person (from the path), the medical version it was drafted from, and its additions.
 * Its source is always the person's own file: a text that names another person's medical file is not a proposal, so a
 * ticked P-0009-dad.md can never make medical/mom.md Dad's verified source copy.
 */
export function parseProposal(path: string, text: string): ParsedProposal | null {
  const m = /^Proposals\/(P-[0-9]{4})-([a-z][a-z0-9_]{1,15})\.md$/.exec(path);
  if (!m) return null;
  const named = [...text.matchAll(/`(medical\/[a-z][a-z0-9_]{1,15}\.md)` v([0-9]+)/g)];
  const src = named[0];
  if (!src || named.some((n) => n[1] !== `medical/${m[2]}.md`)) return null;
  const add: Partial<Record<RecordSection, string[]>> = {};
  let section: RecordSection | null = null;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const h = /^##\s+Add to\s+(.+?)\s*$/.exec(raw);
    if (h) {
      section = RECORD_SECTIONS.find((s) => s.toLowerCase() === h[1]!.toLowerCase()) ?? null;
      continue;
    }
    if (/^#{1,6}\s/.test(raw)) section = null;
    else if (section && /^- \S/.test(raw)) (add[section] ??= []).push(raw);
  }
  return { id: m[1]!, person: m[2]!, source: { path: src[1]!, version: Number(src[2]) }, add };
}

/**
 * The new record text for an approved proposal: its lines added under their sections, and the front matter saying who
 * verified it, when, against which source version (and its sha1), and which proposal. null if the result would not
 * parse as a record (nothing is written then).
 */
export function applyProposal(recordText: string, p: ParsedProposal, source: { text: string; version: number }, verifiedBy: string, verifiedAt: string): string | null {
  const lines = recordText.replace(/\r\n?/g, "\n").split("\n");
  const meta: Record<string, string> = { verified_by: verifiedBy, verified_at: verifiedAt, source_sha1: createHash("sha1").update(source.text).digest("hex"), source_version: String(source.version), proposal: p.id };
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) return null;
  const head = lines.slice(1, end).filter((l) => !Object.hasOwn(meta, l.split(":")[0]!.trim()));
  const body = lines.slice(end + 1);
  for (const [section, add] of Object.entries(p.add) as Array<[RecordSection, string[]]>) {
    const at = body.findIndex((l) => l.trim() === `## ${section}`);
    if (at < 0) {
      body.push(`## ${section}`, ...add, "");
      continue;
    }
    let stop = body.findIndex((l, i) => i > at && /^##\s/.test(l));
    if (stop < 0) stop = body.length;
    while (stop > at + 1 && body[stop - 1]!.trim() === "") stop--;
    body.splice(stop, 0, ...add);
  }
  const text = ["---", ...head, ...Object.entries(meta).map(([k, v]) => `${k}: ${v}`), "---", ...body].join("\n");
  return parseRecordMd(text).record ? text : null;
}

/**
 * A value found word for word in a file: the whole phrase (names in any case), with no letter, digit, "-" or "_" right
 * before or after it. So "iron" is not found in "environment", "5 mg" not in "25 mg", and an ID not inside a longer one.
 */
export function foundWordForWord(text: string, value: string, ignoreCase = false): boolean {
  const v = value.trim();
  if (v === "") return false;
  const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, ignoreCase ? "iu" : "u").test(text);
}

/**
 * A proposal for what the human's file says now and the verified record lacks. Values are kept only if they are found
 * word for word in the file (foundWordForWord: IDs and strengths exactly, names in any case). null when there is
 * nothing to add.
 */
export function renderProposal(input: {
  id: string;
  incident: IncidentFile;
  person: string;
  medical: { text: string; entry: BoxEntry };
  record: VerifiedRecord | null;
  draft: MedicalDraft;
}): string | null {
  const { medical, record, draft } = input;
  const inText = (s: string) => foundWordForWord(medical.text, s, true);
  const have = (section: RecordSection) => new Set((record?.sections[section] ?? []).map((e) => e.head.toLowerCase()));
  const fresh = (section: RecordSection, names: readonly string[]) => [...new Set(names.filter(inText).map((n) => n.trim()))].filter((n) => !have(section).has(n.toLowerCase()));
  const meds = draft.medications.filter((m) => inText(m.name) && (m.strength === "" || foundWordForWord(medical.text, m.strength)) && !have("Medications").has(m.name.trim().toLowerCase()));
  const ids = draft.insurance_member_ids.filter((id) => foundWordForWord(medical.text, id) && !(record?.sections.Insurance ?? []).some((e) => e.fields.member_id === id));
  const add: Array<[RecordSection, string[]]> = [
    ["Medications", meds.map((m) => `- ${m.name.trim()}${m.strength ? ` | dose: ${m.strength}` : ""}`)],
    ["Allergies", fresh("Allergies", draft.allergies).map((a) => `- ${a}`)],
    ["Conditions", fresh("Conditions", draft.conditions).map((c) => `- ${c}`)],
    ["Insurance", ids.map((id) => `- member ID | member_id: ${id}`)],
  ];
  const sections = add.filter(([, l]) => l.length);
  if (!sections.length) return null;
  const by = medical.entry.modified_by;
  const who = by ? (rosterNames(input.incident).get(by.id) ?? by.name) : "unknown";
  const when = medical.entry.modified_at ? localDate(medical.entry.modified_at, input.incident.tz) : "";
  return [
    `# Proposal ${input.id} · ${input.person}`,
    "",
    `Break Glass drafted this from \`medical/${input.person}.md\` v${medical.entry.version_number ?? 0} (${who}${when ? `, ${when}` : ""}) with a local model. Every value below was found word for word in that file. Nothing in \`records/\` changes until a person ticks the box.`,
    "",
    ...sections.flatMap(([s, l]) => [`## Add to ${s}`, ...l, ""]),
    "## Approve",
    "- [ ] Approve",
    "",
  ].join("\n");
}

/** The next free proposal id after those in the binder. */
export function nextProposalId(paths: Iterable<string>): string {
  let max = 0;
  for (const p of paths) {
    const m = /^Proposals\/P-([0-9]{4})-/.exec(p);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `P-${String(max + 1).padStart(4, "0")}`;
}
