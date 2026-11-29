/** The autonomy dial (BUILD_SPEC §3.3): decideStep, the Jev question set, the fixtures backend and the stats store. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prng } from "../src/core/util.ts";
import { DESK_STEPS, HOTEL_HOLD_USD, decideStep, decisionIdOf, effectiveAllowAuto, isGraduated, queryIdOf, type DialInput } from "../src/desk/dial.ts";
import { FIXTURE_MODEL, createJev, fixtureKey, syntheticAnswers, type JevFixture } from "../src/desk/jev-backend.ts";
import { DeskStore } from "../src/desk/judgments.ts";
import { lessonFromOps, lessonId, type Lesson } from "../src/desk/lessons.ts";
import { PLAYBOOK_ORDERS, incidentQuestions, jevContent, readIncident, uncertainSteps } from "../src/desk/questions.ts";
import type { Answer } from "../src/partners/jev.ts";
import {
  ABILITIES,
  DIAL,
  FIX_CODES,
  ISSUE_CODES,
  LINK_BACKENDS,
  ROLE_IDS,
  STEP_IDS,
  V,
  WEEKDAYS,
  decisionIssues,
  jevStateOf,
  type DeckBody,
  type DeskConfig,
  type DialStep,
  type NeedsBody,
  type RoleId,
  type StepId,
} from "../src/shared/contracts.ts";
import { AT, DEMO_CONFIG, NEEDS, SESSION } from "./fixtures/desk/samples.ts";

const JUDGMENT = { state_hash: "a".repeat(64), spec_hash: "b".repeat(64), model: "jev-1.14.0" };
const T2_ABILITY: Partial<Record<StepId, (typeof ABILITIES)[number]>> = { pet_care: "pets", school_pickup: "school", overnight_bag: "overnight_bag" };
const GRAD: DialStep = { step: "notify_relative", n: 70, k: 68, drill_n: 3, drill_k: 3, graduated_at: AT };

function input(over: Partial<DialInput> = {}): DialInput {
  return { decision_id: "d-1207-001", p: 0.5, needs: NEEDS, stats: null, config: DEMO_CONFIG, judgment: JUDGMENT, lessons: [], link: "off", ...over };
}
const issuesOf = (step: StepId, i: DialInput) => {
  const d = decideStep(step, i);
  return [...V.decision.check(d).issues, ...decisionIssues(d, { allowAuto: effectiveAllowAuto(i.config, i.needs), link: i.link })];
};

// ---------------------------------------------------------------------------------------------
// Property test
// ---------------------------------------------------------------------------------------------

const RUNS_ALONE: readonly StepId[] = ["notify_relative", "pharmacy_lookup", "parking_info", "pet_care", "school_pickup", "overnight_bag"];

function randomCase(r: () => number): { step: StepId; input: DialInput } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const some = <T>(xs: readonly T[], max: number): T[] => [...new Set(Array.from({ length: Math.floor(r() * (max + 1)) }, () => pick(xs)))];
  const hhmm = () => `${String(Math.floor(r() * 24)).padStart(2, "0")}:${String(Math.floor(r() * 60)).padStart(2, "0")}`;
  const roles = some(ROLE_IDS, 6);
  if (roles.length === 0) roles.push("child_b");
  const onCall = roles.filter(() => r() < 0.6);
  if (onCall.length === 0) onCall.push(roles[0]!);
  const config: DeskConfig = {
    ...DEMO_CONFIG,
    owner: pick(roles),
    roles: roles.map((role) => ({ role, can: some(ABILITIES, 3), on_call: onCall.includes(role) })),
    places: r() < 0.8 ? DEMO_CONFIG.places : [{ id: "home", kind: "home", name: "Home", lat: null, lon: null }],
    allow_auto: r() < 0.3 ? [...RUNS_ALONE] : some(RUNS_ALONE, 6),
  };
  const needs: NeedsBody = {
    ...NEEDS,
    weekday: pick(WEEKDAYS),
    on_call: onCall,
    notify: roles.filter((x) => !onCall.includes(x) && r() < 0.7),
    place: r() < 0.7 ? "hosp_02" : null,
    needs: {
      pet_care_by: r() < 0.5 ? hhmm() : null,
      school_pickup_by: r() < 0.5 ? hhmm() : null,
      overnight_bag: r() < 0.5,
      pharmacy_tonight: r() < 0.5,
      parking: r() < 0.5,
      hotel_for: r() < 0.5 ? pick(ROLE_IDS) : null,
    },
    allow_auto: r() < 0.3 ? [...RUNS_ALONE] : some(STEP_IDS.filter((s) => s !== "page_on_call"), 9),
  };
  const n = Math.floor(r() * 90);
  const drillN = Math.floor(r() * 6);
  const stats: DialStep | null = r() < 0.2 ? null : { step: "notify_relative", n, k: Math.floor(r() * (n + 1)), drill_n: drillN, drill_k: Math.floor(r() * (drillN + 1)), graduated_at: null };
  if (stats && r() < 0.4) stats.k = stats.n; // plenty of graduated cases
  const edges = [0, DIAL.lo, DIAL.hi, DIAL.tau, 1, DIAL.lo - 1e-9, DIAL.tau - 1e-9];
  const p = r() < 0.15 ? null : r() < 0.3 ? pick(edges) : r();
  const lessons: Lesson[] = Array.from({ length: Math.floor(r() * 4) }, () =>
    lessonFromOps({ step: pick(STEP_IDS), role: r() < 0.3 ? null : pick(ROLE_IDS), issue: pick(ISSUE_CODES), fix: pick(FIX_CODES), ack_s: null, escalations: 0, strength: r() }),
  );
  const step = pick(DESK_STEPS);
  return {
    step,
    input: { decision_id: decisionIdOf("1207", step), p, needs, stats, config, judgment: p === null ? null : JUDGMENT, lessons, link: pick(LINK_BACKENDS), none_fits: r() < 0.5 ? null : r() },
  };
}

describe("decideStep property", () => {
  test("for 20,000 random p, needs, stats and lessons, every decision passes its schema and decisionIssues", () => {
    const r = prng(20261129);
    const failures: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const c = randomCase(r);
      const issues = issuesOf(c.step, c.input);
      const d = decideStep(c.step, c.input);
      seen.add(`${d.decision}:${d.reason}`);
      if (issues.length && failures.length < 5) failures.push(`${c.step} ${JSON.stringify(c.input)} → ${issues.join("; ")}`);
    }
    expect(failures).toEqual([]);
    // Every branch of the dial was exercised.
    const branches = ["auto:graduated", "auto:plan_fact", "ask:unsure_band", "ask:below_tau", "ask:not_graduated", "ask:needs_drills", "ask:not_allowed_by_plan", "ask:no_fit", "ask:always_ask", "ask:money", "skip:below_threshold", "skip:not_needed"];
    expect(branches.filter((k) => !seen.has(k))).toEqual([]);
  });

  test("it is pure: the same input gives the same record", () => {
    const r = prng(7);
    for (let i = 0; i < 200; i++) {
      const c = randomCase(r);
      expect(decideStep(c.step, structuredClone(c.input))).toEqual(decideStep(c.step, structuredClone(c.input)));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Required behaviours
// ---------------------------------------------------------------------------------------------

describe("plan facts are decided in code and never reach Jev", () => {
  test("pharmacy and parking: plan_fact AUTO when allowed, ASK when not, skip when plan.md does not list them", () => {
    const ph = decideStep("pharmacy_lookup", input({ decision_id: "d-1207-002", p: 0.99 }));
    expect([ph.decision, ph.reason, ph.p, ph.judgment, ph.stats, ph.template_id, ph.to, ph.query_id]).toEqual(["auto", "plan_fact", null, null, null, "logistics_ready", ["child_b"], "l-1207-902"]);
    expect(ph.slots).toEqual({ need: "pharmacy_24h", place: "hosp_02" });
    const pk = decideStep("parking_info", input({ decision_id: "d-1207-003" }));
    expect([pk.decision, pk.reason, pk.on_yes?.template_id, pk.query_id]).toEqual(["ask", "not_allowed_by_plan", "logistics_ready", "l-1207-903"]);
    const none = decideStep("parking_info", input({ needs: { ...NEEDS, needs: { ...NEEDS.needs, parking: false } } }));
    expect([none.decision, none.reason, none.to]).toEqual(["skip", "not_needed", []]);
  });

  test("school pickup is not_needed on weekends and when plan.md says none; Jev is asked only on school weekdays", () => {
    const school = { ...NEEDS.needs, school_pickup_by: "15:00" };
    expect(decideStep("school_pickup", input({ needs: { ...NEEDS, weekday: "Sat", needs: school } })).reason).toBe("not_needed");
    expect(decideStep("school_pickup", input({ needs: { ...NEEDS, weekday: "Tue" } })).reason).toBe("not_needed");
    expect(uncertainSteps({ ...NEEDS, weekday: "Sun", needs: school }, DEMO_CONFIG)).not.toContain("school_pickup");
    expect(uncertainSteps({ ...NEEDS, weekday: "Tue", needs: school }, DEMO_CONFIG)).toContain("school_pickup");
  });

  test("the question set holds only the uncertain calls, and is null when plan facts settle everything", () => {
    const steps = uncertainSteps(NEEDS, DEMO_CONFIG);
    expect(steps).toEqual(["notify_relative", "overnight_bag", "pet_care", "hotel_for_relative"]);
    const q = incidentQuestions(jevStateOf(SESSION, NEEDS), steps)!;
    expect(Object.keys(q).sort()).toEqual(
      ["hotel_needed", "none_fits", "notify_relative_tonight", "overnight_stay_likely", "pet_care_needed", ...PLAYBOOK_ORDERS, "urgency"].sort(),
    );
    const factsOnly: NeedsBody = { ...NEEDS, notify: [], needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: true, parking: true, hotel_for: null } };
    expect(uncertainSteps(factsOnly, DEMO_CONFIG)).toEqual([]);
    expect(incidentQuestions(jevStateOf(SESSION, factsOnly), [])).toBeNull();
  });

  test("the playbook is asked in three orders with three different first options, and read as their average", () => {
    const q = incidentQuestions(jevStateOf(SESSION, NEEDS), ["notify_relative"])!;
    const firsts = PLAYBOOK_ORDERS.map((n) => (q[n] as { options: readonly string[] }).options[0]);
    expect(new Set(firsts).size).toBe(3);
    const choice = (probabilities: Record<string, number>): Answer => ({ type: "choice", choice: "er_visit", p: 0, probabilities, orders: 1, orderSpread: 0 });
    const answers: Record<string, Answer> = {
      notify_relative_tonight: { type: "noul", p: 0.4 },
      playbook_a: choice({ er_visit: 0.7, admitted: 0.2, fall_at_home: 0.05, power_outage: 0.05 }),
      playbook_b: choice({ er_visit: 0.4, admitted: 0.5, fall_at_home: 0.05, power_outage: 0.05 }),
      playbook_c: choice({ er_visit: 0.7, admitted: 0.2, fall_at_home: 0.05, power_outage: 0.05 }),
      none_fits: { type: "noul", p: 0.1 },
      urgency: { type: "score", score: 2.6, probabilities: [0, 0.1, 0.3, 0.5, 0.1], mode: 3, confidence: 0.6 },
    };
    const r = readIncident(answers, ["notify_relative"]);
    expect(r.p).toEqual({ notify_relative: 0.4 });
    expect(r.playbook.choice).toBe("er_visit");
    expect(r.playbook.p).toBeCloseTo(0.6, 10);
    expect(r.playbook.spread).toBeCloseTo(0.3, 10);
    expect([r.none_fits, r.urgency]).toEqual([0.1, 2.6]);
  });
});

describe("bands, graduation and the T2 drill rule", () => {
  test("p in the unsure band always ASKs, even for a graduated, allowed step", () => {
    for (const p of [DIAL.lo, 0.5, DIAL.hi]) {
      const d = decideStep("notify_relative", input({ p, stats: GRAD }));
      expect([d.decision, d.reason, d.to, d.on_yes?.to]).toEqual(["ask", "unsure_band", ["child_b"], ["aunt"]]);
    }
    expect(decideStep("notify_relative", input({ p: 0.29, stats: GRAD })).reason).toBe("below_threshold");
    expect(decideStep("notify_relative", input({ p: 0.8, stats: GRAD })).reason).toBe("below_tau");
  });

  test("graduation needs 35/35 (34/34 fails); 68/70 passes; one no in 40 fails", () => {
    const at = (n: number, k: number) => decideStep("notify_relative", input({ p: 0.93, stats: { ...GRAD, n, k } }));
    expect([at(34, 34).decision, at(34, 34).reason]).toEqual(["ask", "not_graduated"]);
    expect([at(35, 35).decision, at(35, 35).reason, at(35, 35).stats?.lb95]).toEqual(["auto", "graduated", 0.901]);
    expect([at(70, 68).decision, at(70, 68).stats?.lb95]).toEqual(["auto", 0.9016]);
    expect(at(40, 39).reason).toBe("not_graduated");
    expect([isGraduated({ ...GRAD, n: 34, k: 34 }), isGraduated({ ...GRAD, n: 35, k: 35 }), isGraduated(null)]).toEqual([false, true, false]);
    const auto = at(70, 68);
    expect([auto.template_id, auto.slots, auto.to, auto.on_yes]).toEqual(["notify_relative", { place: "hosp_02", with_role: "child_b" }, ["aunt"], null]);
  });

  test("an honest not-graduated row carries the computed k/n and bound", () => {
    const d = decideStep("notify_relative", input({ p: 0.93, stats: { ...GRAD, n: 12, k: 12, drill_n: 0, drill_k: 0 } }));
    expect(d.stats).toEqual({ n: 12, k: 12, lb95: 0.7574, tau: DIAL.tau, drill_n: 0, drill_k: 0 });
  });

  test("a T2 AUTO needs 3 drill verdicts of yes", () => {
    const config: DeskConfig = { ...DEMO_CONFIG, allow_auto: [...DEMO_CONFIG.allow_auto, "pet_care"] };
    const needs: NeedsBody = { ...NEEDS, allow_auto: [...NEEDS.allow_auto, "pet_care"] };
    const at = (drill_k: number) => decideStep("pet_care", input({ decision_id: "d-1207-004", p: 0.95, config, needs, stats: { ...GRAD, step: "pet_care", drill_n: 4, drill_k } }));
    expect([at(2).decision, at(2).reason]).toEqual(["ask", "needs_drills"]);
    expect([at(3).decision, at(3).reason, at(3).to, at(3).slots]).toEqual(["auto", "graduated", ["child_a"], { time: "07:00" }]);
  });

  test("not in the effective allow_auto, or none of the playbooks fits: ASK", () => {
    const needs: NeedsBody = { ...NEEDS, allow_auto: ["pharmacy_lookup"] };
    expect(decideStep("notify_relative", input({ p: 0.95, stats: GRAD, needs })).reason).toBe("not_allowed_by_plan");
    expect(decideStep("notify_relative", input({ p: 0.95, stats: GRAD, none_fits: 0.9 })).reason).toBe("no_fit");
    expect(decideStep("notify_relative", input({ p: 0.95, stats: GRAD, none_fits: 0.2 })).decision).toBe("auto");
  });

  test("with no Jev answer, a judged step ASKs and claims no judgment", () => {
    const d = decideStep("overnight_bag", input({ p: null, judgment: null }));
    expect([d.decision, d.reason, d.p, d.judgment, d.on_yes?.to]).toEqual(["ask", "unsure_band", null, null, ["child_a"]]);
  });
});

describe("recipients", () => {
  test("the ASK goes to the current on_call[0]", () => {
    const d = decideStep("overnight_bag", input({ needs: { ...NEEDS, on_call: ["child_a", "child_b", "spouse"] } }));
    expect(d.to).toEqual(["child_a"]);
    // child_a can bring the bag but is now #1, so the bag goes to the next role that can: spouse.
    expect(d.on_yes?.to).toEqual(["spouse"]);
  });

  test("TM goes to DeskConfig.owner as money_ask while Link is off, link_request when live", () => {
    const off = decideStep("hotel_for_relative", input({ decision_id: "d-1207-009", p: 0.81 }));
    expect([off.decision, off.reason, off.template_id, off.slots, off.to, off.on_yes]).toEqual(["ask", "money", "money_ask", { role: "aunt", amount_usd: HOTEL_HOLD_USD }, ["child_b"], null]);
    expect(decideStep("hotel_for_relative", input({ p: 0.81, link: "live" })).template_id).toBe("link_request");
    expect(decideStep("hotel_for_relative", input({ p: 0.1 })).decision).toBe("skip");
    expect(decideStep("hotel_for_relative", input({ p: 0.95, config: { ...DEMO_CONFIG, owner: "spouse" } })).to).toEqual(["spouse"]);
  });

  test("T3 always asks #1 and never carries a judgment", () => {
    const d = decideStep("tell_employer", input({ decision_id: "d-1207-007", p: 0.99 }));
    expect([d.decision, d.reason, d.p, d.judgment, d.to, d.on_yes]).toEqual(["ask", "always_ask", null, null, ["child_b"], { template_id: "reminder", slots: { step: "tell_employer" }, to: ["child_b"] }]);
  });
});

describe("lessons change decisions and are cited", () => {
  const noAck = lessonFromOps({ step: "notify_relative", role: "aunt", issue: "no_ack", fix: "add_backup", ack_s: null, escalations: 1, strength: 0.6 });

  test("lesson:notify_relative:aunt:no_ack with add_backup adds the aunt's backup to `to`", () => {
    expect(noAck.id).toBe("lesson:notify_relative:aunt:no_ack");
    const before = decideStep("notify_relative", input({ p: 0.95, stats: GRAD }));
    const after = decideStep("notify_relative", input({ p: 0.95, stats: GRAD, lessons: [noAck] }));
    expect([before.to, before.lesson_ids]).toEqual([["aunt"], []]);
    expect([after.decision, after.to, after.lesson_ids]).toEqual(["auto", ["aunt", "child_a"], [noAck.id]]);
    const asked = decideStep("notify_relative", input({ p: 0.5, lessons: [noAck] }));
    expect([asked.to, asked.on_yes?.to, asked.lesson_ids]).toEqual([["child_b"], ["aunt", "child_a"], [noAck.id]]);
  });

  test("a lesson that changes nothing is not cited; demote_step turns AUTO into ASK", () => {
    const other = lessonFromOps({ step: "pet_care", role: "aunt", issue: "no_ack", fix: "add_backup", ack_s: null, escalations: 0, strength: 0.9 });
    expect(decideStep("notify_relative", input({ p: 0.95, stats: GRAD, lessons: [other] })).lesson_ids).toEqual([]);
    const demote = lessonFromOps({ step: "notify_relative", role: null, issue: "auto_reverted", fix: "demote_step", ack_s: null, escalations: 0, strength: 0.7 });
    const d = decideStep("notify_relative", input({ p: 0.95, stats: GRAD, lessons: [demote] }));
    expect([d.decision, d.reason, d.lesson_ids]).toEqual(["ask", "not_graduated", ["lesson:notify_relative:any:auto_reverted"]]);
    expect(() => lessonId({ step: "notify_relative", role: null, issue: "no_ack" })).not.toThrow();
  });

  test("the door's lessons: only a recipient who did not answer gets a backup; slow acks and declined asks change nothing", () => {
    const l = (step: StepId, role: RoleId, issue: Lesson["issue"], fix: Lesson["fix"], strength = 0.6): Lesson => ({ id: lessonId({ step, role, issue }), step, role, issue, fix, strength });
    const pharmacy = (lessons: Lesson[]) => decideStep("pharmacy_lookup", input({ decision_id: "d-1207-002", p: null, judgment: null, lessons }));
    expect(pharmacy([l("page_on_call", "child_b", "slow_ack", "page_earlier"), l("pharmacy_lookup", "child_b", "ask_declined", "none")])).toMatchObject({ decision: "auto", to: ["child_b"], lesson_ids: [] });
    // #1 did not answer: #1's backup is the next person on call (child_a), in the family's order, even though child_a
    // has a lesson of her own; the lesson about child_a backs up pages sent to child_a.
    const backed = pharmacy([l("page_on_call", "child_b", "no_ack", "page_next_first", 0.8), l("page_on_call", "child_a", "page_failed", "add_backup")]);
    expect(backed).toMatchObject({ decision: "auto", to: ["child_b", "child_a"], lesson_ids: ["lesson:page_on_call:child_b:no_ack"] });
    expect(decisionIssues(backed, { allowAuto: ["pharmacy_lookup"], link: "off" })).toEqual([]);
    // Tonight's order decides: with spouse moved up to #2, she backs up #1.
    const reordered = decideStep("pharmacy_lookup", input({ decision_id: "d-1207-002", p: null, judgment: null, needs: { ...NEEDS, on_call: ["child_b", "spouse", "child_a"] }, lessons: [l("page_on_call", "child_b", "no_ack", "page_next_first", 0.8)] }));
    expect(reordered.to).toEqual(["child_b", "spouse"]);
    // A T2 helper's backup can do the step: child_a carries the bag; spouse can too, the aunt cannot.
    const bag = decideStep("overnight_bag", input({ decision_id: "d-1207-006", p: 0.5, lessons: [l("page_on_call", "child_a", "no_ack", "add_backup")] }));
    expect([bag.decision, bag.on_yes?.to, bag.lesson_ids]).toEqual(["ask", ["child_a", "spouse"], ["lesson:page_on_call:child_a:no_ack"]]);
    // A lesson about someone the step does not page changes nothing.
    expect(pharmacy([l("page_on_call", "spouse", "no_ack", "add_backup")])).toMatchObject({ to: ["child_b"], lesson_ids: [] });
  });

  // V3R-01: the 8 lessons bg-lessons/demo held on hg-dev at 13:11 UTC (the runbook's script recreates them every take).
  const L = (step: StepId, role: RoleId, issue: Lesson["issue"], fix: Lesson["fix"]): Lesson => ({ id: lessonId({ step, role, issue }), step, role, issue, fix, strength: 1 });
  const LIVE_DEMO_LESSONS: Lesson[] = [
    L("tell_employer", "child_a", "ask_timeout", "ask_earlier"),
    L("tell_employer", "child_b", "ask_timeout", "ask_earlier"),
    L("pet_care", "child_b", "ask_timeout", "ask_earlier"),
    L("parking_info", "child_b", "ask_timeout", "ask_earlier"),
    L("parking_info", "child_a", "ask_timeout", "ask_earlier"),
    L("overnight_bag", "child_b", "ask_timeout", "ask_earlier"),
    L("page_on_call", "child_a", "no_ack", "page_next_first"),
    L("page_on_call", "spouse", "no_ack", "page_next_first"),
  ];

  test("the notify-only aunt is never a backup for an on-call task, even when every on-call role has a lesson", () => {
    const d = (step: StepId, p: number | null, lessons: Lesson[]) => decideStep(step, input({ decision_id: decisionIdOf("1207", step), p, judgment: p === null ? null : JUDGMENT, lessons }));
    // The rows the live run produced with the aunt as backup (parking, pet care, tell_employer), now:
    expect(d("parking_info", null, LIVE_DEMO_LESSONS).on_yes!.to).toEqual(["child_b", "child_a"]);
    expect(d("tell_employer", null, LIVE_DEMO_LESSONS).on_yes!.to).toEqual(["child_b", "child_a"]);
    // pet_care's helper is child_a; nobody else on call can do pets (child_b is #1, spouse cannot): no backup, no citation.
    expect(d("pet_care", 0.55, LIVE_DEMO_LESSONS)).toMatchObject({ on_yes: { to: ["child_a"] }, lesson_ids: [] });
    expect(d("overnight_bag", 0.5, LIVE_DEMO_LESSONS).on_yes!.to).toEqual(["child_a", "spouse"]);
    // Every on-call role did not answer last time: the AUTO plan-fact page at T+0 still goes only to people on call.
    const all = (["child_b", "child_a", "spouse"] as const).map((r) => L("page_on_call", r, "no_ack", "page_next_first"));
    const pharmacy = d("pharmacy_lookup", null, all);
    expect(pharmacy).toMatchObject({ decision: "auto", reason: "plan_fact", to: ["child_b", "child_a"] });
    // With nobody on call left to add, nothing is added and nothing is cited.
    const alone = decideStep("tell_employer", input({ decision_id: "d-1207-007", p: null, judgment: null, needs: { ...NEEDS, on_call: ["child_b"] }, lessons: all }));
    expect([alone.on_yes!.to, alone.lesson_ids]).toEqual([["child_b"], []]);
    // notify_relative may still back the aunt up with someone on call.
    expect(d("notify_relative", 0.5, [L("notify_relative", "aunt", "no_ack", "add_backup"), ...all]).on_yes!.to).toEqual(["aunt", "child_a"]);
  });

  test("property: a lesson-added backup is on call tonight (any role for notify_relative), and able for a T2 step", () => {
    const r = prng(3011);
    const bad: string[] = [];
    for (let i = 0; i < 5_000 && bad.length < 5; i++) {
      const c = randomCase(r);
      // Only paging lessons are added, so the decision itself cannot change: only its recipients can.
      const lessons = [...c.input.lessons, ...c.input.config.roles.filter(() => r() < 0.6).map((x) => L("page_on_call", x.role, "no_ack", "page_next_first"))];
      const plain = decideStep(c.step, c.input);
      const backed = decideStep(c.step, { ...c.input, lessons });
      expect([backed.decision, backed.reason]).toEqual([plain.decision, plain.reason]);
      const added = [...backed.to, ...(backed.on_yes?.to ?? [])].filter((x) => ![...plain.to, ...(plain.on_yes?.to ?? [])].includes(x));
      const ability = T2_ABILITY[c.step];
      for (const x of added) {
        const role = c.input.config.roles.find((y) => y.role === x);
        if (c.step !== "notify_relative" && !c.input.needs.on_call.includes(x)) bad.push(`${c.step}: added ${x}, not on call tonight (${c.input.needs.on_call.join(",")})`);
        if (ability && !role?.can.includes(ability)) bad.push(`${c.step}: added ${x}, who cannot ${ability}`);
        if (x === c.input.needs.on_call[0]) bad.push(`${c.step}: added on_call[0] ${x}`);
      }
      if (added.length && backed.lesson_ids.length === 0) bad.push(`${c.step}: added ${added.join(",")} but cited nothing`);
    }
    expect(bad).toEqual([]);
  });
});

describe("ids", () => {
  test("decision ids follow the desk step order; query ids sit above the door's", () => {
    expect(DESK_STEPS.map((s) => decisionIdOf("1207", s))).toEqual(Array.from({ length: 9 }, (_, i) => `d-1207-00${i + 1}`));
    expect(queryIdOf("d-920001-003")).toBe("l-920001-903");
    expect(() => decideStep("page_on_call", input())).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Jev backends and the stats store
// ---------------------------------------------------------------------------------------------

describe("the fixtures Jev backend", () => {
  const state = jevContent(jevStateOf(SESSION, NEEDS));
  const questions = incidentQuestions(jevStateOf(SESSION, NEEDS), uncertainSteps(NEEDS, DEMO_CONFIG))!;

  test("a missing key gets deterministic synthetic answers, as model 'fixtures'", async () => {
    const jev = createJev("fixtures", { fixturesDir: mkdtempSync(join(tmpdir(), "jev-fx-")) });
    const a = await jev.judge(state, questions, { decide: () => "decided" });
    const b = await jev.judge(state, questions);
    expect(a.model).toBe(FIXTURE_MODEL);
    expect(a.answers).toEqual(b.answers);
    expect([a.costUsd, a.decision]).toEqual([0, "decided"]);
    const k = fixtureKey(state, questions);
    expect(a.answers).toEqual(syntheticAnswers(k.state_hash, k.spec_hash, questions) as never);
    const r = readIncident(a.answers as never, uncertainSteps(NEEDS, DEMO_CONFIG));
    expect(Object.values(r.p).every((p) => p >= 0 && p < 1)).toBe(true);
  });

  test("a recorded fixture is loaded by key; a stale one is loud; a synthetic file answers as 'fixtures'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-fx-"));
    const k = fixtureKey(state, questions);
    const answers = syntheticAnswers(k.state_hash, k.spec_hash, questions);
    answers.notify_relative_tonight = { type: "noul", p: 0.93 };
    const fx: JevFixture = { v: 1, state_hash: k.state_hash, spec_hash: k.spec_hash, model: "jev-1.14.0", synthetic: false, recorded_at: AT, usage: { inputTokens: 900, outputTokens: 40 }, answers };
    writeFileSync(join(dir, k.file), JSON.stringify(fx));
    const jev = createJev("fixtures", { fixturesDir: dir });
    const j = await jev.judge(state, questions);
    expect([j.model, (j.answers as Record<string, Answer>).notify_relative_tonight]).toEqual(["jev-1.14.0", { type: "noul", p: 0.93 }]);
    writeFileSync(join(dir, k.file), JSON.stringify({ ...fx, synthetic: true }));
    expect((await jev.judge(state, questions)).model).toBe(FIXTURE_MODEL);
    const { urgency: _u, ...stale } = answers;
    writeFileSync(join(dir, k.file), JSON.stringify({ ...fx, answers: stale }));
    await expect(jev.judge(state, questions)).rejects.toThrow(/urgency/);
  });

  test("record needs a directory", () => {
    expect(() => createJev("live", { record: true })).toThrow();
  });
});

describe("the stats store", () => {
  test("labels with p ≥ τ count toward n/k, drills toward drill_n/k, and graduation is dated", () => {
    const db = new DeskStore(":memory:");
    db.putSession("1207", SESSION);
    db.putNeeds("1207", NEEDS);
    expect(db.undecided()).toEqual(["1207"]);
    const ask = decideStep("pet_care", input({ decision_id: "d-1207-004", p: 0.5 }));
    db.putDecisions("1207", "demo", "demo", [ask], AT);
    expect(db.undecided()).toEqual([]);
    expect(db.putVerdict({ decision_id: "d-1207-004", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 30 }, AT)).toBe("demo");
    expect(db.putVerdict({ decision_id: "d-1207-004", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 30 }, AT)).toBeNull();
    expect(db.putVerdict({ decision_id: "d-1207-099", step: "pet_care", verdict: "yes", by: null, latency_s: 1 }, AT)).toBeNull();
    const state = jevStateOf(SESSION, NEEDS);
    const items = Array.from({ length: 36 }, (_, i) => ({ item_id: `i-01-${String(i + 1).padStart(3, "0")}`, step: "notify_relative" as StepId, p: i < 35 ? 0.9 : 0.5, source: "tabletop" as const, state }));
    expect(db.putDeck({ deck_id: "deck-01", purpose: "graduation", namespace: "demo", p_source: "jev", items }, "sha-a", AT)).toEqual({ namespace: "demo", dropped_labels: 0 });
    expect(db.putDeck({ deck_id: "deck-01", purpose: "graduation", namespace: "demo", p_source: "jev", items }, "sha-a", AT)).toBeNull();
    const labels = items.map((it) => ({ item_id: it.item_id, label: "yes" as const }));
    expect(db.putLabels({ deck_id: "deck-01", by: "child_b", labels: [...labels, { item_id: "i-09-001", label: "no" }] }, AT)).toEqual({ namespaces: ["demo"], unknown: 1 });
    expect(db.stepStats("demo", "notify_relative")).toEqual({ step: "notify_relative", n: 35, k: 35, drill_n: 0, drill_k: 0, graduated_at: null });
    expect(db.updateGraduation("demo", AT)).toBe(true);
    expect(db.stepStats("demo", "notify_relative").graduated_at).toBe(AT);
    expect(db.stepStats("demo", "pet_care")).toMatchObject({ drill_n: 1, drill_k: 1 });
    // A later "no" on one item drops the bound below 0.90: graduation is withdrawn.
    db.putLabels({ deck_id: "deck-01", by: "child_a", labels: [{ item_id: "i-01-001", label: "no" }] }, "2026-11-29T09:00:00.000Z");
    expect(db.updateGraduation("demo", AT)).toBe(true);
    expect(db.dialState("demo").steps.map((s) => [s.step, s.n, s.k, s.graduated_at])).toEqual([
      ["notify_relative", 35, 34, null],
      ["pet_care", 0, 0, null],
      ["school_pickup", 0, 0, null],
      ["overnight_bag", 0, 0, null],
    ]);
    expect(db.stepStats("fam-jae1", "notify_relative").n).toBe(0);
    expect(db.dialState("demo").namespace).toBe("demo");
  });

  test("labels on a synthetic-p deck are stored but never count toward graduation, even after a jev rebuild", () => {
    const db = new DeskStore(":memory:");
    const state = jevStateOf(SESSION, NEEDS);
    const items = Array.from({ length: 40 }, (_, i) => ({ item_id: `i-02-${String(i + 1).padStart(3, "0")}`, step: "notify_relative" as StepId, p: 0.95, source: "tabletop" as const, state }));
    db.putDeck({ deck_id: "deck-02", purpose: "graduation", items }, "sha-b", AT); // no p_source: synthetic, namespace demo
    const labels = { deck_id: "deck-02", by: "child_b" as const, labels: items.map((it) => ({ item_id: it.item_id, label: "yes" as const })) };
    expect(db.putLabels(labels, AT)).toEqual({ namespaces: ["demo"], unknown: 0 });
    expect(db.stepStats("demo", "notify_relative")).toMatchObject({ n: 0, k: 0 });
    // The same ids rebuilt with Jev's p: the synthetic-p labels judged other content, so they go; fresh labels count.
    expect(db.putDeck({ deck_id: "deck-02", purpose: "graduation", namespace: "demo", p_source: "jev", items }, "sha-c", AT)).toEqual({ namespace: "demo", dropped_labels: 40 });
    expect(db.stepStats("demo", "notify_relative")).toMatchObject({ n: 0, k: 0 });
    db.putLabels(labels, AT);
    expect(db.stepStats("demo", "notify_relative")).toMatchObject({ n: 40, k: 40 });
  });

  test("a deck rebuilt under the same ids keeps a label only where the item's content is unchanged", () => {
    const db = new DeskStore(":memory:");
    const night = (local_time: string) => ({ ...jevStateOf(SESSION, NEEDS), local_time });
    const deck = (local_time: string, n: number): DeckBody => ({
      deck_id: "deck-11",
      purpose: "graduation",
      namespace: "demo",
      p_source: "jev",
      items: Array.from({ length: n }, (_, i) => ({ item_id: `i-11-${String(i + 1).padStart(3, "0")}`, step: "notify_relative" as StepId, p: 0.95, source: "tabletop" as const, state: night(i < 5 ? "02:07" : local_time) })),
    });
    db.putDeck(deck("02:07", 36), "sha-1", AT);
    db.putLabels({ deck_id: "deck-11", by: "child_b", labels: deck("02:07", 36).items.map((it) => ({ item_id: it.item_id, label: "yes" as const })) }, AT);
    expect(db.stepStats("demo", "notify_relative")).toMatchObject({ n: 36, k: 36 });
    // Rebuilt: items 6-35 are other nights now, item 36 is gone; only the 5 unchanged items keep their labels.
    expect(db.putDeck(deck("03:30", 35), "sha-2", AT)).toEqual({ namespace: "demo", dropped_labels: 31 });
    expect(db.stepStats("demo", "notify_relative")).toMatchObject({ n: 5, k: 5 });
    expect(db.updateGraduation("demo", AT)).toBe(false);
  });

  test("a dial_state replay is a floor: it restores lost counts and never adds to counts the store still has", () => {
    const db = new DeskStore(":memory:");
    const replay: DialStep[] = [{ step: "notify_relative", n: 70, k: 68, drill_n: 4, drill_k: 3, graduated_at: AT }, { step: "page_on_call", n: 9, k: 9, drill_n: 0, drill_k: 0, graduated_at: null }];
    db.putReplay("demo", replay, AT);
    expect(db.stepStats("demo", "notify_relative")).toMatchObject({ n: 70, k: 68, drill_n: 4, drill_k: 3 });
    expect(db.stepStats("demo", "pet_care")).toMatchObject({ n: 0, drill_n: 0 });
    expect(db.stepStats("fam-jae1", "notify_relative").n).toBe(0);
    expect(db.updateGraduation("demo", AT)).toBe(true);
    expect(db.stepStats("demo", "notify_relative").graduated_at).toBe(AT);
  });

  test("the cursor and the Jev call log persist", () => {
    const db = new DeskStore(":memory:");
    expect(db.cursor()).toEqual({ epoch: "000000000000", seq: 0 });
    db.setCursor({ epoch: "0miixt9k0abc", seq: 4 });
    expect(db.cursor()).toEqual({ epoch: "0miixt9k0abc", seq: 4 });
    for (const ms of [100, 300, 200]) db.recordJevCall({ incident_id: "1207", backend: "live", model: "jev-1.14.0", synthetic: false, ms, input_tokens: 1000, cost_usd: 0.000042, state_hash: "a", spec_hash: "b" }, AT);
    expect(db.jevSummary()).toEqual({ calls: 3, input_tokens: 3000, cost_usd: 0.000126, p50_ms: 200, p95_ms: 300 });
    const rr = (roles: RoleId[]) => roles;
    db.putSession("1207", SESSION);
    db.putOnCall("1207", rr(["child_a", "child_b"]));
    expect(db.incident("1207")?.on_call).toEqual(["child_a", "child_b"]);
  });
});
