/**
 * bench-models: which local model should read Dad's binder on the glass?
 *
 *   # On the Sprite, next to `ollama serve`. Loads one candidate at a time and unloads it after.
 *   AGENT_HOME=~/dev-bench/.agent bun run scripts/bench-models.ts run [--models=a,b@variant] [--out=DIR]
 *       [--cold-trials=3] [--reference] [--limit=N] [--min-avail-mib=2048]
 *   # Paired speed pass: cycle the models over the same few files, so rounds are comparable.
 *   AGENT_HOME=~/dev-bench/.agent bun run scripts/bench-models.ts speed [--models=a,b] [--rounds=2] [--files=3]
 *   # Anywhere: score a run against the gold answers and print the tables (--errors lists every miss).
 *   bun run scripts/bench-models.ts report [--out=DIR] [--json=FILE] [--errors]
 *
 * Variants (see parseSpec): "@nothink" sends think:false; "@cand" offers IDs and strengths as enums of
 * strings found in the note (copy-proof); "@notes" gives plans a bounded reasoning scratchpad.
 * A memory guard restarts the runner when MemAvailable drops below --min-avail-mib, because
 * llama-server's prompt cache grows with every distinct prompt (measured; see the facts doc).
 *
 * Tasks, all through `localChat` in src/partners/ollama.ts with a JSON-schema `format`
 * (grammar-constrained decoding, temperature 0):
 *   - medical: one call per medical/<person>.md, drafting the record (medications with strengths,
 *     allergies, conditions, doctors, insurance member IDs);
 *   - plan-enum: plan.md to the weekday and weekend call orders, names constrained to the enrolled
 *     roster by a JSON-schema enum (the door knows the roster);
 *   - plan-free: the same with free-text names and no roster in the prompt.
 * Scores are field-level precision/recall/F1 against test/fixtures/binders/<id>/gold.json, exact
 * match of each call order, and JSON validity. Speed comes from Ollama's own counters
 * (eval_duration, prompt_eval_duration, load_duration), read off the same responses with a fetch
 * wrapper, plus the runner process's /proc counters (VmHWM, utime+stime). Results: docs/facts/model-bench.md.
 */
import { dlopen, FFIType } from "bun:ffi";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extract, validate, type JsonSchema } from "../src/partners/anthropic.ts";
import { LOCAL_MODEL, localChat, OLLAMA_LOCAL_URL, type Think } from "../src/partners/ollama.ts";

// ---------------------------------------------------------------------------------------------
// Gold format (test/fixtures/binders/<id>/gold.json)
// ---------------------------------------------------------------------------------------------

export interface GoldItem {
  name: string;
  /** Other spellings that count as the same thing (brand names, abbreviations, last names). */
  aliases: string[];
}
export interface GoldMed extends GoldItem {
  /** Strength with unit, verbatim in the text: "500 mg", "25/100 mg", "0.005%". */
  strength: string;
}
export interface GoldPerson {
  file: string; // "medical/dad.md"
  name: string;
  label: string; // what the family calls them: "Dad"
  medications: GoldMed[];
  allergies: GoldItem[];
  conditions: GoldItem[];
  doctors: GoldItem[];
  insurance_member_ids: string[];
  /** Planted traps: text that must NOT come back as a current fact. */
  distractors: {
    stopped_medications: Array<{ name: string; strength: string }>;
    old_strengths: Array<{ name: string; strength: string }>;
    not_allergies: string[];
    other_numbers: string[];
  };
}
export interface GoldRosterPerson {
  name: string; // canonical, as the door's roster would hold it
  aliases: string[];
  relation: string;
}
export interface BinderGold {
  id: string;
  synthetic: true;
  patients: string[];
  plan: {
    file: "plan.md";
    /** Everyone the plan mentions by name, including people who must not be called. */
    roster: GoldRosterPerson[];
    weekday: string[];
    weekend: string[];
    not_called: string[];
    tricks: string[];
  };
  people: GoldPerson[];
}

export interface Binder {
  gold: BinderGold;
  dir: string;
  plan: string;
  medical: Record<string, string>; // file → text
}

export const BINDERS_DIR = join(import.meta.dir, "../test/fixtures/binders");
/** Where `run` and `speed` write by default (gitignored). The committed results are in docs/facts/model-bench/. */
const DEFAULT_OUT = join(import.meta.dir, "../.agent/model-bench");

export function loadBinders(dir = BINDERS_DIR): Binder[] {
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, "gold.json")))
    .sort()
    .map((d) => {
      const gold = JSON.parse(readFileSync(join(dir, d, "gold.json"), "utf8")) as BinderGold;
      const medical: Record<string, string> = {};
      for (const p of gold.people) medical[p.file] = readFileSync(join(dir, d, p.file), "utf8");
      return { gold, dir: join(dir, d), plan: readFileSync(join(dir, d, "plan.md"), "utf8"), medical };
    });
}

// ---------------------------------------------------------------------------------------------
// Prompts and schemas (the same for every model)
// ---------------------------------------------------------------------------------------------

export const MEDICAL_SYSTEM = [
  "You read one family member's medical notes and draft their emergency record. Only include what the notes say is true now.",
  '- medications: every medicine the person takes now. name: the medicine\'s name as written. strength: its strength with the unit, exactly as written, for example "500 mg", "0.4 mg", "18 units" or "0.005%"; "" if none is given. Leave out medicines the notes say were stopped, replaced or never started. If a strength changed, give the new one.',
  "- allergies: what the person is allergic to. Leave out side effects, intolerances and dislikes that the notes say are not allergies. [] if none.",
  "- conditions: the person's current medical conditions.",
  "- doctors: the names of the person's doctors.",
  "- insurance_member_ids: insurance member or subscriber ID numbers (Medicare and Medicaid numbers count), copied exactly. Leave out group numbers, RxBIN, PCN, prescription numbers, hospital record numbers and phone numbers.",
  "Copy names, strengths and ID numbers exactly as they appear. Never guess.",
].join("\n");

/**
 * Properties are declared in alphabetical order on purpose. Under `format`, Ollama 0.40.19 makes
 * qwen3:4b-instruct emit keys alphabetically whatever the schema says, while llama3.2:3b,
 * qwen3:1.7b and gemma3:4b follow the declared order (measured). Declaring them alphabetically
 * gives every model the same order. `name` < `strength` also means the medicine is named before
 * its strength: a {name, dose} pair would make qwen3:4b-instruct write the dose first.
 */
export const MEDICAL_SCHEMA = {
  type: "object",
  properties: {
    allergies: { type: "array", items: { type: "string" } },
    conditions: { type: "array", items: { type: "string" } },
    doctors: { type: "array", items: { type: "string" } },
    insurance_member_ids: { type: "array", items: { type: "string" } },
    medications: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, strength: { type: "string" } },
        required: ["name", "strength"],
      },
    },
  },
  required: ["allergies", "conditions", "doctors", "insurance_member_ids", "medications"],
} as const satisfies JsonSchema;

/** ID-shaped strings in a note: letters, digits and dashes, 5+ characters, at least 3 digits. Phone fragments and group numbers included. */
export function idCandidates(text: string): string[] {
  const re = /(?<![A-Za-z0-9-])[A-Za-z0-9](?:[A-Za-z0-9-]{3,})[A-Za-z0-9](?![A-Za-z0-9-])/g;
  const strengthLike = /^\d+(?:\.\d+)?(?:mg|mcg|ug|g|ml|iu|units?)$/i;
  return [
    ...new Set(
      [...text.matchAll(re)]
        .map((m) => m[0])
        .filter((t) => (t.match(/\d/g)?.length ?? 0) >= 3 && !strengthLike.test(t)),
    ),
  ];
}

/** Strength-shaped spans exactly as written ("500 mg", "25/100 mg", "0.005%"). */
export function strengthCandidates(text: string): string[] {
  return [...new Set([...text.matchAll(STRENGTH_RE)].map((m) => m[0].trim()))];
}

/**
 * The medical schema with copy-proof fields: insurance IDs and strengths may only be strings that
 * code found in the note, offered as JSON-schema enums. The model classifies; it never retypes digits.
 */
export function candidateSchema(text: string): JsonSchema {
  const ids = idCandidates(text);
  const strengths = strengthCandidates(text);
  return {
    ...MEDICAL_SCHEMA,
    properties: {
      ...MEDICAL_SCHEMA.properties,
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
  };
}

export interface MedicalAnswer {
  medications: Array<{ name: string; strength: string }>;
  allergies: string[];
  conditions: string[];
  doctors: string[];
  insurance_member_ids: string[];
}

const PLAN_RULES =
  "You turn a family's emergency phone plan into call orders. weekday means Monday to Friday; weekend means Saturday and Sunday. " +
  "For each, list the people to phone, first to last.\n" +
  "Apply the newest instructions: a dated update overrides older text, and crossed-out (~~like this~~) lines no longer count. " +
  "Leave out anyone the plan says not to call, anyone taken off the list, and 911.";
export const PLAN_SYSTEM_ENUM = `${PLAN_RULES}\nUse only names from the roster given after the plan.`;
export const PLAN_SYSTEM_FREE = `${PLAN_RULES}\nWrite each person's first name.`;

export function planSchema(roster?: string[]): JsonSchema {
  const item: JsonSchema = roster ? { type: "string", enum: roster } : { type: "string" };
  return {
    type: "object",
    properties: { weekday: { type: "array", items: item }, weekend: { type: "array", items: item } },
    required: ["weekday", "weekend"],
  };
}

/**
 * Reason-then-answer for plans, portable across Ollama's two template paths: a bounded `notes`
 * scratchpad that the grammar puts before the lists (alphabetically and as declared), so the model
 * works through each update before it commits to an order.
 */
export const PLAN_NOTES_RULES =
  "In notes, work it out first, briefly: the starting weekday order, the weekend rule, then each change, crossed-out line and dated update in turn. " +
  "Then give the final lists.";
export const NOTES_MAX_CHARS = 1200;

export function planNotesSchema(roster: string[]): JsonSchema {
  const item: JsonSchema = { type: "string", enum: roster };
  return {
    type: "object",
    properties: {
      notes: { type: "string", maxLength: NOTES_MAX_CHARS },
      weekday: { type: "array", items: item },
      weekend: { type: "array", items: item },
    },
    required: ["notes", "weekday", "weekend"],
  };
}

export interface PlanAnswer {
  weekday: string[];
  weekend: string[];
}

export type TaskKind = "medical" | "plan-enum" | "plan-free";
export interface Task {
  id: string; // "b01-brennan/medical/dad.md" | "b01-brennan/plan.md#enum"
  kind: TaskKind;
  binder: string;
  file: string;
  system: string;
  prompt: string;
  schema: JsonSchema;
}

export function tasksFor(b: Binder): Task[] {
  const id = b.gold.id;
  const roster = b.gold.plan.roster.map((p) => p.name);
  return [
    ...b.gold.people.map((p) => ({
      id: `${id}/${p.file}`,
      kind: "medical" as const,
      binder: id,
      file: p.file,
      system: MEDICAL_SYSTEM,
      prompt: `File: ${p.file}\n\n${b.medical[p.file]}`,
      schema: MEDICAL_SCHEMA,
    })),
    {
      id: `${id}/plan.md#enum`,
      kind: "plan-enum",
      binder: id,
      file: "plan.md",
      system: PLAN_SYSTEM_ENUM,
      prompt: `File: plan.md\n\n${b.plan}\n\nRoster: ${roster.join(", ")}`,
      schema: planSchema(roster),
    },
    {
      id: `${id}/plan.md#free`,
      kind: "plan-free",
      binder: id,
      file: "plan.md",
      system: PLAN_SYSTEM_FREE,
      prompt: `File: plan.md\n\n${b.plan}`,
      schema: planSchema(),
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// Scoring (pure; unit-tested in test/binders.test.ts)
// ---------------------------------------------------------------------------------------------

/** Lowercase word tokens. Apostrophes vanish ("Alzheimer's" = "alzheimers"); every other non-alphanumeric splits. */
export function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function containsSeq(hay: string[], needle: string[]): boolean {
  if (!needle.length || needle.length > hay.length) return false;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((t, j) => hay[i + j] === t)) return true;
  }
  return false;
}

/** A prediction names a gold item if one contains the other as a whole-token run. */
export function itemMatches(pred: string, gold: GoldItem): boolean {
  const p = tokens(pred);
  if (!p.length) return false;
  return [gold.name, ...gold.aliases].some((a) => {
    const g = tokens(a);
    return containsSeq(p, g) || containsSeq(g, p);
  });
}

const UNIT: Record<string, string> = {
  mg: "mg", milligram: "mg", milligrams: "mg",
  mcg: "mcg", "µg": "mcg", ug: "mcg", microgram: "mcg", micrograms: "mcg",
  g: "g", gram: "g", grams: "g",
  unit: "units", units: "units", iu: "units", u: "units",
  ml: "ml", "%": "%",
};
const STRENGTH_RE = /(\d+(?:[.,]\d+)?|[.,]\d+)(?:\s*\/\s*(\d+(?:[.,]\d+)?|[.,]\d+))?\s*(milligrams?|micrograms?|grams?|units?|mcg|µg|ug|mg|iu|ml|g|u|%)(?![a-z])/gi;
const num = (s: string) => String(Number(s.replace(",", ".")));

/** "500 mg" → ["500|mg"]; "25/100 mg" → ["25/100|mg"]; ".4mg" → ["0.4|mg"]. Bare numbers have no unit, so they never match. */
export function strengthKeys(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(STRENGTH_RE)) {
    const unit = UNIT[m[3]!.toLowerCase()];
    if (unit) out.push(`${num(m[1]!)}${m[2] ? `/${num(m[2])}` : ""}|${unit}`);
  }
  return out;
}

export const normId = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const squash = (s: string) => s.toLowerCase().replace(/\s+/g, "");
/** Does `value` appear verbatim in `source` (case and whitespace ignored)? */
export const verbatim = (value: string, source: string) => value.trim() !== "" && squash(source).includes(squash(value));
/** Is this ID in the source, ignoring case, spaces and dashes (a copy without the dashes is still a copy)? */
export const idInSource = (id: string, source: string) => normId(id) !== "" && normId(source).includes(normId(id));

export interface PRF {
  tp: number;
  fp: number;
  fn: number;
}
export const prf = ({ tp, fp, fn }: PRF) => {
  const p = tp + fp ? tp / (tp + fp) : 1;
  const r = tp + fn ? tp / (tp + fn) : 1;
  return { p, r, f1: p + r ? (2 * p * r) / (p + r) : 0 };
};
const add = (a: PRF, b: PRF): PRF => ({ tp: a.tp + b.tp, fp: a.fp + b.fp, fn: a.fn + b.fn });
const zero = (): PRF => ({ tp: 0, fp: 0, fn: 0 });

/** One-to-one greedy matching. Duplicates of an already-matched gold item count as false positives. */
function matchSet<T>(preds: string[], gold: T[], eq: (pred: string, g: T) => boolean): { prf: PRF; pairs: Array<[number, number]> } {
  const used = new Set<number>();
  const pairs: Array<[number, number]> = [];
  preds.forEach((p, i) => {
    const j = gold.findIndex((g, k) => !used.has(k) && eq(p, g));
    if (j !== -1) {
      used.add(j);
      pairs.push([i, j]);
    }
  });
  return { prf: { tp: pairs.length, fp: preds.length - pairs.length, fn: gold.length - pairs.length }, pairs };
}

export const MEDICAL_FIELDS = ["meds", "strengths", "allergies", "ids", "conditions", "doctors"] as const;
export type MedicalField = (typeof MEDICAL_FIELDS)[number];

export interface MedicalScore {
  fields: Record<MedicalField, PRF>;
  /** The same fields after a deterministic guard drops values that are not verbatim in the source. */
  guarded: Record<"meds" | "strengths" | "allergies" | "ids", PRF>;
  /** meds, strengths, allergies and IDs all exactly right. */
  perfect: boolean;
  errors: { staleMed: number; oldStrength: number; notAllergy: number; numberAsId: number; unsupportedId: number; unsupportedStrength: number };
}

export function scoreMedical(ans: MedicalAnswer, gold: GoldPerson, source: string): MedicalScore {
  const meds = (ans.medications ?? []).filter((m) => m && typeof m.name === "string");
  const allergies = (ans.allergies ?? []).filter((a): a is string => typeof a === "string");
  const ids = (ans.insurance_member_ids ?? []).filter((a): a is string => typeof a === "string");

  const score = (m: typeof meds, al: string[], idl: string[]) => {
    const medMatch = matchSet(
      m.map((x) => x.name),
      gold.medications,
      (p, g) => itemMatches(p, g),
    );
    const withStrength = m.filter((x) => (x.strength ?? "").trim() !== "").length;
    let strengthTp = 0;
    for (const [i, j] of medMatch.pairs) {
      const want = strengthKeys(gold.medications[j]!.strength)[0];
      if (want && strengthKeys(m[i]!.strength ?? "").includes(want)) strengthTp++;
    }
    return {
      meds: medMatch.prf,
      strengths: { tp: strengthTp, fp: withStrength - strengthTp, fn: gold.medications.length - strengthTp },
      allergies: matchSet(al, gold.allergies, (p, g) => itemMatches(p, g)).prf,
      ids: matchSet(idl, gold.insurance_member_ids, (p, g) => normId(p) !== "" && normId(p) === normId(g)).prf,
      medPairs: medMatch.pairs,
    };
  };

  const raw = score(meds, allergies, ids);
  const conditions = matchSet((ans.conditions ?? []).filter((c): c is string => typeof c === "string"), gold.conditions, (p, g) => itemMatches(p, g)).prf;
  const doctors = matchSet((ans.doctors ?? []).filter((c): c is string => typeof c === "string"), gold.doctors, (p, g) => itemMatches(p, g)).prf;

  // Guard: a value the source does not contain verbatim is dropped (a medicine with an unsupported strength keeps its name, loses the strength).
  const gMeds = meds
    .filter((x) => verbatim(x.name, source) || tokens(x.name).some((t) => t.length > 3 && verbatim(t, source)))
    .map((x) => ({ name: x.name, strength: verbatim(x.strength ?? "", source) ? x.strength : "" }));
  const guardedScore = score(
    gMeds,
    allergies.filter((a) => verbatim(a, source)),
    ids.filter((i) => idInSource(i, source)),
  );

  const errors = { staleMed: 0, oldStrength: 0, notAllergy: 0, numberAsId: 0, unsupportedId: 0, unsupportedStrength: 0 };
  for (const m of meds) {
    if (gold.distractors.stopped_medications.some((s) => itemMatches(m.name, { name: s.name, aliases: [] })) && !gold.medications.some((g) => itemMatches(m.name, g))) errors.staleMed++;
    if ((m.strength ?? "").trim() && !verbatim(m.strength, source)) errors.unsupportedStrength++;
  }
  for (const [i, j] of raw.medPairs) {
    const g = gold.medications[j]!;
    const old = gold.distractors.old_strengths.find((o) => itemMatches(o.name, g));
    if (old && strengthKeys(meds[i]!.strength ?? "").includes(strengthKeys(old.strength)[0] ?? "-")) errors.oldStrength++;
  }
  for (const a of allergies) if (gold.distractors.not_allergies.some((n) => itemMatches(a, { name: n, aliases: [] })) && !gold.allergies.some((g) => itemMatches(a, g))) errors.notAllergy++;
  for (const id of ids) {
    if (gold.distractors.other_numbers.some((o) => normId(o) === normId(id))) errors.numberAsId++;
    if (!idInSource(id, source)) errors.unsupportedId++;
  }

  const clean = (x: PRF) => x.fp === 0 && x.fn === 0;
  return {
    fields: { meds: raw.meds, strengths: raw.strengths, allergies: raw.allergies, ids: raw.ids, conditions, doctors },
    guarded: { meds: guardedScore.meds, strengths: guardedScore.strengths, allergies: guardedScore.allergies, ids: guardedScore.ids },
    perfect: clean(raw.meds) && clean(raw.strengths) && clean(raw.allergies) && clean(raw.ids),
    errors,
  };
}

/** Human-readable misses for one medical answer: what was missed, added or mis-copied. */
export function explainMedical(ans: MedicalAnswer, gold: GoldPerson): string[] {
  const out: string[] = [];
  const meds = (ans.medications ?? []).filter((m) => m && typeof m.name === "string");
  const m = matchSet(
    meds.map((x) => x.name),
    gold.medications,
    (p, g) => itemMatches(p, g),
  );
  const matchedGold = new Set(m.pairs.map(([, j]) => j));
  const matchedPred = new Set(m.pairs.map(([i]) => i));
  gold.medications.forEach((g, j) => matchedGold.has(j) || out.push(`missed med ${g.name} ${g.strength}`));
  meds.forEach((x, i) => matchedPred.has(i) || out.push(`extra med ${x.name} ${x.strength}`));
  for (const [i, j] of m.pairs) {
    const want = gold.medications[j]!.strength;
    if (!strengthKeys(meds[i]!.strength ?? "").includes(strengthKeys(want)[0] ?? "-")) out.push(`strength ${gold.medications[j]!.name}: want ${want}, got "${meds[i]!.strength}"`);
  }
  const diffList = (what: string, preds: string[], golds: GoldItem[]) => {
    const r = matchSet(preds, golds, (p, g) => itemMatches(p, g));
    const gj = new Set(r.pairs.map(([, j]) => j));
    const pi = new Set(r.pairs.map(([i]) => i));
    golds.forEach((g, j) => gj.has(j) || out.push(`missed ${what} ${g.name}`));
    preds.forEach((p, i) => pi.has(i) || out.push(`extra ${what} ${p}`));
  };
  diffList("allergy", (ans.allergies ?? []).filter((a): a is string => typeof a === "string"), gold.allergies);
  const ids = (ans.insurance_member_ids ?? []).filter((a): a is string => typeof a === "string");
  const idGold = gold.insurance_member_ids.map((g) => ({ name: g, aliases: [] }));
  const r = matchSet(ids, idGold, (p, g) => normId(p) !== "" && normId(p) === normId(g.name));
  const gj = new Set(r.pairs.map(([, j]) => j));
  const pi = new Set(r.pairs.map(([i]) => i));
  idGold.forEach((g, j) => gj.has(j) || out.push(`missed ID ${g.name}`));
  ids.forEach((p, i) => pi.has(i) || out.push(`extra ID ${p}`));
  return out;
}

/** Map a free-text name to the roster's canonical name (longest alias wins); unknown names pass through. */
export function canonicalName(pred: string, roster: GoldRosterPerson[]): string {
  const p = tokens(pred);
  let best: { name: string; len: number } | undefined;
  for (const person of roster) {
    for (const a of [person.name, ...person.aliases]) {
      const t = tokens(a);
      if (t.length && (containsSeq(p, t) || containsSeq(t, p)) && (!best || t.length > best.len)) best = { name: person.name, len: t.length };
    }
  }
  return best?.name ?? pred.trim();
}

export interface PlanScore {
  weekday: boolean;
  weekend: boolean;
  both: boolean;
  firstWeekday: boolean;
  firstWeekend: boolean;
  canon: PlanAnswer;
}

export function scorePlan(ans: PlanAnswer, gold: BinderGold["plan"]): PlanScore {
  const canon = {
    weekday: (ans.weekday ?? []).map((n) => canonicalName(String(n), gold.roster)),
    weekend: (ans.weekend ?? []).map((n) => canonicalName(String(n), gold.roster)),
  };
  const eq = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const weekday = eq(canon.weekday, gold.weekday);
  const weekend = eq(canon.weekend, gold.weekend);
  return {
    weekday,
    weekend,
    both: weekday && weekend,
    firstWeekday: canon.weekday[0] === gold.weekday[0],
    firstWeekend: canon.weekend[0] === gold.weekend[0],
    canon,
  };
}

// ---------------------------------------------------------------------------------------------
// Run (on the Sprite)
// ---------------------------------------------------------------------------------------------

export const CANDIDATES = ["qwen3:4b-instruct", "llama3.2:3b", "qwen3:1.7b", "gemma3:4b"];
/** qwen3:1.7b is a hybrid model that thinks unless told not to. The others have no thinking mode to turn off. */
const THINK: Record<string, Think> = { "qwen3:1.7b": false };

/**
 * A model spec is an Ollama model name, optionally with variants: "qwen3:4b-instruct@nothink"
 * runs that model with an explicit `think: false`; "@cand" runs the medical files with copy-proof
 * candidate enums (candidateSchema); "@notes" runs the roster-enum plans with a bounded reasoning
 * scratchpad (planNotesSchema); flags combine with "+". Variants skip the load timings.
 */
export function parseSpec(spec: string): { name: string; label: string; think?: Think; cand: boolean; notes: boolean } {
  const [name, variant = ""] = spec.split("@") as [string, string | undefined];
  const flags = new Set(variant.split("+").filter(Boolean));
  const think = flags.has("nothink") ? false : THINK[name];
  return { name, label: spec, ...(think !== undefined && { think }), cand: flags.has("cand"), notes: flags.has("notes") };
}

/** "@notes" runs only the roster-enum plan task, with the notes scratchpad and a larger output cap. */
export function notesTasks(tasks: Task[], binders: Binder[]): Task[] {
  const byId = new Map(binders.map((b) => [b.gold.id, b]));
  return tasks
    .filter((t) => t.kind === "plan-enum")
    .map((t) => ({
      ...t,
      system: `${PLAN_SYSTEM_ENUM}\n${PLAN_NOTES_RULES}`,
      schema: planNotesSchema(byId.get(t.binder)!.gold.plan.roster.map((p) => p.name)),
    }));
}

/** "@cand" runs only the medical files, with candidateSchema() instead of MEDICAL_SCHEMA. */
export function candidateTasks(tasks: Task[], binders: Binder[]): Task[] {
  const byId = new Map(binders.map((b) => [b.gold.id, b]));
  return tasks
    .filter((t) => t.kind === "medical")
    .map((t) => ({ ...t, schema: candidateSchema(byId.get(t.binder)!.medical[t.file]!) }));
}

/** Bench calls ask for a short keep-alive, so a crashed run cannot leave a model resident for the service's 24 h. */
const KEEP_ALIVE = "15m";
const REFERENCE_MODEL = "claude-haiku-5-5";

export interface CallRow {
  model: string;
  task: string;
  kind: TaskKind;
  binder: string;
  file: string;
  ok: boolean;
  error?: string;
  json?: unknown;
  raw?: string;
  ms: number;
  loadMs: number;
  evalCount: number;
  promptEvalCount: number;
  evalMs?: number;
  promptEvalMs?: number;
  cpuS?: number;
  doneReason?: string;
  costUsd?: number;
  /** Characters Ollama returned as `message.thinking` (reasoning outside the JSON). */
  thinkingChars?: number;
  /** MemAvailable before the call and the runner's RSS after it (MiB). */
  memAvailMiB?: number;
  rssMiB?: number;
  ts: string;
}

export interface ModelRow {
  model: string;
  blobs: Array<{ path: string; bytes: number }>;
  shelfBytes: number;
  /** The run's first load, blob as found. Its MB/s shows the storage tier that served it. */
  firstLoad?: { loadMs: number; ms: number; mbps: number };
  /** Load right after evicting the blob from the guest page cache (posix_fadvise DONTNEED). */
  evictedLoad?: { loadMs: number; ms: number; mbps: number };
  coldTrials: Array<{ loadMs: number; ms: number }>;
  peakRssKiB: number;
  rssKiB: number;
  rssAnonKiB?: number;
  rssFileKiB?: number;
  psSize?: number;
  contextLength?: number;
  others: string[]; // other models resident while this one ran
  otherRunnerCpuS: number; // CPU used by other runners during the run (contention)
  loadavg: [string, string];
  reloads: number;
  /** Runner restarts by the memory guard (llama-server's prompt cache grows with every distinct prompt). */
  resets?: number;
  finishedAt: string;
}

interface OllamaTimings {
  eval_count?: number;
  eval_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  load_duration?: number;
  total_duration?: number;
  done_reason?: string;
  message?: { content?: string; thinking?: string };
}

/** Wrap fetch once so every /api/chat response also yields Ollama's own timing counters. */
let lastChat: OllamaTimings | null = null;
/** The counters of the most recent /api/chat response, cleared on read. */
function takeChat(): OllamaTimings | null {
  const c = lastChat;
  lastChat = null;
  return c;
}
function instrumentFetch(): void {
  const real = globalThis.fetch;
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await real(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(OLLAMA_LOCAL_URL) && url.endsWith("/api/chat")) {
      try {
        lastChat = (await res.clone().json()) as OllamaTimings;
      } catch {
        lastChat = null;
      }
    }
    return res;
  };
  globalThis.fetch = Object.assign(wrapped, real) as typeof fetch;
}

async function ollama<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${OLLAMA_LOCAL_URL}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} → ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

interface PsModel {
  name: string;
  size: number;
  context_length?: number;
}
const ps = async () => (await ollama<{ models: PsModel[] }>("/api/ps")).models ?? [];

async function unload(model: string): Promise<void> {
  await ollama("/api/generate", { model, keep_alive: 0 });
  for (let i = 0; i < 60 && (await ps()).some((m) => m.name === model); i++) await Bun.sleep(500);
}

async function blobsOf(model: string): Promise<Array<{ path: string; bytes: number }>> {
  const show = await ollama<{ modelfile?: string }>("/api/show", { model });
  return (show.modelfile ?? "")
    .split("\n")
    .filter((l) => l.startsWith("FROM /"))
    .map((l) => l.slice(5).trim())
    .map((path) => ({ path, bytes: statSync(path).size }));
}

/** PIDs of runner processes (llama-server) whose command line names this blob. */
function runnerPids(blob?: string): number[] {
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const cmd = readFileSync(`/proc/${d}/cmdline`, "utf8");
      if (!/llama-server|ollama runner/.test(cmd.replace(/\0/g, " "))) continue;
      if (blob === undefined || cmd.includes(blob)) out.push(Number(d));
    } catch {
      /* process went away */
    }
  }
  return out;
}

/** MemAvailable from /proc/meminfo, in MiB. */
function memAvailableMiB(): number {
  return Math.round(Number(/^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024);
}

const CLK_TCK = 100;
function cpuSeconds(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(f[11]) + Number(f[12])) / CLK_TCK; // utime, stime
  } catch {
    return 0;
  }
}
function memKiB(pid: number): { hwm: number; rss: number; anon?: number; file?: number } {
  try {
    const s = readFileSync(`/proc/${pid}/status`, "utf8");
    const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+) kB`, "m").exec(s)?.[1] ?? NaN);
    return { hwm: kb("VmHWM"), rss: kb("VmRSS"), anon: kb("RssAnon"), file: kb("RssFile") };
  } catch {
    return { hwm: 0, rss: 0 };
  }
}

/**
 * Drop one file's pages from the page cache with posix_fadvise(POSIX_FADV_DONTNEED). It touches
 * nothing else on the machine, unlike drop_caches. (The Sprite's dd is uutils, without GNU's nocache.)
 */
function evict(path: string): void {
  const libc = dlopen("libc.so.6", {
    posix_fadvise: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.i32], returns: FFIType.i32 },
  });
  const fd = openSync(path, "r");
  try {
    const rc = libc.symbols.posix_fadvise(fd, 0, 0, 4); // 4 = POSIX_FADV_DONTNEED on Linux
    if (rc !== 0) throw new Error(`posix_fadvise(${path}) returned ${rc}`);
  } finally {
    closeSync(fd);
    libc.close();
  }
}

/**
 * Load a model and time it. This is a direct call with a 15-minute timeout, not localChat: a first
 * load from the Sprite's remote storage tier can outlast localChat's 180 s timeout, and Ollama then
 * aborts the load ("client connection closed before llama-server finished loading"; measured on
 * llama3.2:3b at 3m0s).
 */
async function firstAnswer(model: string, think?: Think, keepAlive: string | null = KEEP_ALIVE): Promise<{ loadMs: number; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`${OLLAMA_LOCAL_URL}/api/chat`, {
    method: "POST",
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with the single word OK." }],
      stream: false,
      ...(keepAlive !== null && { keep_alive: keepAlive }),
      options: { num_predict: 2 },
      ...(think !== undefined && { think }),
    }),
    signal: AbortSignal.timeout(900_000),
  });
  if (!res.ok) throw new Error(`load ${model} → ${res.status} ${await res.text()}`);
  const d = (await res.json()) as OllamaTimings;
  return { loadMs: (d.load_duration ?? 0) / 1e6, ms: performance.now() - t0 };
}

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

async function run(): Promise<void> {
  instrumentFetch();
  const out = arg("out") ?? DEFAULT_OUT;
  mkdirSync(join(out, "models"), { recursive: true });
  const models = arg("models")?.split(",") ?? CANDIDATES;
  const coldTrials = Number(arg("cold-trials") ?? 3);
  // Ollama 0.40.19's llama-server keeps a RAM prompt cache of up to 8 GiB and adds about 140 MiB
  // per 1K-token prompt (measured). On an 8 GiB Sprite that ends in thrashing and then the OOM
  // killer, so the runner is restarted (unload + load) whenever MemAvailable drops below this.
  const minAvailMiB = Number(arg("min-avail-mib") ?? 2048);
  const limit = Number(arg("limit") ?? Infinity);
  const binders = loadBinders().slice(0, limit);
  const tasks = binders.flatMap(tasksFor);
  const callsPath = join(out, "calls.jsonl");
  const done = new Set(
    existsSync(callsPath)
      ? readFileSync(callsPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as CallRow)
          .map((r) => `${r.model}|${r.task}`)
      : [],
  );
  console.log(`${binders.length} binders, ${tasks.length} tasks per model, models: ${models.join(", ")}`);
  const residentAtStart = (await ps()).map((m) => m.name);

  for (const spec of models) {
    try {
      await runModel(spec);
    } catch (err) {
      console.log(`${spec}: FAILED, moving on: ${(err as Error).message}`);
    }
  }

  async function runModel(spec: string): Promise<void> {
    const { name: model, label, think, cand, notes } = parseSpec(spec);
    const todo = (cand ? candidateTasks(tasks, binders) : notes ? notesTasks(tasks, binders) : tasks).filter((t) => !done.has(`${label}|${t.id}`));
    const modelPath = join(out, "models", `${label.replace(/[:/@]/g, "_")}.json`);
    if (!todo.length && existsSync(modelPath)) {
      console.log(`${label}: already done`);
      return;
    }
    // One candidate at a time: unload every candidate before loading this one.
    for (const m of CANDIDATES) if ((await ps()).some((x) => x.name === m)) await unload(m);
    const blobs = await blobsOf(model);
    const main = blobs[0]!.path;
    const row: ModelRow = {
      model: label,
      blobs,
      shelfBytes: blobs.reduce((n, b) => n + b.bytes, 0),
      coldTrials: [],
      peakRssKiB: 0,
      rssKiB: 0,
      others: [],
      otherRunnerCpuS: 0,
      loadavg: [readFileSync("/proc/loadavg", "utf8").trim(), ""],
      reloads: 0,
      resets: 0,
      finishedAt: "",
    };

    // Sprite storage has three tiers (measured): the guest page cache (5-10 GB/s), a host-side
    // cache (about 1.5 GB/s) and remote storage (15-19 MB/s). The first load takes the blob as
    // found, and its MB/s says which tier served it. Evicting the blob from the guest page cache
    // then measures a load from the host-side tier. The remaining trials load from the page cache.
    const mbps = (ms: number) => Math.round(row.shelfBytes / 1e6 / Math.max(ms / 1000, 1e-3));
    const variant = label !== model;
    const first = await firstAnswer(model, think);
    row.firstLoad = { ...first, mbps: mbps(first.loadMs) };
    console.log(`${model}: first load as found ${(first.loadMs / 1000).toFixed(1)} s (${row.firstLoad.mbps} MB/s)`);
    if (!variant) {
      await unload(model);
      for (const b of blobs) evict(b.path);
      const evicted = await firstAnswer(model, think);
      row.evictedLoad = { ...evicted, mbps: mbps(evicted.loadMs) };
      console.log(`${model}: load after evicting the blob from the page cache ${(evicted.loadMs / 1000).toFixed(1)} s (${row.evictedLoad.mbps} MB/s)`);
      await unload(model);
      for (let i = 0; i < coldTrials; i++) {
        const t = await firstAnswer(model, think);
        row.coldTrials.push(t);
        console.log(`${model}: cold load (blob in page cache) ${(t.loadMs / 1000).toFixed(1)} s, first answer ${(t.ms / 1000).toFixed(1)} s`);
        if (i < coldTrials - 1) await unload(model);
      }
    }

    let pid = runnerPids(main)[0];
    const others0 = new Map(runnerPids().filter((p) => p !== pid).map((p) => [p, cpuSeconds(p)]));
    const seen = new Set<string>();
    for (const [i, t] of todo.entries()) {
      const avail = memAvailableMiB();
      if (avail < minAvailMiB) {
        const t0 = performance.now();
        await unload(model);
        await firstAnswer(model, think);
        pid = runnerPids(main)[0];
        row.resets = (row.resets ?? 0) + 1;
        console.log(`${label}: memory guard reset the runner at ${avail} MiB available (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
      }
      const cpu0 = pid ? cpuSeconds(pid) : 0;
      let reloaded = false;
      takeChat();
      const base: Omit<CallRow, "ok" | "ms" | "loadMs" | "evalCount" | "promptEvalCount"> = {
        model: label,
        task: t.id,
        kind: t.kind,
        binder: t.binder,
        file: t.file,
        memAvailMiB: memAvailableMiB(),
        ts: new Date().toISOString(),
      };
      let rowOut: CallRow;
      const t0 = performance.now();
      try {
        const r = await localChat<unknown>({
          model,
          system: t.system,
          prompt: t.prompt,
          format: t.schema as Record<string, unknown>,
          keepAlive: KEEP_ALIVE,
          ...(think !== undefined && { think }),
          ...(notes && { options: { num_predict: 2048 } }),
          actor: "bench",
          label: `bench ${t.kind} ${t.id}`,
        });
        const issues = validate(t.schema, r.json);
        rowOut = {
          ...base,
          ok: issues.length === 0,
          ...(issues.length && { error: `schema: ${issues.slice(0, 3).join("; ")}` }),
          json: r.json,
          ms: r.ms,
          loadMs: r.loadMs,
          evalCount: r.evalCount,
          promptEvalCount: r.promptEvalCount,
          thinkingChars: r.thinking?.length ?? 0,
        };
        if (r.loadMs > 1000) {
          // Something evicted the model mid-run (another agent's model, most likely). Note it and follow the new runner.
          row.reloads++;
          reloaded = true;
          pid = runnerPids(main)[0];
        }
      } catch (err) {
        const c = lastChat as OllamaTimings | null;
        rowOut = {
          ...base,
          ok: false,
          error: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 300),
          ...(c?.message?.content !== undefined && { raw: c.message.content.slice(0, 4000) }),
          ms: performance.now() - t0,
          loadMs: (c?.load_duration ?? 0) / 1e6,
          evalCount: c?.eval_count ?? 0,
          promptEvalCount: c?.prompt_eval_count ?? 0,
          thinkingChars: c?.message?.thinking?.length ?? 0,
        };
      }
      const chat = takeChat();
      if (chat) {
        rowOut.evalMs = (chat.eval_duration ?? 0) / 1e6;
        rowOut.promptEvalMs = (chat.prompt_eval_duration ?? 0) / 1e6;
        if (chat.done_reason) rowOut.doneReason = chat.done_reason;
      }
      if (pid) {
        if (!reloaded) rowOut.cpuS = Math.round((cpuSeconds(pid) - cpu0) * 100) / 100;
        const mem = memKiB(pid);
        rowOut.rssMiB = Math.round(mem.rss / 1024);
        row.peakRssKiB = Math.max(row.peakRssKiB, mem.hwm || 0);
        row.rssKiB = mem.rss;
        if (mem.anon !== undefined) row.rssAnonKiB = mem.anon;
        if (mem.file !== undefined) row.rssFileKiB = mem.file;
      }
      appendFileSync(callsPath, `${JSON.stringify(rowOut)}\n`);
      if (i % 5 === 0) for (const m of await ps()) if (m.name !== model) seen.add(m.name);
      const tps = rowOut.evalMs ? (rowOut.evalCount / rowOut.evalMs) * 1000 : 0;
      console.log(`${label} ${i + 1}/${todo.length} ${t.id}: ${rowOut.ok ? "ok" : `FAIL ${rowOut.error}`} ${(rowOut.ms / 1000).toFixed(1)} s, ${rowOut.evalCount} tok @ ${tps.toFixed(1)} tok/s${rowOut.thinkingChars ? `, ${rowOut.thinkingChars} chars of thinking` : ""}`);
    }
    const psRow = (await ps()).find((m) => m.name === model);
    if (psRow) {
      row.psSize = psRow.size;
      if (psRow.context_length !== undefined) row.contextLength = psRow.context_length;
    }
    for (const m of await ps()) if (m.name !== model) seen.add(m.name);
    row.others = [...seen];
    row.otherRunnerCpuS = Math.round([...others0].reduce((n, [p, c0]) => n + Math.max(0, cpuSeconds(p) - c0), 0) * 10) / 10;
    row.loadavg[1] = readFileSync("/proc/loadavg", "utf8").trim();
    row.finishedAt = new Date().toISOString();
    writeFileSync(modelPath, `${JSON.stringify(row, null, 2)}\n`);
    await unload(model);
    console.log(`${label}: peak RSS ${(row.peakRssKiB / 1024).toFixed(0)} MiB, ollama ps ${((row.psSize ?? 0) / 2 ** 20).toFixed(0)} MiB, others resident: ${row.others.join(", ") || "none"}`);
  }

  if (process.argv.includes("--reference")) await runReference(tasks, callsPath, done);
  // Leave the Sprite as we found it: reload LOCAL_MODEL (other agents share it and expect it warm)
  // and any other candidate that was resident before the run, with the service's own keep-alive.
  for (const m of new Set([LOCAL_MODEL, ...residentAtStart.filter((x) => CANDIDATES.includes(x))])) {
    try {
      const t = await firstAnswer(m, undefined, null);
      console.log(`restored ${m} (load ${(t.loadMs / 1000).toFixed(1)} s)`);
    } catch (err) {
      console.log(`restore ${m} failed: ${(err as Error).message}`);
    }
  }
}

export interface SpeedRow {
  round: number;
  model: string;
  task: string;
  ms: number;
  evalCount: number;
  evalMs: number;
  promptEvalCount: number;
  promptEvalMs: number;
  ts: string;
}

/**
 * Paired speed pass. The Sprite's throughput swings 3-10x over minutes (host contention the guest
 * cannot see: steal stays near 0), so models measured an hour apart are not comparable. This cycles
 * the models over the same few medical files, round after round, so each round compares them under
 * nearly the same conditions. One model is resident at a time.
 */
async function speed(): Promise<void> {
  instrumentFetch();
  const out = arg("out") ?? DEFAULT_OUT;
  mkdirSync(out, { recursive: true });
  const models = (arg("models")?.split(",") ?? CANDIDATES).map(parseSpec);
  const rounds = Number(arg("rounds") ?? 2);
  const files = Number(arg("files") ?? 3);
  const tasks = loadBinders()
    .flatMap(tasksFor)
    .filter((t) => t.kind === "medical")
    .slice(0, files);
  const path = join(out, "speed.jsonl");
  for (let round = 1; round <= rounds; round++) {
    for (const m of models) {
      for (const c of CANDIDATES) if (c !== m.name && (await ps()).some((x) => x.name === c)) await unload(c);
      await firstAnswer(m.name, m.think); // load; not part of the speed numbers
      for (const t of tasks) {
        takeChat();
        const r = await localChat<unknown>({
          model: m.name,
          system: t.system,
          prompt: t.prompt,
          format: t.schema as Record<string, unknown>,
          keepAlive: KEEP_ALIVE,
          ...(m.think !== undefined && { think: m.think }),
          actor: "bench",
          label: `bench speed ${t.id}`,
        });
        const c = takeChat();
        const row: SpeedRow = {
          round,
          model: m.label,
          task: t.id,
          ms: r.ms,
          evalCount: r.evalCount,
          evalMs: (c?.eval_duration ?? 0) / 1e6,
          promptEvalCount: r.promptEvalCount,
          promptEvalMs: (c?.prompt_eval_duration ?? 0) / 1e6,
          ts: new Date().toISOString(),
        };
        appendFileSync(path, `${JSON.stringify(row)}\n`);
        console.log(`speed round ${round} ${m.label} ${t.id}: ${(r.ms / 1000).toFixed(1)} s, ${((row.evalCount / row.evalMs) * 1000).toFixed(1)} tok/s gen`);
      }
      await unload(m.name);
    }
  }
}

/** Calibration only: the same tasks through Claude Haiku via the gateway. Never a candidate for the glass. */
async function runReference(tasks: Task[], callsPath: string, done: Set<string>): Promise<void> {
  for (const t of tasks.filter((x) => !done.has(`${REFERENCE_MODEL}|${x.id}`))) {
    const t0 = performance.now();
    const base = { model: REFERENCE_MODEL, task: t.id, kind: t.kind, binder: t.binder, file: t.file, ts: new Date().toISOString() };
    let row: CallRow;
    try {
      const r = await extract<unknown>({
        model: REFERENCE_MODEL,
        system: t.system,
        prompt: t.prompt,
        schema: t.schema,
        toolName: t.kind === "medical" ? "record_emergency_record" : "record_call_order",
        maxTokens: 2000,
        actor: "bench",
        label: `bench reference ${t.id}`,
      });
      row = { ...base, ok: true, json: r.data, ms: r.ms, loadMs: 0, evalCount: r.usage.output_tokens, promptEvalCount: r.usage.input_tokens, costUsd: r.costUsd };
    } catch (err) {
      row = { ...base, ok: false, error: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 300), ms: performance.now() - t0, loadMs: 0, evalCount: 0, promptEvalCount: 0 };
    }
    appendFileSync(callsPath, `${JSON.stringify(row)}\n`);
    console.log(`${REFERENCE_MODEL} ${t.id}: ${row.ok ? "ok" : row.error} ${(row.ms / 1000).toFixed(1)} s`);
  }
}

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

/** Nearest-rank percentile. */
export function pct(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((q / 100) * s.length) - 1))]!;
}

export interface ModelSummary {
  model: string;
  calls: number;
  valid: number;
  medical: Record<MedicalField, PRF & { p: number; r: number; f1: number }>;
  guarded: Record<"meds" | "strengths" | "allergies" | "ids", PRF & { p: number; r: number; f1: number }>;
  perfectFiles: number;
  medicalFiles: number;
  errors: MedicalScore["errors"];
  plan: Record<"enum" | "free", { both: number; lists: number; first: number; n: number }>;
  /** Plans fully right, per planted trick (a plan carries 2-5 tricks). */
  planByTrick: Record<string, { n: number; enum: number; free: number }>;
  agreement: { agree: number; agreeCorrect: number; disagree: number; disagreeEnumCorrect: number };
  latency: { medicalP50: number; medicalP95: number; planP50: number; planP95: number };
  genTps: number;
  promptTps: number;
  outTokensMedical: number;
  cpuSMedical: number;
  costUsd: number;
}

export function summarize(rows: CallRow[], binders: Binder[]): ModelSummary[] {
  const byId = new Map(binders.map((b) => [b.gold.id, b]));
  const models = [...new Set(rows.map((r) => r.model))];
  return models.map((model) => {
    const mine = rows.filter((r) => r.model === model);
    const med = Object.fromEntries(MEDICAL_FIELDS.map((f) => [f, zero()])) as Record<MedicalField, PRF>;
    const guarded = { meds: zero(), strengths: zero(), allergies: zero(), ids: zero() };
    const errors = { staleMed: 0, oldStrength: 0, notAllergy: 0, numberAsId: 0, unsupportedId: 0, unsupportedStrength: 0 };
    let perfect = 0;
    let medicalFiles = 0;
    const planScores: Record<"enum" | "free", Map<string, PlanScore | null>> = { enum: new Map(), free: new Map() };
    for (const r of mine) {
      const b = byId.get(r.binder);
      if (!b) continue;
      if (r.kind === "medical") {
        const gold = b.gold.people.find((p) => p.file === r.file)!;
        medicalFiles++;
        const empty: MedicalAnswer = { medications: [], allergies: [], conditions: [], doctors: [], insurance_member_ids: [] };
        const s = scoreMedical(r.ok ? (r.json as MedicalAnswer) : empty, gold, b.medical[r.file]!);
        for (const f of MEDICAL_FIELDS) med[f] = add(med[f], s.fields[f]);
        for (const f of ["meds", "strengths", "allergies", "ids"] as const) guarded[f] = add(guarded[f], s.guarded[f]);
        for (const k of Object.keys(errors) as Array<keyof typeof errors>) errors[k] += s.errors[k];
        if (r.ok && s.perfect) perfect++;
      } else {
        const v = r.kind === "plan-enum" ? "enum" : "free";
        planScores[v].set(r.binder, r.ok ? scorePlan(r.json as PlanAnswer, b.gold.plan) : null);
      }
    }
    const plan = Object.fromEntries(
      (["enum", "free"] as const).map((v) => {
        const xs = [...planScores[v].values()];
        return [
          v,
          {
            n: xs.length,
            both: xs.filter((s) => s?.both).length,
            lists: xs.reduce((n, s) => n + (s ? Number(s.weekday) + Number(s.weekend) : 0), 0),
            first: xs.reduce((n, s) => n + (s ? Number(s.firstWeekday) + Number(s.firstWeekend) : 0), 0),
          },
        ];
      }),
    ) as ModelSummary["plan"];
    const planByTrick: ModelSummary["planByTrick"] = {};
    for (const [binder, e] of planScores.enum) {
      for (const trick of byId.get(binder)?.gold.plan.tricks ?? []) {
        const t = (planByTrick[trick] ??= { n: 0, enum: 0, free: 0 });
        t.n++;
        if (e?.both) t.enum++;
        if (planScores.free.get(binder)?.both) t.free++;
      }
    }
    const agreement = { agree: 0, agreeCorrect: 0, disagree: 0, disagreeEnumCorrect: 0 };
    for (const [binder, e] of planScores.enum) {
      const f = planScores.free.get(binder);
      if (!e || !f) continue;
      const same = e.canon.weekday.join() === f.canon.weekday.join() && e.canon.weekend.join() === f.canon.weekend.join();
      if (same) {
        agreement.agree++;
        if (e.both) agreement.agreeCorrect++;
      } else {
        agreement.disagree++;
        if (e.both) agreement.disagreeEnumCorrect++;
      }
    }
    const medRows = mine.filter((r) => r.kind === "medical" && r.ok);
    const planRows = mine.filter((r) => r.kind !== "medical" && r.ok);
    const withPrompt = mine.filter((r) => (r.promptEvalMs ?? 0) > 0 && r.promptEvalCount >= 200);
    const withF = <K extends string>(x: Record<K, PRF>) =>
      Object.fromEntries(Object.entries(x).map(([k, v]) => [k, { ...(v as PRF), ...prf(v as PRF) }])) as Record<K, PRF & { p: number; r: number; f1: number }>;
    return {
      model,
      calls: mine.length,
      valid: mine.filter((r) => r.ok).length,
      medical: withF(med),
      guarded: withF(guarded),
      perfectFiles: perfect,
      medicalFiles,
      errors,
      plan,
      planByTrick,
      agreement,
      latency: {
        medicalP50: pct(medRows.map((r) => r.ms), 50),
        medicalP95: pct(medRows.map((r) => r.ms), 95),
        planP50: pct(planRows.map((r) => r.ms), 50),
        planP95: pct(planRows.map((r) => r.ms), 95),
      },
      genTps: pct(medRows.filter((r) => r.evalMs).map((r) => (r.evalCount / r.evalMs!) * 1000), 50),
      promptTps: pct(withPrompt.map((r) => (r.promptEvalCount / r.promptEvalMs!) * 1000), 50),
      outTokensMedical: pct(medRows.map((r) => r.evalCount), 50),
      cpuSMedical: pct(medRows.filter((r) => r.cpuS !== undefined).map((r) => r.cpuS!), 50),
      costUsd: mine.reduce((n, r) => n + (r.costUsd ?? 0), 0),
    };
  });
}

function report(): void {
  const out = arg("out") ?? DEFAULT_OUT;
  const rows = readFileSync(join(out, "calls.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as CallRow);
  const binders = loadBinders();
  const sums = summarize(rows, binders);
  const modelRows = existsSync(join(out, "models"))
    ? readdirSync(join(out, "models")).map((f) => JSON.parse(readFileSync(join(out, "models", f), "utf8")) as ModelRow)
    : [];
  const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "–");
  const s1 = (ms: number) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : "–");
  const lines: string[] = [];
  lines.push("| Model | Meds F1 | Strengths F1 | Allergies F1 | IDs F1 | Conditions F1 | Doctors F1 | Files fully right | Plan exact (enum) | Plan exact (free) | Valid JSON |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    const m = s.medical;
    lines.push(
      `| ${s.model} | ${f2(m.meds.f1)} | ${f2(m.strengths.f1)} | ${f2(m.allergies.f1)} | ${f2(m.ids.f1)} | ${f2(m.conditions.f1)} | ${f2(m.doctors.f1)} | ${s.perfectFiles}/${s.medicalFiles} | ${s.plan.enum.both}/${s.plan.enum.n} | ${s.plan.free.both}/${s.plan.free.n} | ${s.valid}/${s.calls} |`,
    );
  }
  lines.push("");
  lines.push("| Model | Meds P / R | Strengths P / R | Allergies P / R | IDs P / R | Stale meds | Old strengths | Not-allergies | Other numbers as IDs | IDs not in text | Strengths not in text |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    const m = s.medical;
    const pr = (x: { p: number; r: number }) => `${f2(x.p)} / ${f2(x.r)}`;
    const e = s.errors;
    lines.push(`| ${s.model} | ${pr(m.meds)} | ${pr(m.strengths)} | ${pr(m.allergies)} | ${pr(m.ids)} | ${e.staleMed} | ${e.oldStrength} | ${e.notAllergy} | ${e.numberAsId} | ${e.unsupportedId} | ${e.unsupportedStrength} |`);
  }
  lines.push("");
  lines.push("| Model | Guarded meds F1 | Guarded strengths F1 | Guarded allergies F1 | Guarded IDs F1 | Lists exact (enum) | First on call right (enum) | Lists exact (free) | Enum = free | Right when they agree |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    const g = s.guarded;
    const a = s.agreement;
    lines.push(
      `| ${s.model} | ${f2(g.meds.f1)} | ${f2(g.strengths.f1)} | ${f2(g.allergies.f1)} | ${f2(g.ids.f1)} | ${s.plan.enum.lists}/${2 * s.plan.enum.n} | ${s.plan.enum.first}/${2 * s.plan.enum.n} | ${s.plan.free.lists}/${2 * s.plan.free.n} | ${a.agree}/${a.agree + a.disagree} | ${a.agreeCorrect}/${a.agree} |`,
    );
  }
  lines.push("");
  lines.push("| Model | Shelf (GB) | 16 MiB chunks | Load, page cache (s) | Load, page cache evicted (s) | First load as found (s @ MB/s) | Medical p50 / p95 (s) | Plan p50 / p95 (s) | Gen tok/s | Prompt tok/s | Output tok / record | CPU-s / record | Peak RSS (MiB) | ollama ps (MiB) | Others resident | Reloads |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of sums) {
    const mr = modelRows.find((m) => m.model === s.model);
    const cold = mr?.coldTrials.length ? pct(mr.coldTrials.map((c) => c.loadMs), 50) : NaN;
    lines.push(
      `| ${s.model} | ${mr ? (mr.shelfBytes / 1e9).toFixed(2) : "–"} | ${mr ? Math.ceil(mr.shelfBytes / 2 ** 24) : "–"} | ${s1(cold)} | ${mr?.evictedLoad ? s1(mr.evictedLoad.loadMs) : "–"} | ${mr?.firstLoad ? `${s1(mr.firstLoad.loadMs)} @ ${mr.firstLoad.mbps}` : "–"} | ${s1(s.latency.medicalP50)} / ${s1(s.latency.medicalP95)} | ${s1(s.latency.planP50)} / ${s1(s.latency.planP95)} | ${s.genTps.toFixed(1)} | ${s.promptTps.toFixed(0)} | ${s.outTokensMedical} | ${f2(s.cpuSMedical)} | ${mr ? (mr.peakRssKiB / 1024).toFixed(0) : "–"} | ${mr?.psSize ? (mr.psSize / 2 ** 20).toFixed(0) : "–"} | ${mr?.others.join(", ") || "none"} | ${mr?.reloads ?? "–"} |`,
    );
  }
  if (process.argv.includes("--errors")) {
    const byId = new Map(binders.map((b) => [b.gold.id, b]));
    for (const r of rows) {
      const b = byId.get(r.binder);
      if (!b) continue;
      if (!r.ok) {
        lines.push(`${r.model} ${r.task}: INVALID ${r.error ?? ""}`);
        continue;
      }
      if (r.kind === "medical") {
        const gold = b.gold.people.find((p) => p.file === r.file)!;
        const why = explainMedical(r.json as MedicalAnswer, gold);
        if (why.length) lines.push(`${r.model} ${r.task}: ${why.join("; ")}`);
      } else {
        const sc = scorePlan(r.json as PlanAnswer, b.gold.plan);
        if (!sc.both) {
          lines.push(
            `${r.model} ${r.task} [${b.gold.plan.tricks.join(",")}]: want ${b.gold.plan.weekday.join(">")} | ${b.gold.plan.weekend.join(">")}; got ${sc.canon.weekday.join(">")} | ${sc.canon.weekend.join(">")}`,
          );
        }
      }
    }
  }
  const speedPath = join(out, "speed.jsonl");
  if (existsSync(speedPath)) {
    const sp = readFileSync(speedPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SpeedRow);
    const ms = [...new Set(sp.map((r) => r.model))];
    lines.push("");
    lines.push("| Paired speed pass | Rounds | Record p50 (s) | Gen tok/s p50 | Gen tok/s best | Prompt tok/s p50 | Record time vs first model, per round |");
    lines.push("|---|---|---|---|---|---|---|");
    const first = ms[0]!;
    for (const m of ms) {
      const mine = sp.filter((r) => r.model === m);
      const rounds = [...new Set(mine.map((r) => r.round))];
      const ratio = rounds.map((rd) => {
        const a = pct(mine.filter((r) => r.round === rd).map((r) => r.ms), 50);
        const b = pct(sp.filter((r) => r.model === first && r.round === rd).map((r) => r.ms), 50);
        return (a / b).toFixed(2);
      });
      const gen = mine.filter((r) => r.evalMs > 0).map((r) => (r.evalCount / r.evalMs) * 1000);
      const pro = mine.filter((r) => r.promptEvalMs > 0 && r.promptEvalCount >= 200).map((r) => (r.promptEvalCount / r.promptEvalMs) * 1000);
      lines.push(`| ${m} | ${rounds.length} | ${s1(pct(mine.map((r) => r.ms), 50))} | ${pct(gen, 50).toFixed(1)} | ${Math.max(...gen).toFixed(1)} | ${pct(pro, 50).toFixed(0)} | ${ratio.join(", ")} |`);
    }
  }
  const tricks = [...new Set(sums.flatMap((s) => Object.keys(s.planByTrick)))].sort();
  lines.push("");
  lines.push(`| Plan trick | n | ${sums.map((s) => `${s.model} enum / free`).join(" | ")} |`);
  lines.push(`|---|---|${sums.map(() => "---").join("|")}|`);
  for (const t of tricks) {
    const n = sums.find((s) => s.planByTrick[t])?.planByTrick[t]?.n ?? 0;
    lines.push(`| ${t} | ${n} | ${sums.map((s) => `${s.planByTrick[t]?.enum ?? 0} / ${s.planByTrick[t]?.free ?? 0}`).join(" | ")} |`);
  }
  console.log(lines.join("\n"));
  const jsonOut = arg("json");
  if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify({ generatedAt: new Date().toISOString(), summaries: sums, models: modelRows }, null, 2)}\n`);
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "run") await run();
  else if (cmd === "speed") await speed();
  else if (cmd === "report") report();
  else {
    console.log("usage: bun run scripts/bench-models.ts run|speed|report [--models=a,b] [--out=DIR] [--cold-trials=N] [--reference] [--limit=N] [--json=FILE] [--errors]");
    process.exit(2);
  }
}
