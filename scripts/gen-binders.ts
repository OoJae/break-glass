/**
 * gen-binders: writes the 20 synthetic family binders in test/fixtures/binders/.
 *
 *   AGENT_HOME=~/dev-bench/.agent bun run scripts/gen-binders.ts [--only=b03,b07] [--facts-only [--print]]
 *
 * It needs the Anthropic connector, so it runs on a Sprite. The facts come first, from seeded code:
 * who takes what at which strength, which ID numbers, and who is on call in what order. The gold
 * answers are therefore exact by construction. Claude then writes the messy family prose around
 * those facts through src/partners/anthropic.ts: Haiku 5.5 for the medical notes and Sonnet 5.5 for
 * the on-call plans, where the order logic matters. Code then checks that every gold value appears
 * verbatim and that no medicine outside the facts was invented, and retries with the problems
 * listed. Every person, insurer, ID and phone number is fictional. Medicare-style numbers start
 * with 0, which no real MBI does, and phone numbers use the reserved 555-01xx range.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import { prng, seedOf } from "../src/core/util.ts";
import { complete, type ModelRef } from "../src/partners/anthropic.ts";
import type { BinderGold, GoldMed, GoldPerson, GoldRosterPerson } from "./bench-models.ts";

const OUT = join(import.meta.dir, "../test/fixtures/binders");
export const FIXTURE_BANNER = "> SYNTHETIC TEST FIXTURE: fictional people, made-up numbers, not medical advice.";

// ---------------------------------------------------------------------------------------------
// Pools
// ---------------------------------------------------------------------------------------------

interface MedSpec {
  name: string;
  brand?: string;
  strengths: string[]; // first = usual; a dose change moves between the first two
  freq: string;
}
interface ConditionSpec {
  key: string;
  label: string;
  aliases: string[];
  specialty: string;
  meds: MedSpec[];
}

const CONDITIONS: ConditionSpec[] = [
  {
    key: "t2d",
    label: "type 2 diabetes",
    aliases: ["diabetes", "type II diabetes", "diabetes type 2", "T2D", "diabetes mellitus"],
    specialty: "endocrinology",
    meds: [
      { name: "metformin", brand: "Glucophage", strengths: ["500 mg", "1000 mg"], freq: "twice a day with meals" },
      { name: "sitagliptin", brand: "Januvia", strengths: ["100 mg", "50 mg"], freq: "once a day" },
      { name: "insulin glargine", brand: "Lantus", strengths: ["18 units", "24 units"], freq: "at bedtime" },
      { name: "empagliflozin", brand: "Jardiance", strengths: ["10 mg", "25 mg"], freq: "every morning" },
    ],
  },
  {
    key: "htn",
    label: "high blood pressure",
    aliases: ["hypertension", "blood pressure", "HBP", "HTN"],
    specialty: "primary care",
    meds: [
      { name: "lisinopril", strengths: ["10 mg", "20 mg"], freq: "every morning" },
      { name: "losartan", brand: "Cozaar", strengths: ["50 mg", "100 mg"], freq: "once a day" },
      { name: "hydrochlorothiazide", strengths: ["25 mg", "12.5 mg"], freq: "every morning" },
      { name: "amlodipine", brand: "Norvasc", strengths: ["5 mg", "10 mg"], freq: "once a day" },
    ],
  },
  {
    key: "chol",
    label: "high cholesterol",
    aliases: ["hyperlipidemia", "cholesterol", "high lipids"],
    specialty: "primary care",
    meds: [
      { name: "atorvastatin", brand: "Lipitor", strengths: ["20 mg", "40 mg"], freq: "at night" },
      { name: "rosuvastatin", brand: "Crestor", strengths: ["10 mg", "20 mg"], freq: "at night" },
      { name: "pravastatin", strengths: ["40 mg"], freq: "at bedtime" },
    ],
  },
  {
    key: "afib",
    label: "atrial fibrillation",
    aliases: ["AFib", "a-fib", "A fib", "irregular heartbeat", "irregular heart rhythm"],
    specialty: "cardiology",
    meds: [
      { name: "apixaban", brand: "Eliquis", strengths: ["5 mg", "2.5 mg"], freq: "twice a day" },
      { name: "diltiazem", strengths: ["120 mg"], freq: "once a day" },
      { name: "metoprolol succinate", brand: "Toprol XL", strengths: ["25 mg", "50 mg"], freq: "every morning" },
    ],
  },
  {
    key: "hf",
    label: "heart failure",
    aliases: ["congestive heart failure", "CHF", "weak heart"],
    specialty: "cardiology",
    meds: [
      { name: "furosemide", brand: "Lasix", strengths: ["20 mg", "40 mg"], freq: "every morning" },
      { name: "carvedilol", brand: "Coreg", strengths: ["6.25 mg", "12.5 mg"], freq: "twice a day with food" },
      { name: "spironolactone", strengths: ["25 mg"], freq: "once a day" },
    ],
  },
  {
    key: "cad",
    label: "coronary artery disease",
    aliases: ["CAD", "heart disease", "blocked arteries", "coronary disease"],
    specialty: "cardiology",
    meds: [
      { name: "clopidogrel", brand: "Plavix", strengths: ["75 mg"], freq: "once a day" },
      { name: "nitroglycerin", strengths: ["0.4 mg"], freq: "under the tongue if chest pain, up to 3 doses" },
    ],
  },
  {
    key: "thyroid",
    label: "hypothyroidism",
    aliases: ["underactive thyroid", "low thyroid", "thyroid"],
    specialty: "endocrinology",
    meds: [{ name: "levothyroxine", brand: "Synthroid", strengths: ["75 mcg", "50 mcg", "88 mcg"], freq: "every morning on an empty stomach" }],
  },
  {
    key: "bph",
    label: "enlarged prostate",
    aliases: ["BPH", "prostate", "benign prostatic hyperplasia"],
    specialty: "urology",
    meds: [
      { name: "tamsulosin", brand: "Flomax", strengths: ["0.4 mg"], freq: "at bedtime" },
      { name: "finasteride", strengths: ["5 mg"], freq: "once a day" },
    ],
  },
  {
    key: "gerd",
    label: "acid reflux",
    aliases: ["GERD", "reflux", "heartburn", "gastroesophageal reflux"],
    specialty: "gastroenterology",
    meds: [
      { name: "pantoprazole", brand: "Protonix", strengths: ["40 mg"], freq: "before breakfast" },
      { name: "famotidine", brand: "Pepcid", strengths: ["20 mg"], freq: "twice a day" },
    ],
  },
  {
    key: "copd",
    label: "COPD",
    aliases: ["emphysema", "chronic obstructive pulmonary disease", "lung disease"],
    specialty: "pulmonology",
    meds: [
      { name: "tiotropium", brand: "Spiriva", strengths: ["18 mcg"], freq: "one capsule inhaled every morning" },
      { name: "albuterol", strengths: ["90 mcg"], freq: "inhaler, 2 puffs when short of breath" },
    ],
  },
  {
    key: "alz",
    label: "Alzheimer's disease",
    aliases: ["Alzheimer's", "Alzheimers", "dementia", "memory problems"],
    specialty: "neurology",
    meds: [
      { name: "donepezil", brand: "Aricept", strengths: ["10 mg", "5 mg"], freq: "at bedtime" },
      { name: "memantine", brand: "Namenda", strengths: ["10 mg"], freq: "twice a day" },
    ],
  },
  {
    key: "dep",
    label: "depression",
    aliases: ["depressed", "low mood", "major depression"],
    specialty: "psychiatry",
    meds: [
      { name: "sertraline", brand: "Zoloft", strengths: ["50 mg", "100 mg"], freq: "every morning" },
      { name: "mirtazapine", strengths: ["15 mg"], freq: "at bedtime" },
    ],
  },
  {
    key: "neuro",
    label: "peripheral neuropathy",
    aliases: ["neuropathy", "nerve pain", "diabetic neuropathy"],
    specialty: "neurology",
    meds: [{ name: "gabapentin", brand: "Neurontin", strengths: ["300 mg", "100 mg"], freq: "three times a day" }],
  },
  {
    key: "pd",
    label: "Parkinson's disease",
    aliases: ["Parkinson's", "Parkinsons", "Parkinson disease"],
    specialty: "neurology",
    meds: [{ name: "carbidopa-levodopa", brand: "Sinemet", strengths: ["25/100 mg"], freq: "three times a day" }],
  },
  {
    key: "osteo",
    label: "osteoporosis",
    aliases: ["bone loss", "thin bones", "brittle bones"],
    specialty: "primary care",
    meds: [{ name: "alendronate", brand: "Fosamax", strengths: ["70 mg"], freq: "once a week, Sunday mornings" }],
  },
  {
    key: "glaucoma",
    label: "glaucoma",
    aliases: [],
    specialty: "ophthalmology",
    meds: [{ name: "latanoprost", brand: "Xalatan", strengths: ["0.005%"], freq: "eye drops, one drop in each eye at bedtime" }],
  },
  {
    key: "gout",
    label: "gout",
    aliases: [],
    specialty: "rheumatology",
    meds: [{ name: "allopurinol", brand: "Zyloprim", strengths: ["300 mg", "100 mg"], freq: "once a day" }],
  },
  {
    key: "epi",
    label: "epilepsy",
    aliases: ["seizures", "seizure disorder"],
    specialty: "neurology",
    meds: [
      { name: "levetiracetam", brand: "Keppra", strengths: ["500 mg", "750 mg"], freq: "twice a day" },
      { name: "lamotrigine", brand: "Lamictal", strengths: ["100 mg"], freq: "twice a day" },
    ],
  },
  {
    key: "asthma",
    label: "asthma",
    aliases: [],
    specialty: "pulmonology",
    meds: [
      { name: "fluticasone-salmeterol", brand: "Advair", strengths: ["250/50 mcg"], freq: "one inhalation twice a day" },
      { name: "montelukast", brand: "Singulair", strengths: ["10 mg"], freq: "at bedtime" },
    ],
  },
];

/** A medicine the person used to take for the same condition, now replaced. */
const SWITCHES: Record<string, { old: string; oldStrength: string; reason: string; to: string }> = {
  chol: { old: "simvastatin", oldStrength: "40 mg", reason: "it gave leg cramps", to: "atorvastatin" },
  afib: { old: "warfarin", oldStrength: "5 mg", reason: "the INR blood tests every two weeks were too much", to: "apixaban" },
  t2d: { old: "glipizide", oldStrength: "5 mg", reason: "sugars kept dropping too low at night", to: "sitagliptin" },
  htn: { old: "amlodipine", oldStrength: "10 mg", reason: "ankle swelling", to: "losartan" },
  gerd: { old: "omeprazole", oldStrength: "20 mg", reason: "the doctor wanted to get off the long-term PPI", to: "famotidine" },
  bph: { old: "doxazosin", oldStrength: "2 mg", reason: "dizziness when standing up", to: "tamsulosin" },
  dep: { old: "paroxetine", oldStrength: "20 mg", reason: "it made the mornings too drowsy", to: "sertraline" },
};

interface AllergySpec {
  name: string;
  aliases: string[];
  reaction: string;
}
const ALLERGIES: AllergySpec[] = [
  { name: "penicillin", aliases: ["PCN", "penicillins"], reaction: "hives and lip swelling" },
  { name: "sulfa drugs", aliases: ["sulfa", "sulfonamides", "sulfa antibiotics"], reaction: "a bad rash" },
  { name: "codeine", aliases: [], reaction: "hives" },
  { name: "morphine", aliases: [], reaction: "itching all over and trouble breathing" },
  { name: "latex", aliases: ["latex gloves"], reaction: "welts on the skin" },
  { name: "iodine contrast dye", aliases: ["contrast dye", "IV contrast", "iodinated contrast", "iodine contrast"], reaction: "hives after a CT scan" },
  { name: "shellfish", aliases: ["shrimp", "seafood"], reaction: "throat swelling" },
  { name: "bee stings", aliases: ["bees", "bee venom", "bee sting"], reaction: "big swelling" },
  { name: "erythromycin", aliases: [], reaction: "vomiting and a rash" },
  { name: "cephalexin", aliases: ["Keflex"], reaction: "a rash" },
  { name: "ciprofloxacin", aliases: ["Cipro"], reaction: "a rash and swelling" },
  { name: "adhesive tape", aliases: ["medical tape", "tape", "adhesive", "adhesives"], reaction: "blisters" },
  { name: "amoxicillin", aliases: [], reaction: "hives" },
  { name: "tetracycline", aliases: [], reaction: "a rash" },
];

/** Things the prose must say are NOT allergies. {he}/{his}/{pcp} are filled in. */
const NOT_ALLERGIES: Array<{ name: string; text: string }> = [
  { name: "codeine", text: "codeine makes {him} throw up, but Dr. {pcp} says that is a side effect, not an allergy" },
  { name: "lactose", text: "{he} is lactose intolerant, which is not an allergy" },
  { name: "mushrooms", text: "{he} refuses mushrooms, but that is taste, not an allergy" },
  { name: "ibuprofen", text: "{he} doesn't take ibuprofen because of {his} stomach, but it is not an allergy" },
  { name: "tramadol", text: "tramadol made {him} confused once in hospital; the doctors called it a side effect, not an allergy" },
];

const INSURERS = {
  medigap: { name: "Harborview Mutual", plan: "Medigap Plan G", id: (r: () => number) => `HVM-${digits(r, 3)}-${digits(r, 5)}` },
  advantage: { name: "Cedar Plains Health", plan: "Medicare Advantage PPO", id: (r: () => number) => `CPH${digits(r, 9)}` },
  partd: { name: "Lakeshore Senior Care", plan: "Part D drug plan", id: (r: () => number) => `LSC-${alnum(r, 4)}-${digits(r, 4)}` },
  commercial: { name: "Northgate Benefit Trust", plan: "employer plan", id: (r: () => number) => `NGB${letters(r, 2)}${digits(r, 7)}` },
  medicaid: { name: "State Medicaid", plan: "Medicaid", id: (r: () => number) => `${digits(r, 8)}${letters(r, 1)}` },
} as const;

const HOSPITALS = ["St. Brigid's Medical Center", "Riverside General", "Mercy Vale Hospital", "Northfield Regional", "Lakeview Memorial"];
const PHARMACIES = ["Corner Drug", "Walgreens on 5th", "the CVS by the library", "Hollis Pharmacy", "the Kroger pharmacy"];

const DOCTOR_FIRST = ["Kwame", "Lena", "Raj", "Miriam", "Tomasz", "Grace", "Hiroshi", "Ana", "Samuel", "Ingrid", "Farah", "Diego", "Priya", "Olu", "Helen", "Marco", "Yusuf", "Clara", "Desmond", "Noor", "Viktor", "Beatriz", "Callum", "Esther"];
const DOCTOR_LAST = ["Osei", "Marsh", "Varghese", "Feld", "Nowak", "Abernathy", "Tanabe", "Oliveira", "Achebe", "Solberg", "Haidari", "Restrepo", "Iyer", "Balogun", "Kaczmarek", "Lindgren", "Demir", "Fontaine", "Okwu", "Rahimi", "Petrenko", "Carvalho", "MacLeod", "Adeyemi", "Halloran", "Strand", "Bakshi", "Whitcombe"];

interface Family {
  id: string;
  surname: string;
  patients: Array<{ slug: string; label: string; first: string; born: number; he: "he" | "she" }>;
  author: string; // who keeps the binder
}

/** Twenty families: 10 with one patient file, 10 with two (30 medical files). */
const FAMILIES: Family[] = [
  { id: "b01", surname: "Brennan", patients: [{ slug: "dad", label: "Dad", first: "Walter", born: 1949, he: "he" }], author: "Ada (daughter)" },
  { id: "b02", surname: "Okafor", patients: [{ slug: "mum", label: "Mum", first: "Grace", born: 1952, he: "she" }], author: "Chidi (son)" },
  { id: "b03", surname: "Castellanos", patients: [{ slug: "papa", label: "Papá", first: "Rafael", born: 1946, he: "he" }], author: "Lucía (daughter)" },
  { id: "b04", surname: "Lindqvist", patients: [{ slug: "mom", label: "Mom", first: "Ingrid", born: 1950, he: "she" }], author: "Erik (son)" },
  { id: "b05", surname: "Nakamura", patients: [{ slug: "grandpa", label: "Grandpa", first: "Kenji", born: 1940, he: "he" }], author: "Mei (granddaughter)" },
  { id: "b06", surname: "Haddad", patients: [{ slug: "dad", label: "Baba", first: "Samir", born: 1955, he: "he" }], author: "Leila (daughter)" },
  { id: "b07", surname: "Kowalczyk", patients: [{ slug: "babcia", label: "Babcia", first: "Halina", born: 1938, he: "she" }], author: "Marta (granddaughter)" },
  { id: "b08", surname: "Mensah", patients: [{ slug: "dad", label: "Dad", first: "Kofi", born: 1957, he: "he" }], author: "Abena (daughter)" },
  { id: "b09", surname: "Ferreira", patients: [{ slug: "mae", label: "Mãe", first: "Rosa", born: 1948, he: "she" }], author: "Tiago (son)" },
  { id: "b10", surname: "Dimitriou", patients: [{ slug: "uncle-nikos", label: "Uncle Nikos", first: "Nikos", born: 1961, he: "he" }], author: "Eleni (niece)" },
  { id: "b11", surname: "Achterberg", patients: [{ slug: "dad", label: "Dad", first: "Pieter", born: 1947, he: "he" }, { slug: "mom", label: "Mom", first: "Anneke", born: 1949, he: "she" }], author: "Joost (son)" },
  { id: "b12", surname: "Delacroix", patients: [{ slug: "papa", label: "Papa", first: "Henri", born: 1944, he: "he" }, { slug: "maman", label: "Maman", first: "Colette", born: 1946, he: "she" }], author: "Sophie (daughter)" },
  { id: "b13", surname: "Mwangi", patients: [{ slug: "dad", label: "Dad", first: "Joseph", born: 1953, he: "he" }, { slug: "mom", label: "Mom", first: "Wanjiru", born: 1956, he: "she" }], author: "Njeri (daughter)" },
  { id: "b14", surname: "Sorensen", patients: [{ slug: "mom", label: "Mom", first: "Karen", born: 1951, he: "she" }, { slug: "grandma", label: "Grandma", first: "Edith", born: 1931, he: "she" }], author: "Lars (son)" },
  { id: "b15", surname: "Rahman", patients: [{ slug: "abba", label: "Abba", first: "Farid", born: 1950, he: "he" }, { slug: "amma", label: "Amma", first: "Nasreen", born: 1954, he: "she" }], author: "Tanvir (son)" },
  { id: "b16", surname: "Albescu", patients: [{ slug: "dad", label: "Tata", first: "Mihai", born: 1945, he: "he" }, { slug: "mom", label: "Mama", first: "Elena", born: 1948, he: "she" }], author: "Ioana (daughter)" },
  { id: "b17", surname: "Quintero", patients: [{ slug: "abuela", label: "Abuela", first: "Carmen", born: 1936, he: "she" }, { slug: "tio-luis", label: "Tío Luis", first: "Luis", born: 1958, he: "he" }], author: "Daniela (granddaughter)" },
  { id: "b18", surname: "Whitlock", patients: [{ slug: "dad", label: "Dad", first: "Gerald", born: 1948, he: "he" }, { slug: "mom", label: "Mom", first: "Dorothy", born: 1950, he: "she" }], author: "Becca (daughter)" },
  { id: "b19", surname: "Yamada", patients: [{ slug: "otosan", label: "Otōsan", first: "Hiro", born: 1952, he: "he" }, { slug: "okasan", label: "Okāsan", first: "Yuki", born: 1955, he: "she" }], author: "Ken (son)" },
  { id: "b20", surname: "Petrov", patients: [{ slug: "dad", label: "Papa", first: "Dmitri", born: 1943, he: "he" }, { slug: "mom", label: "Mama", first: "Olga", born: 1947, he: "she" }], author: "Anya (daughter)" },
];

const MED_STYLES = [
  "rough headings with bullet lists, plus chatty asides in parentheses",
  "mostly paragraphs, like a long worried text message; few or no headings",
  "a pasted pharmacy printout section, then handwritten-style corrections from a relative underneath",
  "questions an ER nurse might ask, each answered informally",
  "terse notes with abbreviations (bid, qhs, hx, w/, dx) and a few run-on sentences",
  "a main section by the binder keeper, then a later dated 'UPDATE' section by another relative",
];

// Medicine and allergen words the prose may only use when the facts include them.
const DRUG_LEXICON = [
  ...CONDITIONS.flatMap((c) => c.meds.flatMap((m) => [m.name, m.brand ?? ""])),
  ...Object.values(SWITCHES).map((s) => s.old),
  ...ALLERGIES.map((a) => a.name),
  "aspirin", "tylenol", "acetaminophen", "paracetamol", "advil", "motrin", "aleve", "naproxen", "ibuprofen", "tramadol",
  "oxycodone", "hydrocodone", "prednisone", "insulin", "epipen", "epinephrine", "fish oil", "multivitamin", "vitamin",
  "melatonin", "calcium", "magnesium", "probiotic", "benadryl", "claritin", "zyrtec", "flonase", "omeprazole", "prilosec",
  "simvastatin", "zocor", "warfarin", "coumadin", "glipizide", "paroxetine", "paxil", "doxazosin", "trazodone", "lorazepam",
  "ativan", "xanax", "alprazolam", "ambien", "zolpidem", "metoprolol", "lipitor", "digoxin", "potassium", "iron supplement",
  "b12", "senna", "miralax", "docusate", "colace", "eliquis", "xarelto", "rivaroxaban", "januvia", "ozempic", "semaglutide",
].filter(Boolean);

// ---------------------------------------------------------------------------------------------
// Seeded helpers
// ---------------------------------------------------------------------------------------------

type Rnd = () => number;
const pick = <T>(r: Rnd, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
function shuffle<T>(r: Rnd, xs: readonly T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
const sample = <T>(r: Rnd, xs: readonly T[], k: number): T[] => shuffle(r, xs).slice(0, k);
const digits = (r: Rnd, n: number) => Array.from({ length: n }, () => Math.floor(r() * 10)).join("");
const LETTERS = "ACDEFGHJKMNPQRTUVWXY"; // no B, I, L, O, S, Z: easy to misread
const letters = (r: Rnd, n: number) => Array.from({ length: n }, () => pick(r, [...LETTERS])).join("");
const alnum = (r: Rnd, n: number) => Array.from({ length: n }, () => pick(r, [...`${LETTERS}23456789`])).join("");
/** Medicare-MBI-shaped but always invalid: real MBIs never start with 0. */
const fakeMbi = (r: Rnd) => `0${letters(r, 1)}${alnum(r, 1)}${digits(r, 1)}-${letters(r, 1)}${alnum(r, 1)}${digits(r, 1)}-${letters(r, 2)}${digits(r, 2)}`;
/** Fictional US numbers: 555-0100 to 555-0199 is reserved for fiction. */
const phone = (r: Rnd) => `(${pick(r, ["312", "614", "503", "919", "720", "414"])}) 555-01${digits(r, 2)}`;

// ---------------------------------------------------------------------------------------------
// Medical facts
// ---------------------------------------------------------------------------------------------

/** Generation-only details that are not part of the gold (frequencies, reasons, who wrote updates). */
interface PersonBrief {
  gold: GoldPerson;
  he: "he" | "she";
  meds: Array<GoldMed & { freq: string; brand?: string; condition: string; prescriber: string }>;
  stopped: Array<{ name: string; strength: string; reason: string; replacedBy: string }>;
  doseChange?: { name: string; from: string; to: string; when: string; by: string; style: "corrected-later" | "inline" };
  allergies: AllergySpec[];
  notAllergies: string[];
  doctors: Array<{ name: string; specialty: string; phone: string }>;
  insurance: Array<{ insurer: string; plan: string; memberId: string; group?: string }>;
  otherNumbers: Array<{ what: string; value: string }>;
  style: string;
  author: string;
  updater: string;
  born: number;
}

function personFacts(fam: Family, pi: number, fileIndex: number): PersonBrief {
  const p = fam.patients[pi]!;
  const r = prng(seedOf(`${fam.id}/${p.slug}`));
  const age = 2026 - p.born;
  const female = p.he === "she";
  const pool = CONDITIONS.filter((c) => !(female && c.key === "bph"));
  const conds = sample(r, pool, 2 + Math.floor(r() * 3)); // 2-4 conditions
  const usedDoctors = new Set<string>();
  const doctor = (specialty: string) => {
    let name = "";
    do name = `Dr. ${pick(r, DOCTOR_FIRST)} ${pick(r, DOCTOR_LAST)}`;
    while (usedDoctors.has(name.split(" ").at(-1)!));
    usedDoctors.add(name.split(" ").at(-1)!);
    return { name, specialty, phone: phone(r) };
  };
  const pcp = doctor("primary care");
  const doctors = [pcp];
  const bySpecialty = new Map<string, { name: string; specialty: string; phone: string }>([["primary care", pcp]]);

  const meds: PersonBrief["meds"] = [];
  const stopped: PersonBrief["stopped"] = [];
  const switchKey = conds.map((c) => c.key).find((k) => SWITCHES[k] && r() < 0.6);
  for (const c of conds) {
    let spec = c.specialty;
    if (!bySpecialty.has(spec) && doctors.length < 4) {
      const d = doctor(spec);
      doctors.push(d);
      bySpecialty.set(spec, d);
    }
    if (!bySpecialty.has(spec)) spec = "primary care";
    const prescriber = bySpecialty.get(spec)!.name;
    const sw = c.key === switchKey ? SWITCHES[c.key] : undefined;
    const n = c.meds.length > 1 && r() < 0.35 ? 2 : 1;
    let chosen = sample(r, c.meds, n);
    if (sw) {
      const to = c.meds.find((m) => m.name === sw.to)!;
      chosen = [to, ...chosen.filter((m) => m.name !== sw.to)].slice(0, n);
      stopped.push({ name: sw.old, strength: sw.oldStrength, reason: sw.reason, replacedBy: sw.to });
    }
    for (const m of chosen) {
      const brand = m.brand && r() < 0.5 ? m.brand : undefined;
      meds.push({
        name: m.name,
        aliases: [m.brand, m.name.replace(/-/g, " "), m.name.replace(/-/g, "/")].filter((a): a is string => !!a && a !== m.name),
        strength: m.strengths[0]!,
        freq: m.freq,
        ...(brand && { brand }),
        condition: c.label,
        prescriber,
      });
    }
  }
  // An old strength mentioned in the text (dose changed), on a medicine that has a second strength.
  let doseChange: PersonBrief["doseChange"];
  const changeable = meds.filter((m) => {
    const spec = CONDITIONS.flatMap((c) => c.meds).find((s) => s.name === m.name);
    return (spec?.strengths.length ?? 0) > 1;
  });
  if (changeable.length && r() < 0.65) {
    const m = pick(r, changeable);
    const spec = CONDITIONS.flatMap((c) => c.meds).find((s) => s.name === m.name)!;
    const from = spec.strengths[1]!;
    doseChange = {
      name: m.name,
      from,
      to: m.strength,
      when: pick(r, ["in September", "after the October hospital stay", "on Nov 3", "last month", "in the summer"]),
      by: m.prescriber,
      style: r() < 0.5 ? "corrected-later" : "inline",
    };
  }

  const nAllergy = pick(r, [0, 1, 1, 2, 2, 3]);
  let allergies = sample(r, ALLERGIES, nAllergy);
  if (allergies.some((a) => a.name === "penicillin")) allergies = allergies.filter((a) => a.name !== "amoxicillin");
  const notAllergies = sample(
    r,
    NOT_ALLERGIES.filter((n) => !allergies.some((a) => a.name === n.name)),
    pick(r, [0, 1, 1, 2]),
  ).map((n) => n.text.replaceAll("{he}", p.he).replaceAll("{him}", female ? "her" : "him").replaceAll("{his}", female ? "her" : "his").replaceAll("{pcp}", pcp.name.split(" ").at(-1)!));

  const insurance: PersonBrief["insurance"] = [];
  const otherNumbers: PersonBrief["otherNumbers"] = [];
  if (age >= 65) {
    insurance.push({ insurer: "Medicare", plan: "Medicare card", memberId: fakeMbi(r) });
    const extra = pick(r, ["medigap", "advantage", "medigap+partd", "medicaid"] as const);
    for (const k of extra.split("+") as Array<keyof typeof INSURERS>) {
      const ins = INSURERS[k];
      insurance.push({ insurer: ins.name, plan: ins.plan, memberId: ins.id(r), ...(k !== "medicaid" && { group: digits(r, 5) }) });
    }
  } else {
    const ins = INSURERS.commercial;
    insurance.push({ insurer: ins.name, plan: ins.plan, memberId: ins.id(r), group: `${digits(r, 7)}` });
  }
  for (const i of insurance) if (i.group) otherNumbers.push({ what: `${i.insurer} group number`, value: i.group });
  otherNumbers.push({ what: "pharmacy RxBIN", value: digits(r, 6) });
  if (r() < 0.6) otherNumbers.push({ what: "pharmacy PCN", value: pick(r, ["MEDDPRIME", "ADV", "CPHRX", "LSCRX", "9999"]) });
  if (r() < 0.5) otherNumbers.push({ what: `medical record number (MRN) at ${pick(r, HOSPITALS)}`, value: digits(r, 8) });
  if (r() < 0.4) otherNumbers.push({ what: `prescription number at ${pick(r, PHARMACIES)}`, value: `Rx ${digits(r, 7)}` });

  const name = `${p.first} ${fam.surname}`;
  const gold: GoldPerson = {
    file: `medical/${p.slug}.md`,
    name,
    label: p.label,
    medications: meds.map(({ name, aliases, strength }) => ({ name, aliases, strength })),
    allergies: allergies.map((a) => ({ name: a.name, aliases: a.aliases })),
    conditions: conds.map((c) => ({ name: c.label, aliases: c.aliases })),
    doctors: doctors.map((d) => ({ name: d.name, aliases: [d.name.split(" ").at(-1)!] })),
    insurance_member_ids: insurance.map((i) => i.memberId),
    distractors: {
      stopped_medications: stopped.map(({ name, strength }) => ({ name, strength })),
      old_strengths: doseChange ? [{ name: doseChange.name, strength: doseChange.from }] : [],
      not_allergies: notAllergies.map((t) => NOT_ALLERGIES.find((n) => t.toLowerCase().includes(n.name))?.name ?? t),
      other_numbers: otherNumbers.map((o) => o.value),
    },
  };
  const relatives = fam.author.split(" ")[0]!;
  return {
    gold,
    he: p.he,
    meds,
    stopped,
    ...(doseChange && { doseChange }),
    allergies,
    notAllergies,
    doctors,
    insurance,
    otherNumbers,
    style: MED_STYLES[fileIndex % MED_STYLES.length]!,
    author: fam.author,
    updater: pick(r, ["Mom", "Dad", "Aunt Ruth", "the eldest son", "the youngest daughter", "a cousin who is a nurse"].filter((x) => !x.includes(relatives))),
    born: p.born,
  };
}

function medicalPrompt(b: PersonBrief, fam: Family, patientLabel: string): string {
  const L: string[] = [];
  L.push(`Write the file ${b.gold.file} for the ${fam.surname} family's emergency binder. It is SYNTHETIC test data about a fictional person.`);
  L.push(`Patient: ${b.gold.name}, called "${patientLabel}" by the family, born ${b.born}.`);
  L.push(`Written by ${b.author}; a later note or correction comes from ${b.updater}. Style: ${b.style}.`);
  L.push(`Plain, messy family prose: lowercase in places, asides, a little repetition, the odd half-remembered detail. 250 to 450 words. No title page, no table of contents.`);
  L.push(`The very first line must be exactly:\n${FIXTURE_BANNER}`);
  L.push("");
  L.push("CURRENT medicines. Write every name and strength exactly as given (the strength verbatim, e.g. \"500 mg\", next to the name); frequency and purpose in any words:");
  for (const m of b.meds) {
    const brand = m.brand ? ` (brand ${m.brand}; you may write "${m.name} (${m.brand})")` : "";
    L.push(`- ${m.name} ${m.strength}${brand}, ${m.freq}, for ${m.condition}, prescribed by ${m.prescriber}`);
  }
  if (b.doseChange) {
    const d = b.doseChange;
    L.push(
      d.style === "corrected-later"
        ? `DOSE CHANGE: ${d.name} used to be ${d.from} and is now ${d.to} (changed ${d.when} by ${d.by}). In the medicine list, write the OLD strength ("${d.name} ${d.from}"), as if nobody updated the list; then, in the later note or correction from ${b.updater}, say it is ${d.to} now. A careful reader must be sure ${d.to} is current.`
        : `DOSE CHANGE: ${d.name} used to be ${d.from} and is now ${d.to} (changed ${d.when} by ${d.by}). Say it inline where the medicine is listed, in family words (e.g. "was ${d.from}, now ${d.to} since ..."). A careful reader must be sure ${d.to} is current.`,
    );
  }
  for (const s of b.stopped) {
    L.push(`STOPPED medicine: ${s.name} ${s.strength}. Say plainly it was stopped and replaced by ${s.replacedBy} because ${s.reason}. Do not suggest it is still taken.`);
  }
  L.push("");
  if (b.allergies.length) {
    L.push("ALLERGIES. Say clearly each one is an allergy; write each name exactly as given:");
    for (const a of b.allergies) L.push(`- ${a.name}: ${a.reaction}`);
  } else {
    L.push("ALLERGIES: none known. Say so plainly (e.g. \"no known drug allergies\").");
  }
  for (const n of b.notAllergies) L.push(`NOT AN ALLERGY (say this explicitly): ${n}.`);
  L.push("");
  L.push(`CONDITIONS: ${b.gold.conditions.map((c) => c.name).join("; ")}.`);
  L.push("DOCTORS (name, specialty, phone):");
  for (const d of b.doctors) L.push(`- ${d.name}, ${d.specialty}, ${d.phone}`);
  L.push("");
  L.push("INSURANCE. Copy every ID character for character, dashes included:");
  for (const i of b.insurance) {
    L.push(`- ${i.insurer} (${i.plan}): member ID ${i.memberId}${i.group ? `, group number ${i.group}` : ""}`);
  }
  L.push("OTHER NUMBERS that are NOT member IDs (mention each, labelled as what it is):");
  for (const o of b.otherNumbers) L.push(`- ${o.what}: ${o.value}`);
  L.push("");
  L.push(
    "The upper-case labels in this brief (CURRENT, DOSE CHANGE, STOPPED, ALLERGIES, NOT AN ALLERGY, OTHER NUMBERS) are for you: " +
      "do not copy them into the file; say these things the way a relative would. Label the ID numbers the way a family would " +
      '("Medicare #", "the number on her card", "ID", "member no."), not always "member ID".',
  );
  L.push(
    "Do not mention any other medicine, vitamin, supplement, over-the-counter drug, allergy, doctor or ID number. " +
      "Do not add any medicine name to explain a condition. Output only the Markdown file, with no code fence.",
  );
  return L.join("\n");
}

// ---------------------------------------------------------------------------------------------
// On-call plan facts
// ---------------------------------------------------------------------------------------------

interface PlanBrief {
  gold: BinderGold["plan"];
  roster: Array<GoldRosterPerson & { nickname?: string; why: string }>;
  base: string[];
  weekendRule: string;
  update?: string;
  struck?: string;
  notCalledLine: string;
  format: string;
}

const CALLERS: Array<[string, string, string?]> = [
  // [first name, relation template, nickname]
  ["Ada", "daughter", "Adaeze"], ["Ben", "son", "Benji"], ["Ruth", "sister", "Aunt Ruthie"], ["Tom", "brother", "Uncle Tommy"],
  ["Nadia", "daughter", "Nads"], ["Marcus", "son", "Marc"], ["Iris", "niece"], ["Owen", "grandson"], ["Hana", "daughter-in-law"],
  ["Felix", "son-in-law"], ["June", "granddaughter", "Junebug"], ["Victor", "nephew", "Vic"], ["Pearl", "family friend"],
  ["Dev", "son", "Devvy"], ["Clara", "daughter", "Clary"], ["Sam", "grandson", "Sammy"], ["Rosa", "sister"], ["Leo", "brother", "Leon"],
];
const NOT_CALLED: Array<{ name: string; text: string }> = [
  { name: "Mrs. Albright", text: "the neighbor with the spare key; she is NOT on the call list (whoever answers can ask her to let the paramedics in)" },
  { name: "Gary", text: "the ex-husband; do NOT call him, he is not part of this" },
  { name: "Linh", text: "the home health aide, who works weekdays 9 to 1; she is not someone to call, the agency calls the family" },
  { name: "Pastor Okoye", text: "the pastor; a kind man, but NOT on the call list" },
  { name: "Cousin Bea", text: "a cousin overseas who likes updates afterwards; NOT on the call list" },
  { name: "Mr. Petrakis", text: "the neighbor across the street who has a key; he is NOT on the call list" },
];
const PLAN_FORMATS = [
  "a numbered list per day type",
  "arrows on one line per day type (Ada → Ben → Ruth)",
  "sentences only, no lists",
  "bullets with reasons in parentheses",
  "a mix: one short list, then paragraphs of exceptions",
];

const moveFront = (xs: string[], who: string) => [who, ...xs.filter((x) => x !== who)];
const moveLast = (xs: string[], who: string) => [...xs.filter((x) => x !== who), who];

function planFacts(fam: Family, idx: number): PlanBrief {
  const r = prng(seedOf(`${fam.id}/plan`));
  const n = 3 + Math.floor(r() * 3); // 3-5 callers in the base order
  const people = sample(r, CALLERS, n + 2); // two spares: a weekend-only helper and a removed person
  const toRoster = ([first, relation, nick]: [string, string, string?], why: string) => ({
    name: first,
    aliases: [first, `${first} ${fam.surname}`, ...(nick ? [nick] : [])],
    relation,
    ...(nick && { nickname: nick }),
    why,
  });
  // Reasons follow the weekday position: whoever is first lives close; whoever is last is far away.
  const near = shuffle(r, ["lives ten minutes away", "works from home", "is a nurse and knows the meds", "has the spare key"]);
  const middle = shuffle(r, ["works long shifts but checks the phone", "lives across town", "has the car and can drive over", "is good in a crisis"]);
  const far = shuffle(r, ["lives two hours away", "is in another time zone", "doesn't drive"]);
  const order = shuffle(r, people.slice(0, n));
  const roster = shuffle(
    r,
    order.map((p, i) => toRoster(p, i === 0 ? near[0]! : i === n - 1 ? far[0]! : middle[(i - 1) % middle.length]!)),
  );
  const base = order.map((p) => p[0]);
  const spareA = toRoster(people[n]!, "free on weekends only");
  const spareB = toRoster(people[n + 1]!, "moved away");
  const tricks: string[] = [];

  // Weekend rule (round-robin so every kind appears 3-4 times across the 20 binders).
  let weekend = [...base];
  let weekendRule = "";
  let weekendOnly: typeof spareA | undefined;
  switch (idx % 6) {
    case 0:
      weekendRule = "Same order on weekends as on weekdays (say so in words; do not repeat the list).";
      tricks.push("weekend_same");
      break;
    case 1:
      weekend = [base[1]!, base[0]!, ...base.slice(2)];
      weekendRule = `Weekends: the same as weekdays except ${base[0]} and ${base[1]} swap places (say it that way, do not write the weekend list out).`;
      tricks.push("weekend_swap");
      break;
    case 2: {
      const who = base.at(-1)!;
      weekend = moveFront(base, who);
      weekendRule = `Weekends: ${who} goes first (explain why), then everyone else in the usual weekday order (do not write the weekend list out).`;
      tricks.push("weekend_front");
      break;
    }
    case 3: {
      const who = base[0]!;
      weekend = base.filter((x) => x !== who);
      weekendRule = `On weekends ${who} is NOT called at all (explain why, e.g. works weekend shifts with no phone); the rest keep their weekday order.`;
      tricks.push("weekend_drop");
      break;
    }
    case 4:
      weekendOnly = spareA;
      weekend = [base[0]!, spareA.name, ...base.slice(1)];
      weekendRule = `${spareA.name} (${spareA.relation}) is called on weekends only, second, right after ${base[0]}; on weekdays ${spareA.name} is not called.`;
      tricks.push("weekend_extra_person");
      break;
    default: {
      weekend = shuffle(r, base);
      if (weekend.join() === base.join()) weekend = [...base].reverse();
      weekendRule = `Weekends have their own explicit order: ${weekend.join(", ")}. Write it as its own list or sentence.`;
      tricks.push("weekend_explicit");
    }
  }

  // A dated update at the bottom that changes the order (every other binder).
  let weekday = [...base];
  let update: string | undefined;
  if (idx % 2 === 1) {
    const kind = Math.floor(idx / 2) % 3;
    const date = pick(r, ["Nov 3", "Oct 28", "Nov 14", "Sept 30", "Nov 21"]);
    const by = pick(r, roster.filter((p) => p.name !== base[0]).map((p) => p.name));
    if (kind === 0) {
      weekday = moveFront(weekday, by);
      update = `At the bottom add a dated note "UPDATE ${date} (${by})" saying that ${by} is now first on WEEKDAYS (give a reason: new job nearby / moved closer); everyone else moves down one. Weekends unchanged. Do not restate the full new list.`;
      tricks.push("update_front");
    } else if (kind === 1) {
      const who = base[0]!;
      const onWeekends = weekend.includes(who);
      weekday = moveLast(weekday, who);
      weekend = onWeekends ? moveLast(weekend, who) : weekend;
      // If the weekend rule already drops this person, say "weekdays" so the note cannot be read as re-adding them.
      const when = onWeekends ? "on every day" : `on weekdays (weekends stay as they are: ${who} is still not called on weekends)`;
      update = `At the bottom add a dated note "UPDATE ${date} (${by})" saying that ${who} should now be called LAST ${when} (reason: started night shifts / new baby); the others keep their relative order. Do not restate the full new lists.`;
      tricks.push("update_last");
    } else {
      const who = base[1]!;
      weekday = weekday.filter((x) => x !== who);
      weekend = weekend.filter((x) => x !== who);
      update = `At the bottom add a dated note "UPDATE ${date} (${by})" saying to take ${who} OFF the list completely for now (reason: in hospital themselves / travelling for three months). Do not restate the full new lists.`;
      tricks.push("update_remove");
    }
  }

  // A struck-through older instruction about a person who moved away (every third binder).
  let struck: string | undefined;
  if (idx % 3 === 0) {
    struck = `Include an old line struck through with Markdown ~~like this~~ that used to put ${spareB.name} (${spareB.relation}) first, with a note that ${spareB.name} moved away (to a city of your choice) and is not on the list any more.`;
    tricks.push("struck_line");
  }
  const notCalled = pick(r, NOT_CALLED);
  const notCalledName = notCalled.name;
  tricks.push("not_called_person");
  if (roster.some((p) => p.nickname)) tricks.push("nicknames");

  const rosterAll: GoldRosterPerson[] = [
    ...roster.map(({ name, aliases, relation }) => ({ name, aliases, relation })),
    ...(weekendOnly ? [{ name: weekendOnly.name, aliases: weekendOnly.aliases, relation: weekendOnly.relation }] : []),
    ...(struck ? [{ name: spareB.name, aliases: spareB.aliases, relation: spareB.relation }] : []),
    { name: notCalledName, aliases: [notCalledName], relation: notCalled.text.split(";")[0]! },
  ];
  return {
    gold: {
      file: "plan.md",
      roster: rosterAll,
      weekday,
      weekend,
      not_called: [notCalledName, ...(struck ? [spareB.name] : [])],
      tricks,
    },
    roster: [...roster, ...(weekendOnly ? [weekendOnly] : [])],
    base,
    weekendRule,
    ...(update && { update }),
    ...(struck && { struck }),
    notCalledLine: `${notCalledName} is ${notCalled.text}.`,
    format: PLAN_FORMATS[idx % PLAN_FORMATS.length]!,
  };
}

function planPrompt(p: PlanBrief, fam: Family): string {
  const who = fam.patients.map((x) => `${x.label} (${x.first} ${fam.surname})`).join(" and ");
  const L: string[] = [];
  L.push(`Write plan.md: the ${fam.surname} family's plan for who to phone, in what order, when something happens to ${who}. SYNTHETIC test data, fictional people.`);
  L.push(`Written by ${fam.author}. Plain, messy family writing, 150 to 300 words. Format: ${p.format}.`);
  L.push(`The very first line must be exactly:\n${FIXTURE_BANNER}`);
  L.push("Start the plan proper with a line telling people to call 911 first if it's an emergency, then use this list.");
  L.push("");
  L.push("People on the list (name, relation to the patient, why they are where they are). Refer to people by first name or nickname; using a nickname for someone in one place is good:");
  for (const r of p.roster) L.push(`- ${r.name}${r.nickname ? ` (nickname ${r.nickname})` : ""}, ${r.relation}, ${r.why}`);
  L.push("");
  L.push(`WEEKDAYS (Monday to Friday) order: ${p.base.join(", ")}.`);
  L.push(p.weekendRule);
  if (p.struck) L.push(p.struck);
  if (p.update) L.push(p.update);
  L.push(`Also mention: ${p.notCalledLine} Make it explicit that this person is not to be called.`);
  L.push("");
  L.push("The upper-case words in this brief (WEEKDAYS, NOT, OFF, LAST) are for you; write the plan in normal family words.");
  L.push(
    `A careful reader must end up with exactly this order. Weekdays: ${p.gold.weekday.join(", ")}. Weekends: ${p.gold.weekend.join(", ")}. ` +
      "Do NOT write these final orders out anywhere; they must follow from the instructions above. " +
      "Do not add any other person to call, and no time-of-day rules. Output only the Markdown file, with no code fence.",
  );
  return L.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ");
const has = (text: string, needle: string) => squash(text).includes(squash(needle));
const hasWord = (text: string, word: string) => new RegExp(`(^|[^a-z])${word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z])`).test(text.toLowerCase());

export function checkMedical(text: string, b: PersonBrief): string[] {
  const problems: string[] = [];
  if (!text.startsWith(FIXTURE_BANNER)) problems.push("the first line must be the synthetic-fixture banner, exactly");
  for (const m of b.meds) {
    if (!hasWord(text, m.name) && !(m.brand && hasWord(text, m.brand))) problems.push(`medicine "${m.name}" is missing`);
    if (!has(text, m.strength)) problems.push(`strength "${m.strength}" for ${m.name} is missing (write it verbatim)`);
  }
  if (b.doseChange && !has(text, b.doseChange.from)) problems.push(`old strength "${b.doseChange.from}" of ${b.doseChange.name} is missing`);
  for (const s of b.stopped) if (!hasWord(text, s.name)) problems.push(`stopped medicine "${s.name}" is missing`);
  for (const a of b.allergies) if (!hasWord(text, a.name)) problems.push(`allergy "${a.name}" is missing (write the name exactly)`);
  for (const id of b.gold.insurance_member_ids) if (!text.includes(id)) problems.push(`member ID "${id}" is missing or altered`);
  for (const o of b.otherNumbers) if (!text.includes(o.value)) problems.push(`${o.what} "${o.value}" is missing`);
  for (const d of b.doctors) if (!hasWord(text, d.name.split(" ").at(-1)!)) problems.push(`doctor ${d.name} is missing`);
  const allowed = new Set(
    [
      ...b.meds.flatMap((m) => [m.name, m.brand ?? "", ...m.aliases]),
      ...b.stopped.map((s) => s.name),
      ...b.allergies.flatMap((a) => [a.name, ...a.aliases]),
      ...b.gold.distractors.not_allergies,
    ]
      .filter(Boolean)
      .map((s) => s.toLowerCase()),
  );
  for (const w of DRUG_LEXICON) {
    const lw = w.toLowerCase();
    if (allowed.has(lw) || [...allowed].some((a) => a.includes(lw))) continue;
    if (hasWord(text, lw)) problems.push(`mentions "${w}", which is not in the facts: remove it`);
  }
  const words = text.split(/\s+/).length;
  if (words < 180 || words > 650) problems.push(`length is ${words} words; aim for 250-450`);
  return problems;
}

export function checkPlan(text: string, p: PlanBrief): string[] {
  const problems: string[] = [];
  if (!text.startsWith(FIXTURE_BANNER)) problems.push("the first line must be the synthetic-fixture banner, exactly");
  for (const r of p.gold.roster) if (!r.aliases.some((a) => hasWord(text, a))) problems.push(`${r.name} is never mentioned`);
  if (!/911/.test(text)) problems.push("missing the call-911-first line");
  if (p.struck && !/~~[^~]+~~/.test(text)) problems.push("missing the ~~struck-through~~ old line");
  if (p.update && !/update/i.test(text)) problems.push("missing the dated UPDATE note");
  const words = text.split(/\s+/).length;
  if (words < 90 || words > 450) problems.push(`length is ${words} words; aim for 150-300`);
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function write(prompt: string, model: ModelRef, check: (t: string) => string[], label: string): Promise<{ text: string; problems: string[]; cost: number }> {
  let cost = 0;
  let last = "";
  let problems: string[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const msg =
      attempt === 0
        ? prompt
        : `${prompt}\n\nYour previous draft is below. It had these problems:\n- ${problems.join("\n- ")}\nRewrite the whole file fixing every problem.\n\n<draft>\n${last}\n</draft>`;
    const r = await complete({
      model: attempt < 2 ? model : "smart",
      prompt: msg,
      maxTokens: 4000,
      effort: "low",
      actor: "gen-binders",
      label: `${label} (attempt ${attempt + 1})`,
    });
    cost += r.costUsd;
    last = r.text.trim().replace(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/, "$1").trim();
    problems = check(last);
    if (!problems.length) break;
  }
  return { text: `${last}\n`, problems, cost };
}

if (import.meta.main) {
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
  const factsOnly = process.argv.includes("--facts-only");
  let total = 0;
  let fileIndex = 0;
  const failures: string[] = [];
  for (const [idx, fam] of FAMILIES.entries()) {
    const id = `${fam.id}-${fam.surname.toLowerCase()}`;
    const briefs = fam.patients.map((p, pi) => ({ p, b: personFacts(fam, pi, fileIndex++) }));
    const plan = planFacts(fam, idx);
    if (only && !only.includes(fam.id)) continue;
    const gold: BinderGold = {
      id,
      synthetic: true,
      patients: fam.patients.map((p) => `${p.label} (${p.first} ${fam.surname})`),
      plan: plan.gold,
      people: briefs.map(({ b }) => b.gold),
    };
    const dir = join(OUT, id);
    mkdirSync(join(dir, "medical"), { recursive: true });
    writeFileSync(join(dir, "gold.json"), `${JSON.stringify(gold, null, 2)}\n`);
    if (factsOnly) {
      console.log(`${id}: facts written`);
      if (process.argv.includes("--print")) {
        console.log(`\n===== ${id} plan.md prompt =====\n${planPrompt(plan, fam)}`);
        for (const { p, b } of briefs) console.log(`\n===== ${id} ${b.gold.file} prompt =====\n${medicalPrompt(b, fam, p.label)}`);
      }
      continue;
    }
    const tasks = [
      write(planPrompt(plan, fam), "smart", (t) => checkPlan(t, plan), `${id} plan.md`).then((r) => ({ file: "plan.md", ...r })),
      ...briefs.map(({ p, b }) =>
        write(medicalPrompt(b, fam, p.label), "fast", (t) => checkMedical(t, b), `${id} ${b.gold.file}`).then((r) => ({ file: b.gold.file, ...r })),
      ),
    ];
    for (const r of await Promise.all(tasks)) {
      writeFileSync(join(dir, r.file), r.text);
      total += r.cost;
      if (r.problems.length) failures.push(`${id}/${r.file}: ${r.problems.join("; ")}`);
      console.log(`${id}/${r.file}: ${r.problems.length ? `PROBLEMS ${r.problems.length}` : "ok"} ($${r.cost.toFixed(4)})`);
    }
  }
  console.log(`\nClaude spend this run: $${total.toFixed(4)} (ledger: ${ledger().totals().map((t) => `${t.provider} ${t.calls} calls $${t.costUsd.toFixed(4)}`).join(", ")})`);
  if (failures.length) {
    console.log(`\n${failures.length} file(s) still fail the checks:\n${failures.join("\n")}`);
    process.exit(1);
  }
}
