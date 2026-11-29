/**
 * The autonomy dial (BUILD_SPEC §3.3). decideStep() is pure: the same input always gives the same DecisionRecord, and
 * every record it returns passes decisionIssues(d, {allowAuto, link}) (property-tested).
 *
 * Who decides what:
 *  - plan facts (code): pharmacy_lookup and parking_info run when plan.md lists the need (reason plan_fact, AUTO only
 *    if the step is in the effective allow_auto); a need plan.md does not list, or school on a weekend, is not_needed.
 *  - Jev (one call per incident, see questions.ts): only the genuinely uncertain calls, read through the bands
 *      p < lo → skip · lo ≤ p ≤ hi → ASK · hi < p < τ → ASK · p ≥ τ → AUTO only if graduated
 *    (T2 also needs DIAL.t2MinDrills drill verdicts of yes; T3 and TM never run AUTO).
 *  - lessons: a kept lesson's fix is applied before deciding and cited in lesson_ids when it changed the record. The
 *    door's lessons (src/door/lessons.ts) are about roles that did not answer: its ack lessons (step page_on_call:
 *    no_ack, escalated, page_failed) and unanswered ASKs (ask_timeout). A role that did not answer gets a backup on
 *    the pages the desk sends it (applyLessons), drawn from tonight's on-call order (backupFor); a demote_step lesson
 *    keeps a graduated step asking.
 */
import {
  DIAL,
  STEPS,
  wilsonLowerBound,
  type Ability,
  type DecisionRecord,
  type DeskConfig,
  type DialStep,
  type FixCode,
  type IssueCode,
  type LinkBackend,
  type NeedKind,
  type NeedsBody,
  type PageSlots,
  type ReasonCode,
  type RoleId,
  type StepId,
  type TemplateId,
} from "../shared/contracts.ts";
import { notNeeded, placeOf } from "./facts.ts";
import type { Lesson } from "./lessons.ts";

export interface DialInput {
  decision_id: string;
  /** Jev's P(yes) for the step's noul; null when Jev was not asked or did not answer. */
  p: number | null;
  needs: NeedsBody;
  /** Label and drill counts for this step in the session's namespace (judgments.ts). */
  stats: DialStep | null;
  config: DeskConfig;
  /** The incident's one Jev judgment key, or null without a judgment. */
  judgment: DecisionRecord["judgment"];
  /** Kept lessons for this namespace (any step; decideStep picks the step's own). */
  lessons: Lesson[];
  link: LinkBackend;
  /** Jev's P("none of the playbooks fits tonight"). Above DIAL.hi, nothing runs alone (reason no_fit). */
  none_fits?: number | null;
}

/** The most the desk ever asks Link to hold for one night's hotel (a policy cap, not a price). */
export const HOTEL_HOLD_USD = 180;

/** Desk steps in decision-id order: d-<incident>-001 is notify_relative … 009 is hotel_for_relative. */
export const DESK_STEPS: readonly StepId[] = [
  "notify_relative",
  "pharmacy_lookup",
  "parking_info",
  "pet_care",
  "school_pickup",
  "overnight_bag",
  "tell_employer",
  "tell_school",
  "hotel_for_relative",
];

/** The steps whose lessons decideStep reads: the desk's own, and the door's paging lessons (about roles, any step). */
export const LESSON_STEPS: readonly StepId[] = [...DESK_STEPS, "page_on_call"];

const ABILITY_FOR: Partial<Record<StepId, Ability>> = { pet_care: "pets", school_pickup: "school", overnight_bag: "overnight_bag" };
/** Issues that say the role did not answer, and the fixes that ask for someone else as well. */
const UNANSWERED: ReadonlySet<IssueCode> = new Set<IssueCode>(["no_ack", "escalated", "page_failed", "ask_timeout"]);
const BACKUP_FIXES: ReadonlySet<FixCode> = new Set<FixCode>(["add_backup", "page_next_first", "ask_earlier"]);
const NEED_FOR: Partial<Record<StepId, NeedKind>> = { pharmacy_lookup: "pharmacy_24h", parking_info: "parking" };

export function decisionIdOf(incidentId: string, step: StepId): string {
  const i = DESK_STEPS.indexOf(step);
  if (i < 0) throw new RangeError(`${step} is not a desk step`);
  return `d-${incidentId}-${String(i + 1).padStart(3, "0")}`;
}

/** The logistics query a step's logistics_ready page opens: d-1207-002 → l-1207-902 (the door's own ids stay below 900). */
export function queryIdOf(decisionId: string): string {
  const m = /^d-([0-9]{4,6})-[0-9]([0-9]{2})$/.exec(decisionId);
  if (!m) throw new RangeError(`decision id ${decisionId} does not match d-<incident>-NNN`);
  return `l-${m[1]}-9${m[2]}`;
}

/** Steps the desk may run alone tonight: the family's allow_auto ∩ plan.md's "Agent may do alone". */
export function effectiveAllowAuto(config: DeskConfig, needs: NeedsBody): StepId[] {
  return config.allow_auto.filter((s) => needs.allow_auto.includes(s));
}

/** Graduated: n ≥ DIAL.minN labels with p ≥ τ and a Wilson 95% lower bound ≥ DIAL.target (35/35 passes, 34/34 fails). */
export function isGraduated(stats: DialStep | null): boolean {
  const s = statsRecord(stats);
  return s.n >= DIAL.minN && s.lb95 >= DIAL.target;
}

export function decideStep(step: StepId, input: DialInput): DecisionRecord {
  if (step === "page_on_call") throw new RangeError("page_on_call is the door's T0 step; the desk never decides it");
  const def = STEPS[step];
  const place = placeOf(input.needs, input.config);
  if (notNeeded(step, input.needs, place)) return skip(step, input, "not_needed", null);
  if (def.tier === "T3") return ask(step, input, "always_ask", null, applyLessons(step, actionOf(step, input, place), input));
  if (def.tier === "TM") return money(input, validP(input.p));
  if (def.noul === null) return planFact(step, input, place);
  return judged(step, input, place);
}

// ---------------------------------------------------------------------------------------------
// Decision shapes
// ---------------------------------------------------------------------------------------------

interface Action {
  template_id: TemplateId;
  slots: PageSlots;
  to: RoleId[];
  lesson_ids: string[];
}
interface Judged {
  p: number;
  judgment: DecisionRecord["judgment"];
  stats: DecisionRecord["stats"];
}

function record(step: StepId, input: DialInput, rest: Omit<DecisionRecord, "decision_id" | "step" | "tier">): DecisionRecord {
  return { decision_id: input.decision_id, step, tier: STEPS[step].tier, ...rest };
}

function skip(step: StepId, input: DialInput, reason: ReasonCode, j: Judged | null): DecisionRecord {
  return record(step, input, {
    p: j?.p ?? null,
    decision: "skip",
    reason,
    template_id: null,
    slots: {},
    to: [],
    on_yes: null,
    stats: j?.stats ?? null,
    judgment: j?.judgment ?? null,
    query_id: null,
    lesson_ids: [],
  });
}

function ask(step: StepId, input: DialInput, reason: ReasonCode, j: Judged | null, action: Action, cite: string[] = []): DecisionRecord {
  return record(step, input, {
    p: j?.p ?? null,
    decision: "ask",
    reason,
    template_id: "ask_yes_no",
    slots: { step },
    to: [input.needs.on_call[0]!],
    on_yes: { template_id: action.template_id, slots: action.slots, to: action.to },
    stats: j?.stats ?? null,
    judgment: j?.judgment ?? null,
    query_id: action.template_id === "logistics_ready" ? queryIdOf(input.decision_id) : null,
    lesson_ids: unique([...action.lesson_ids, ...cite]),
  });
}

function auto(step: StepId, input: DialInput, reason: "graduated" | "plan_fact", j: Judged | null, action: Action): DecisionRecord {
  return record(step, input, {
    p: j?.p ?? null,
    decision: "auto",
    reason,
    template_id: action.template_id,
    slots: action.slots,
    to: action.to,
    on_yes: null,
    stats: j?.stats ?? null,
    judgment: j?.judgment ?? null,
    query_id: action.template_id === "logistics_ready" ? queryIdOf(input.decision_id) : null,
    lesson_ids: action.lesson_ids,
  });
}

/** TM: only a tap in Link approves money. The ask goes to the family's owner; below lo it is skipped. */
function money(input: DialInput, p: number | null): DecisionRecord {
  const j = p === null ? null : { p, judgment: input.judgment, stats: null };
  if (p !== null && p < DIAL.lo) return skip("hotel_for_relative", input, "below_threshold", j);
  return record("hotel_for_relative", input, {
    p,
    decision: "ask",
    reason: "money",
    template_id: input.link === "live" ? "link_request" : "money_ask",
    slots: { role: input.needs.needs.hotel_for!, amount_usd: HOTEL_HOLD_USD },
    to: [input.config.owner],
    on_yes: null,
    stats: null,
    judgment: j?.judgment ?? null,
    query_id: null,
    lesson_ids: [],
  });
}

/** T1 steps with no Jev question: plan.md states the need, so code runs it if the family allows it, else asks. */
function planFact(step: StepId, input: DialInput, place: string | null): DecisionRecord {
  const action = applyLessons(step, actionOf(step, input, place), input);
  return effectiveAllowAuto(input.config, input.needs).includes(step) ? auto(step, input, "plan_fact", null, action) : ask(step, input, "not_allowed_by_plan", null, action);
}

/** T1/T2 steps Jev judges: the bands, graduation, the T2 drill rule, allow_auto, none_fits and demoting lessons. */
function judged(step: StepId, input: DialInput, place: string | null): DecisionRecord {
  const action = applyLessons(step, actionOf(step, input, place), input);
  const p = validP(input.p);
  if (p === null) return ask(step, input, "unsure_band", null, action);
  const j: Judged = { p, judgment: input.judgment, stats: statsRecord(input.stats) };
  if (p < DIAL.lo) return skip(step, input, "below_threshold", j);
  if (p <= DIAL.hi) return ask(step, input, "unsure_band", j, action);
  if (p < DIAL.tau) return ask(step, input, "below_tau", j, action);
  if (!isGraduated(input.stats)) return ask(step, input, "not_graduated", j, action);
  if (STEPS[step].tier === "T2" && j.stats!.drill_k < DIAL.t2MinDrills) return ask(step, input, "needs_drills", j, action);
  if (!effectiveAllowAuto(input.config, input.needs).includes(step)) return ask(step, input, "not_allowed_by_plan", j, action);
  const noneFits = validP(input.none_fits ?? null);
  if (noneFits !== null && noneFits > DIAL.hi) return ask(step, input, "no_fit", j, action);
  const demote = lessonsOf(step, input.lessons).find((l) => l.fix === "demote_step");
  if (demote) return ask(step, input, "not_graduated", j, action, [demote.id]);
  return auto(step, input, "graduated", j, action);
}

// ---------------------------------------------------------------------------------------------
// The action each step performs, and its recipients
// ---------------------------------------------------------------------------------------------

function actionOf(step: StepId, input: DialInput, place: string | null): Action {
  const n = input.needs.needs;
  const first = input.needs.on_call[0]!;
  const act = (template_id: TemplateId, slots: PageSlots, to: RoleId[]): Action => ({ template_id, slots, to, lesson_ids: [] });
  switch (step) {
    case "notify_relative":
      return act("notify_relative", { place: place!, with_role: first }, [...input.needs.notify]);
    case "pharmacy_lookup":
    case "parking_info":
      return act("logistics_ready", { need: NEED_FOR[step]!, place: place! }, [first]);
    case "pet_care":
      return act("pet_care", { time: n.pet_care_by! }, [helperFor(step, input)]);
    case "school_pickup":
      return act("school_pickup", { time: n.school_pickup_by! }, [helperFor(step, input)]);
    case "overnight_bag":
      return act("overnight_bag", { place: place! }, [helperFor(step, input)]);
    case "tell_employer":
    case "tell_school":
      return act("reminder", { step }, [first]);
    case "page_on_call":
    case "hotel_for_relative":
      throw new RangeError(`${step} has no desk action page`);
  }
}

/**
 * T2 recipient: the first role in DeskConfig.roles whose `can` covers the need, skipping on_call[0] (who is with the
 * patient). With nobody able, the next person on call; with nobody else at all, on_call[0].
 */
function helperFor(step: StepId, input: DialInput): RoleId {
  const first = input.needs.on_call[0]!;
  const ability = ABILITY_FOR[step]!;
  const able = input.config.roles.find((r) => r.role !== first && r.can.includes(ability));
  return able?.role ?? input.needs.on_call.find((r) => r !== first) ?? first;
}

/**
 * Backups from lessons. A lesson counts for a step when it is about that step or about paging (page_on_call), its
 * issue says the role did not answer (UNANSWERED) and its fix asks for someone else as well (BACKUP_FIXES). It changes
 * the action when its role is one of the action's own recipients (role "any": the first one): that recipient's backup
 * joins `to` once, and every lesson that asked for it is cited. ask_declined (fix none) and slow_ack (page_earlier)
 * change nothing: the role did answer. Backups are never chained: a backup's own lessons add nobody.
 */
function applyLessons(step: StepId, action: Action, input: DialInput): Action {
  const relevant = [...lessonsOf(step, input.lessons), ...lessonsOf("page_on_call", input.lessons)].filter((l) => UNANSWERED.has(l.issue) && BACKUP_FIXES.has(l.fix));
  const to = [...action.to];
  const cited: string[] = [];
  for (const role of action.to) {
    const why = relevant.filter((l) => (l.role ?? action.to[0]) === role);
    const backup = why.length ? backupFor(role, step, to, input) : null;
    if (!backup || to.length >= 8) continue;
    to.push(backup);
    cited.push(...why.map((l) => l.id));
  }
  return { ...action, to, lesson_ids: unique(cited) };
}

/**
 * Who backs up `role`. Never on_call[0], the role itself or someone already paged; null when nobody qualifies (then
 * nothing is added and nothing is cited).
 *  - notify_relative (its recipients are relatives to inform): any family role. Relatives not on call tonight come
 *    first (a lesson about not answering breaks the tie among them, then the config order), then tonight's on-call
 *    roles in on-call order.
 *  - every other step: only tonight's on-call roles (needs.on_call), in on-call order, so for on_call[0] that is
 *    on_call[1], then on_call[2]. A notify-only relative is never paged for an on-call task (D27). A T2 step adds
 *    only a role whose `can` covers it.
 */
function backupFor(role: RoleId, step: StepId, to: readonly RoleId[], input: DialInput): RoleId | null {
  const onCall = input.needs.on_call;
  const free = (r: RoleId) => r !== onCall[0] && r !== role && !to.includes(r);
  if (step === "notify_relative") {
    const silent = new Set(input.lessons.filter((l) => l.role !== null && UNANSWERED.has(l.issue)).map((l) => l.role));
    const rank = (r: RoleId, i: number): number[] => (onCall.includes(r) ? [1, onCall.indexOf(r), 0, i] : [0, 0, silent.has(r) ? 1 : 0, i]);
    const pool = input.config.roles.map((r, i) => ({ role: r.role, rank: rank(r.role, i) })).filter((r) => free(r.role));
    pool.sort((a, b) => compareRanks(a.rank, b.rank));
    return pool[0]?.role ?? null;
  }
  const ability = ABILITY_FOR[step];
  const able = (r: RoleId) => !ability || (input.config.roles.find((x) => x.role === r)?.can.includes(ability) ?? false);
  return onCall.find((r) => free(r) && able(r)) ?? null;
}

function compareRanks(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** The step's own lessons, strongest first; ties by id so the result is deterministic. */
function lessonsOf(step: StepId, lessons: readonly Lesson[]): Lesson[] {
  return lessons.filter((l) => l.step === step).sort((a, b) => b.strength - a.strength || (a.id < b.id ? -1 : 1));
}

// ---------------------------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------------------------

/**
 * Decision stats: the Wilson bound floored to 4 decimals, so a rounded record never overstates graduation, and clamped
 * at 0 (for k = 0 the formula can return -1e-17).
 */
function statsRecord(s: DialStep | null): NonNullable<DecisionRecord["stats"]> {
  const n = Math.max(0, s?.n ?? 0);
  const k = Math.min(n, Math.max(0, s?.k ?? 0));
  const drillN = Math.max(0, s?.drill_n ?? 0);
  const lb95 = Math.max(0, Math.floor(wilsonLowerBound(k, n) * 1e4) / 1e4);
  return { n, k, lb95, tau: DIAL.tau, drill_n: drillN, drill_k: Math.min(drillN, Math.max(0, s?.drill_k ?? 0)) };
}

function validP(p: number | null | undefined): number | null {
  return typeof p === "number" && p >= 0 && p <= 1 ? p : null;
}

function unique(xs: readonly string[]): string[] {
  return [...new Set(xs)].slice(0, 4);
}
