/**
 * Contracts: validators accept good examples and reject bad ones, nothing free-text crosses the airlock,
 * templates and timeline lines render deterministically, the fleet guard protects hg-dev, and the
 * trust boundaries hold statically (import rules over src/door, src/glass, src/desk).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { validate as coreValidate, validator, type JsonSchema } from "../src/core/schema.ts";
import { validate as anthropicValidate } from "../src/partners/anthropic.ts";
import {
  AGENT_PATH_KINDS,
  AIRLOCK_KINDS,
  API_ROUTES,
  API_SCHEMAS,
  BG_LEDGER_KINDS,
  BODY_SCHEMAS,
  DECISION_SCHEMA,
  DERIVED_PLACEHOLDERS,
  DEV_PRESET,
  DIAL,
  DIRECTIONS,
  DRILL_PREFIX,
  EVENT_REQUIRED,
  EVENT_TEXT,
  EVENT_TYPES,
  GLASS_EGRESS,
  GLASS_TO_DESK,
  LEDGER_PUBLIC_SCHEMAS,
  NON_AIRLOCK_GRADE,
  PAGE_CONTEXT_KEYS,
  PAGE_MAX_CHARS,
  PAGE_SLOTS_SCHEMA,
  PAGE_TEMPLATES,
  PROD_PRESET,
  RAW_SLOT_PLACEHOLDERS,
  SERVICE_LOG_WINDOW,
  STEPS,
  STEP_IDS,
  TEMPLATE_IDS,
  UI_EVENT_TYPES,
  V,
  adminCallAllowed,
  agentMayWrite,
  backendsFromEnv,
  chunkCount,
  chunkName,
  classifyBinderPath,
  decisionIssues,
  domainIssues,
  envelopeFileName,
  envelopeSchema,
  fieldPaths,
  fillPlaceholders,
  fleetOpAllowed,
  freeTextViolations,
  glassName,
  hardenedService,
  isHardened,
  localTime,
  localWeekday,
  maxAgeS,
  networkPolicyMatches,
  parseEnvelope,
  parseEnvelopeFileName,
  parseGlassName,
  parsePlanMd,
  parseRecordMd,
  placeholdersOf,
  renderEventText,
  renderPage,
  timelineEventIssues,
  timelineFileName,
  validateApi,
  validateEnvelope,
  validateLedgerData,
  validatePageSlots,
  validateUiEvent,
  wilsonLowerBound,
  type BodiesByDirection,
  type DecisionRecord,
  type Direction,
  type EventType,
  type FamilyConfig,
  type IncidentFile,
  type KindOf,
  type RenderContext,
  type RoleId,
  type TemplateId,
  type TimelineEvent,
  type UiEvent,
} from "../src/shared/contracts.ts";

const AT = "2026-11-29T08:07:16Z"; // 02:07:16 on Sunday in America/Chicago
const SHA = (c: string) => c.repeat(64);
const MEDICAL = "Dad takes warfarin 5 mg";

// --------------------------------------------------------------------------------------------
// Good examples: one per (direction, kind)
// --------------------------------------------------------------------------------------------

const needs: BodiesByDirection["glass_out"]["needs"] = {
  playbook_hint: "er_visit",
  local_time: "02:07",
  weekday: "Sun",
  on_call: ["child_a", "child_b", "sibling_a"],
  notify: ["aunt"],
  place: "hosp_02",
  needs: { pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: null },
  allow_auto: ["notify_relative", "pharmacy_lookup"],
  plan_version: 6,
};
const roster: BodiesByDirection["glass_out"]["roster"] = { on_call: ["child_a", "child_b", "sibling_a"], plan_version: 6, changed_by: "human", source: "plan_edit" };

const autoDecision: DecisionRecord = {
  decision_id: "d-1207-001",
  step: "notify_relative",
  tier: "T1",
  p: 0.93,
  decision: "auto",
  reason: "graduated",
  template_id: "notify_relative",
  slots: { place: "hosp_02", with_role: "child_a" },
  to: ["aunt"],
  on_yes: null,
  stats: { n: 36, k: 36, lb95: 0.9036, tau: DIAL.tau },
  judgment: { state_hash: SHA("b"), spec_hash: SHA("c"), model: "jev-1.14.0" },
};
const askDecision: DecisionRecord = {
  decision_id: "d-1207-002",
  step: "pet_care",
  tier: "T2",
  p: 0.55,
  decision: "ask",
  reason: "unsure_band",
  template_id: "ask_yes_no",
  slots: { step: "pet_care" },
  to: ["child_a"],
  on_yes: { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_b"] },
  stats: null,
  judgment: { state_hash: SHA("b"), spec_hash: SHA("d"), model: "fixtures" },
};
const t3Decision: DecisionRecord = {
  decision_id: "d-1207-003",
  step: "tell_employer",
  tier: "T3",
  p: null,
  decision: "ask",
  reason: "always_ask",
  template_id: "ask_yes_no",
  slots: { step: "tell_employer" },
  to: ["child_a"],
  on_yes: { template_id: "reminder", slots: { step: "tell_employer" }, to: ["child_a"] },
  stats: null,
  judgment: null,
};
const skipDecision: DecisionRecord = {
  decision_id: "d-1207-004",
  step: "school_pickup",
  tier: "T2",
  p: 0.12,
  decision: "skip",
  reason: "below_threshold",
  template_id: null,
  slots: {},
  to: [],
  on_yes: null,
  stats: null,
  judgment: { state_hash: SHA("b"), spec_hash: SHA("e"), model: "jev-1.14.0" },
};
const moneyDecision: DecisionRecord = {
  decision_id: "d-1207-005",
  step: "hotel_for_relative",
  tier: "TM",
  p: 0.81,
  decision: "ask",
  reason: "money",
  template_id: "link_request",
  slots: { role: "aunt", amount_usd: 180 },
  to: ["self"],
  on_yes: null,
  stats: null,
  judgment: { state_hash: SHA("b"), spec_hash: SHA("f"), model: "jev-1.14.0" },
};

const GOOD: { [D in Direction]: { [K in KindOf<D>]: BodiesByDirection[D][K] } } = {
  glass_out: {
    status: {
      phase: "er_sheet",
      egress_ok: true,
      binder: { files: 9, bytes: 18_234, skipped: 1 },
      box: { reads: 12, writes: 3, bytes_out: 4096 },
      provider_bytes_out: 0,
      model: "receiving",
      model_id: "qwen3:4b-instruct",
      timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
      error: null,
    },
    needs,
    roster,
    answer_ready: { q_id: "q01", ok: true, ms: 5400, model_id: "qwen3:4b-instruct", cited_files: 1, version: 1, error: null },
    postmortem_ready: { ok: true, files: ["postmortem", "review"], box_writes_total: 37, error: null },
  },
  glass_in: {
    event: { n: 7, type: "page_acked", at: "2026-11-29T08:07:41Z", role: "child_b", latency_s: 34 },
    question: { q_id: "q01", text: "Who's his cardiologist?", asked_by: "child_a" },
    resolve: { by: "child_a", reason: "resolved" },
    shelf_ready: {
      backend: "push",
      model_id: "qwen3:4b-instruct",
      embed_model: "nomic-embed-text",
      files: [{ path: "runtime/bin/ollama", sha256: SHA("a"), bytes: 44_999_728, chunks: 3, mode: "0755" }],
    },
    fake_edit: { edit_id: "ada_weekdays_first" },
  },
  desk_in: {
    session: { mode: "drill", situation: "er_visit", opened_at: AT, namespace: "demo", on_call: ["child_a", "child_b"] },
    needs,
    roster,
    verdict: { decision_id: "d-1207-002", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 41 },
    ops_lessons: { lessons: [{ step: "notify_relative", role: "aunt", issue: "slow_ack", fix: "page_earlier", ack_s: 190, escalations: 1, strength: 0.6 }] },
    logistics_query: { query_id: "l-1207-001", need: "parking", place: "hosp_02", live_ok: false },
    labels: { deck_id: "deck-01", by: "child_a", labels: [{ item_id: "i-01-001", label: "yes" }] },
    dial_state: { steps: [{ step: "notify_relative", n: 36, k: 36, drill_n: 2, drill_k: 2, graduated_at: AT }] },
  },
  desk_out: {
    decisions: { decisions: [autoDecision, askDecision, t3Decision, skipDecision, moneyDecision] },
    logistics_answer: {
      query_id: "l-1207-001",
      need: "pharmacy_24h",
      place: "hosp_02",
      source: "memory",
      latency_ms: 360,
      cost_usd: 0,
      answer: {
        name: "CVS #4521",
        address: "1200 Demo Ave",
        open_now: true,
        hours_today: "Open 24 hours",
        distance_km: 0.8,
        source_url: "https://www.example.com/cvs-4521",
        run_id: "7xQabc123DEF",
        dataset_id: "dsAbc12345",
        fetched_at: AT,
        valid_to: "2026-12-29T08:07:16Z",
      },
      actor: "compass/crawler-google-places",
      recipe: { successes: 4, tries: 5, usd_per_answer: 0.03 },
    },
    lessons_stored: { kept: 4, superseded: 1, rejected: 0, namespace: "demo", audit: { canaries: 30, max_similarity: 0.21, exact_hits: 0 } },
    desk_status: {
      jev: { backend: "fixtures", calls: 3, input_tokens: 5120, cost_usd: 0.000215, p50_ms: 900, p95_ms: 1400 },
      pinecone: { searches: 4, upserts: 1, rerank_units: 1 },
      apify: { runs: 0, cost_usd: 0 },
      anthropic: { calls: 0, cost_usd: 0 },
    },
    deck: {
      deck_id: "deck-01",
      purpose: "graduation",
      items: [
        {
          item_id: "i-01-001",
          step: "notify_relative",
          p: 0.93,
          source: "tabletop",
          state: { situation: "er_visit", local_time: "02:07", weekday: "Sun", on_call: ["child_a"], place: "hosp_02" },
        },
      ],
    },
  },
};

const FROM = { glass_out: "glass", glass_in: "door", desk_in: "door", desk_out: "desk" } as const;
function env(direction: Direction, kind: string, body: unknown, seq = 1, incident: string | null = "1207") {
  return { v: 1, seq, kind, incident_id: incident, from: FROM[direction], at: AT, body };
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const kindsOf = (d: Direction) => AIRLOCK_KINDS[d] as readonly string[];
const goodBody = (d: Direction, k: string) => (GOOD[d] as Record<string, unknown>)[k];

const CTX: RenderContext = {
  mode: "drill",
  tz: "America/Chicago",
  subject_label: "Dad",
  incident_id: "1207",
  roles: new Map<RoleId, string>([
    ["child_a", "Ada"],
    ["child_b", "Ben"],
    ["sibling_a", "Mom"],
    ["aunt", "Aunt Rosa"],
    ["self", "Jae"],
  ]),
  places: new Map([
    ["hosp_02", "St. Mary's ER"],
    ["home", "Home"],
  ]),
  urls: { ack_url: "https://bg-door.example/a/x", yes_url: "https://bg-door.example/q/y", no_url: "https://bg-door.example/q/n", info_url: "https://bg-door.example/drill" },
};

// --------------------------------------------------------------------------------------------
// The validator moved to src/core/schema.ts
// --------------------------------------------------------------------------------------------

describe("core schema validator", () => {
  test("anthropic.ts re-exports the same validate()", () => {
    expect(anthropicValidate).toBe(coreValidate);
  });

  test("string, number, array and object keywords", () => {
    const s: JsonSchema = {
      type: "object",
      additionalProperties: false,
      required: ["t", "n", "xs"],
      properties: {
        t: { type: "string", pattern: "^[a-z]{2,4}$", maxLength: 4 },
        n: { type: "integer", minimum: 1, maximum: 9 },
        xs: { type: "array", items: { type: "string", enum: ["a", "b"] }, maxItems: 2, uniqueItems: true },
        c: { type: "string", const: "x" },
      },
    };
    expect(coreValidate(s, { t: "ab", n: 3, xs: ["a", "b"], c: "x" })).toEqual([]);
    expect(coreValidate(s, { t: "ABCDE", n: 0, xs: ["a", "a", "b"], c: "y" })).toEqual([
      "$.t: longer than 4 characters",
      "$.t: does not match ^[a-z]{2,4}$",
      "$.n: below minimum 1",
      "$.xs: more than 2 items",
      "$.xs[1]: duplicate item",
      '$.c: expected "x"',
    ]);
  });

  test("additionalProperties as a schema, propertyNames, anyOf, oneOf", () => {
    const map: JsonSchema = { type: "object", propertyNames: { pattern: "^[a-z]+$" }, additionalProperties: { type: "integer" } };
    expect(coreValidate(map, { a: 1, b: 2 })).toEqual([]);
    expect(coreValidate(map, { A: 1, b: "x" })).toEqual(["$.b: expected integer, got string", "$.A: property name not allowed"]);
    expect(coreValidate({ anyOf: [{ type: "string" }, { type: "null" }] }, 3)).toEqual(["$: matched none of 2 alternatives"]);
    expect(coreValidate({ oneOf: [{ type: "number" }, { type: "integer" }] }, 3)).toEqual(["$: matched 2 of 2 alternatives (exactly 1 required)"]);
  });

  test("inherited Object.prototype names cannot slip past additionalProperties: false or satisfy required", () => {
    const closed: JsonSchema = { type: "object", additionalProperties: false, properties: { a: { type: "integer" } } };
    for (const key of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const value = JSON.parse(`{"a":1,"${key}":"${MEDICAL}"}`);
      expect(coreValidate(closed, value)).toEqual([`$.${key}: not allowed`]);
    }
    expect(coreValidate({ type: "object", required: ["constructor"] }, {})).toEqual(["$.constructor: required"]);
  });

  test("validator() wraps check/parse/is", () => {
    const v = validator<{ a: number }>("thing", { type: "object", required: ["a"], properties: { a: { type: "number" } } });
    expect(v.is({ a: 1 })).toBe(true);
    expect(v.check({}).ok).toBe(false);
    expect(() => v.parse({})).toThrow("thing failed its schema: $.a: required");
  });
});

// --------------------------------------------------------------------------------------------
// The airlock
// --------------------------------------------------------------------------------------------

describe("airlock envelopes", () => {
  test("every kind has a good example that validates", () => {
    for (const d of DIRECTIONS) {
      expect(Object.keys(GOOD[d]).sort()).toEqual([...kindsOf(d)].sort());
      for (const k of kindsOf(d)) {
        const r = validateEnvelope(d, env(d, k, goodBody(d, k)));
        expect({ d, k, issues: r.issues }).toEqual({ d, k, issues: [] });
      }
    }
  });

  test("airlock-grade kinds have no free-text strings, unbounded numbers, open objects or unbounded arrays", () => {
    for (const d of DIRECTIONS) {
      for (const k of kindsOf(d)) {
        const v = freeTextViolations(envelopeSchema(d, k)!);
        if ((NON_AIRLOCK_GRADE[d] as readonly string[]).includes(k)) expect(v.length).toBeGreaterThan(0);
        else expect({ d, k, v }).toEqual({ d, k, v: [] });
      }
    }
  });

  test("everything that leaves the glass and everything the desk receives is airlock grade", () => {
    expect(NON_AIRLOCK_GRADE.glass_out).toEqual([]);
    expect(NON_AIRLOCK_GRADE.desk_in).toEqual([]);
    expect([...GLASS_TO_DESK].every((k) => kindsOf("glass_out").includes(k) && kindsOf("desk_in").includes(k))).toBe(true);
    for (const k of GLASS_TO_DESK) expect(BODY_SCHEMAS.glass_out[k]).toBe(BODY_SCHEMAS.desk_in[k]);
  });

  test("mutation: free text in any string leaf, an extra key on any object, or a free-text array item is rejected", () => {
    let mutations = 0;
    for (const d of DIRECTIONS) {
      for (const k of kindsOf(d)) {
        if ((NON_AIRLOCK_GRADE[d] as readonly string[]).includes(k)) continue;
        for (const mutated of mutate(goodBody(d, k))) {
          mutations++;
          const r = validateEnvelope(d, env(d, k, mutated.body));
          expect({ d, k, at: mutated.at, ok: r.ok }).toEqual({ d, k, at: mutated.at, ok: false });
        }
      }
    }
    expect(mutations).toBeGreaterThan(150);
  });

  test("named leaks are rejected with readable issues", () => {
    const leak = { ...clone(needs), note: MEDICAL };
    expect(validateEnvelope("glass_out", env("glass_out", "needs", leak)).issues).toEqual(["$.body.note: not allowed"]);
    const roleLeak = clone(needs) as unknown as { on_call: string[] };
    roleLeak.on_call = ["child_a", "dad_on_warfarin"];
    expect(validateEnvelope("glass_out", env("glass_out", "needs", roleLeak)).ok).toBe(false);
    const placeLeak = { ...clone(needs), place: "St. Mary's cardiology" };
    const placeIssues = validateEnvelope("glass_out", env("glass_out", "needs", placeLeak)).issues;
    expect(placeIssues.length).toBeGreaterThan(0);
    expect(placeIssues.every((i) => i.startsWith("$.body.place: "))).toBe(true);
    const timeLeak = { ...clone(needs), local_time: "2:07 am" };
    expect(validateEnvelope("desk_in", env("desk_in", "needs", timeLeak)).ok).toBe(false);
    const dup = { ...clone(roster), on_call: ["child_a", "child_a"] };
    expect(validateEnvelope("glass_out", env("glass_out", "roster", dup)).issues).toEqual(["$.body.on_call[1]: duplicate item"]);
  });

  test("a kind is accepted only in its own direction", () => {
    expect(validateEnvelope("glass_out", env("glass_out", "question", goodBody("glass_in", "question"))).issues[0]).toContain('"question" is not allowed in glass_out');
    expect(validateEnvelope("desk_in", env("desk_in", "question", goodBody("glass_in", "question"))).ok).toBe(false);
    expect(validateEnvelope("desk_in", env("desk_in", "status", goodBody("glass_out", "status"))).ok).toBe(false);
    expect(validateEnvelope("glass_out", env("glass_out", "decisions", goodBody("desk_out", "decisions"))).ok).toBe(false);
    expect(validateEnvelope("desk_out", { kind: 3 }).issues).toEqual(["$.kind: required"]);
  });

  test("envelope fields: from must match the direction; glass traffic needs an incident", () => {
    const wrongFrom = { ...env("glass_out", "status", goodBody("glass_out", "status")), from: "door" };
    expect(validateEnvelope("glass_out", wrongFrom).issues).toEqual(['$.from: expected "glass"']);
    expect(validateEnvelope("glass_out", env("glass_out", "status", goodBody("glass_out", "status"), 1, null)).issues).toEqual([
      "$.incident_id: required for this kind",
    ]);
    expect(validateEnvelope("desk_in", env("desk_in", "logistics_query", goodBody("desk_in", "logistics_query"), 1, null)).ok).toBe(true);
    expect(validateEnvelope("glass_out", { ...env("glass_out", "status", goodBody("glass_out", "status")), seq: 0 }).ok).toBe(false);
  });

  test("parseEnvelope: file names, size limit, JSON, name/content agreement", () => {
    const e = env("glass_out", "needs", needs, 12);
    const text = JSON.stringify(e);
    expect(parseEnvelope("glass_out", text, envelopeFileName(12, "needs")).ok).toBe(true);
    expect(parseEnvelope("glass_out", new TextEncoder().encode(text)).ok).toBe(true);
    expect(parseEnvelope("glass_out", text, "000012-needs.json.tmp").issues[0]).toContain("does not match");
    expect(parseEnvelope("glass_out", text, "000013-needs.json").issues[0]).toContain("disagrees");
    expect(parseEnvelope("glass_out", "{not json", "000001-needs.json").issues[0]).toContain("not UTF-8 JSON");
    expect(parseEnvelope("glass_out", new Uint8Array([0xff, 0xfe, 0x7b]), "000001-needs.json").ok).toBe(false);
    expect(parseEnvelope("glass_out", "x".repeat(17_000), "000001-needs.json").issues[0]).toContain("limit is 16384");
    expect(envelopeFileName(12, "needs")).toBe("000012-needs.json");
    expect(parseEnvelopeFileName("000012-needs.json")).toEqual({ seq: 12, kind: "needs" });
    expect(parseEnvelopeFileName("12-needs.json")).toBeNull();
    expect(() => envelopeFileName(0, "needs")).toThrow();
  });

  test("timeline events need the fields of their type", () => {
    const ev = { n: 7, type: "page_acked", at: AT, role: "child_b" } as TimelineEvent;
    expect(timelineEventIssues(ev)).toEqual(["$.latency_s: required for page_acked"]);
    expect(validateEnvelope("glass_in", env("glass_in", "event", ev)).issues).toEqual(["$.body.latency_s: required for page_acked"]);
    expect(timelineEventIssues({ ...ev, latency_s: 34 })).toEqual([]);
  });

  test("roles and places must be the family's (domainIssues)", () => {
    const domains = { role: new Set(["child_a", "child_b", "sibling_a", "aunt"]), place: new Set(["hosp_02"]) };
    expect(domainIssues(BODY_SCHEMAS.glass_out.needs, needs, domains)).toEqual([]);
    const other = { ...clone(needs), on_call: ["child_a", "uncle"], place: "hosp_07" };
    expect(domainIssues(BODY_SCHEMAS.glass_out.needs, other, domains)).toEqual(['$.on_call[1]: "uncle" is not a known role', '$.place: "hosp_07" is not a known place']);
  });

  test("fieldPaths lists the field names of a crossing", () => {
    expect(fieldPaths(roster)).toEqual(["changed_by", "on_call[]", "plan_version", "source"]);
    expect(fieldPaths(needs)).toContain("needs.pet_care_by");
  });
});

// --------------------------------------------------------------------------------------------
// Decisions and pages
// --------------------------------------------------------------------------------------------

describe("decision records", () => {
  test("good decisions have no issues", () => {
    for (const d of [autoDecision, askDecision, t3Decision, skipDecision, moneyDecision]) expect({ id: d.decision_id, i: decisionIssues(d) }).toEqual({ id: d.decision_id, i: [] });
  });

  test("the dial's safety rules are enforced", () => {
    const unsureAuto = { ...autoDecision, p: 0.55 };
    expect(decisionIssues(unsureAuto)).toContain("p in [0.3, 0.7] always means ASK");
    expect(decisionIssues({ ...t3Decision, decision: "auto", reason: "graduated", template_id: "reminder", on_yes: null })).toContain("T3 never runs AUTO");
    expect(decisionIssues({ ...moneyDecision, decision: "auto" })).toContain("TM never runs AUTO");
    expect(decisionIssues({ ...autoDecision, stats: { n: 34, k: 34, lb95: 0.8985, tau: 0.85 } })).toContain("AUTO needs n ≥ 30 and lb95 ≥ 0.9");
    expect(decisionIssues({ ...askDecision, on_yes: null })).toContain("an ASK needs on_yes");
    expect(decisionIssues({ ...skipDecision, to: ["child_a"] })).toContain("a skip sends nothing (template_id null, to [], on_yes null)");
    expect(decisionIssues({ ...skipDecision, p: 0.5 })).toContain("p in [0.3, 0.7] is ASK unless reason not_needed");
    expect(decisionIssues({ ...skipDecision, p: 0.5, reason: "not_needed" })).toEqual([]);
    expect(decisionIssues({ ...autoDecision, tier: "T2" })).toContain("tier T2 does not match notify_relative (T1)");
    expect(decisionIssues({ ...autoDecision, step: "page_on_call", tier: "T0", template_id: "incident_open", slots: { rank: 1, place: "hosp_02", local_time: "02:07" } })).toContain(
      "page_on_call is the door's T0 step; the desk never emits it",
    );
    expect(decisionIssues({ ...askDecision, slots: { step: "pet_care", time: "07:00" } })[0]).toContain("ask_yes_no slots: $.time: not allowed");
  });

  test("a bad decision fails the whole decisions envelope", () => {
    const body = { decisions: [autoDecision, { ...askDecision, on_yes: null }] };
    const r = validateEnvelope("desk_out", env("desk_out", "decisions", body));
    expect(r.issues).toEqual(["$.body.decisions[1]: an ASK needs on_yes"]);
  });

  test("Wilson lower bound: 35/35 graduates at 0.90, 34/34 does not", () => {
    expect(wilsonLowerBound(35, 35)).toBeGreaterThanOrEqual(DIAL.target);
    expect(wilsonLowerBound(34, 34)).toBeLessThan(DIAL.target);
    expect(wilsonLowerBound(36, 36)).toBeCloseTo(0.9036, 3);
    expect(wilsonLowerBound(0, 10)).toBeCloseTo(0, 9);
    expect(wilsonLowerBound(0, 0)).toBe(0);
    expect(() => wilsonLowerBound(5, 4)).toThrow();
  });
});

describe("page templates", () => {
  test("every placeholder is a context key or comes from one of the template's slots, and every slot is used", () => {
    for (const id of TEMPLATE_IDS) {
      const def = PAGE_TEMPLATES[id];
      const ph = placeholdersOf(def.text);
      for (const p of ph) {
        const ok =
          (PAGE_CONTEXT_KEYS as readonly string[]).includes(p) ||
          (Object.hasOwn(DERIVED_PLACEHOLDERS, p) && def.slots.includes(DERIVED_PLACEHOLDERS[p]!)) ||
          ((RAW_SLOT_PLACEHOLDERS as readonly string[]).includes(p) && (def.slots as readonly string[]).includes(p));
        expect({ id, p, ok }).toEqual({ id, p, ok: true });
      }
      for (const s of def.slots) {
        const used = ph.includes(s) || Object.entries(DERIVED_PLACEHOLDERS).some(([name, slot]) => slot === s && ph.includes(name));
        expect({ id, s, used }).toEqual({ id, s, used: true });
      }
      if (def.ack) expect(ph).toContain("ack_url");
    }
  });

  test("every page slot and every decision field is airlock grade", () => {
    expect(freeTextViolations(PAGE_SLOTS_SCHEMA)).toEqual([]);
    expect(freeTextViolations(DECISION_SCHEMA)).toEqual([]);
  });

  test("steps point at real templates and their labels use only {subject}", () => {
    for (const s of STEP_IDS) {
      expect(TEMPLATE_IDS).toContain(STEPS[s].action_template);
      for (const p of placeholdersOf(STEPS[s].label)) expect(p).toBe("subject");
    }
  });

  test("worst-case renders fit Pushover's 1024 characters and carry the DRILL prefix in drills", () => {
    const long: RenderContext = {
      ...CTX,
      subject_label: "D".repeat(24),
      roles: new Map([...CTX.roles].map(([k]) => [k, "N".repeat(40)] as [RoleId, string])),
      places: new Map([["hosp_02", "P".repeat(80)]]),
      urls: { ack_url: `https://x.example/${"u".repeat(280)}`, yes_url: `https://x.example/${"y".repeat(280)}`, no_url: `https://x.example/${"n".repeat(280)}`, info_url: "https://x.example/i" },
    };
    for (const id of TEMPLATE_IDS) {
      const text = renderPage(id, sampleSlots(id), long);
      expect(text.length).toBeLessThanOrEqual(PAGE_MAX_CHARS);
      expect(text).not.toMatch(/\{[a-z_]+\}/);
    }
    expect(renderPage("incident_open", { rank: 1, place: "hosp_02", local_time: "02:07" }, CTX)).toBe(
      `${DRILL_PREFIX}Dad → St. Mary's ER. You're #1 on call (02:07). Ack: https://bg-door.example/a/x`,
    );
    expect(renderPage("ask_yes_no", { step: "tell_employer" }, { ...CTX, mode: "real" })).toBe(
      "May I remind you to tell Dad's employer? Yes: https://bg-door.example/q/y · No: https://bg-door.example/q/n",
    );
  });

  test("bad slots, unknown roles and missing placeholders throw instead of sending", () => {
    expect(validatePageSlots("pet_care", { time: "7am" })[0]).toContain("pet_care slots: $.time");
    expect(validatePageSlots("pet_care", { time: "07:00", note: MEDICAL })).toEqual(["pet_care slots: $.note: not allowed"]);
    expect(() => renderPage("escalation", { role: "uncle", minutes: 1 }, CTX)).toThrow('unknown role "uncle"');
    expect(() => renderPage("overnight_bag", { place: "hosp_09" }, CTX)).toThrow('unknown place "hosp_09"');
    expect(() => fillPlaceholders("Hi {name}", {})).toThrow("no value for placeholder {name}");
  });
});

function sampleSlots(id: TemplateId): Record<string, unknown> {
  const v: Record<string, unknown> = { rank: 9, place: "hosp_02", local_time: "23:59", role: "child_b", with_role: "child_a", minutes: 1440, step: "tell_employer", time: "07:00", need: "interpreter_service", amount_usd: 500 };
  return Object.fromEntries(PAGE_TEMPLATES[id].slots.map((s) => [s, v[s]]));
}

// --------------------------------------------------------------------------------------------
// Timeline files and the binder layout
// --------------------------------------------------------------------------------------------

describe("timeline", () => {
  test("file names round-trip through classifyBinderPath for every event type", () => {
    expect(timelineFileName(7, "page_acked")).toBe("007-page-acked.md");
    for (const t of EVENT_TYPES) {
      const info = classifyBinderPath(`Incidents/1207/${timelineFileName(12, t)}`);
      expect(info).toEqual({ kind: "event", owner: "agent", incident_id: "1207", n: 12, event_type: t });
    }
    expect(() => timelineFileName(0, "page_sent")).toThrow();
  });

  test("every event type renders one line with no leftover placeholders", () => {
    const sample: Record<string, unknown> = { role: "child_b", step: "pet_care", need: "parking", place: "hosp_02", latency_s: 34, verdict: "yes", count: 4 };
    for (const t of EVENT_TYPES) {
      const ev = { n: 1, type: t, at: AT, ...Object.fromEntries(EVENT_REQUIRED[t].map((f) => [f, sample[f]])) } as TimelineEvent;
      expect(timelineEventIssues(ev)).toEqual([]);
      const line = renderEventText(ev, CTX);
      expect(line.startsWith("02:07:16 · ")).toBe(true);
      expect(line).not.toMatch(/\{[a-z_]+\}/);
    }
    expect(renderEventText({ n: 7, type: "page_acked", at: "2026-11-29T08:07:41Z", role: "child_b", latency_s: 34 }, CTX)).toBe("02:07:41 · Ben acknowledged after 34 s.");
    for (const t of EVENT_TYPES) for (const p of placeholdersOf(EVENT_TEXT[t as EventType])) expect(["time", "mode_label", "role_name", "step_label", "need_label", "place_name", "latency_s", "verdict", "count"]).toContain(p);
  });

  test("local time and weekday come from the family's time zone", () => {
    expect(localTime(AT, "America/Chicago")).toBe("02:07");
    expect(localTime(AT, "America/Chicago", true)).toBe("02:07:16");
    expect(localWeekday(AT, "America/Chicago")).toBe("Sun");
    expect(localTime(AT, "UTC")).toBe("08:07");
  });
});

describe("binder layout", () => {
  test("classification and ownership", () => {
    expect(classifyBinderPath("plan.md")).toEqual({ kind: "plan", owner: "human" });
    expect(classifyBinderPath("README.md")).toEqual({ kind: "readme", owner: "human" });
    expect(classifyBinderPath("medical/dad.md")).toEqual({ kind: "medical", owner: "human", person: "dad" });
    expect(classifyBinderPath("records/dad.record.md")).toEqual({ kind: "record", owner: "agent", person: "dad" });
    expect(classifyBinderPath("records/sources/dad.source.md")).toEqual({ kind: "record_source", owner: "agent", person: "dad" });
    expect(classifyBinderPath("Proposals/P-0004-dad.md")).toEqual({ kind: "proposal", owner: "agent", proposal: "P-0004", person: "dad" });
    expect(classifyBinderPath("Incidents/1207/er-sheet.md")).toEqual({ kind: "er_sheet", owner: "agent", incident_id: "1207" });
    expect(classifyBinderPath("Incidents/1207/answers/q01.md")).toEqual({ kind: "answer", owner: "agent", incident_id: "1207", q_id: "q01" });
    expect(classifyBinderPath("Incidents/1207/postmortem.md")).toEqual({ kind: "postmortem", owner: "agent", incident_id: "1207" });
    expect(classifyBinderPath("Drills/1207/review.md")).toEqual({ kind: "review", owner: "agent", incident_id: "1207" });
    expect(AGENT_PATH_KINDS).not.toContain("plan");
  });

  test("the agent may never write human files, look-alikes, or traversal paths", () => {
    for (const p of ["plan.md", "medical/dad.md", "README.md", "insurance-card.jpg", "Incidents/1207/../plan.md", "Incidents/1207/000-page-sent.md", "Incidents/1207/007-page-hacked.md", "records/Dad.record.md", "Incidents/12/er-sheet.md"]) {
      expect({ p, w: agentMayWrite(p) }).toEqual({ p, w: false });
    }
    for (const p of ["Incidents/1207/er-sheet.md", "Incidents/1207/007-page-acked.md", "records/dad.record.md", "Drills/1207/review.md"]) expect(agentMayWrite(p)).toBe(true);
  });
});

const RECORD = `---
record: v1
person: dad
display_name: Robert Demo
verified_by: Ben
verified_at: 2026-11-28
source_sha1: ${"a".repeat(40)}
source_version: 6
proposal: P-0004
---
# Robert Demo: verified record

## Allergies
- penicillin | reaction: hives | severity: moderate

## Medications
- apixaban | dose: 5 mg | schedule: twice daily | for: atrial fibrillation | flag: anticoagulant
- metoprolol | dose: 25 mg | schedule: twice daily

## Directives
- code_status | value: full code

## Notes
- Hearing aid in the left ear. Ask before | touching it.
`;

describe("record files", () => {
  test("a good record parses into sections and entries", () => {
    const { record, issues } = parseRecordMd(RECORD);
    expect(issues).toEqual([]);
    expect(record!.meta).toEqual({
      record: "v1",
      person: "dad",
      display_name: "Robert Demo",
      verified_by: "Ben",
      verified_at: "2026-11-28",
      source_sha1: "a".repeat(40),
      source_version: 6,
      proposal: "P-0004",
    });
    expect(record!.title).toBe("Robert Demo: verified record");
    expect(record!.sections.Medications!.map((e) => e.head)).toEqual(["apixaban", "metoprolol"]);
    expect(record!.sections.Medications![0]!.fields).toEqual({ dose: "5 mg", schedule: "twice daily", for: "atrial fibrillation", flag: "anticoagulant" });
    expect(record!.sections.Notes![0]!.head).toBe("Hearing aid in the left ear. Ask before | touching it.");
    expect(record!.sections.Allergies![0]!.line).toBe(14);
  });

  test("tolerates a BOM and CRLF from a phone edit", () => {
    expect(parseRecordMd(`﻿${RECORD.replaceAll("\n", "\r\n")}`).issues).toEqual([]);
  });

  test("rejects unknown sections and keys, bad enums, bad dates, duplicates and stray text", () => {
    const bad = RECORD.replace("## Directives", "## Secrets")
      .replace("severity: moderate", "severity: awful")
      .replace("verified_at: 2026-11-28", "verified_at: 2026-02-30")
      .replace("- metoprolol | dose: 25 mg", "- metoprolol | color: blue")
      .replace("# Robert Demo: verified record", "# Robert Demo: verified record\nloose text");
    const { record, issues } = parseRecordMd(`${bad}\n## Allergies\n- latex\n`);
    expect(record).toBeNull();
    expect(issues).toEqual([
      'front matter: verified_at "2026-02-30" is not YYYY-MM-DD',
      "line 12: text outside a section",
      'line 15: severity "awful" is not one of mild, moderate, severe, anaphylaxis',
      'line 19: key "color" is not allowed in Medications',
      'line 21: unknown section "Secrets" (allowed: Identifiers, Allergies, Medications, Conditions, Devices, Directives, Care team, Insurance, Emergency contacts, Notes)',
      "line 22: text outside a section",
      'line 27: duplicate section "Allergies"',
    ]);
    expect(parseRecordMd("# no front matter").issues).toEqual(["line 1: front matter must start with ---"]);
    expect(parseRecordMd("---\nrecord: v2\nperson: Dad\n---\n").issues).toEqual([
      "front matter: display_name is required",
      "front matter: verified_by is required",
      "front matter: verified_at is required",
      'front matter: record must be v1, got "v2"',
      'front matter: person "Dad" is not a slug',
    ]);
  });
});

const PLAN = `# Our plan for Dad

Plain words anywhere. Ada is usually closest.

## On call
1. Ada — child_a
2. Ben (child_b)
3. Mom - sibling_a

## Places
- er: hosp_02

## Needs
- pet_care_by: 07:00
- school_pickup_by: none
- overnight_bag: yes
- pharmacy_tonight: no

## Notify
- aunt

## Agent may do alone
- notify_relative
- pharmacy_lookup

## Notes
Biscuit the dog is friendly.
`;

describe("plan.md", () => {
  test("the structured sections parse deterministically", () => {
    const p = parsePlanMd(PLAN);
    expect(p.issues).toEqual([]);
    expect(p.on_call).toEqual([
      { rank: 1, display_name: "Ada", role: "child_a" },
      { rank: 2, display_name: "Ben", role: "child_b" },
      { rank: 3, display_name: "Mom", role: "sibling_a" },
    ]);
    expect(p.places).toEqual({ er: "hosp_02" });
    expect(p.needs).toEqual({ pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: false, parking: false, hotel_for: null });
    expect(p.notify).toEqual(["aunt"]);
    expect(p.allow_auto).toEqual(["notify_relative", "pharmacy_lookup"]);
  });

  test("an edited order is re-ranked; bad entries become issues, never fields", () => {
    const edited = PLAN.replace("1. Ada — child_a\n2. Ben (child_b)", "1. Ben (child_b)\n2. Ada — child_a\n4. Dad's cardiologist — doctor");
    const p = parsePlanMd(edited.replace("- pet_care_by: 07:00", "- pet_care_by: 7am").replace("- aunt", "- Aunt Rosa"));
    expect(p.on_call.map((o) => o.role)).toEqual(["child_b", "child_a", "sibling_a"]);
    expect(p.issues).toEqual(['line 8: unknown role "doctor"', "line 15: pet_care_by must be HH:MM or none", 'line 21: unknown role "Aunt Rosa"']);
  });
});

// --------------------------------------------------------------------------------------------
// incident.json, config, UI, ledger
// --------------------------------------------------------------------------------------------

const INCIDENT: IncidentFile = {
  v: 1,
  incident_id: "1207",
  mode: "drill",
  sprite: glassName("drill", "1207"),
  opened_at: AT,
  tz: "America/Chicago",
  situation: "er_visit",
  box: { backend: "fake", root: "Demo Family" },
  subject: { person: "dad", label: "Dad" },
  roster: [
    { role: "child_a", display_name: "Ada", rank: 1 },
    { role: "child_b", display_name: "Ben", rank: 2 },
  ],
  places: [{ id: "hosp_02", kind: "hosp", name: "St. Mary's ER" }],
  shelf: { backend: "off", model_id: "qwen3:4b-instruct", embed_model: "nomic-embed-text" },
  limits: { max_age_s: 600, poll_ms: 5000, shm_budget_bytes: 32 * 1024 * 1024 },
  fake_edits: ["ada_weekdays_first"],
  bundle_sha256: SHA("9"),
};

describe("incident.json and config files", () => {
  test("a good incident file validates; a dev-host name or an extra field does not", () => {
    expect(V.incident.check(INCIDENT).issues).toEqual([]);
    expect(V.incident.check({ ...INCIDENT, sprite: "hg-dev" }).ok).toBe(false);
    expect(V.incident.check({ ...INCIDENT, notes: MEDICAL }).issues).toEqual(["$.notes: not allowed"]);
    expect(V.incident.check({ ...INCIDENT, roster: [] }).issues).toEqual(["$.roster: fewer than 1 items"]);
  });

  test("family.json", () => {
    const family: FamilyConfig = {
      v: 1,
      family_id: "demo",
      label: "Demo Family",
      tz: "America/Chicago",
      subject: { person: "dad", label: "Dad" },
      box_root: "Demo Family",
      roster: [{ role: "child_a", display_name: "Ada", rank: 1, pushover_user: null, can: ["pets"] }],
      places: [{ id: "hosp_02", kind: "hosp", name: "St. Mary's ER", lat: 30.27, lon: -97.74 }],
      allow_auto: ["notify_relative"],
      auth: { pin_hash: "$argon2id$v=19$m=65536,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo", capability_sha256: SHA("1"), demo_pin: "4242" },
    };
    expect(V.family.check(family).issues).toEqual([]);
    expect(V.family.check({ ...family, auth: { ...family.auth, pin_hash: "4242" } }).ok).toBe(false);
  });
});

describe("door ↔ UI", () => {
  test("every API route names a schema that exists", () => {
    for (const r of API_ROUTES) {
      if (r.req) expect(Object.hasOwn(API_SCHEMAS, r.req)).toBe(true);
      if (!["html", "sse", "json"].includes(r.res)) expect(Object.hasOwn(API_SCHEMAS, r.res)).toBe(true);
    }
  });

  test("request bodies", () => {
    expect(validateApi("ScanRequest", { cap: "A".repeat(22), pin: "4242", situation: "er_visit" })).toEqual([]);
    expect(validateApi("ScanRequest", { cap: "short", pin: "42" }).length).toBe(2);
    expect(validateApi("AskRequest", { token: `${"a".repeat(20)}.${"b".repeat(43)}`, question: "Who's his cardiologist?" })).toEqual([]);
    expect(validateApi("LogisticsRequest", { token: null, need: "parking", place: "hosp_02", live: false })).toEqual([]);
    expect(validateApi("LogisticsRequest", { token: null, need: "parking near St. Mary's", place: "hosp_02", live: false }).length).toBe(1);
  });

  test("every UI event type validates and unknown types are rejected", () => {
    const summary = { incident_id: "1207", mode: "drill", situation: "er_visit", state: "live", opened_at: AT, resolved_at: null, glass: "bgx-glass-d-1207", t_er_sheet_ms: 6400 };
    const row = { name: "bgx-glass-d-1207", role: "glass", host: "sprite", state: "ready", incident_id: "1207", born_at: AT, gone_at: null, lived_s: 41, can_read: "Demo Family", egress: "gateway_only", cost_usd: 0.0004 };
    const page = { page_id: "p-1207-001", incident_id: "1207", role: "child_a", template_id: "incident_open", text: "DRILL · Dad → St. Mary's ER.", backend: "webphones", priority: 0, drill: true, sent_at: AT, acked_at: null, escalated: false };
    const crossing = { at: AT, incident_id: "1207", from: "glass", to: "desk", kind: "needs", seq: 1, bytes: 412, fields: fieldPaths(needs), sha256: SHA("7"), verdict: "pass", issues: [] };
    const proof = { incident_id: "1207", check: "dns_example", ok: true, observed: "status: REFUSED", rc: 2, ms: 900, transcript: ";; ->>HEADER<<- opcode: QUERY, status: REFUSED", at: AT };
    const bill = { since: AT, providers: [{ provider: "pinecone", calls: 4, cost_usd: 0, bytes_out: 2048 }], sprites: { source: "estimate", compute_usd: 0.01, storage_usd: null, as_of: null }, glass_to_providers_bytes: 0 };
    const events: Record<string, Record<string, unknown>> = {
      incident: { incident: summary },
      computer: { row },
      phone: { row: { phone_id: "ph-1", role: "aunt", display_name: "Aunt Rosa", state: "ringing", page_id: "p-1207-001", rang_at: AT, acked_at: null, joined: "own_phone" } },
      page: { page },
      ack: { incident_id: "1207", page_id: "p-1207-001", role: "child_a", latency_s: 12 },
      decision: { incident_id: "1207", decision: autoDecision },
      timeline: { incident_id: "1207", event: GOOD.glass_in.event, text: "02:07:41 · Ben acknowledged after 34 s." },
      airlock: { crossing },
      glass_status: { incident_id: "1207", status: GOOD.glass_out.status },
      shelf: { incident_id: "1207", chunks_done: 12, chunks_total: 160, bytes: 201_326_592, model_id: "qwen3:4b-instruct" },
      proof: { result: proof },
      answer: { incident_id: "1207", q_id: "q01", ok: true, ms: 5400 },
      logistics: { answer: GOOD.desk_out.logistics_answer },
      bill: { bill },
      banner: { text: null, level: "info" },
    };
    expect(Object.keys(events).sort()).toEqual([...UI_EVENT_TYPES].sort());
    for (const [type, payload] of Object.entries(events)) {
      const r = validateUiEvent({ type, t: 1_764_403_636_000, ...payload } as unknown as UiEvent);
      expect({ type, issues: r.issues }).toEqual({ type, issues: [] });
    }
    expect(validateUiEvent({ type: "dump_binder", t: 1 }).ok).toBe(false);
    expect(validateApi("IncidentView", { ...summary, pages: [page], decisions: [askDecision], timeline: [], airlock: [crossing], glass_status: null, proofs: [proof], answers: [] })).toEqual([]);
  });
});

describe("ledger kinds", () => {
  test("Break Glass payloads live under data.public and validate", () => {
    expect(BG_LEDGER_KINDS.every((k) => Object.hasOwn(LEDGER_PUBLIC_SCHEMAS, k))).toBe(true);
    const birth = { incident_id: "1207", sprite: "bgx-glass-d-1207", step: "egress_readback", attempt: 1, ms: 210, t_ms: 1650, ok: true, error: null };
    expect(validateLedgerData("birth", { public: birth })).toEqual([]);
    expect(validateLedgerData("birth", birth).length).toBeGreaterThan(0);
    expect(validateLedgerData("access", { public: { incident_id: null, caller: "door", provider: "box", phase: "before", status: 403 } })).toEqual([]);
    expect(validateLedgerData("reap", { public: { sprite: "bgx-glass-d-1207", age_s: 700, reason: "max_age" } })).toEqual([]);
  });
});

// --------------------------------------------------------------------------------------------
// Names, guards, backends, shelf
// --------------------------------------------------------------------------------------------

describe("names and the fleet guard", () => {
  test("glass names", () => {
    expect(glassName("real", "1207")).toBe("bgx-glass-r-1207");
    expect(glassName("drill", "920001", 2)).toBe("bgx-glass-d-920001-2");
    expect(parseGlassName("bgx-glass-d-920001-2")).toEqual({ mode: "drill", incident_id: "920001", attempt: 2 });
    expect(parseGlassName("bgx-glass-r-1207")).toEqual({ mode: "real", incident_id: "1207", attempt: 1 });
    expect(parseGlassName("bgx-desk")).toBeNull();
    expect(() => glassName("real", "12")).toThrow();
    expect(() => glassName("real", "1207", 10)).toThrow();
  });

  test("hg-dev is protected", () => {
    for (const op of ["destroy", "restore", "checkpoint", "policy_set", "create"] as const) expect(fleetOpAllowed("cli", "hg-dev", op).ok).toBe(false);
    for (const op of ["get", "exec", "fs_read", "fs_write", "fs_list", "fs_rename", "fs_delete", "policy_get"] as const) expect(fleetOpAllowed("door", "hg-dev", op).ok).toBe(true);
    expect(fleetOpAllowed("door", "hg-dev", "service_stop", "ollama").ok).toBe(false);
    expect(fleetOpAllowed("cli", "hg-dev", "service_put", "ollama").ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "service_put", "bg-desk").ok).toBe(true);
  });

  test("the door is confined to glasses and the desk, like its restricted token", () => {
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "create").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "policy_set").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "destroy").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "checkpoint").ok).toBe(false);
    expect(fleetOpAllowed("cli", "bgx-glass-d-1207", "restore").ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-desk", "restore").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-desk", "destroy").ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-desk", "create").ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-desk", "policy_set").ok).toBe(false);
    expect(fleetOpAllowed("cli", "bgx-desk", "checkpoint").ok).toBe(true);
    expect(fleetOpAllowed("door", "bg-door", "exec").ok).toBe(false);
    expect(fleetOpAllowed("cli", "bg-door", "checkpoint").ok).toBe(true);
    for (const name of ["hg-spike", "bgx-spike", "bgx-glass-x-1207", "someone-else"]) expect(fleetOpAllowed("cli", name, "destroy").ok).toBe(false);
    expect(fleetOpAllowed("door", null, "list").ok).toBe(true);
    expect(fleetOpAllowed("door", null, "get").ok).toBe(false);
  });

  test("tokens and connector policies: never from the door, never in dev, reads only without approval", () => {
    const dev = { mode: "dev", approved: false } as const;
    expect(adminCallAllowed("cli", "POST", "/v1/tokens", dev).ok).toBe(false);
    expect(adminCallAllowed("cli", "PATCH", "/v1/oauth/connections/abc", dev).ok).toBe(false);
    expect(adminCallAllowed("cli", "POST", "/v1/tokens", { mode: "prod", approved: false }).ok).toBe(false);
    expect(adminCallAllowed("cli", "POST", "/v1/tokens", { mode: "prod", approved: true }).ok).toBe(true);
    expect(adminCallAllowed("cli", "GET", "/v1/oauth/connections/abc/usage", dev).ok).toBe(true);
    expect(adminCallAllowed("door", "GET", "/v1/tokens", { mode: "prod", approved: true }).ok).toBe(false);
    expect(adminCallAllowed("door", "POST", "/v1/sprites", dev).ok).toBe(true);
    expect(adminCallAllowed("cli", "GET", "/v1/tokensx", dev).ok).toBe(true);
  });

  test("egress read-back and max age", () => {
    expect(networkPolicyMatches({ rules: GLASS_EGRESS.map((r) => ({ ...r, extra: 1 })) }, GLASS_EGRESS)).toBe(true);
    expect(networkPolicyMatches({ rules: [...GLASS_EGRESS].reverse() }, GLASS_EGRESS)).toBe(false);
    expect(networkPolicyMatches({ rules: [] }, GLASS_EGRESS)).toBe(false);
    expect(networkPolicyMatches(null, GLASS_EGRESS)).toBe(false);
    expect(maxAgeS("real", "prod")).toBe(28_800);
    expect(maxAgeS("drill", "prod")).toBe(300);
    expect(maxAgeS("drill", "dev")).toBe(600);
  });

  test("backends from env default to the mode's preset and reject unknown values", () => {
    expect(backendsFromEnv({})).toEqual({ ...DEV_PRESET });
    expect(backendsFromEnv({ BG_MODE: "prod" })).toEqual({ ...PROD_PRESET });
    expect(backendsFromEnv({ BG_BOX: "gateway", BG_DESK: "local:/tmp/desk" })).toEqual({ ...DEV_PRESET, box: "gateway", desk: "local:/tmp/desk" });
    expect(() => backendsFromEnv({ BG_PAGER: "sms" })).toThrow("BG_PAGER=sms");
    expect(() => backendsFromEnv({ BG_DESK: "hg-spike" })).toThrow();
    expect(() => backendsFromEnv({ BG_MODE: "staging" })).toThrow();
  });

  test("services always run hardened (the privileges policy does not reach services)", () => {
    const def = hardenedService("bun", ["run", "/home/sprite/bg/app/glass.js", "serve"], { env: { BG_MODE: "dev" } });
    expect(def).toEqual({
      cmd: "setpriv",
      args: ["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "bun", "run", "/home/sprite/bg/app/glass.js", "serve"],
      needs: [],
      env: { BG_MODE: "dev" },
    });
    expect(isHardened(def)).toBe(true);
    expect(isHardened({ cmd: "bun", args: ["run", "x.js"], needs: [] })).toBe(false);
    expect(isHardened({ cmd: "setpriv", args: ["--no-new-privs"], needs: [] })).toBe(false);
    expect(() => hardenedService("--no-new-privs", [])).toThrow();
    expect(SERVICE_LOG_WINDOW).toBe("1ms");
  });

  test("shelf chunks", () => {
    expect(chunkName("models/blobs/sha256-ab", 7)).toBe("models/blobs/sha256-ab.part0007");
    expect(chunkCount(0)).toBe(0);
    expect(chunkCount(16 * 1024 * 1024)).toBe(1);
    expect(chunkCount(2_381 * 1024 * 1024)).toBe(149);
  });
});

// --------------------------------------------------------------------------------------------
// Trust boundaries, statically: what each process may import (enforced as builders add code)
// --------------------------------------------------------------------------------------------

const ROOT = normalize(join(dirname(new URL(import.meta.url).pathname), ".."));
const BOUNDARIES: Array<{ dir: string; forbid: string[]; why: string }> = [
  {
    dir: "src/door",
    forbid: ["src/partners/anthropic", "src/partners/ollama", "src/partners/jev", "src/partners/pinecone", "src/partners/apify", "src/partners/box", "src/partners/link", "src/glass", "src/desk"],
    why: "the door runs no model, never touches Box, and reaches the glass and desk only through files",
  },
  {
    dir: "src/glass",
    forbid: ["src/partners/anthropic", "src/partners/jev", "src/partners/pinecone", "src/partners/apify", "src/partners/link", "src/door", "src/desk"],
    why: "the glass reads Dad and may talk only to Box and its local model",
  },
  { dir: "src/glass/ersheet.ts", forbid: ["src/partners/ollama", "src/glass/model"], why: "no model text on the ER sheet" },
  { dir: "src/desk", forbid: ["src/partners/box", "src/glass", "src/door", "src/demo/fakebox"], why: "the desk never touches the binder" },
];

function sourceFiles(rel: string): string[] {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  return readdirSync(abs, { recursive: true })
    .map((f) => join(abs, String(f)))
    .filter((f) => /\.(ts|js|mjs)$/.test(f) && statSync(f).isFile());
}
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const specs = [...text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]!);
  return specs.filter((s) => s.startsWith(".")).map((s) => relative(ROOT, normalize(join(dirname(file), s))).replace(/\.(ts|js)$/, ""));
}

describe("trust boundaries (static)", () => {
  for (const rule of BOUNDARIES) {
    test(`${rule.dir}: ${rule.why}`, () => {
      const offending: string[] = [];
      for (const file of sourceFiles(rule.dir)) {
        for (const imp of importsOf(file)) if (rule.forbid.some((f) => imp === f || imp.startsWith(`${f}/`))) offending.push(`${relative(ROOT, file)} imports ${imp}`);
      }
      expect(offending).toEqual([]);
    });
  }

  test("the glass never calls a cloud model", () => {
    const offending = sourceFiles("src/glass").filter((f) => /\b(cloudChat|privateChat)\s*\(/.test(readFileSync(f, "utf8")));
    expect(offending.map((f) => relative(ROOT, f))).toEqual([]);
  });
});

// --------------------------------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------------------------------

/** Every single-point leak attempt on an airlock-grade body. */
function mutate(body: unknown): Array<{ at: string; body: unknown }> {
  const out: Array<{ at: string; body: unknown }> = [];
  const visit = (node: unknown, path: Array<string | number>) => {
    const at = `$.${path.join(".")}`;
    if (typeof node === "string") out.push({ at, body: setAt(body, path, MEDICAL) });
    else if (Array.isArray(node)) {
      if (node.length && node.every((x) => typeof x === "string")) out.push({ at: `${at}[+]`, body: setAt(body, path, [...node, MEDICAL]) });
      node.forEach((x, i) => visit(x, [...path, i]));
    } else if (node !== null && typeof node === "object") {
      out.push({ at: `${at}.note`, body: setAt(body, path, { ...(node as object), note: MEDICAL }) });
      for (const [k, v] of Object.entries(node)) visit(v, [...path, k]);
    }
  };
  visit(body, []);
  return out;
}
function setAt(root: unknown, path: Array<string | number>, value: unknown): unknown {
  if (path.length === 0) return value;
  const copy = clone(root) as Record<string | number, unknown>;
  let cur = copy;
  for (const p of path.slice(0, -1)) cur = cur[p] as Record<string | number, unknown>;
  cur[path[path.length - 1]!] = value;
  return copy;
}
