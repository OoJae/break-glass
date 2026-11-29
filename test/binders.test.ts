/**
 * The synthetic family binders (test/fixtures/binders) and the model-bench scorer. No network.
 * Fixture checks: every gold value is really in its file, so a model that copies the text can
 * score 1.0, and the planted traps are present. Scorer checks pin how answers are matched.
 */
import { describe, expect, test } from "bun:test";
import {
  canonicalName,
  candidateSchema,
  idCandidates,
  itemMatches,
  loadBinders,
  normId,
  pct,
  prf,
  scoreMedical,
  scorePlan,
  strengthCandidates,
  strengthKeys,
  tasksFor,
  verbatim,
  type GoldPerson,
  type GoldRosterPerson,
} from "../scripts/bench-models.ts";

const binders = loadBinders();
const BANNER = "> SYNTHETIC TEST FIXTURE: fictional people, made-up numbers, not medical advice.";
const word = (text: string, w: string) =>
  new RegExp(`(^|[^a-z])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z])`).test(text.toLowerCase());

describe("fixtures", () => {
  test("20 binders, 30 medical files, all marked synthetic", () => {
    expect(binders.length).toBe(20);
    expect(binders.reduce((n, b) => n + b.gold.people.length, 0)).toBe(30);
    for (const b of binders) {
      expect(b.gold.synthetic).toBe(true);
      expect(b.plan.startsWith(BANNER)).toBe(true);
      for (const text of Object.values(b.medical)) expect(text.startsWith(BANNER)).toBe(true);
    }
  });

  test("every gold medical value appears verbatim in its file", () => {
    for (const b of binders) {
      for (const p of b.gold.people) {
        const text = b.medical[p.file]!;
        const where = `${b.gold.id}/${p.file}`;
        for (const m of p.medications) {
          expect([m.name, ...m.aliases].some((a) => word(text, a)), `${where}: ${m.name}`).toBe(true);
          expect(verbatim(m.strength, text), `${where}: ${m.name} ${m.strength}`).toBe(true);
          expect(strengthKeys(m.strength).length, `${where}: unparseable strength ${m.strength}`).toBe(1);
        }
        for (const a of p.allergies) expect(word(text, a.name), `${where}: allergy ${a.name}`).toBe(true);
        for (const id of p.insurance_member_ids) expect(text.includes(id), `${where}: ${id}`).toBe(true);
        for (const d of p.doctors) expect(word(text, d.aliases[0]!), `${where}: ${d.name}`).toBe(true);
        // The traps are planted too.
        for (const s of p.distractors.stopped_medications) expect(word(text, s.name), `${where}: stopped ${s.name}`).toBe(true);
        for (const o of p.distractors.old_strengths) expect(verbatim(o.strength, text), `${where}: old ${o.strength}`).toBe(true);
        for (const n of p.distractors.other_numbers) expect(text.includes(n), `${where}: number ${n}`).toBe(true);
      }
    }
  });

  test("call orders use roster names only, without repeats or people who must not be called", () => {
    for (const b of binders) {
      const plan = b.gold.plan;
      const names = new Set(plan.roster.map((r) => r.name));
      for (const list of [plan.weekday, plan.weekend]) {
        expect(list.length).toBeGreaterThan(1);
        expect(new Set(list).size).toBe(list.length);
        for (const n of list) expect(names.has(n), `${b.gold.id}: ${n}`).toBe(true);
        for (const n of plan.not_called) expect(list.includes(n), `${b.gold.id}: ${n} must not be called`).toBe(false);
      }
      for (const r of plan.roster) expect(r.aliases.some((a) => word(b.plan, a)), `${b.gold.id}: ${r.name} not in plan.md`).toBe(true);
    }
  });

  test("tasks: one per medical file, plus the plan with and without the roster enum", () => {
    const tasks = binders.flatMap(tasksFor);
    expect(tasks.filter((t) => t.kind === "medical").length).toBe(30);
    expect(tasks.filter((t) => t.kind === "plan-enum").length).toBe(20);
    expect(tasks.filter((t) => t.kind === "plan-free").length).toBe(20);
    const enumTask = tasks.find((t) => t.kind === "plan-enum")!;
    expect(JSON.stringify(enumTask.schema)).toContain('"enum"');
    expect(tasks.find((t) => t.kind === "plan-free")!.prompt).not.toContain("Roster:");
  });
});

describe("copy-proof candidates", () => {
  test("every gold ID and strength is among the strings code extracts from the note", () => {
    for (const b of binders) {
      for (const p of b.gold.people) {
        const text = b.medical[p.file]!;
        const ids = idCandidates(text).map(normId);
        for (const id of p.insurance_member_ids) expect(ids, `${b.gold.id}/${p.file}: ${id}`).toContain(normId(id));
        const strengths = strengthCandidates(text).flatMap(strengthKeys);
        for (const m of p.medications) expect(strengths, `${b.gold.id}/${p.file}: ${m.strength}`).toContain(strengthKeys(m.strength)[0]!);
      }
    }
  });

  test("candidates are exact substrings, and the schema offers them as enums", () => {
    const text = "Medicare # 0AB1-CD2-EF34, group 77120, call (414) 555-0130. metformin 500mg, was 1000 mg. Born 1949.";
    expect(idCandidates(text)).toEqual(["0AB1-CD2-EF34", "77120", "555-0130"]);
    expect(strengthCandidates(text)).toEqual(["500mg", "1000 mg"]);
    const schema = candidateSchema(text) as { properties: Record<string, { items: Record<string, unknown> }> };
    expect(schema.properties.insurance_member_ids!.items.enum).toEqual(["0AB1-CD2-EF34", "77120", "555-0130"]);
    const med = schema.properties.medications!.items as { properties: { strength: { enum: string[] } } };
    expect(med.properties.strength.enum).toEqual(["500mg", "1000 mg", ""]);
  });
});

describe("scorer", () => {
  test("strengths: unit-aware, whitespace-blind, never a substring match", () => {
    expect(strengthKeys("500 mg")).toEqual(["500|mg"]);
    expect(strengthKeys("500mg twice a day")).toEqual(["500|mg"]);
    expect(strengthKeys(".4 mg")).toEqual(["0.4|mg"]);
    expect(strengthKeys("25/100 mg")).toEqual(["25/100|mg"]);
    expect(strengthKeys("250/50 mcg")).toEqual(["250/50|mcg"]);
    expect(strengthKeys("0.005%")).toEqual(["0.005|%"]);
    expect(strengthKeys("18 units")).toEqual(["18|units"]);
    expect(strengthKeys("75 micrograms")).toEqual(["75|mcg"]);
    expect(strengthKeys("25 mg")).not.toContain("5|mg");
    expect(strengthKeys("500")).toEqual([]);
  });

  test("names match on whole-token runs, aliases included", () => {
    const apixaban = { name: "apixaban", aliases: ["Eliquis"] };
    expect(itemMatches("Apixaban (Eliquis)", apixaban)).toBe(true);
    expect(itemMatches("eliquis", apixaban)).toBe(true);
    expect(itemMatches("aspirin", apixaban)).toBe(false);
    expect(itemMatches("Alzheimer's", { name: "Alzheimer's disease", aliases: [] })).toBe(true);
    expect(itemMatches("carbidopa/levodopa", { name: "carbidopa-levodopa", aliases: [] })).toBe(true);
    expect(itemMatches("", apixaban)).toBe(false);
    expect(normId(" 0ab1-cd2-EF34 ")).toBe("0AB1CD2EF34");
  });

  const gold: GoldPerson = {
    file: "medical/dad.md",
    name: "Test Person",
    label: "Dad",
    medications: [
      { name: "metformin", aliases: [], strength: "500 mg" },
      { name: "apixaban", aliases: ["Eliquis"], strength: "5 mg" },
    ],
    allergies: [{ name: "penicillin", aliases: ["PCN"] }],
    conditions: [{ name: "type 2 diabetes", aliases: ["diabetes"] }],
    doctors: [{ name: "Dr. Ana Osei", aliases: ["Osei"] }],
    insurance_member_ids: ["0AB1-CD2-EF34"],
    distractors: {
      stopped_medications: [{ name: "warfarin", strength: "5 mg" }],
      old_strengths: [{ name: "metformin", strength: "1000 mg" }],
      not_allergies: ["codeine"],
      other_numbers: ["77120"],
    },
  };
  const source =
    "metformin 500 mg (was 1000 mg). Eliquis 5 mg; warfarin stopped. Allergic to penicillin. codeine: side effect. " +
    "Medicare 0AB1-CD2-EF34, group 77120. Dr. Osei. type 2 diabetes.";

  test("a perfect answer is perfect", () => {
    const s = scoreMedical(
      {
        medications: [
          { name: "Metformin", strength: "500mg" },
          { name: "Eliquis", strength: "5 mg" },
        ],
        allergies: ["Penicillin"],
        conditions: ["Diabetes"],
        doctors: ["Dr. Osei"],
        insurance_member_ids: ["0AB1CD2EF34"],
      },
      gold,
      source,
    );
    expect(s.perfect).toBe(true);
    expect(prf(s.fields.meds).f1).toBe(1);
    expect(Object.values(s.errors).every((n) => n === 0)).toBe(true);
  });

  test("traps are counted: stale medicine, old strength, not-allergy, group number, invented ID", () => {
    const s = scoreMedical(
      {
        medications: [
          { name: "metformin", strength: "1000 mg" },
          { name: "apixaban", strength: "5 mg" },
          { name: "warfarin", strength: "5 mg" },
        ],
        allergies: ["penicillin", "codeine"],
        conditions: [],
        doctors: [],
        insurance_member_ids: ["0AB1-CD2-EF34", "77120", "XYZ999"],
      },
      gold,
      source,
    );
    expect(s.perfect).toBe(false);
    expect(s.fields.meds).toEqual({ tp: 2, fp: 1, fn: 0 });
    expect(s.fields.strengths).toEqual({ tp: 1, fp: 2, fn: 1 });
    expect(s.fields.allergies).toEqual({ tp: 1, fp: 1, fn: 0 });
    expect(s.fields.ids).toEqual({ tp: 1, fp: 2, fn: 0 });
    expect(s.errors).toEqual({ staleMed: 1, oldStrength: 1, notAllergy: 1, numberAsId: 1, unsupportedId: 1, unsupportedStrength: 0 });
    // The verbatim guard drops the invented ID but cannot tell a group number from a member ID.
    expect(s.guarded.ids).toEqual({ tp: 1, fp: 1, fn: 0 });
  });

  test("plans: aliases map to roster names; order and membership must both match", () => {
    const roster: GoldRosterPerson[] = [
      { name: "Ruth", aliases: ["Ruth", "Aunt Ruthie"], relation: "sister" },
      { name: "Ben", aliases: ["Ben", "Benji"], relation: "son" },
      { name: "Mrs. Albright", aliases: ["Mrs. Albright"], relation: "neighbor" },
    ];
    expect(canonicalName("Aunt Ruthie", roster)).toBe("Ruth");
    expect(canonicalName("benji", roster)).toBe("Ben");
    expect(canonicalName("Gary", roster)).toBe("Gary");
    const plan = { file: "plan.md" as const, roster, weekday: ["Ruth", "Ben"], weekend: ["Ben", "Ruth"], not_called: ["Mrs. Albright"], tricks: [] };
    expect(scorePlan({ weekday: ["Aunt Ruthie", "Benji"], weekend: ["Ben", "Ruth"] }, plan).both).toBe(true);
    const wrong = scorePlan({ weekday: ["Ruth", "Ben", "Mrs. Albright"], weekend: ["Ruth", "Ben"] }, plan);
    expect([wrong.weekday, wrong.weekend, wrong.firstWeekday, wrong.firstWeekend]).toEqual([false, false, true, false]);
  });

  test("nearest-rank percentiles", () => {
    expect(pct([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(pct([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(Number.isNaN(pct([], 50))).toBe(true);
  });
});
