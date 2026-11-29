/**
 * Break Glass build contracts, v2.1 (v2 plus the pass-1 contract sync: additive fields, the measured gateway_list and
 * privileges fixes; BUILD_SPEC §9 D32–D43). FROZEN for the parallel build (owner: the architect).
 *
 * Every shape that crosses a process boundary (door, glass, desk, UI, CLI) or a workstream boundary
 * lives here, as a TypeScript type AND a JSON-schema object with a validator. Builders import from
 * this file and never redefine these shapes. A builder who needs a new cross-boundary field keeps it
 * inside their own module and flags it in their report; only the architect edits this file.
 *
 * Spec: docs/BUILD_SPEC.md (v2; §9 "Decisions from spikes" says what changed and why).
 * Tests: test/contracts.test.ts. Shared airlock reader/writer: src/shared/airlock-io.ts.
 * The type-only import from src/partners/jev.ts below freezes those six exported types (W3 may add, not change).
 *
 * String grades (enforced by freeTextViolations()):
 *   airlock  enum, const, or an AIRLOCK_PATTERNS pattern with maxLength ≤ 64. No free text.
 *            Everything that leaves the glass, everything the desk receives, every decision and
 *            every page slot is airlock grade.
 *   display  bounded printable text (no control characters, no < or >), from the web or the family
 *            config. Drill page only: never paged, never sent to the glass or the desk.
 *   free     family-authored text (the Ask-the-binder question). Door → glass only, held in RAM.
 */
import { typesOf, validate, validator, type Checked, type JsonSchema, type Validator } from "../core/schema.ts";
import type { Content, FanoutOptions, FanoutResult, JudgeOptions, Judgment, QuestionSet } from "../partners/jev.ts";

export type { Checked, JsonSchema, Validator } from "../core/schema.ts";

export const CONTRACTS_VERSION = "2.1.0";

// =============================================================================================
// 1. Enumerations
// =============================================================================================

export const BG_MODES = ["dev", "prod"] as const;
export type BgMode = (typeof BG_MODES)[number];

/**
 * real  a real emergency on the family's binder ("Family Binder", bgx-glass-r-, emergency pages).
 * drill a family drill on the family's binder (bgx-glass-r-, DRILL pages at priority 0, 60 min max).
 * demo  a public demo on the synthetic Demo Family ("Demo Family", bgx-glass-d-, DRILL pages, public UI).
 * MODE_RULES (§4) holds everything that differs by mode.
 */
export const INCIDENT_MODES = ["real", "drill", "demo"] as const;
export type IncidentMode = (typeof INCIDENT_MODES)[number];

export const SIDES = ["door", "glass", "desk"] as const;
export type Side = (typeof SIDES)[number];

/** Generic role slots. The family config maps each slot it uses to a person; the airlock only ever carries the slot. */
export const ROLE_IDS = [
  "self",
  "spouse",
  "parent_b",
  "child_a",
  "child_b",
  "child_c",
  "child_d",
  "sibling_a",
  "sibling_b",
  "aunt",
  "uncle",
  "cousin",
  "grandchild",
  "neighbor",
  "friend",
  "caregiver",
] as const;
export type RoleId = (typeof ROLE_IDS)[number];

/** What a relative can take on, used by the desk to pick recipients for T2 steps. */
export const ABILITIES = ["pets", "school", "overnight_bag"] as const;
export type Ability = (typeof ABILITIES)[number];

export const PLACE_KINDS = ["home", "hosp", "pharm", "clinic", "school", "work", "vet", "hotel", "parking", "transit"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

/** Picked on the scan page (optional). */
export const SITUATIONS = ["er_visit", "admitted", "fall_at_home", "power_outage", "unknown"] as const;
export type Situation = (typeof SITUATIONS)[number];

/** The desk's Jev playbook choice (plus a "none fits" noul). */
export const PLAYBOOKS = ["er_visit", "admitted", "fall_at_home", "power_outage"] as const;
export type Playbook = (typeof PLAYBOOKS)[number];

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const TIERS = ["T0", "T1", "T2", "T3", "TM"] as const;
export type Tier = (typeof TIERS)[number];

export const DECISIONS = ["auto", "ask", "skip"] as const;
export type Decision = (typeof DECISIONS)[number];

export const REASON_CODES = [
  "pre_authorized", // T0: the scan + PIN authorized it
  "plan_fact", // T1 steps with no Jev question: plan.md states the need and the family allows the step
  "graduated", // AUTO: graduated and p ≥ τ
  "not_graduated",
  "below_tau", // hi < p < τ
  "unsure_band", // lo ≤ p ≤ hi: always ASK
  "below_threshold", // p < lo: skip
  "not_needed", // hard facts say no (e.g. no school pickup today)
  "not_allowed_by_plan", // plan.md does not list the step under "Agent may do alone"
  "needs_drills", // T2 without enough drill verdicts
  "always_ask", // T3
  "money", // TM: only a tap in Link approves
  "no_fit", // the "none fits" noul fired
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const VERDICTS = ["yes", "no", "timeout"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** The 30 logistics needs (also the M7 Apify eval set). */
export const NEED_KINDS = [
  "pharmacy_24h",
  "parking",
  "cafeteria_hours",
  "visiting_hours",
  "er_wait",
  "hotel_near",
  "pet_boarding",
  "dog_walker",
  "taxi",
  "rideshare_pickup",
  "ev_charging",
  "atm",
  "grocery_24h",
  "food_delivery",
  "laundromat",
  "phone_charger",
  "wheelchair_rental",
  "medical_supply",
  "urgent_care",
  "chapel",
  "interpreter_service",
  "notary",
  "locksmith",
  "childcare_dropin",
  "transit_route",
  "airport_shuttle",
  "florist",
  "post_office",
  "gas_station_24h",
  "public_restroom",
] as const;
export type NeedKind = (typeof NEED_KINDS)[number];

export const NEED_LABELS: Readonly<Record<NeedKind, string>> = {
  pharmacy_24h: "A 24-hour pharmacy",
  parking: "Parking",
  cafeteria_hours: "Cafeteria hours",
  visiting_hours: "Visiting hours",
  er_wait: "ER wait times",
  hotel_near: "A hotel",
  pet_boarding: "Pet boarding",
  dog_walker: "A dog walker",
  taxi: "A taxi",
  rideshare_pickup: "A rideshare pickup point",
  ev_charging: "EV charging",
  atm: "An ATM",
  grocery_24h: "A 24-hour grocery",
  food_delivery: "Food delivery",
  laundromat: "A laundromat",
  phone_charger: "A phone charger",
  wheelchair_rental: "Wheelchair rental",
  medical_supply: "A medical supply store",
  urgent_care: "Urgent care",
  chapel: "A chapel",
  interpreter_service: "An interpreter service",
  notary: "A notary",
  locksmith: "A locksmith",
  childcare_dropin: "Drop-in childcare",
  transit_route: "A transit route",
  airport_shuttle: "An airport shuttle",
  florist: "A florist",
  post_office: "A post office",
  gas_station_24h: "A 24-hour gas station",
  public_restroom: "A public restroom",
};

export const ISSUE_CODES = ["slow_ack", "no_ack", "escalated", "ask_declined", "ask_timeout", "auto_reverted", "wrong_order", "page_failed"] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];
export const FIX_CODES = ["page_earlier", "page_next_first", "add_backup", "ask_earlier", "keep_auto", "demote_step", "none"] as const;
export type FixCode = (typeof FIX_CODES)[number];

/** Local models the glass may run (M5 picks one). Default: qwen3:4b-instruct (docs/facts/llm.md). */
export const MODEL_IDS = ["qwen3:4b-instruct", "qwen3:1.7b", "gemma3:4b", "llama3.2:3b"] as const;
export type ModelId = (typeof MODEL_IDS)[number];
export const EMBED_MODEL = "nomic-embed-text";

/**
 * Scripted human edits a demo may trigger in the fake Box (W6 provides their content).
 * ada_first_tonight reorders plan.md's "## On call" list from Ben #1, Ada #2 to Ada #1, Ben #2 (the Ada beat).
 */
export const FAKE_EDIT_IDS = ["ada_first_tonight", "mom_new_med_note", "ben_approves_proposal"] as const;
export type FakeEditId = (typeof FAKE_EDIT_IDS)[number];

/**
 * Phases a glass status can report. There is no phase for "no incident.json yet": every glass_out envelope carries the
 * incident id, so a glass whose incident.json is missing or not JSON has no id to write under and writes nothing. The
 * door's birth deadline (BUILD_SPEC §6, 60 s) turns that silence into a failed incident. An incident.json that parses but
 * fails its checks still gets failed/incident_invalid. (v2's "waiting_incident" could never be sent; dropped in v2.1.)
 */
export const GLASS_PHASES = [
  "booting",
  "self_check",
  "locked",
  "mounting",
  "mounted",
  "er_sheet",
  "steady",
  "resolving",
  "resolved",
  "expired", // the glass reached incident.limits.max_age_s: it wiped /dev/shm/bg, released its hold and exited
  "failed",
] as const;
export type GlassPhase = (typeof GLASS_PHASES)[number];

export const MODEL_STATES = ["off", "waiting", "receiving", "verifying", "loading", "ready", "failed"] as const;
export type ModelState = (typeof MODEL_STATES)[number];

export const GLASS_ERRORS = [
  "egress_unlocked", // the self-check resolved a public name: the binder is NOT read
  "incident_invalid",
  "box_unreachable",
  "binder_root_missing",
  "binder_too_large",
  "render_failed",
  "box_write_failed",
  "model_sha_mismatch",
  "model_failed",
  "answer_failed",
] as const;
export type GlassError = (typeof GLASS_ERRORS)[number];

export const BINDER_ROOTS = ["Family Binder", "Demo Family"] as const;
export type BinderRoot = (typeof BINDER_ROOTS)[number];
export const BINDER_ROOT_FOR: Readonly<Record<IncidentMode, BinderRoot>> = { real: "Family Binder", drill: "Family Binder", demo: "Demo Family" };

export const PAGER_BACKENDS = ["webphones", "pushover"] as const;
export type PagerBackend = (typeof PAGER_BACKENDS)[number];
export const BOX_BACKENDS = ["fake", "gateway"] as const;
export type BoxBackend = (typeof BOX_BACKENDS)[number];
export const JEV_BACKENDS = ["fixtures", "live"] as const;
export type JevBackend = (typeof JEV_BACKENDS)[number];
export const SHELF_BACKENDS = ["off", "registry-phase", "push"] as const;
export type ShelfBackend = (typeof SHELF_BACKENDS)[number];
export const TRANSPORTS = ["cli", "token"] as const;
export type TransportKind = (typeof TRANSPORTS)[number];
/** Link Agent Payments: "off" until the connector is added. TM decisions then send money_ask (no Link call). */
export const LINK_BACKENDS = ["off", "live"] as const;
export type LinkBackend = (typeof LINK_BACKENDS)[number];

// =============================================================================================
// 2. Steps, autonomy dial constants, page templates, timeline events
// =============================================================================================

export const STEP_IDS = [
  "page_on_call",
  "notify_relative",
  "pharmacy_lookup",
  "parking_info",
  "pet_care",
  "school_pickup",
  "overnight_bag",
  "tell_employer",
  "tell_school",
  "hotel_for_relative",
] as const;
export type StepId = (typeof STEP_IDS)[number];

export const TEMPLATE_IDS = [
  "incident_open",
  "escalation",
  "er_sheet_ready",
  "on_call_changed",
  "roster_confirm",
  "notify_relative",
  "ask_yes_no",
  "auto_done",
  "pet_care",
  "school_pickup",
  "overnight_bag",
  "logistics_ready",
  "reminder",
  "link_request",
  "money_ask",
  "resolved",
  "lockout_alert",
  "glass_lingered",
] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface StepDef {
  readonly tier: Tier;
  /**
   * Jev noul asked by the desk. null: no judgment. For T1 steps that means plan.md states the need as a fact
   * (pharmacy_tonight, parking) and code decides (reason "plan_fact"); Jev is kept for genuinely uncertain calls.
   */
  readonly noul: string | null;
  /** The page the door sends when the step is performed (AUTO, or after an ASK is answered yes). */
  readonly action_template: TemplateId;
  /** Plain words used in {step_label}. May contain {subject} only. */
  readonly label: string;
}

/** Desk steps. page_on_call is the door's own T0 step at scan time; the desk never emits it. */
export const STEPS: Readonly<Record<StepId, StepDef>> = {
  page_on_call: { tier: "T0", noul: null, action_template: "incident_open", label: "page the on-call list" },
  notify_relative: { tier: "T1", noul: "notify_relative_tonight", action_template: "notify_relative", label: "tell the rest of the family tonight" },
  pharmacy_lookup: { tier: "T1", noul: null, action_template: "logistics_ready", label: "find a 24-hour pharmacy near the hospital" },
  parking_info: { tier: "T1", noul: null, action_template: "logistics_ready", label: "look up parking at the hospital" },
  pet_care: { tier: "T2", noul: "pet_care_needed", action_template: "pet_care", label: "ask someone to look after the pets" },
  school_pickup: { tier: "T2", noul: "school_pickup_needed", action_template: "school_pickup", label: "ask someone to do school pickup" },
  overnight_bag: { tier: "T2", noul: "overnight_stay_likely", action_template: "overnight_bag", label: "ask someone to bring an overnight bag" },
  tell_employer: { tier: "T3", noul: null, action_template: "reminder", label: "remind you to tell {subject}'s employer" },
  tell_school: { tier: "T3", noul: null, action_template: "reminder", label: "remind you to tell the school" },
  hotel_for_relative: { tier: "TM", noul: "hotel_needed", action_template: "link_request", label: "request a hotel through Link" },
};

/**
 * Autonomy dial. p is Jev's P(yes) for the step's noul.
 *   p < lo → skip · lo ≤ p ≤ hi → ASK (always) · hi < p < τ → ASK · p ≥ τ → AUTO only if graduated.
 * Graduated: among family-labeled judgments of the step with p ≥ τ, n ≥ minN and
 * wilsonLowerBound(k, n) ≥ target. NOTE: at target 0.90 this needs ≥ 35 labels all "yes"
 * (35/35 → 0.901, 34/34 → 0.898). One "no" in 40 kills it (39/40 → 0.871), so the graduation deck is ONE
 * 70-item deck for notify_relative (68/70 → 0.902 still graduates); the other 80 labels calibrate.
 * T2 also needs ≥ t2MinDrills drill verdicts of "yes" (stats.drill_k). T3 and TM never run AUTO.
 */
export const DIAL = { lo: 0.3, hi: 0.7, tau: 0.85, target: 0.9, minN: 30, z: 1.96, t2MinDrills: 3 } as const;

/** Wilson score interval lower bound for k successes in n trials. 0 when n = 0. */
export function wilsonLowerBound(k: number, n: number, z: number = DIAL.z): number {
  if (!(n > 0)) return 0;
  if (k < 0 || k > n) throw new RangeError(`wilsonLowerBound: need 0 ≤ k ≤ n, got k=${k}, n=${n}`);
  const p = k / n;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
}

export const SLOT_NAMES = ["rank", "place", "local_time", "role", "with_role", "minutes", "step", "time", "need", "amount_usd", "order"] as const;
export type SlotName = (typeof SLOT_NAMES)[number];

/** Slot values. Every slot is airlock grade: enums, small ints, HH:MM times, role ids, place ids. */
export interface PageSlots {
  rank?: number;
  place?: string;
  local_time?: string;
  role?: RoleId;
  with_role?: RoleId;
  minutes?: number;
  step?: StepId;
  time?: string;
  need?: NeedKind;
  amount_usd?: number;
  /** An on-call order, #1 first (roster_confirm). */
  order?: RoleId[];
}

export interface TemplateDef {
  readonly text: string;
  /** Exactly these slots, all required. */
  readonly slots: readonly SlotName[];
  /** "emergency" = Pushover priority 2 in a real incident (priority 0 in drills). */
  readonly priority: "emergency" | "normal";
  /** Carries an ack link and is tracked for escalation. */
  readonly ack: boolean;
}

/**
 * Fixed page templates. Placeholders:
 *   context  {prefix} ("DRILL · " in drills and demos, "" otherwise), {subject}, {incident_id},
 *            links: {ack_url}, {yes_url}, {no_url}, {info_url}, {incident_url}, {sheet_url}
 *   raw slot {rank} {local_time} {minutes} {time} {amount_usd}
 *   derived  {place_name} ← place · {role_name} ← role · {with_role_name} ← with_role · {step_label} ← step ·
 *            {need_label} ← need · {order_names} ← order
 * Rendered text must be ≤ PAGE_MAX_CHARS (Pushover's limit). The copy shown on the UI is rendered with
 * renderPageCopy(): every link becomes "[link]", so no signed link ever reaches a public stream (I-26).
 */
export const PAGE_TEMPLATES: Readonly<Record<TemplateId, TemplateDef>> = {
  incident_open: {
    text: "{prefix}{subject} → {place_name}. You're #{rank} on call ({local_time}). Ack: {ack_url} · Incident: {incident_url}",
    slots: ["rank", "place", "local_time"],
    priority: "emergency",
    ack: true,
  },
  escalation: {
    text: "{prefix}{role_name} hasn't answered for {minutes} min, so you're next. Ack: {ack_url}",
    slots: ["role", "minutes"],
    priority: "emergency",
    ack: true,
  },
  er_sheet_ready: {
    text: "{prefix}The ER sheet for {subject} is in Box: {sheet_url}",
    slots: [],
    priority: "normal",
    ack: false,
  },
  on_call_changed: {
    text: "{prefix}plan.md changed: you're now #{rank} on call for {subject} ({place_name}). Ack: {ack_url}",
    slots: ["rank", "place"],
    priority: "emergency",
    ack: true,
  },
  roster_confirm: {
    text: "{prefix}{role_name} edited plan.md. Is the on-call order now {order_names}? Yes: {yes_url} · No: {no_url}",
    slots: ["role", "order"],
    priority: "normal",
    ack: false,
  },
  notify_relative: {
    text: "{prefix}{subject} is at {place_name}. {with_role_name} is with them. Nothing is needed from you tonight.",
    slots: ["place", "with_role"],
    priority: "normal",
    ack: false,
  },
  ask_yes_no: { text: "{prefix}May I {step_label}? Yes: {yes_url} · No: {no_url}", slots: ["step"], priority: "normal", ack: false },
  auto_done: { text: "{prefix}Done automatically: {step_label}. This step earned it in drills.", slots: ["step"], priority: "normal", ack: false },
  pet_care: { text: "{prefix}Can you look after the pets by {time}? Yes: {yes_url} · No: {no_url}", slots: ["time"], priority: "normal", ack: false },
  school_pickup: { text: "{prefix}Can you do school pickup by {time}? Yes: {yes_url} · No: {no_url}", slots: ["time"], priority: "normal", ack: false },
  overnight_bag: {
    text: "{prefix}Can you bring an overnight bag to {place_name}? Yes: {yes_url} · No: {no_url}",
    slots: ["place"],
    priority: "normal",
    ack: false,
  },
  logistics_ready: { text: "{prefix}{need_label} near {place_name}: {info_url}", slots: ["need", "place"], priority: "normal", ack: false },
  reminder: { text: "{prefix}Reminder: {step_label} when you can.", slots: ["step"], priority: "normal", ack: false },
  link_request: {
    text: "{prefix}I asked Link to hold up to ${amount_usd} for a hotel for {role_name}. Only a tap in the Link app can approve it.",
    slots: ["role", "amount_usd"],
    priority: "normal",
    ack: false,
  },
  /** TM while Link is not connected (BG_LINK=off): honest, and nothing is requested. */
  money_ask: {
    text: "{prefix}A hotel for {role_name} (up to ${amount_usd}) may help tonight. Link isn't connected, so nothing was requested or paid.",
    slots: ["role", "amount_usd"],
    priority: "normal",
    ack: false,
  },
  resolved: {
    text: "{prefix}Resolved. The glass computer for {subject} was deleted after {minutes} min. The postmortem is in Box.",
    slots: ["minutes"],
    priority: "normal",
    ack: false,
  },
  lockout_alert: {
    text: "Someone entered a wrong PIN 5 times on the fridge card ({local_time}). The door is locked for an hour. Nothing was opened.",
    slots: ["local_time"],
    priority: "emergency",
    ack: false,
  },
  glass_lingered: {
    text: "{prefix}A glass computer outlived its limit and was deleted after {minutes} min.",
    slots: ["minutes"],
    priority: "normal",
    ack: false,
  },
};

export const PAGE_MAX_CHARS = 1024;
export const URL_KEYS = ["ack_url", "yes_url", "no_url", "info_url", "incident_url", "sheet_url"] as const;
export type UrlKey = (typeof URL_KEYS)[number];
export const PAGE_CONTEXT_KEYS = ["prefix", "subject", "incident_id", ...URL_KEYS] as const;
export type PageContextKey = (typeof PAGE_CONTEXT_KEYS)[number];
/** What a link placeholder becomes in the UI copy of a page (renderPageCopy). */
export const LINK_STANDIN = "[link]";
/** Derived placeholder → the slot it reads. */
export const DERIVED_PLACEHOLDERS: Readonly<Record<string, SlotName>> = {
  place_name: "place",
  role_name: "role",
  with_role_name: "with_role",
  step_label: "step",
  need_label: "need",
  order_names: "order",
};
export const RAW_SLOT_PLACEHOLDERS: readonly SlotName[] = ["rank", "local_time", "minutes", "time", "amount_usd"];
export const DRILL_PREFIX = "DRILL · ";

/**
 * Pushover parameters (VERIFIED in pushover.net/api; priority 2 through the gateway is UNVERIFIED).
 * Priority 2 (receipts, Pushover's own retry) only for an emergency template in a REAL incident. Drill and demo pages
 * are priority 0, which Pushover never repeats, so the door re-sends an unacked drill page itself every
 * drillReRingS, at most drillReRings times. Every incident is capped at pageCap pages in total.
 */
export const PUSHOVER = {
  emergency: { priority: 2, retry: 60, expire: 1800 },
  normal: { priority: 0 },
  maxChars: 1024,
  drillReRingS: 60,
  drillReRings: 5,
  pageCap: 60,
} as const;

export const EVENT_TYPES = [
  "incident_opened",
  "page_sent",
  "page_acked",
  "page_escalated",
  "glass_born",
  "egress_locked",
  "er_sheet_written",
  "plan_changed",
  "roster_updated",
  "decision_auto",
  "ask_sent",
  "ask_answered",
  "logistics_found",
  "model_ready",
  "question_asked",
  "question_answered",
  "lessons_kept",
  "resolve_requested",
  "postmortem_written",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_FIELDS = ["role", "step", "need", "place", "latency_s", "verdict", "count"] as const;
export type EventField = (typeof EVENT_FIELDS)[number];

/** Fields each event type must carry (others are optional). */
export const EVENT_REQUIRED: Readonly<Record<EventType, readonly EventField[]>> = {
  incident_opened: [],
  page_sent: ["role"],
  page_acked: ["role", "latency_s"],
  page_escalated: ["role"],
  glass_born: [],
  egress_locked: [],
  er_sheet_written: ["latency_s"],
  plan_changed: ["role"],
  roster_updated: [],
  decision_auto: ["step"],
  ask_sent: ["role", "step"],
  ask_answered: ["role", "step", "verdict"],
  logistics_found: ["need", "place"],
  model_ready: [],
  question_asked: [],
  question_answered: [],
  lessons_kept: ["count"],
  resolve_requested: [],
  postmortem_written: [],
};

/**
 * One line per timeline event, rendered identically by the glass (into Box) and the door (for the UI).
 * Placeholders: {time} (HH:MM:SS in the family's time zone), {mode_label} ("Emergency" | "Drill" | "Demo drill"),
 * {role_name}, {step_label}, {need_label}, {place_name}, {latency_s}, {verdict}, {count}.
 */
export const EVENT_TEXT: Readonly<Record<EventType, string>> = {
  incident_opened: "{time} · {mode_label} opened from the fridge card.",
  page_sent: "{time} · Paged {role_name}.",
  page_acked: "{time} · {role_name} acknowledged after {latency_s} s.",
  page_escalated: "{time} · {role_name} hadn't answered, so the next person was paged.",
  glass_born: "{time} · The glass computer was created. It can read the binder and reach nothing else.",
  egress_locked: "{time} · Its internet access was locked from outside and read back.",
  er_sheet_written: "{time} · ER sheet written by code from verified records, {latency_s} s after the scan.",
  plan_changed: "{time} · {role_name} edited plan.md.",
  roster_updated: "{time} · The on-call order was updated from plan.md.",
  decision_auto: "{time} · Done automatically: {step_label}.",
  ask_sent: "{time} · Asked {role_name}: may I {step_label}?",
  ask_answered: "{time} · {role_name} answered {verdict}: {step_label}.",
  logistics_found: "{time} · Found: {need_label} near {place_name}.",
  model_ready: "{time} · The local model is ready on this computer.",
  question_asked: "{time} · Someone asked the binder a question.",
  question_answered: "{time} · The local model answered it in answers/.",
  lessons_kept: "{time} · {count} lessons kept for next time.",
  resolve_requested: "{time} · The emergency was marked resolved.",
  postmortem_written: "{time} · Postmortem written.",
};

/** `Incidents/<id>/NNN-<type-with-hyphens>.md`, e.g. 7 + page_acked → "007-page-acked.md". */
export function timelineFileName(n: number, type: EventType): string {
  if (!Number.isInteger(n) || n < 1 || n > 999) throw new RangeError(`timeline event number ${n} not in 1..999`);
  return `${String(n).padStart(3, "0")}-${type.replaceAll("_", "-")}.md`;
}

// =============================================================================================
// 3. Patterns and schema builders
// =============================================================================================

/** Airlock-grade patterns: anchored, fixed alphabet, bounded length. Only these may type an airlock string. */
export const PATTERNS = {
  isoUtc: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z$",
  date: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
  hhmm: "^([01][0-9]|2[0-3]):[0-5][0-9]$",
  incidentId: "^[0-9]{4,6}$",
  placeId: "^(home|(hosp|pharm|clinic|school|work|vet|hotel|parking|transit)_[0-9]{2})$",
  qId: "^q[0-9]{2}$",
  /** "p-<incident>-NNN", or "p-sys-NNN" for pages outside an incident (lockout_alert, glass_lingered). */
  pageId: "^p-([0-9]{4,6}|sys)-[0-9]{3,6}$",
  decisionId: "^d-[0-9]{4,6}-[0-9]{3}$",
  queryId: "^l-[0-9]{4,6}-[0-9]{3}$",
  deckId: "^deck-[0-9]{2}$",
  itemId: "^i-[0-9]{2}-[0-9]{3}$",
  namespace: "^(demo|fam-[a-z0-9]{4,12})$",
  sha256: "^[0-9a-f]{64}$",
  /** Loose on purpose: the live Jev model string is UNMEASURED (jev-1.14.0, jev-latest, dated ids…). */
  jevModel: "^(jev-[a-z0-9][a-z0-9._-]{0,30}|fixtures)$",
  /** Box file ids are numeric strings. ≤ 20 digits ≈ 66 bits, named in the covert-channel budget (BUILD_SPEC §3.2). */
  boxFileId: "^[0-9]{1,20}$",
  /** lesson:<step>:<role|any>:<issue> (BUILD_SPEC §5 W3). */
  lessonId: "^lesson:[a-z_]{2,24}:[a-z_]{2,16}:[a-z_]{2,16}$",
  /** Airlock writer epoch: 9 base36 chars of the writer's start time in ms + 3 random base36 chars (time-ordered). */
  epoch: "^[0-9a-z]{12}$",
} as const;
export type PatternName = keyof typeof PATTERNS;
export const AIRLOCK_PATTERNS: ReadonlySet<string> = new Set(Object.values(PATTERNS));

/** Patterns for non-airlock strings (config, display, free text, tokens). */
export const TEXT_PATTERNS = {
  display: "^[^\\u0000-\\u001F\\u007F<>]+$",
  /** Display text that carries no link (UI copies of pages: no signed link may reach a stream). */
  displayNoUrl: "^(?!.*://)[^\\u0000-\\u001F\\u007F<>]+$",
  /** A connector connection id from /v1/gateway/list (config grade). */
  connectionId: "^[A-Za-z0-9_-]{8,40}$",
  free: "^[^\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]+$",
  slug: "^[a-z][a-z0-9_]{1,15}$",
  familyId: "^(demo|fam-[a-z0-9]{4,12})$",
  tz: "^[A-Za-z]+(/[A-Za-z0-9_+-]+){0,2}$",
  url: "^https?://[^\\s<>\"]{3,300}$",
  https: "^https://[^\\s<>\"]{3,300}$",
  capability: "^[A-Za-z0-9_-]{22}$",
  pin: "^[0-9]{4,8}$",
  token: "^[A-Za-z0-9_-]{8,600}\\.[A-Za-z0-9_-]{43}$",
  argon2: "^\\$argon2id\\$[A-Za-z0-9$=,+/.-]{20,200}$",
  pushoverUser: "^[A-Za-z0-9]{30}$",
  /** Pushover device names (pushover.net/api: 1-25 of A-Z a-z 0-9 _ -), one or up to 4 joined by commas, as `device` takes them. */
  pushoverDevice: "^[A-Za-z0-9_-]{1,25}(,[A-Za-z0-9_-]{1,25}){0,3}$",
  boxUserId: "^[A-Za-z0-9_-]{1,40}$",
  /** On-page and joined phones: "ph-" + 4-12 lowercase base36 chars. */
  phoneId: "^ph-[0-9a-z]{4,12}$",
  shelfPath: "^(runtime|models)/[A-Za-z0-9._-]+(/[A-Za-z0-9._:-]+){0,8}$",
  spriteName: "^[a-z][a-z0-9-]{1,62}$",
  apifyId: "^[A-Za-z0-9]{8,32}$",
  actorName: "^[A-Za-z0-9_.-]{1,64}/[A-Za-z0-9_.-]{1,64}$",
  gitSha: "^[0-9a-f]{7,40}$",
  metricKey: "^[a-z0-9_.]{1,64}$",
  binderPath: "^[^\\u0000-\\u001F\\u007F\\\\]{1,240}$",
} as const;
export type TextPatternName = keyof typeof TEXT_PATTERNS;

export const RE = {
  incidentId: new RegExp(PATTERNS.incidentId),
  placeId: new RegExp(PATTERNS.placeId),
  hhmm: new RegExp(PATTERNS.hhmm),
  isoUtc: new RegExp(PATTERNS.isoUtc),
  slug: new RegExp(TEXT_PATTERNS.slug),
} as const;

/** Schema builders. Objects are closed (additionalProperties: false); every key is required unless listed optional. */
export const S = {
  enum: (values: readonly string[], extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "string", enum: values, ...extra }),
  pat: (name: PatternName, maxLength = 32): JsonSchema => ({ type: "string", pattern: PATTERNS[name], maxLength }),
  text: (name: TextPatternName, maxLength: number, minLength = 1): JsonSchema => ({
    type: "string",
    pattern: TEXT_PATTERNS[name],
    minLength,
    maxLength,
  }),
  display: (maxLength: number): JsonSchema => ({ type: "string", pattern: TEXT_PATTERNS.display, minLength: 1, maxLength, "x-grade": "display" }),
  displayNoUrl: (maxLength: number): JsonSchema => ({ type: "string", pattern: TEXT_PATTERNS.displayNoUrl, minLength: 1, maxLength, "x-grade": "display" }),
  free: (maxLength: number): JsonSchema => ({ type: "string", pattern: TEXT_PATTERNS.free, minLength: 1, maxLength, "x-grade": "free" }),
  int: (minimum: number, maximum: number): JsonSchema => ({ type: "integer", minimum, maximum }),
  num: (minimum: number, maximum: number): JsonSchema => ({ type: "number", minimum, maximum }),
  bool: (): JsonSchema => ({ type: "boolean" }),
  lit: (value: string | number | boolean): JsonSchema => ({
    type: typeof value === "string" ? "string" : typeof value === "boolean" ? "boolean" : "integer",
    const: value,
  }),
  arr: (items: JsonSchema, maxItems: number, minItems = 0, uniqueItems = false): JsonSchema => ({
    type: "array",
    items,
    maxItems,
    ...(minItems ? { minItems } : {}),
    ...(uniqueItems ? { uniqueItems: true } : {}),
  }),
  obj: (properties: Record<string, JsonSchema>, optional: readonly string[] = []): JsonSchema => ({
    type: "object",
    additionalProperties: false,
    properties,
    required: Object.keys(properties).filter((k) => !optional.includes(k)),
  }),
  nullable: (s: JsonSchema): JsonSchema => {
    const types = typesOf(s);
    return { ...s, type: [...types, "null"], ...(s.enum ? { enum: [...s.enum, null] } : {}) };
  },
  role: (): JsonSchema => ({ type: "string", enum: ROLE_IDS, "x-domain": "role" }),
  place: (): JsonSchema => ({ type: "string", pattern: PATTERNS.placeId, maxLength: 12, "x-domain": "place" }),
  iso: (): JsonSchema => ({ type: "string", pattern: PATTERNS.isoUtc, maxLength: 30 }),
  hhmm: (): JsonSchema => ({ type: "string", pattern: PATTERNS.hhmm, maxLength: 5 }),
  ms: (): JsonSchema => ({ type: "integer", minimum: 0, maximum: 86_400_000 }),
  usd: (): JsonSchema => ({ type: "number", minimum: 0, maximum: 10_000 }),
  count: (maximum = 1_000_000): JsonSchema => ({ type: "integer", minimum: 0, maximum }),
};

const ROLES = (max = 8, min = 0): JsonSchema => S.arr(S.role(), max, min, true);
const BYTES = (): JsonSchema => S.int(0, 2_000_000_000);

/**
 * Make any string display grade: control characters become spaces, < and > become ‹ and ›, runs of spaces
 * collapse, and the result is cut to `max` characters with "…". Never returns "" (an empty input gives "-").
 * Use it for everything that lands in a display field: validator issues, proof output, gateway error bodies.
 */
export function displayText(s: string, max: number): string {
  if (!(max >= 2)) throw new RangeError(`displayText max ${max} < 2`);
  const t = String(s)
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replace(/ {2,}/g, " ")
    .trim();
  if (!t) return "-";
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** Validator issues for a display field: at most 20, each displayText(·, 300). */
export function sanitizeIssues(issues: readonly string[]): string[] {
  const out = issues.slice(0, 20).map((i) => displayText(i, 300));
  if (issues.length > 20) out[19] = displayText(`(+${issues.length - 19} more) ${issues[19]}`, 300);
  return out;
}

// =============================================================================================
// 4. Names, paths, policies, guards
// =============================================================================================

export const DOOR_SPRITE = "bg-door";
export const DESK_SPRITE = "bgx-desk";
/** Dev desk host. Protected: never restored, deleted, or re-policied; its "ollama" service is never touched. */
export const DEV_DESK_SPRITE = "hg-dev";
export const PROTECTED_SPRITES: readonly string[] = [DEV_DESK_SPRITE];
/**
 * The restricted token's name prefix (MEASURED on bg-door: GET hg-dev and GET bg-door → 403 "sprite name must start
 * with 'bgx-'"). So a door on bg-door can manage glasses and bgx-desk, but NEVER hg-dev: Setup A needs bgx-desk.
 */
export const TOKEN_PREFIX = "bgx-";
/** Every glass name starts with this. The Box connector grant (applied when Box is added) is name_prefix "bgx-glass-". */
export const GLASS_ANY_PREFIX = "bgx-glass-";
/** real and drill read the family's binder, so they share the -r- prefix; demo glasses are -d-. */
export const GLASS_PREFIX: Readonly<Record<IncidentMode, string>> = { real: "bgx-glass-r-", drill: "bgx-glass-r-", demo: "bgx-glass-d-" };
export const GLASS_NAME_RE = /^bgx-glass-([rd])-([0-9]{4,6})(?:-([2-9]))?$/;
/** Test glasses created by builders: incident id "9<workstream 1-7><4 digits>", e.g. bgx-glass-d-920001 (W2). */
export const TEST_INCIDENT_RE = /^9[1-7][0-9]{4}$/;
/** Incident ids of a dev door (laptop): 800000-899999, so they never collide with bg-door's or with test glasses. */
export const DEV_INCIDENT_RE = /^8[0-9]{5}$/;

export function glassName(mode: IncidentMode, incidentId: string, attempt = 1): string {
  if (!RE.incidentId.test(incidentId)) throw new RangeError(`incident id "${incidentId}" does not match ${PATTERNS.incidentId}`);
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 9) throw new RangeError(`birth attempt ${attempt} not in 1..9`);
  return `${GLASS_PREFIX[mode]}${incidentId}${attempt > 1 ? `-${attempt}` : ""}`;
}

/** The letter says which binder the glass may read (r: the family's, d: the Demo Family); incident.json says the mode. */
export function parseGlassName(name: string): { letter: "r" | "d"; root: BinderRoot; incident_id: string; attempt: number } | null {
  const m = GLASS_NAME_RE.exec(name);
  if (!m) return null;
  const letter = m[1] as "r" | "d";
  return { letter, root: letter === "r" ? "Family Binder" : "Demo Family", incident_id: m[2]!, attempt: m[3] ? Number(m[3]) : 1 };
}

/**
 * The next incident id. Never reuses an id even when ops.db is new or restored (Box folders are Incidents/<id>/):
 *   prod  max(last + 1, 1001 + minutes since 2026-11-29T00:00Z)      → 1001..799999
 *   dev   max(last + 1, 800000 + (minutes since then) mod 99000)     → 800000..899999
 * Ids of the other kind in `last` are ignored.
 */
export const INCIDENT_EPOCH_MS = Date.UTC(2026, 10, 29, 0, 0, 0);
export function nextIncidentId(last: string | null, now: Date, kind: "prod" | "dev"): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - INCIDENT_EPOCH_MS) / 60_000));
  const floor = kind === "prod" ? 1001 + minutes : 800_000 + (minutes % 99_000);
  const lastN = last !== null && RE.incidentId.test(last) && (kind === "dev") === DEV_INCIDENT_RE.test(last) ? Number(last) : 0;
  const id = Math.max(lastN + 1, floor);
  const max = kind === "prod" ? 799_999 : 899_999;
  if (id > max) throw new RangeError(`incident id space exhausted for ${kind} (${id} > ${max})`);
  return String(id);
}

/**
 * Whose id this is: "test" (a builder's TEST_INCIDENT_RE glass), "dev" (a laptop door, DEV_INCIDENT_RE) or "prod"
 * (bg-door: every other valid id). null if it is not an incident id. bg-door and a laptop door both list every
 * bgx-glass- Sprite, so each reaps strays only in its own kind (BUILD_SPEC §2.4); nobody reaps "test".
 */
export function incidentIdKind(id: string): "prod" | "dev" | "test" | null {
  if (!RE.incidentId.test(id)) return null;
  if (TEST_INCIDENT_RE.test(id)) return "test";
  return DEV_INCIDENT_RE.test(id) ? "dev" : "prod";
}

/**
 * Where each process keeps its files on its Sprite. The dev door lives on the laptop under $BG_DOOR_HOME (default ~/.bg/door).
 * Glass: everything that can hold family text (in/, out/, the binder mirror, the fake Box and its seed) is under /dev/shm
 * (RAM). MEASURED 2026-11-29: fs/write through the API lands in the container's /dev/shm, creates sprite:sprite files
 * (dirs 0755) that a hardened service can use, and fs/delete removes them. Only code and model weights are on disk.
 */
export const PATHS = {
  bun: "/.sprite/bin/bun",
  glass: {
    root: "/home/sprite/bg",
    app: "/home/sprite/bg/app",
    bundle: "/home/sprite/bg/app/glass.js",
    shelf: "/home/sprite/bg/shelf",
    ollama: "/home/sprite/bg/ollama",
    shm: "/dev/shm/bg",
    in: "/dev/shm/bg/in",
    incident: "/dev/shm/bg/in/incident.json",
    out: "/dev/shm/bg/out",
    binder: "/dev/shm/bg/binder",
    agentHome: "/dev/shm/bg/agent",
    fakebox: "/dev/shm/bg/fakebox",
    fakeSeed: "/dev/shm/bg/seed/fakebox.seed.json",
  },
  desk: {
    root: "/home/sprite/bg-desk",
    app: "/home/sprite/bg-desk/app",
    bundle: "/home/sprite/bg-desk/app/desk.js",
    /** One DeskConfig per namespace: <config>/<namespace>.json (deskConfigPath()), generated by deskConfigFromFamily(). */
    config: "/home/sprite/bg-desk/config",
    /**
     * Label decks deployed to the desk: <decks>/<deck_id>.json, each a DeckBody (V.deck). W5 `deploy desk` copies W6's
     * demo decks here; the desk registers every deck at start and publishes it as desk_out.deck, so the door can serve it.
     */
    decks: "/home/sprite/bg-desk/decks",
    in: "/home/sprite/bg-desk/in",
    out: "/home/sprite/bg-desk/out",
    /** The door's lease on this desk (one door per desk at a time): {door, epoch, until}. */
    lease: "/home/sprite/bg-desk/in/.lease.json",
    state: "/home/sprite/bg-desk/state",
    agentHome: "/home/sprite/bg-desk/agent",
    reports: "/home/sprite/bg-desk/reports",
  },
  door: {
    root: "/home/sprite/bg-door",
    app: "/home/sprite/bg-door/app",
    state: "/home/sprite/bg-door/state",
    /** Single-door lock for this BG_DOOR_HOME: {pid, started_at}. */
    lock: "/home/sprite/bg-door/state/door.lock",
    agentHome: "/home/sprite/bg-door/agent",
    /** door.js (W5 `deploy door`); the UI's public/ directory sits beside it (the bundle resolves ./public/ at run time). */
    bundle: "/home/sprite/bg-door/app/door.js",
    /** The glass.js the door pushes to every glass (W5 deploys it; the door hashes it into incident.json). */
    glassBundle: "/home/sprite/bg-door/app/glass.js",
    /** W6's demo/binder.seed.json (synthetic), pushed to a demo glass on the fake Box after the egress read-back. */
    fakeSeed: "/home/sprite/bg-door/app/binder.seed.json",
    secrets: "/home/sprite/bg-door/secrets",
    /** MEASURED: exists, mode 0400, 113 bytes. It must be owned by `sprite` so the hardened door service can read it. */
    token: "/home/sprite/bg-door/secrets/token",
    family: "/home/sprite/bg-door/secrets/family.json",
    demoFamily: "/home/sprite/bg-door/secrets/family.demo.json",
    shelf: "/home/sprite/bg-door/shelf",
    metrics: "/home/sprite/bg-door/state/metrics.json",
    /** Written by the laptop CLI (`./break-glass usage --push`): the door's token cannot read /v1/usage. */
    usage: "/home/sprite/bg-door/state/usage.json",
  },
} as const;

export function deskConfigPath(namespace: string, root: string = PATHS.desk.root): string {
  if (!new RegExp(PATTERNS.namespace).test(namespace)) throw new RangeError(`namespace "${namespace}" does not match ${PATTERNS.namespace}`);
  return `${root}/config/${namespace}.json`;
}

/** Measured on hg-dev: /dev/shm is a 64 MB tmpfs. The RAM binder mirror stays under this budget. */
export const SHM_BUDGET_BYTES = 32 * 1024 * 1024;
export const MIRROR_FILE_MAX_BYTES = 1024 * 1024;
/** fs/write takes at most 16 MiB per call (VERIFIED, OpenAPI 0.1.70); exec stdin at most 10 MiB. */
export const FS_WRITE_MAX_BYTES = 16 * 1024 * 1024;
export const EXEC_STDIN_MAX_BYTES = 10 * 1024 * 1024;
export const CHUNK_BYTES = FS_WRITE_MAX_BYTES;
/**
 * Parallel chunk writes for the shelf push (door → glass fs/write). MEASURED from bg-door (docs/facts/w1-token-ops.md
 * §2): every 16 MiB write takes 3.2-3.5 s whatever the stream count, so 4 streams gave 19.9 MB/s (fails the 28 MB/s rule)
 * and 8 gave 38.6 MB/s (2.58 GB in about 67 s). More than 8 is untested.
 */
export const SHELF_PUSH_STREAMS = 8;
export const BOXMOUNT_POLL_MS = 5_000;

export interface NetworkRule {
  readonly domain: string;
  readonly action: "allow" | "deny";
}
/** Glass and door: the connector gateway only (MEASURED: denied names get DNS REFUSED, raw IPs dropped, gateway works). */
export const GLASS_EGRESS: readonly NetworkRule[] = [
  { domain: "api.sprites.dev", action: "allow" },
  { domain: "*", action: "deny" },
];
/**
 * Registry phase, BEFORE any binder byte is read: model blobs only (they 307-redirect to R2, MEASURED 2026-11-29).
 * Use it when the Ollama runtime is pushed. If the runtime is installed with ollama.com/install.sh instead, phase A
 * runs with no network policy (MEASURED: about 107 s for 4.18 GB, docs/facts/spike-fleet.md). Either way the glass's
 * binder gate stays shut until example.com and registry.ollama.ai both fail to resolve.
 */
export const GLASS_EGRESS_REGISTRY_PHASE: readonly NetworkRule[] = [
  { domain: "api.sprites.dev", action: "allow" },
  { domain: "registry.ollama.ai", action: "allow" },
  { domain: "*.r2.cloudflarestorage.com", action: "allow" },
  { domain: "*", action: "deny" },
];
export const DESK_EGRESS: readonly NetworkRule[] = [
  { domain: "api.sprites.dev", action: "allow" },
  { domain: "api.apify.com", action: "allow" },
  { domain: "*", action: "deny" },
];
export const DOOR_EGRESS: readonly NetworkRule[] = GLASS_EGRESS;
/**
 * The privileges policy, for bgx-desk only (I-25). MEASURED (docs/facts/spike-fleet.md): it constrains EXEC SESSIONS
 * ONLY. Services run with NoNewPrivs 0 and can sudo to root, so every service is started through hardenedService().
 * A change on a live Sprite restarted the environment or killed every service. MEASURED again (docs/facts/w1-token-ops.md
 * §4): even the FIRST POST restarts a fresh Sprite and wipes /dev/shm 0.7-5 s later, and for tens of seconds afterwards
 * fs/write and a newly started service do not see the same /dev/shm (it worked again at about 40 s).
 *   glasses   never set: incident.json would not reach the service. Services are hardened (I-24) and the guard limits
 *             exec to FIXED_COMMANDS (I-29); fleetOpAllowed() refuses it when the caller passes ctx.policy.
 *   bg-door   set once at 06:23 UTC, before anything existed; never again (refused the same way).
 *   bgx-desk  set first at `init --prod`, then wait ≥ 60 s before any desk write or service PUT.
 */
export const PRIVILEGES = { noNewPrivileges: true } as const;
// The resources (memory) policy is accepted and read back but NOT enforced (MEASURED: 3 GiB allocated under a 2 GiB
// limit). Births skip it, nothing sets it, and nothing may claim a memory cap. (v1's RESOURCES constant is gone.)

export const EGRESS_PROFILES = ["gateway_only", "gateway_and_apify", "registry_phase", "unrestricted"] as const;
export type EgressProfile = (typeof EGRESS_PROFILES)[number];
export const EGRESS_LABELS: Readonly<Record<EgressProfile, string>> = {
  gateway_only: "api.sprites.dev only",
  gateway_and_apify: "api.sprites.dev and api.apify.com",
  registry_phase: "api.sprites.dev and the Ollama registry (before the binder is read)",
  unrestricted: "unrestricted (dev host)",
};

/** True when a policy read back from GET /policy/network has exactly these rules, in order. */
export function networkPolicyMatches(readBack: unknown, expected: readonly NetworkRule[]): boolean {
  const rules = (readBack as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(rules) || rules.length !== expected.length) return false;
  return rules.every((r, i) => {
    const e = expected[i]!;
    const x = r as { domain?: unknown; action?: unknown } | null;
    return x?.domain === e.domain && x?.action === e.action;
  });
}

/** Everything that differs by incident mode. The door reads it at the scan; incidentIssues() checks incident.json against it. */
export interface ModeRule {
  readonly letter: "r" | "d";
  readonly root: BinderRoot;
  /** Pages carry DRILL_PREFIX and every template goes out at Pushover priority 0 (the door re-rings, PUSHOVER.drillReRingS). */
  readonly drill: boolean;
  /** Pushover priority for "emergency" templates. */
  readonly emergency_priority: 0 | 2;
  /** Default glass age limit (s). The glass expires itself at this age and the reaper deletes it. */
  readonly max_age_s: number;
  /** The largest override allowed (BG_DEMO_MAX_AGE_S for demos, e.g. 1800 while filming). */
  readonly max_age_cap_s: number;
  /** Allowed shelf backends. registry-phase opens egress while the glass already holds the Box grant: demo only (I-30). */
  readonly shelves: readonly ShelfBackend[];
  /** Desk namespace: the family's own (fam-<id>) or "demo". Verdicts and lessons count only there. */
  readonly namespace: "family" | "demo";
  /** "public": anyone may watch it on /drill. "family": only holders of an incident token (I-27). */
  readonly audience: "public" | "family";
  /** Scripted fake-Box edits are allowed. */
  readonly fake_edits: boolean;
  /** The resolve flow also writes Drills/<id>/review.md. */
  readonly review: boolean;
  /** {mode_label} in timeline lines. */
  readonly label: string;
}
export const MODE_RULES: Readonly<Record<IncidentMode, ModeRule>> = {
  real: {
    letter: "r",
    root: "Family Binder",
    drill: false,
    emergency_priority: 2,
    max_age_s: 8 * 3600,
    max_age_cap_s: 8 * 3600,
    shelves: ["off", "push"],
    namespace: "family",
    audience: "family",
    fake_edits: false,
    review: false,
    label: "Emergency",
  },
  drill: {
    letter: "r",
    root: "Family Binder",
    drill: true,
    emergency_priority: 0,
    max_age_s: 3600,
    max_age_cap_s: 2 * 3600,
    shelves: ["off", "push"],
    namespace: "family",
    audience: "family",
    fake_edits: false,
    review: true,
    label: "Drill",
  },
  demo: {
    letter: "d",
    root: "Demo Family",
    drill: true,
    emergency_priority: 0,
    max_age_s: 600,
    max_age_cap_s: 3600,
    shelves: ["off", "registry-phase", "push"],
    namespace: "demo",
    audience: "public",
    fake_edits: true,
    review: true,
    label: "Demo drill",
  },
};

/** Glass age limit (s) for a mode, with an optional override (120 s .. the mode's cap). */
export function maxAgeS(mode: IncidentMode, overrideS?: number | null): number {
  const r = MODE_RULES[mode];
  if (overrideS === undefined || overrideS === null) return r.max_age_s;
  if (!Number.isInteger(overrideS) || overrideS < 120 || overrideS > r.max_age_cap_s) {
    throw new RangeError(`max age override ${overrideS} s for ${mode}: expected an integer in 120..${r.max_age_cap_s}`);
  }
  return overrideS;
}

export const FLEET_OPS = [
  "list",
  "get",
  "create",
  "destroy",
  "exec",
  "fs_read",
  "fs_write",
  "fs_list",
  "fs_rename",
  "fs_delete",
  "policy_get",
  "policy_set",
  "service_put",
  "service_start",
  "service_stop",
  /** Read one service's state (Fleet.serviceStatus). Allowed wherever the other service_* ops are. */
  "service_get",
  "checkpoint",
  "restore",
  "usage",
] as const;
export type FleetOp = (typeof FLEET_OPS)[number];
export type FleetActor = "door" | "cli";
export type Allowed = { ok: true } | { ok: false; reason: string };

/** The dev desk service on hg-dev. The only service the fleet may manage there. */
export const DEV_DESK_SERVICE = "bg-desk";

/**
 * The only commands our code ever runs on a glass or a desk (I-29). Fleet.exec refuses anything else.
 * `env` lists the environment variables a command takes, each with the pattern its value must match.
 * box_access prints "status=<code>" and then only the Box user's name (200) or the gateway's own error words.
 */
export interface FixedCommand {
  readonly where: readonly ("glass" | "desk")[];
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}
const BOX_ACCESS_SCRIPT =
  'r=$(curl -sS -m 5 -w \'\\n%{http_code}\' "https://api.sprites.dev/v1/gateway/box/$BG_BOX_CONN/2.0/users/me" 2>&1); code="${r##*$\'\\n\'}"; body="${r%$\'\\n\'*}"; echo "status=$code"; if [ "$code" = 200 ]; then printf \'%s\' "$body" | grep -o \'"name":"[^"]*"\' | head -n 1; else printf \'%s\' "$body" | tr -d \'\\r\\n\' | head -c 160; echo; fi';
/**
 * gateway_list: the providers of the connections this Sprite can use, one `"provider":"<name>"` line each, sorted and
 * unique (JSON-quoted, so no name is ever hidden). It reads ONLY `connections`: MEASURED 2026-11-29 09:28 UTC, the body is
 * {available, connections} on hg-dev and bg-door alike, and `available` is the whole 57-entry catalogue, which v2's grep
 * printed as 56 names. Nothing printed = no connections (bg-door and every glass until Box is added). A non-200 prints
 * "status=<code>" and exits 1; a network error or a body that is not JSON exits 1 with Bun's error on stderr.
 */
const GATEWAY_LIST_SCRIPT = [
  'const r = await fetch("https://api.sprites.dev/v1/gateway/list", { signal: AbortSignal.timeout(5000) });',
  'if (r.status !== 200) { console.log("status=" + r.status); process.exit(1); }',
  "const j = await r.json();",
  "const c = Array.isArray(j) ? j : (j?.connections ?? []);",
  'if (!Array.isArray(c)) { console.log("connections is not a list"); process.exit(1); }',
  "for (const p of [...new Set(c.map((x) => JSON.stringify(x?.provider ?? null)))].sort()) console.log('\"provider\":' + p);",
].join(" ");
export const FIXED_COMMANDS = {
  dns_example: { where: ["glass"], argv: ["bash", "-c", "dig +time=2 +tries=1 example.com | grep -m1 'status:'; getent hosts example.com; echo rc=$?"] },
  dns_registry: { where: ["glass"], argv: ["bash", "-c", "dig +time=2 +tries=1 registry.ollama.ai | grep -m1 'status:'; getent hosts registry.ollama.ai; echo rc=$?"] },
  raw_ip: { where: ["glass"], argv: ["bash", "-c", "curl -sS -m 3 -o /dev/null https://1.1.1.1; echo rc=$?"] },
  env_keys: { where: ["glass"], argv: ["bash", "-c", "env | grep -ciE '(key|token|secret|password)=' || true"] },
  gateway_list: { where: ["glass"], argv: [PATHS.bun, "-e", GATEWAY_LIST_SCRIPT] },
  box_delete: { where: ["glass"], argv: [PATHS.bun, "run", PATHS.glass.bundle, "proof", "box-delete"] },
  ollama_ps: { where: ["glass"], argv: ["bash", "-c", "curl -sS -m 3 http://127.0.0.1:11434/api/ps"] },
  binder_mount: {
    where: ["glass"],
    argv: ["bash", "-c", "du -sh /dev/shm/bg/binder 2>/dev/null | cut -f1; find /dev/shm/bg/binder -type f 2>/dev/null | wc -l; df -h /dev/shm | tail -n 1"],
  },
  box_access: { where: ["glass", "desk"], argv: ["bash", "-c", BOX_ACCESS_SCRIPT], env: { BG_BOX_CONN: TEXT_PATTERNS.connectionId } },
  /** Before delete: CPU used by the glass (cost estimate = usage_usec × $0.0385 per CPU-hour; /v1/usage reads 0 tonight). */
  cpu_stat: { where: ["glass"], argv: ["cat", "/sys/fs/cgroup/cpu.stat"] },
  /** Demo registry-phase only, before the binder (install.sh needs sudo, which exec sessions keep: no privileges policy on a glass, I-25; MEASURED 12.2 s). */
  install_ollama: { where: ["glass"], argv: ["bash", "-c", "sudo apt-get install -y zstd >/dev/null && curl -fsSL https://ollama.com/install.sh | sh"] },
} as const satisfies Record<string, FixedCommand>;
export type FixedCommandId = keyof typeof FIXED_COMMANDS;

/** Is `argv` (with `env`) one of the FIXED_COMMANDS allowed on this kind of Sprite? */
export function execAllowed(where: "glass" | "desk", argv: readonly string[], env: Readonly<Record<string, string>> = {}): Allowed {
  for (const [id, raw] of Object.entries(FIXED_COMMANDS)) {
    const c = raw as FixedCommand;
    if (c.argv.length !== argv.length || !c.argv.every((a, i) => a === argv[i])) continue;
    if (!c.where.includes(where)) return { ok: false, reason: `fixed command ${id} does not run on a ${where}` };
    const allowedEnv = c.env ?? {};
    for (const [k, v] of Object.entries(env)) {
      if (!Object.hasOwn(allowedEnv, k)) return { ok: false, reason: `fixed command ${id} takes no env ${k}` };
      if (!new RegExp(allowedEnv[k]!).test(v)) return { ok: false, reason: `env ${k} for ${id} does not match ${allowedEnv[k]}` };
    }
    for (const k of Object.keys(allowedEnv)) if (!Object.hasOwn(env, k)) return { ok: false, reason: `fixed command ${id} needs env ${k}` };
    return { ok: true };
  }
  return { ok: false, reason: `not a fixed command (argv[0]=${JSON.stringify(argv[0] ?? null)}); see FIXED_COMMANDS` };
}

/** File roots each kind of Sprite may be touched under through fs_* ops. */
export const FS_ROOTS = {
  glass: [PATHS.glass.root, PATHS.glass.shm],
  desk: [PATHS.desk.root],
  door: [PATHS.door.root],
} as const;
/** Absolute, normalized (no "." / ".." segments, no "//"), and under one of `roots`. */
export function pathUnder(path: string, roots: readonly string[]): boolean {
  if (!path.startsWith("/") || path.includes("//") || path.split("/").some((s) => s === "." || s === "..")) return false;
  return roots.some((r) => path === r || path.startsWith(`${r}/`));
}

/** What the guard needs to know about one request. */
export interface FleetOpContext {
  /** service_* ops: the service name. */
  service?: string;
  /** fs_* ops: the absolute path (fs_rename: the source). */
  path?: string;
  /** fs_rename: the destination. */
  dest?: string;
  /** exec: the argv and env. */
  argv?: readonly string[];
  env?: Readonly<Record<string, string>>;
  /** policy_set and policy_get: the policy kind. Fleet.setPolicy passes it, so the guard can refuse privileges (I-25). */
  policy?: PolicyKind;
}

/**
 * The fleet guard. Both transports MUST call it before every request (src/core/fleet.ts); a refusal throws before
 * anything is spawned or fetched. It mirrors the restricted token (prefix "bgx-") even in dev, where the CLI token is
 * unrestricted; protects hg-dev; confines fs ops to each Sprite's own tree; and allows only FIXED_COMMANDS on glasses
 * and desks. A stray name under "bgx-glass-" that is not a valid glass name may only be read and deleted (cleanup).
 * No privileges policy is ever set on a glass or on bg-door (I-25): policy_set with ctx.policy "privileges" is refused.
 */
export function fleetOpAllowed(actor: FleetActor, name: string | null, op: FleetOp, ctx: FleetOpContext = {}): Allowed {
  if (op === "list" || op === "usage") return { ok: true };
  if (!name) return { ok: false, reason: `${op} needs a sprite name` };
  const no = (reason: string): Allowed => ({ ok: false, reason: `${actor} may not ${op} ${name}: ${reason}` });
  const fsOk = (roots: readonly string[]): Allowed => {
    if (!ctx.path || !pathUnder(ctx.path, roots)) return no(`path ${JSON.stringify(ctx.path ?? null)} is not under ${roots.join(" or ")}`);
    if (op === "fs_rename" && (!ctx.dest || !pathUnder(ctx.dest, roots))) return no(`destination ${JSON.stringify(ctx.dest ?? null)} is not under ${roots.join(" or ")}`);
    return { ok: true };
  };
  const execOk = (where: "glass" | "desk"): Allowed => {
    const r = execAllowed(where, ctx.argv ?? [], ctx.env ?? {});
    return r.ok ? r : no(r.reason);
  };
  if (PROTECTED_SPRITES.includes(name)) {
    if (op === "get" || op === "policy_get") return { ok: true };
    if (op.startsWith("fs_")) return fsOk(FS_ROOTS.desk);
    if (op === "exec") return execOk("desk");
    if (op.startsWith("service_") && ctx.service === DEV_DESK_SERVICE) return { ok: true };
    return no(`it is the protected dev Sprite (allowed: get, policy_get, fs_* under ${PATHS.desk.root}, fixed desk commands, and the ${DEV_DESK_SERVICE} service)`);
  }
  const privileges = op === "policy_set" && ctx.policy === "privileges";
  if (GLASS_NAME_RE.test(name)) {
    if (op === "checkpoint" || op === "restore") return no("a glass is never checkpointed or restored");
    if (privileges) return no("no privileges policy on a glass: the POST restarts it and splits /dev/shm from fs/write for tens of seconds (I-25)");
    if (op.startsWith("fs_")) return fsOk(FS_ROOTS.glass);
    if (op === "exec") {
      const install = FIXED_COMMANDS.install_ollama.argv;
      const isInstall = ctx.argv?.length === install.length && install.every((a, i) => a === ctx.argv![i]);
      if (isInstall && parseGlassName(name)?.letter === "r") return no("registry-phase is for demo glasses only: a -r- glass holds the binder grant (I-30)");
      return execOk("glass");
    }
    return { ok: true };
  }
  if (name.startsWith(GLASS_ANY_PREFIX)) {
    if (op === "get" || op === "destroy") return { ok: true };
    return no("not a valid glass name: a stray under bgx-glass- may only be read and deleted");
  }
  if (name === DESK_SPRITE) {
    if (op.startsWith("fs_")) return fsOk(FS_ROOTS.desk);
    if (op === "exec") return execOk("desk");
    if (actor === "cli") return { ok: true };
    if (op === "create" || op === "destroy" || op === "policy_set" || op === "checkpoint") {
      return no("the door reads, writes, runs and restores the desk; init owns its lifecycle and policies");
    }
    return { ok: true };
  }
  if (name === DOOR_SPRITE) {
    if (actor !== "cli") return no("the door cannot touch itself (it is outside the bgx- prefix)");
    if (privileges) return no("bg-door's privileges policy was set once, before anything existed; a change restarts or kills its services (I-25)");
    if (op.startsWith("fs_")) return fsOk(FS_ROOTS.door);
    return { ok: true };
  }
  if (name.startsWith(TOKEN_PREFIX)) return no(`only ${DESK_SPRITE} and bgx-glass-{r,d}-<id> names are in use`);
  return no(`outside the "${TOKEN_PREFIX}" prefix`);
}

/**
 * Org-admin routes (tokens, connectors). Reads are allowed from the laptop CLI. Writes (minting a token,
 * PATCHing a connector policy) only with actor "cli", mode "prod" and the user's explicit approval;
 * never from the door. Both transports MUST call it for every request path.
 */
export function adminCallAllowed(actor: FleetActor, method: string, path: string, opts: { mode: BgMode; approved: boolean }): Allowed {
  const admin = /^\/v1\/(tokens|oauth)(\/|\?|$)/.test(path);
  if (!admin) return { ok: true };
  if (actor === "door") return { ok: false, reason: `the door never calls org-admin routes (${method} ${path})` };
  if (method.toUpperCase() === "GET") return { ok: true };
  if (opts.mode === "prod" && opts.approved) return { ok: true };
  return { ok: false, reason: `${method} ${path} mints a credential or changes a connector: prod mode and the user's approval only` };
}

// =============================================================================================
// 5. Backends and environment
// =============================================================================================

export interface Backends {
  transport: TransportKind;
  pager: PagerBackend;
  box: BoxBackend;
  jev: JevBackend;
  shelf: ShelfBackend;
  /** Where the desk runs: "hg-dev" (Setup B, cli transport only), "bgx-desk" (Setup A), or "local:<dir>" (tests; no Sprite). */
  desk: string;
  link: LinkBackend;
}

/** Setup B / offline dev: the laptop door over `sprite api`, the desk on hg-dev, fake Box, webphones, Jev fixtures. */
export const DEV_PRESET: Readonly<Backends> = { transport: "cli", pager: "webphones", box: "fake", jev: "fixtures", shelf: "off", desk: DEV_DESK_SPRITE, link: "off" };
/** Setup A: the door on bg-door with the restricted token, the desk on bgx-desk (needs the card: a 4th Sprite). */
export const PROD_PRESET: Readonly<Backends> = { transport: "token", pager: "pushover", box: "gateway", jev: "live", shelf: "push", desk: DESK_SPRITE, link: "off" };

export const ENV = {
  mode: "BG_MODE",
  transport: "BG_TRANSPORT",
  pager: "BG_PAGER",
  box: "BG_BOX",
  jev: "BG_JEV",
  shelf: "BG_SHELF",
  desk: "BG_DESK",
  link: "BG_LINK",
  doorHome: "BG_DOOR_HOME",
  /** The door's public base URL, used in links (e.g. https://bg-door-b642d.sprites.app or http://<laptop LAN ip>:8080). */
  doorUrl: "BG_DOOR_URL",
  tokenFile: "BG_TOKEN_FILE",
  /** The real family's family.json. Unset: /api/scan answers 503 not_available (demos still work). */
  family: "BG_FAMILY",
  /** The Demo Family's family.json (default demo/family.demo.json in dev, PATHS.door.demoFamily in prod). */
  demoFamily: "BG_DEMO_FAMILY",
  /** Demo glass age limit override, seconds (MODE_RULES.demo: default 600, cap 3600; use 1800 while filming). */
  demoMaxAge: "BG_DEMO_MAX_AGE_S",
  glassRoot: "BG_GLASS_ROOT",
  deskRoot: "BG_DESK_ROOT",
  /** Live glasses at once (1 until the card is added: hg-dev + bg-door leave one slot). */
  maxGlasses: "BG_MAX_GLASSES",
  /** Set to "1" only by the user, for admin writes (init --prod, connector PATCHes). */
  approvedAdmin: "BG_APPROVED_ADMIN",
  /** Ledger directory (src/core/ledger.ts). */
  agentHome: "AGENT_HOME",
  port: "PORT",
  /**
   * Box connection ids, "binder=<id>,demo=<id>" (the same id twice if there is one connection). A Sprite outside the
   * grant's prefix does not even see the connector in /v1/gateway/list (MEASURED), so access probes and the glass use
   * the id directly; incident.json carries the one the glass must use.
   */
  boxConnections: "BG_BOX_CONNECTIONS",
} as const;

export function modeFromEnv(env: Record<string, string | undefined> = process.env): BgMode {
  const m = env[ENV.mode] ?? "dev";
  if (!(BG_MODES as readonly string[]).includes(m)) throw new RangeError(`${ENV.mode}=${m}: expected ${BG_MODES.join(" | ")}`);
  return m as BgMode;
}

/** Backends from env, defaulting to the preset of BG_MODE. Throws on an unknown value. */
export function backendsFromEnv(env: Record<string, string | undefined> = process.env): Backends {
  const preset = modeFromEnv(env) === "prod" ? PROD_PRESET : DEV_PRESET;
  const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const v = env[key] ?? fallback;
    if (!(allowed as readonly string[]).includes(v)) throw new RangeError(`${key}=${v}: expected ${allowed.join(" | ")}`);
    return v as T;
  };
  const desk = env[ENV.desk] ?? preset.desk;
  if (desk !== DESK_SPRITE && desk !== DEV_DESK_SPRITE && !desk.startsWith("local:")) {
    throw new RangeError(`${ENV.desk}=${desk}: expected ${DESK_SPRITE} | ${DEV_DESK_SPRITE} | local:<dir>`);
  }
  const transport = pick(ENV.transport, TRANSPORTS, preset.transport);
  if (transport === "token" && desk === DEV_DESK_SPRITE) {
    throw new RangeError(`${ENV.desk}=${DEV_DESK_SPRITE} needs ${ENV.transport}=cli: the restricted bgx- token gets 403 on hg-dev (MEASURED), so a token door needs ${DESK_SPRITE}`);
  }
  return {
    transport,
    pager: pick(ENV.pager, PAGER_BACKENDS, preset.pager),
    box: pick(ENV.box, BOX_BACKENDS, preset.box),
    jev: pick(ENV.jev, JEV_BACKENDS, preset.jev),
    shelf: pick(ENV.shelf, SHELF_BACKENDS, preset.shelf),
    desk,
    link: pick(ENV.link, LINK_BACKENDS, preset.link),
  };
}

/** Parse BG_BOX_CONNECTIONS ("binder=<id>,demo=<id>"). Throws on a malformed value. */
export function parseBoxConnections(value: string | undefined): { binder: string | null; demo: string | null } {
  const out: { binder: string | null; demo: string | null } = { binder: null, demo: null };
  if (!value) return out;
  const re = new RegExp(TEXT_PATTERNS.connectionId);
  for (const part of value.split(",")) {
    const m = /^(binder|demo)=(.+)$/.exec(part.trim());
    if (!m || !re.test(m[2]!)) throw new RangeError(`${ENV.boxConnections}: "${part}" is not binder=<id> or demo=<id>`);
    out[m[1] as "binder" | "demo"] = m[2]!;
  }
  return out;
}

// =============================================================================================
// 6. Config files: family.json (door), desk.json (desk), fakebox seed (W6 → glass)
// =============================================================================================

export interface RosterMember {
  role: RoleId;
  display_name: string;
  /** On-call rank, 1 = first. null = notify only: never paged at the scan (e.g. the aunt). */
  rank: number | null;
  pushover_user: string | null;
  /**
   * Optional (v2.2): the Pushover device name(s) that ring for this person, sent as the `device` parameter of
   * /1/messages.json, so one Pushover account can serve two people on two phones (MEASURED 16:31 UTC: one user key,
   * devices ada-android and ben-iphone). Absent or null: every device of the pushover_user account rings.
   */
  pushover_device?: string | null;
  can: Ability[];
  /** This person's Box user id, so the glass can tell who edited plan.md (RosterBody.edited_by). */
  box_user_id: string | null;
}
export interface Place {
  id: string;
  kind: PlaceKind;
  name: string;
  lat: number | null;
  lon: number | null;
}
/**
 * The door's family config. Never committed for a real family (demo/family.demo.json is the demo one).
 * The door loads two: the real family (BG_FAMILY, optional) and the Demo Family (BG_DEMO_FAMILY); the incident mode picks.
 */
export interface FamilyConfig {
  v: 1;
  family_id: string;
  label: string;
  tz: string;
  subject: { person: string; label: string };
  box_root: BinderRoot;
  /** The role that set Break Glass up: gets money asks (TM), lockout and lingering-glass alerts. Must be in the roster. */
  owner: RoleId;
  roster: RosterMember[];
  places: Place[];
  /** Steps the family lets the agent do alone (T1/T2 only). Effective set = this ∩ plan.md "Agent may do alone". */
  allow_auto: StepId[];
  auth: { pin_hash: string; capability_sha256: string; demo_pin: string | null };
  /** Origins allowed to POST /api/scan (the GitHub Pages fallback, e.g. https://oojae.github.io). */
  cors_origins: string[];
  /** A read-only Box shared link to the binder root (demo: shown to judges), or null. */
  box_shared_url: string | null;
}

const PLACE_SCHEMA = S.obj({
  id: S.place(),
  kind: S.enum(PLACE_KINDS),
  name: S.display(80),
  lat: S.nullable(S.num(-90, 90)),
  lon: S.nullable(S.num(-180, 180)),
});

export const FAMILY_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  family_id: S.text("familyId", 17),
  label: S.display(60),
  tz: S.text("tz", 64),
  subject: S.obj({ person: S.text("slug", 16), label: S.display(24) }),
  box_root: S.enum(BINDER_ROOTS),
  owner: S.role(),
  roster: S.arr(
    S.obj(
      {
        role: S.role(),
        display_name: S.display(40),
        rank: S.nullable(S.int(1, 9)),
        pushover_user: S.nullable(S.text("pushoverUser", 30)),
        pushover_device: S.nullable(S.text("pushoverDevice", 103)),
        can: S.arr(S.enum(ABILITIES), ABILITIES.length, 0, true),
        box_user_id: S.nullable(S.text("boxUserId", 40)),
      },
      ["pushover_device"],
    ),
    16,
    1,
  ),
  places: S.arr(PLACE_SCHEMA, 64, 1),
  allow_auto: S.arr(S.enum(STEP_IDS), STEP_IDS.length, 0, true),
  auth: S.obj({
    pin_hash: S.text("argon2", 220),
    capability_sha256: S.pat("sha256", 64),
    demo_pin: S.nullable(S.text("pin", 8)),
  }),
  cors_origins: S.arr(S.text("https", 120), 4),
  box_shared_url: S.nullable(S.text("https", 300)),
});

/** Rules a family.json must meet beyond its schema. The door refuses to start on any issue. */
export function familyIssues(f: FamilyConfig): string[] {
  const issues: string[] = [];
  const roles = f.roster.map((m) => m.role);
  if (new Set(roles).size !== roles.length) issues.push("roster: a role is listed twice");
  if (!roles.includes(f.owner)) issues.push(`owner ${f.owner} is not in the roster`);
  const ranks = f.roster.flatMap((m) => (m.rank === null ? [] : [m.rank])).sort((a, b) => a - b);
  if (ranks.length === 0) issues.push("roster: nobody is on call (every rank is null)");
  if (!ranks.every((r, i) => r === i + 1)) issues.push(`roster: on-call ranks must be 1..${ranks.length} with no gaps or repeats (got ${ranks.join(",")})`);
  for (const m of f.roster) if (m.pushover_device && !m.pushover_user) issues.push(`roster: ${m.role} has a pushover_device but no pushover_user`);
  const ids = f.places.map((p) => p.id);
  if (new Set(ids).size !== ids.length) issues.push("places: an id is listed twice");
  for (const s of f.allow_auto) if (STEPS[s].tier !== "T1" && STEPS[s].tier !== "T2") issues.push(`allow_auto: ${s} is ${STEPS[s].tier}; only T1 and T2 steps may run alone`);
  if (f.box_root !== (f.family_id === "demo" ? "Demo Family" : "Family Binder")) issues.push(`box_root ${f.box_root} does not fit family ${f.family_id}`);
  if (f.family_id === "demo" && f.auth.demo_pin === null) issues.push("the Demo Family needs a demo_pin");
  if (f.family_id !== "demo" && f.auth.demo_pin !== null) issues.push("a real family has no demo_pin");
  return issues;
}

/** The family's desk namespace: "demo" for the Demo Family, "fam-<id>" otherwise. */
export function namespaceOf(familyId: string): string {
  return familyId === "demo" ? "demo" : familyId;
}

/**
 * Pushed to the desk at deploy time (never during an incident): roles and places, no names of people. Generated from
 * family.json by deskConfigFromFamily() so the two can never drift (a drifted role would fail domainIssues()).
 */
export interface DeskConfig {
  v: 1;
  family_id: string;
  namespace: string;
  tz: string;
  owner: RoleId;
  roles: Array<{ role: RoleId; can: Ability[]; on_call: boolean }>;
  places: Place[];
  allow_auto: StepId[];
}
export const DESK_CONFIG_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  family_id: S.text("familyId", 17),
  namespace: S.pat("namespace", 17),
  tz: S.text("tz", 64),
  owner: S.role(),
  roles: S.arr(S.obj({ role: S.role(), can: S.arr(S.enum(ABILITIES), ABILITIES.length, 0, true), on_call: S.bool() }), 16, 1),
  places: S.arr(PLACE_SCHEMA, 64, 1),
  allow_auto: S.arr(S.enum(STEP_IDS), STEP_IDS.length, 0, true),
});

/** The desk's view of a family: everything except people's names, Pushover keys, Box ids and auth. Deterministic. */
export function deskConfigFromFamily(f: FamilyConfig): DeskConfig {
  return {
    v: 1,
    family_id: f.family_id,
    namespace: namespaceOf(f.family_id),
    tz: f.tz,
    owner: f.owner,
    roles: f.roster.map((m) => ({ role: m.role, can: [...m.can], on_call: m.rank !== null })),
    places: f.places.map((p) => ({ ...p })),
    allow_auto: [...f.allow_auto],
  };
}

/** site/config.json for the static fallback page (W4 owns the file; W5 init writes the values). */
export interface SiteConfig {
  v: 1;
  door_url: string;
  box_binder_url: string | null;
  family_label: string;
}
export const SITE_CONFIG_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  door_url: S.text("url", 300),
  box_binder_url: S.nullable(S.text("https", 300)),
  family_label: S.display(60),
});

/** PATHS.door.usage: fed by the laptop (`./break-glass usage --push`) because the door's token cannot read /v1/usage. */
export interface UsageSnapshot {
  v: 1;
  as_of: string;
  start: string;
  cpu_time_sec: number;
  storage_byte_sec: number;
  /** MEASURED 2026-11-29 06:43 UTC: /v1/usage returned cpu_time_sec 0.0 for the whole org after a night of work. */
  note: string | null;
}
export const USAGE_SNAPSHOT_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  as_of: S.iso(),
  start: S.iso(),
  cpu_time_sec: S.num(0, 1e12),
  storage_byte_sec: S.num(0, 1e20),
  note: S.nullable(S.display(200)),
});

/** W6 produces it (demo/binder.seed.json); the door pushes it to the glass in fake mode; createFakeBox() loads it. */
export interface FakeBoxSeed {
  v: 1;
  root: BinderRoot;
  agent: { id: string; name: string };
  users: Array<{ id: string; name: string }>;
  /** Paths relative to the binder root. Versions oldest first; the last one is current. */
  files: Array<{ path: string; versions: Array<{ content: string; by: string; at: string }> }>;
  edits: Array<{ edit_id: FakeEditId; path: string; content: string; by: string }>;
}
const USER_SCHEMA = S.obj({ id: S.text("boxUserId", 40), name: S.display(60) });
export const FAKE_BOX_SEED_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  root: S.enum(BINDER_ROOTS),
  agent: USER_SCHEMA,
  users: S.arr(USER_SCHEMA, 32, 1),
  files: S.arr(
    S.obj({
      path: S.text("binderPath", 240),
      versions: S.arr(S.obj({ content: { type: "string", maxLength: 1_048_576 }, by: S.text("boxUserId", 40), at: S.iso() }), 50, 1),
    }),
    2000,
  ),
  edits: S.arr(
    S.obj({ edit_id: S.enum(FAKE_EDIT_IDS), path: S.text("binderPath", 240), content: { type: "string", maxLength: 1_048_576 }, by: S.text("boxUserId", 40) }),
    FAKE_EDIT_IDS.length,
  ),
});

// =============================================================================================
// 7. incident.json (door → glass, written once at birth, before the service starts)
// =============================================================================================

export interface IncidentFile {
  v: 1;
  incident_id: string;
  mode: IncidentMode;
  sprite: string;
  opened_at: string;
  tz: string;
  situation: Situation;
  /** connection_id: the Box connection the glass must call directly (gateway); null with the fake Box. */
  box: { backend: BoxBackend; root: BinderRoot; connection_id: string | null };
  subject: { person: string; label: string };
  /** The door's cached roster (family config, not medical data). rank null = notify only. */
  roster: Array<{ role: RoleId; display_name: string; rank: number | null; box_user_id: string | null }>;
  places: Array<{ id: string; kind: PlaceKind; name: string }>;
  /** The family's allow_auto. The glass writes needs.allow_auto = this ∩ plan.md "Agent may do alone" (this alone if plan.md has no such section). */
  allow_auto: StepId[];
  /** embed_model is null unless Ask the binder uses retrieval (it does not: the mounted binder fits the prompt). */
  shelf: { backend: ShelfBackend; model_id: ModelId; embed_model: typeof EMBED_MODEL | null };
  limits: { max_age_s: number; poll_ms: number; shm_budget_bytes: number };
  /** Scripted edits allowed (demo + fake Box only; empty otherwise). */
  fake_edits: FakeEditId[];
  /** sha256 of the glass.js the door pushed. */
  bundle_sha256: string;
}

export const INCIDENT_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  incident_id: S.pat("incidentId", 6),
  mode: S.enum(INCIDENT_MODES),
  sprite: { ...S.text("spriteName", 63), pattern: GLASS_NAME_RE.source },
  opened_at: S.iso(),
  tz: S.text("tz", 64),
  situation: S.enum(SITUATIONS),
  box: S.obj({ backend: S.enum(BOX_BACKENDS), root: S.enum(BINDER_ROOTS), connection_id: S.nullable(S.text("connectionId", 40)) }),
  subject: S.obj({ person: S.text("slug", 16), label: S.display(24) }),
  roster: S.arr(S.obj({ role: S.role(), display_name: S.display(40), rank: S.nullable(S.int(1, 9)), box_user_id: S.nullable(S.text("boxUserId", 40)) }), 16, 1),
  places: S.arr(S.obj({ id: S.place(), kind: S.enum(PLACE_KINDS), name: S.display(80) }), 64, 1),
  allow_auto: S.arr(S.enum(STEP_IDS), STEP_IDS.length, 0, true),
  shelf: S.obj({ backend: S.enum(SHELF_BACKENDS), model_id: S.enum(MODEL_IDS), embed_model: S.nullable(S.enum([EMBED_MODEL])) }),
  limits: S.obj({ max_age_s: S.int(120, 8 * 3600), poll_ms: S.int(1000, 60_000), shm_budget_bytes: S.int(1, 64 * 1024 * 1024) }),
  fake_edits: S.arr(S.enum(FAKE_EDIT_IDS), FAKE_EDIT_IDS.length, 0, true),
  bundle_sha256: S.pat("sha256", 64),
});

/**
 * Rules incident.json must meet beyond its schema (both the door before writing it and the glass on reading it):
 * the name, binder root, shelf and fake edits must fit the mode (MODE_RULES); gateway Box needs a connection id.
 */
export function incidentIssues(f: IncidentFile): string[] {
  const issues: string[] = [];
  const rule = MODE_RULES[f.mode];
  const name = parseGlassName(f.sprite);
  if (!name) issues.push(`sprite ${f.sprite} is not a glass name`);
  else {
    if (name.letter !== rule.letter) issues.push(`a ${f.mode} incident runs on a bgx-glass-${rule.letter}- glass, not ${f.sprite}`);
    if (name.incident_id !== f.incident_id) issues.push(`sprite ${f.sprite} is not for incident ${f.incident_id}`);
  }
  if (f.box.root !== rule.root) issues.push(`a ${f.mode} incident reads ${rule.root}, not ${f.box.root}`);
  if (!rule.shelves.includes(f.shelf.backend)) issues.push(`shelf ${f.shelf.backend} is not allowed for ${f.mode} (allowed: ${rule.shelves.join(", ")})`);
  if (f.fake_edits.length && (!rule.fake_edits || f.box.backend !== "fake")) issues.push("fake edits need a demo on the fake Box");
  if ((f.box.backend === "gateway") !== (f.box.connection_id !== null)) issues.push("box.connection_id is required with the gateway Box and must be null with the fake one");
  if (f.limits.max_age_s > rule.max_age_cap_s) issues.push(`limits.max_age_s ${f.limits.max_age_s} is above the ${f.mode} cap ${rule.max_age_cap_s}`);
  if (!f.roster.some((m) => m.rank !== null)) issues.push("roster: nobody is on call");
  return issues;
}

// =============================================================================================
// 8. The airlock: /in and /out envelopes
// =============================================================================================
//
// Files: <dir>/<epoch:12>-<seq:6>-<kind>.json (envelopeFileName()). Use src/shared/airlock-io.ts, never hand-rolled code:
//   - the writer allocates seq, writes "<name>.tmp", renames it, and only then starts the next file (one at a time per
//     directory), so a directory listing is always a gapless prefix;
//   - epoch is the writer's start time (time-ordered), so after a restart or a golden restore the new files sort AFTER
//     the old ones and a reader's cursor (epoch, seq) never skips them;
//   - readers process names in (epoch, seq) order, stop at a gap inside an epoch, and ignore every other name.
//   glass_out  glass writes  /dev/shm/bg/out           → the door reads (courier)
//   glass_in   door writes   /dev/shm/bg/in            → the glass reads (plus in/incident.json)
//   desk_in    door writes   /home/sprite/bg-desk/in   → the desk reads
//   desk_out   desk writes   /home/sprite/bg-desk/out  → the door reads
// The courier forwards glass_out kinds in GLASS_TO_DESK to desk_in with the SAME body, re-sequenced.

export const DIRECTIONS = ["glass_out", "glass_in", "desk_in", "desk_out"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const DIRECTION_FROM: Readonly<Record<Direction, Side>> = { glass_out: "glass", glass_in: "door", desk_in: "door", desk_out: "desk" };
export const DIRECTION_TO: Readonly<Record<Direction, Side>> = { glass_out: "door", glass_in: "glass", desk_in: "desk", desk_out: "door" };

// ---- glass_out bodies --------------------------------------------------------------------------

export interface GlassStatus {
  phase: GlassPhase;
  /** null until the self-check ran; false means the binder was NOT read. */
  egress_ok: boolean | null;
  binder: { files: number; bytes: number; skipped: number };
  /** er_sheet_file_id: the Box file id of Incidents/<id>/er-sheet.md once written (the door links app.box.com/file/<id>). */
  box: { reads: number; writes: number; bytes_out: number; er_sheet_file_id: string | null };
  /** Bytes this glass sent to any model provider. Must be 0. */
  provider_bytes_out: number;
  model: ModelState;
  model_id: ModelId | null;
  /** Milliseconds since the glass process started. */
  timings_ms: { self_check: number | null; mount: number | null; er_sheet: number | null; model_ready: number | null };
  error: GlassError | null;
}
const GLASS_STATUS_SCHEMA = S.obj({
  phase: S.enum(GLASS_PHASES),
  egress_ok: S.nullable(S.bool()),
  binder: S.obj({ files: S.count(10_000), bytes: BYTES(), skipped: S.count(10_000) }),
  box: S.obj({ reads: S.count(), writes: S.count(), bytes_out: BYTES(), er_sheet_file_id: S.nullable(S.pat("boxFileId", 20)) }),
  provider_bytes_out: BYTES(),
  model: S.enum(MODEL_STATES),
  model_id: S.nullable(S.enum(MODEL_IDS)),
  timings_ms: S.obj({
    self_check: S.nullable(S.ms()),
    mount: S.nullable(S.ms()),
    er_sheet: S.nullable(S.ms()),
    model_ready: S.nullable(S.ms()),
  }),
  error: S.nullable(S.enum(GLASS_ERRORS)),
});

/** What the desk may know about tonight. Compiled by the glass from plan.md and the clock. */
export interface NeedsBody {
  playbook_hint: Situation;
  local_time: string;
  weekday: Weekday;
  /** On-call order, #1 first. */
  on_call: RoleId[];
  /** Relatives to inform who are not on call. */
  notify: RoleId[];
  /** Where the subject is headed (plan.md "er"), if known. */
  place: string | null;
  needs: {
    pet_care_by: string | null;
    school_pickup_by: string | null;
    overnight_bag: boolean;
    pharmacy_tonight: boolean;
    parking: boolean;
    hotel_for: RoleId | null;
  };
  /** incident.allow_auto ∩ plan.md "Agent may do alone" (structured section only; a model never sets it). */
  allow_auto: StepId[];
  /** Box version number of plan.md that produced this (0 = unknown). */
  plan_version: number;
}
const NEEDS_SCHEMA = S.obj({
  playbook_hint: S.enum(SITUATIONS),
  local_time: S.hhmm(),
  weekday: S.enum(WEEKDAYS),
  on_call: ROLES(8, 1),
  notify: ROLES(8),
  place: S.nullable(S.place()),
  needs: S.obj({
    pet_care_by: S.nullable(S.hhmm()),
    school_pickup_by: S.nullable(S.hhmm()),
    overnight_bag: S.bool(),
    pharmacy_tonight: S.bool(),
    parking: S.bool(),
    hotel_for: S.nullable(S.role()),
  }),
  allow_auto: S.arr(S.enum(STEP_IDS), STEP_IDS.length, 0, true),
  plan_version: S.int(0, 100_000),
});

/**
 * source:
 *   initial         the first compile at mount
 *   plan_edit       a human edited plan.md's structured "## On call" list: the door adopts it at once and pages a new #1
 *   model_proposal  the local model compiled plan.md prose: the door adopts it ONLY after the editor answers roster_confirm
 *                   (MEASURED: qwen3:4b-instruct got 15-18 of 20 plans exact, and its misses look plausible)
 */
export interface RosterBody {
  on_call: RoleId[];
  plan_version: number;
  changed_by: "human" | "agent" | "unknown";
  source: "initial" | "plan_edit" | "model_proposal";
  /** The role whose Box user made this plan.md version (roster box_user_id), or null. */
  edited_by: RoleId | null;
}
const ROSTER_SCHEMA = S.obj({
  on_call: ROLES(8, 1),
  plan_version: S.int(0, 100_000),
  changed_by: S.enum(["human", "agent", "unknown"]),
  source: S.enum(["initial", "plan_edit", "model_proposal"]),
  edited_by: S.nullable(S.role()),
});

export interface AnswerReady {
  q_id: string;
  ok: boolean;
  ms: number;
  model_id: ModelId | null;
  /** Binder files the answer cites (the answer itself is only in Box). */
  cited_files: number;
  /** Box version number of answers/<q_id>.md. */
  version: number | null;
  /** Box file id of answers/<q_id>.md (the UI links it; with the fake Box it is null and the answer is unseen). */
  box_file_id: string | null;
  error: GlassError | null;
}
const ANSWER_READY_SCHEMA = S.obj({
  q_id: S.pat("qId", 3),
  ok: S.bool(),
  ms: S.ms(),
  model_id: S.nullable(S.enum(MODEL_IDS)),
  cited_files: S.count(50),
  version: S.nullable(S.int(0, 100_000)),
  box_file_id: S.nullable(S.pat("boxFileId", 20)),
  error: S.nullable(S.enum(GLASS_ERRORS)),
});

export interface PostmortemReady {
  ok: boolean;
  files: Array<"postmortem" | "review">;
  box_writes_total: number;
  /** Agent writes under Incidents/<id>/ whose modified_at is before opened_at (M2 audit; expected 0). */
  box_writes_outside_window: number;
  error: GlassError | null;
}
const POSTMORTEM_READY_SCHEMA = S.obj({
  ok: S.bool(),
  files: S.arr(S.enum(["postmortem", "review"]), 2, 0, true),
  box_writes_total: S.count(),
  box_writes_outside_window: S.count(),
  error: S.nullable(S.enum(GLASS_ERRORS)),
});

// ---- glass_in bodies ---------------------------------------------------------------------------

export interface TimelineEvent {
  /** 1..999, the NNN of the Box file. */
  n: number;
  type: EventType;
  at: string;
  role?: RoleId;
  step?: StepId;
  need?: NeedKind;
  place?: string;
  latency_s?: number;
  verdict?: Verdict;
  count?: number;
}
const EVENT_FIELD_SCHEMAS: Readonly<Record<EventField, JsonSchema>> = {
  role: S.role(),
  step: S.enum(STEP_IDS),
  need: S.enum(NEED_KINDS),
  place: S.place(),
  latency_s: S.int(0, 86_400),
  verdict: S.enum(VERDICTS),
  count: S.count(999),
};
/** Base schema (any type). validateTimelineEvent() also checks EVENT_REQUIRED per type. */
export const TIMELINE_EVENT_SCHEMA: JsonSchema = S.obj(
  { n: S.int(1, 999), type: S.enum(EVENT_TYPES), at: S.iso(), ...EVENT_FIELD_SCHEMAS },
  EVENT_FIELDS,
);

export interface QuestionBody {
  q_id: string;
  /** FREE TEXT from a family member or a demo judge. Door → glass only; the door keeps it in RAM and never logs it. */
  text: string;
  asked_by: RoleId | null;
}
const QUESTION_SCHEMA = S.obj({ q_id: S.pat("qId", 3), text: S.free(500), asked_by: S.nullable(S.role()) });

export interface ResolveBody {
  by: RoleId | null;
  reason: "resolved" | "max_age" | "aborted" | "preempted";
}
const RESOLVE_SCHEMA = S.obj({ by: S.nullable(S.role()), reason: S.enum(["resolved", "max_age", "aborted", "preempted"]) });

export interface ShelfFile {
  /** Relative path under the shelf, e.g. "runtime/bin/ollama", "models/blobs/sha256-…". */
  path: string;
  sha256: string;
  bytes: number;
  chunks: number;
  mode: "0755" | "0644";
}
export interface ShelfReady {
  backend: "push" | "registry-phase";
  model_id: ModelId;
  embed_model: typeof EMBED_MODEL | null;
  files: ShelfFile[];
}
const SHELF_FILE_SCHEMA = S.obj({
  path: S.text("shelfPath", 200),
  sha256: S.pat("sha256", 64),
  bytes: S.int(0, 16 * 1024 * 1024 * 1024),
  chunks: S.int(0, 1024),
  mode: S.enum(["0755", "0644"]),
});
const SHELF_READY_SCHEMA = S.obj({
  backend: S.enum(["push", "registry-phase"]),
  model_id: S.enum(MODEL_IDS),
  embed_model: S.nullable(S.enum([EMBED_MODEL])),
  files: S.arr(SHELF_FILE_SCHEMA, 64, 1),
});
/** Chunk file for a shelf file: <PATHS.glass.shelf>/<path>.partNNNN (NNNN from 0000). Reassembled into <PATHS.glass.ollama>/<path>. */
export function chunkName(path: string, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > 9999) throw new RangeError(`chunk index ${index} not in 0..9999`);
  return `${path}.part${String(index).padStart(4, "0")}`;
}
export function chunkCount(bytes: number): number {
  return bytes === 0 ? 0 : Math.ceil(bytes / CHUNK_BYTES);
}

export interface FakeEditBody {
  edit_id: FakeEditId;
}
const FAKE_EDIT_SCHEMA = S.obj({ edit_id: S.enum(FAKE_EDIT_IDS) });

// ---- desk_in bodies ----------------------------------------------------------------------------

export interface SessionBody {
  mode: IncidentMode;
  situation: Situation;
  opened_at: string;
  namespace: string;
  on_call: RoleId[];
}
const SESSION_SCHEMA = S.obj({
  mode: S.enum(INCIDENT_MODES),
  situation: S.enum(SITUATIONS),
  opened_at: S.iso(),
  namespace: S.pat("namespace", 17),
  on_call: ROLES(8, 1),
});

export interface VerdictBody {
  decision_id: string;
  step: StepId;
  verdict: Verdict;
  by: RoleId | null;
  latency_s: number;
}
const VERDICT_SCHEMA = S.obj({
  decision_id: S.pat("decisionId", 16),
  step: S.enum(STEP_IDS),
  verdict: S.enum(VERDICTS),
  by: S.nullable(S.role()),
  latency_s: S.int(0, 86_400),
});

/** A lesson the door derived from its own ops log (ack delays, escalations, ASK outcomes). No glass text. */
export interface OpsLesson {
  step: StepId;
  role: RoleId | null;
  issue: IssueCode;
  fix: FixCode;
  ack_s: number | null;
  escalations: number;
  strength: number;
}
export interface OpsLessonsBody {
  lessons: OpsLesson[];
}
const OPS_LESSONS_SCHEMA = S.obj({
  lessons: S.arr(
    S.obj({
      step: S.enum(STEP_IDS),
      role: S.nullable(S.role()),
      issue: S.enum(ISSUE_CODES),
      fix: S.enum(FIX_CODES),
      ack_s: S.nullable(S.int(0, 86_400)),
      escalations: S.int(0, 20),
      strength: S.num(0, 1),
    }),
    32,
  ),
});

/**
 * Namespace rule (no field on purpose): a query with an incident uses that incident's session namespace; a query with
 * incident_id null comes from the public drill page (POST /api/logistics with no token), so it is always "demo". An
 * incident-less query can never address a family namespace.
 */
export interface LogisticsQuery {
  query_id: string;
  need: NeedKind;
  place: string;
  /** May the desk start a live (capped) Apify run if memory has no answer? */
  live_ok: boolean;
}
const LOGISTICS_QUERY_SCHEMA = S.obj({ query_id: S.pat("queryId", 14), need: S.enum(NEED_KINDS), place: S.place(), live_ok: S.bool() });

export interface LabelsBody {
  deck_id: string;
  by: RoleId | null;
  labels: Array<{ item_id: string; label: "yes" | "no" | "skip" }>;
}
const LABELS_SCHEMA = S.obj({
  deck_id: S.pat("deckId", 7),
  by: S.nullable(S.role()),
  labels: S.arr(S.obj({ item_id: S.pat("itemId", 8), label: S.enum(["yes", "no", "skip"]) }), 200, 1),
});

export interface DialStep {
  step: StepId;
  n: number;
  k: number;
  drill_n: number;
  drill_k: number;
  graduated_at: string | null;
}
export interface DialStateBody {
  /**
   * Whose stats these are: "demo" or "fam-<id>". The desk always sets it (labels and dial_state often travel with
   * incident_id null); a desk_in.dial_state replay without it is logged and not applied. Optional only so v2 bodies
   * still parse.
   */
  namespace?: string;
  steps: DialStep[];
}
const DIAL_STATE_SCHEMA = S.obj(
  {
    namespace: S.pat("namespace", 17),
    steps: S.arr(
      S.obj({
        step: S.enum(STEP_IDS),
        n: S.count(100_000),
        k: S.count(100_000),
        drill_n: S.count(10_000),
        drill_k: S.count(10_000),
        graduated_at: S.nullable(S.iso()),
      }),
      STEP_IDS.length,
    ),
  },
  ["namespace"],
);

// ---- desk_out bodies ---------------------------------------------------------------------------

/** One typed decision from the desk. The door renders it through PAGE_TEMPLATES and re-checks it with decisionIssues(). */
export interface DecisionRecord {
  decision_id: string;
  step: StepId;
  tier: Tier;
  /** Jev P(yes) for the step's noul; null when the step has no judgment. */
  p: number | null;
  decision: Decision;
  reason: ReasonCode;
  /** What the door sends now: the action template (auto), "ask_yes_no" (ask), "link_request" (TM), or null (skip). */
  template_id: TemplateId | null;
  slots: PageSlots;
  to: RoleId[];
  /** For an ASK: the action page the door sends if the answer is yes. */
  on_yes: { template_id: TemplateId; slots: PageSlots; to: RoleId[] } | null;
  /** Dial stats at decision time (T1/T2): labels n/k with p ≥ τ, their Wilson bound, and drill verdicts (T2 rule). */
  stats: { n: number; k: number; lb95: number; tau: number; drill_n: number; drill_k: number } | null;
  /** Jev judgment key (the desk's log is keyed by these hashes). */
  judgment: { state_hash: string; spec_hash: string; model: string } | null;
  /** The logistics query whose answer a logistics_ready page links to ({info_url}); null otherwise. */
  query_id: string | null;
  /** Lessons from Pinecone that changed this decision (shown on the decisions table). */
  lesson_ids: string[];
}

const SLOT_SCHEMAS: Readonly<Record<SlotName, JsonSchema>> = {
  rank: S.int(1, 9),
  place: S.place(),
  local_time: S.hhmm(),
  role: S.role(),
  with_role: S.role(),
  minutes: S.int(0, 1440),
  step: S.enum(STEP_IDS),
  time: S.hhmm(),
  need: S.enum(NEED_KINDS),
  amount_usd: S.int(1, 500),
  order: ROLES(8, 1),
};
/** Any slot set (all optional); validatePageSlots() checks the exact set per template. */
export const PAGE_SLOTS_SCHEMA: JsonSchema = S.obj({ ...SLOT_SCHEMAS }, SLOT_NAMES);

export const DECISION_SCHEMA: JsonSchema = S.obj({
  decision_id: S.pat("decisionId", 16),
  step: S.enum(STEP_IDS),
  tier: S.enum(TIERS),
  p: S.nullable(S.num(0, 1)),
  decision: S.enum(DECISIONS),
  reason: S.enum(REASON_CODES),
  template_id: S.nullable(S.enum(TEMPLATE_IDS)),
  slots: PAGE_SLOTS_SCHEMA,
  to: ROLES(8),
  on_yes: S.nullable(S.obj({ template_id: S.enum(TEMPLATE_IDS), slots: PAGE_SLOTS_SCHEMA, to: ROLES(8, 1) })),
  stats: S.nullable(
    S.obj({ n: S.count(100_000), k: S.count(100_000), lb95: S.num(0, 1), tau: S.num(0, 1), drill_n: S.count(10_000), drill_k: S.count(10_000) }),
  ),
  judgment: S.nullable(S.obj({ state_hash: S.pat("sha256", 64), spec_hash: S.pat("sha256", 64), model: S.pat("jevModel", 40) })),
  query_id: S.nullable(S.pat("queryId", 14)),
  lesson_ids: S.arr(S.pat("lessonId", 64), 4, 0, true),
});

export interface DecisionsBody {
  decisions: DecisionRecord[];
}
const DECISIONS_SCHEMA = S.obj({ decisions: S.arr(DECISION_SCHEMA, 32, 1) });

/** DISPLAY GRADE: web text from Apify/Pinecone. Routed to the drill page only. */
export interface LogisticsAnswer {
  query_id: string;
  need: NeedKind;
  place: string;
  source: "memory" | "live" | "none";
  latency_ms: number;
  cost_usd: number;
  answer: {
    name: string;
    address: string | null;
    open_now: boolean | null;
    hours_today: string | null;
    distance_km: number | null;
    source_url: string;
    run_id: string | null;
    dataset_id: string | null;
    fetched_at: string;
    valid_to: string | null;
  } | null;
  actor: string | null;
  recipe: { successes: number; tries: number; usd_per_answer: number } | null;
  /**
   * places: a Maps Actor (scraperlink/google-maps-scraper). page_facts: the hospital's own pages through
   * website-content-crawler, read into a JSON schema by the desk's local model (visiting hours, cafeteria, parking rates).
   */
  kind: "places" | "page_facts";
  /** The sommelier card: up to 3 keyless Store candidates with their score and whether they fit the spend cap. */
  candidates: Array<{ actor: string; score: number; feasible: boolean; note: string }>;
}
const LOGISTICS_ANSWER_SCHEMA = S.obj({
  query_id: S.pat("queryId", 14),
  need: S.enum(NEED_KINDS),
  place: S.place(),
  kind: S.enum(["places", "page_facts"]),
  candidates: S.arr(S.obj({ actor: S.text("actorName", 129), score: S.num(0, 1), feasible: S.bool(), note: S.display(120) }), 3),
  source: S.enum(["memory", "live", "none"]),
  latency_ms: S.ms(),
  cost_usd: S.usd(),
  answer: S.nullable(
    S.obj({
      name: S.display(120),
      address: S.nullable(S.display(160)),
      open_now: S.nullable(S.bool()),
      hours_today: S.nullable(S.display(80)),
      distance_km: S.nullable(S.num(0, 1000)),
      source_url: S.text("https", 300),
      run_id: S.nullable(S.text("apifyId", 32)),
      dataset_id: S.nullable(S.text("apifyId", 32)),
      fetched_at: S.iso(),
      valid_to: S.nullable(S.iso()),
    }),
  ),
  actor: S.nullable(S.text("actorName", 129)),
  recipe: S.nullable(S.obj({ successes: S.count(), tries: S.count(), usd_per_answer: S.usd() })),
});

/**
 * The desk's answer to desk_in.ops_lessons. Its envelope carries the incident_id of the ops_lessons it answers (null only
 * for lessons stored outside an incident), so the door can show it on that incident (UI event "lessons").
 */
export interface LessonsStored {
  kept: number;
  superseded: number;
  rejected: number;
  namespace: string;
  /**
   * Semantic privacy audit over every namespace (describe_index_stats lists them; 30 planted canaries).
   * positive_min: the lowest similarity of a canary to its own paraphrase (/embed only, never upserted): what a leak looks like.
   * baseline_max: the highest similarity of a canary to unrelated city records. Pass: max_similarity < positive_min − 0.15.
   */
  audit: { canaries: number; max_similarity: number; exact_hits: number; positive_min: number | null; baseline_max: number | null } | null;
}
const LESSONS_STORED_SCHEMA = S.obj({
  kept: S.count(1000),
  superseded: S.count(1000),
  rejected: S.count(1000),
  namespace: S.pat("namespace", 17),
  audit: S.nullable(
    S.obj({
      canaries: S.count(1000),
      max_similarity: S.num(0, 1),
      exact_hits: S.count(1000),
      positive_min: S.nullable(S.num(0, 1)),
      baseline_max: S.nullable(S.num(0, 1)),
    }),
  ),
});

export interface DeskStatus {
  jev: { backend: JevBackend; calls: number; input_tokens: number; cost_usd: number; p50_ms: number | null; p95_ms: number | null };
  pinecone: { searches: number; upserts: number; rerank_units: number };
  apify: { runs: number; cost_usd: number };
  anthropic: { calls: number; cost_usd: number };
}
const DESK_STATUS_SCHEMA = S.obj({
  jev: S.obj({
    backend: S.enum(JEV_BACKENDS),
    calls: S.count(),
    input_tokens: S.count(2_000_000_000),
    cost_usd: S.usd(),
    p50_ms: S.nullable(S.ms()),
    p95_ms: S.nullable(S.ms()),
  }),
  pinecone: S.obj({ searches: S.count(), upserts: S.count(), rerank_units: S.count() }),
  apify: S.obj({ runs: S.count(), cost_usd: S.usd() }),
  anthropic: S.obj({ calls: S.count(), cost_usd: S.usd() }),
});

/**
 * Exactly the typed state the desk sends to Jev for one incident (no mode: drills and real nights must look alike to
 * Jev, so calibration transfers). Deck items carry the same object, so a labeler judges what Jev judged.
 */
export interface JevState {
  situation: Situation;
  local_time: string;
  weekday: Weekday;
  on_call: RoleId[];
  notify: RoleId[];
  place: string | null;
  needs: NeedsBody["needs"];
}
const JEV_STATE_SCHEMA = S.obj({
  situation: S.enum(SITUATIONS),
  local_time: S.hhmm(),
  weekday: S.enum(WEEKDAYS),
  on_call: ROLES(8, 1),
  notify: ROLES(8),
  place: S.nullable(S.place()),
  needs: NEEDS_SCHEMA.properties!.needs!,
});
export function jevStateOf(session: SessionBody, needs: NeedsBody): JevState {
  return {
    situation: session.situation,
    local_time: needs.local_time,
    weekday: needs.weekday,
    on_call: [...needs.on_call],
    notify: [...needs.notify],
    place: needs.place,
    needs: { ...needs.needs },
  };
}

/** A label deck item. `p` stays on the door: GET /api/decks/:id serves DeckView, which has no p (blind labeling). */
export interface DeckItem {
  item_id: string;
  step: StepId;
  p: number;
  source: "tabletop" | "drill";
  state: JevState;
}
/**
 * A label deck. Decks reach the desk two ways: the desk builds them itself (the Jev tabletop batch), or W5 deploys a
 * deck file to PATHS.desk.decks (W6's demo decks). Either way the desk registers every item and publishes the deck as
 * desk_out.deck; labels count only for items the desk registered.
 */
export interface DeckBody {
  deck_id: string;
  purpose: "graduation" | "calibration";
  /** The namespace its labels count toward ("demo" or "fam-<id>"). Absent: "demo". */
  namespace?: string;
  /**
   * Where each item's p came from. "jev": a recorded Jev judgment of exactly `state`. "synthetic": a placeholder.
   * Absent counts as "synthetic". Graduation never counts labels on synthetic-p items (they still calibrate the UI flow).
   */
  p_source?: "jev" | "synthetic";
  items: DeckItem[];
}
const DECK_SCHEMA = S.obj(
  {
    deck_id: S.pat("deckId", 7),
    purpose: S.enum(["graduation", "calibration"]),
    namespace: S.pat("namespace", 17),
    p_source: S.enum(["jev", "synthetic"]),
    items: S.arr(
      S.obj({
        item_id: S.pat("itemId", 8),
        step: S.enum(STEP_IDS),
        p: S.num(0, 1),
        source: S.enum(["tabletop", "drill"]),
        state: JEV_STATE_SCHEMA,
      }),
      200,
      1,
    ),
  },
  ["namespace", "p_source"],
);
/** The namespace a deck's labels count toward, and whether they can count toward graduation at all. */
export function deckScope(deck: DeckBody): { namespace: string; graduates: boolean } {
  return { namespace: deck.namespace ?? "demo", graduates: deck.p_source === "jev" };
}

// ---- envelopes ---------------------------------------------------------------------------------

export interface GlassOutBodies {
  status: GlassStatus;
  needs: NeedsBody;
  roster: RosterBody;
  answer_ready: AnswerReady;
  postmortem_ready: PostmortemReady;
}
export interface GlassInBodies {
  event: TimelineEvent;
  question: QuestionBody;
  resolve: ResolveBody;
  shelf_ready: ShelfReady;
  fake_edit: FakeEditBody;
}
export interface DeskInBodies {
  session: SessionBody;
  needs: NeedsBody;
  roster: RosterBody;
  verdict: VerdictBody;
  ops_lessons: OpsLessonsBody;
  logistics_query: LogisticsQuery;
  labels: LabelsBody;
  dial_state: DialStateBody;
}
export interface DeskOutBodies {
  decisions: DecisionsBody;
  logistics_answer: LogisticsAnswer;
  lessons_stored: LessonsStored;
  desk_status: DeskStatus;
  deck: DeckBody;
  /** The dial's stats after every change, so the door can replay them (desk_in.dial_state) after a restore. */
  dial_state: DialStateBody;
}
export interface BodiesByDirection {
  glass_out: GlassOutBodies;
  glass_in: GlassInBodies;
  desk_in: DeskInBodies;
  desk_out: DeskOutBodies;
}
export type KindOf<D extends Direction> = Extract<keyof BodiesByDirection[D], string>;

export interface Envelope<D extends Direction, K extends KindOf<D>> {
  v: 1;
  /** The writer's epoch (newEpoch()); also the first part of the file name. */
  epoch: string;
  seq: number;
  kind: K;
  /** null only for desk traffic outside an incident (standing prep, labels, dial replay). */
  incident_id: string | null;
  from: Side;
  at: string;
  body: BodiesByDirection[D][K];
}
/** Discriminated by `kind`. */
export type AnyEnvelope<D extends Direction> = { [K in KindOf<D>]: Envelope<D, K> }[KindOf<D>];

export const BODY_SCHEMAS: { readonly [D in Direction]: Readonly<Record<KindOf<D>, JsonSchema>> } = {
  glass_out: {
    status: GLASS_STATUS_SCHEMA,
    needs: NEEDS_SCHEMA,
    roster: ROSTER_SCHEMA,
    answer_ready: ANSWER_READY_SCHEMA,
    postmortem_ready: POSTMORTEM_READY_SCHEMA,
  },
  glass_in: {
    event: TIMELINE_EVENT_SCHEMA,
    question: QUESTION_SCHEMA,
    resolve: RESOLVE_SCHEMA,
    shelf_ready: SHELF_READY_SCHEMA,
    fake_edit: FAKE_EDIT_SCHEMA,
  },
  desk_in: {
    session: SESSION_SCHEMA,
    needs: NEEDS_SCHEMA,
    roster: ROSTER_SCHEMA,
    verdict: VERDICT_SCHEMA,
    ops_lessons: OPS_LESSONS_SCHEMA,
    logistics_query: LOGISTICS_QUERY_SCHEMA,
    labels: LABELS_SCHEMA,
    dial_state: DIAL_STATE_SCHEMA,
  },
  desk_out: {
    decisions: DECISIONS_SCHEMA,
    logistics_answer: LOGISTICS_ANSWER_SCHEMA,
    lessons_stored: LESSONS_STORED_SCHEMA,
    desk_status: DESK_STATUS_SCHEMA,
    deck: DECK_SCHEMA,
    dial_state: DIAL_STATE_SCHEMA,
  },
};

export const AIRLOCK_KINDS: { readonly [D in Direction]: readonly KindOf<D>[] } = {
  glass_out: Object.keys(BODY_SCHEMAS.glass_out) as KindOf<"glass_out">[],
  glass_in: Object.keys(BODY_SCHEMAS.glass_in) as KindOf<"glass_in">[],
  desk_in: Object.keys(BODY_SCHEMAS.desk_in) as KindOf<"desk_in">[],
  desk_out: Object.keys(BODY_SCHEMAS.desk_out) as KindOf<"desk_out">[],
};

/** glass_out kinds the courier forwards to desk_in (same kind, same body, new seq). Nothing else from the glass reaches the desk. */
export const GLASS_TO_DESK: readonly ("needs" | "roster")[] = ["needs", "roster"];

/** Kinds whose bodies carry display or free text, so they are exempt from freeTextViolations(). */
export const NON_AIRLOCK_GRADE: { readonly [D in Direction]: readonly KindOf<D>[] } = {
  glass_out: [],
  glass_in: ["question", "shelf_ready"],
  desk_in: [],
  desk_out: ["logistics_answer"],
};

/** Incident-less traffic is allowed only for these desk kinds. */
const NULL_INCIDENT_OK: ReadonlySet<string> = new Set([
  "desk_in.logistics_query",
  "desk_in.labels",
  "desk_in.dial_state",
  "desk_out.logistics_answer",
  "desk_out.lessons_stored",
  "desk_out.desk_status",
  "desk_out.deck",
  "desk_out.dial_state",
]);

export const AIRLOCK_MAX_BYTES = 16 * 1024;
const MAX_BYTES_BY_KIND: Readonly<Record<string, number>> = {
  "desk_out.decisions": 64 * 1024,
  "desk_out.deck": 256 * 1024,
  "glass_in.shelf_ready": 64 * 1024,
};
export function maxEnvelopeBytes(direction: Direction, kind: string): number {
  return MAX_BYTES_BY_KIND[`${direction}.${kind}`] ?? AIRLOCK_MAX_BYTES;
}

/**
 * Covert-channel budget, enforced by the COURIER (the glass also keeps to it): at most this many glass_out files of each
 * kind per incident (96 in all), and at most one status per STATUS_MIN_INTERVAL_MS. Per-kind caps mean a status flood can
 * never starve postmortem_ready. Over the cap: quarantine, forward nothing, banner.
 */
export const GLASS_OUT_CAPS: Readonly<Record<KindOf<"glass_out">, number>> = { status: 60, needs: 8, roster: 16, answer_ready: 10, postmortem_ready: 2 };
export const STATUS_MIN_INTERVAL_MS = 2_000;

export const ENVELOPE_FILE_RE = /^([0-9a-z]{12})-([0-9]{6})-([a-z_]{2,24})\.json$/;
const EPOCH_RE = new RegExp(PATTERNS.epoch);
/** A new writer epoch: 9 base36 chars of `nowMs` (time-ordered) + 3 random base36 chars (breaks ties). */
export function newEpoch(nowMs: number = Date.now(), rand: () => number = Math.random): string {
  const t = Math.floor(nowMs).toString(36);
  if (t.length > 9) throw new RangeError("clock out of range for an epoch");
  const r = Array.from({ length: 3 }, () => Math.floor(rand() * 36).toString(36)).join("");
  return `${t.padStart(9, "0")}${r}`;
}
export function envelopeFileName(epoch: string, seq: number, kind: string): string {
  if (!EPOCH_RE.test(epoch)) throw new RangeError(`envelope epoch "${epoch}" does not match ${PATTERNS.epoch}`);
  if (!Number.isInteger(seq) || seq < 1 || seq > 999_999) throw new RangeError(`envelope seq ${seq} not in 1..999999`);
  if (!/^[a-z_]{2,24}$/.test(kind)) throw new RangeError(`envelope kind "${kind}" is not [a-z_]{2,24}`);
  return `${epoch}-${String(seq).padStart(6, "0")}-${kind}.json`;
}
export function parseEnvelopeFileName(name: string): { epoch: string; seq: number; kind: string } | null {
  const m = ENVELOPE_FILE_RE.exec(name);
  return m ? { epoch: m[1]!, seq: Number(m[2]), kind: m[3]! } : null;
}
/** A reader's position: the last (epoch, seq) it consumed. Compare with compareCursor(). */
export interface Cursor {
  epoch: string;
  seq: number;
}
export const CURSOR_START: Readonly<Cursor> = { epoch: "000000000000", seq: 0 };
export function compareCursor(a: Cursor, b: Cursor): number {
  return a.epoch < b.epoch ? -1 : a.epoch > b.epoch ? 1 : a.seq - b.seq;
}

export function envelopeSchema(direction: Direction, kind: string): JsonSchema | null {
  const bodies = BODY_SCHEMAS[direction] as Readonly<Record<string, JsonSchema>>;
  const body = Object.hasOwn(bodies, kind) ? bodies[kind] : undefined;
  if (!body) return null;
  return S.obj({
    v: S.lit(1),
    epoch: S.pat("epoch", 12),
    seq: S.int(1, 999_999),
    kind: S.lit(kind),
    incident_id: S.nullable(S.pat("incidentId", 6)),
    from: S.lit(DIRECTION_FROM[direction]),
    at: S.iso(),
    body,
  });
}

/**
 * Shape check of a parsed envelope: kind for the direction, body schema, and per-kind rules that make the whole file
 * meaningless (incident-less traffic, a timeline event's required fields). It does NOT run decisionIssues(): a decisions
 * envelope that passes its schema is split decision by decision with splitDecisions(), and the good ones go through.
 */
export function validateEnvelope<D extends Direction>(direction: D, raw: unknown): Checked<AnyEnvelope<D>> {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string") return { ok: false, issues: ["$.kind: required"] };
  const schema = envelopeSchema(direction, kind);
  if (!schema) return { ok: false, issues: [`$.kind: "${kind}" is not allowed in ${direction} (allowed: ${AIRLOCK_KINDS[direction].join(", ")})`] };
  const issues = validate(schema, raw);
  if (issues.length) return { ok: false, issues };
  const env = raw as { incident_id: string | null; body: unknown };
  if (env.incident_id === null && !NULL_INCIDENT_OK.has(`${direction}.${kind}`)) issues.push("$.incident_id: required for this kind");
  if (direction === "glass_in" && kind === "event") issues.push(...timelineEventIssues(env.body as TimelineEvent).map((i) => i.replace(/^\$/, "$.body")));
  return issues.length ? { ok: false, issues } : { ok: true, value: raw as AnyEnvelope<D>, issues: [] };
}

/**
 * The courier's single entry point for a file read from an outbox: size limit, JSON, file name ↔ epoch/seq/kind
 * agreement, then validateEnvelope(). Never throws.
 */
export function parseEnvelope<D extends Direction>(direction: D, data: Uint8Array | string, fileName?: string): Checked<AnyEnvelope<D>> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const named = fileName === undefined ? null : parseEnvelopeFileName(fileName);
  if (fileName !== undefined && !named) return { ok: false, issues: [`file name "${fileName}" does not match ${ENVELOPE_FILE_RE.source}`] };
  const limit = maxEnvelopeBytes(direction, named?.kind ?? "");
  if (bytes.byteLength > limit) return { ok: false, issues: [`envelope is ${bytes.byteLength} bytes; the limit is ${limit}`] };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (err) {
    return { ok: false, issues: [`not UTF-8 JSON: ${(err as Error).message.slice(0, 120)}`] };
  }
  if (named) {
    const r = raw as { epoch?: unknown; seq?: unknown; kind?: unknown } | null;
    if (r?.epoch !== named.epoch || r?.seq !== named.seq || r?.kind !== named.kind) return { ok: false, issues: [`file name ${fileName} disagrees with epoch/seq/kind inside`] };
  }
  return validateEnvelope(direction, raw);
}

/** What the door knows when it re-checks one decision (defense in depth). */
export interface DecisionContext {
  /** Effective allow_auto (family.json ∩ the incident's needs.allow_auto). AUTO for any other step is dropped. */
  allowAuto?: readonly StepId[];
  /** Whether Link is connected (TM sends link_request) or not (money_ask). */
  link?: LinkBackend;
  /** The family's roles and places: every role in `to`, `on_yes.to` and the slots must be the family's. */
  domains?: Partial<Record<Domain, ReadonlySet<string>>>;
}
/**
 * Split a decisions body that passed its schema: each decision is checked on its own (decisionIssues + domains), the
 * good ones are forwarded and each bad one is dropped with its issues (logged as an airlock reject for that decision).
 * One bad decision never costs the incident its other pages.
 */
export function splitDecisions(body: DecisionsBody, ctx: DecisionContext = {}): { pass: DecisionRecord[]; drop: Array<{ decision_id: string; issues: string[] }> } {
  const pass: DecisionRecord[] = [];
  const drop: Array<{ decision_id: string; issues: string[] }> = [];
  const seen = new Set<string>();
  for (const d of body.decisions) {
    const issues = decisionIssues(d, ctx);
    if (ctx.domains) issues.push(...domainIssues(DECISION_SCHEMA, d, ctx.domains));
    if (seen.has(d.decision_id)) issues.push(`decision_id ${d.decision_id} appears twice`);
    seen.add(d.decision_id);
    if (issues.length) drop.push({ decision_id: d.decision_id, issues });
    else pass.push(d);
  }
  return { pass, drop };
}

/** Sorted leaf field paths of a body, arrays collapsed to "[]" (the "field names" column of the byte ledger). */
export function fieldPaths(value: unknown, prefix = ""): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, p: string) => {
    if (Array.isArray(v)) {
      if (v.length === 0) out.add(`${p}[]`);
      for (const x of v) walk(x, `${p}[]`);
    } else if (v !== null && typeof v === "object") {
      const keys = Object.keys(v);
      if (keys.length === 0) out.add(p || "$");
      for (const k of keys) walk((v as Record<string, unknown>)[k], p ? `${p}.${k}` : k);
    } else out.add(p || "$");
  };
  walk(value, prefix);
  return [...out].sort();
}

// =============================================================================================
// 9. Decisions, page slots, rendering
// =============================================================================================

/** Issues with a slot set for a template: exactly the template's slots, each valid. */
export function validatePageSlots(templateId: TemplateId, slots: unknown): string[] {
  const def = PAGE_TEMPLATES[templateId];
  const props: Record<string, JsonSchema> = {};
  for (const s of def.slots) props[s] = SLOT_SCHEMAS[s];
  return validate(S.obj(props), slots).map((i) => `${templateId} slots: ${i}`);
}

/**
 * Decision ids are d-<incident>-NNN. The desk numbers its decisions 001..899; 900..999 belong to the door, which uses
 * them for the yes/no pages it makes itself (roster_confirm), so a verdict token's `d` always names one thing.
 */
export const DOOR_DECISION_SEQ_MIN = 900;
/** The NNN of a decision id (null if it is not one). */
export function decisionSeq(decisionId: string): number | null {
  const m = /^d-[0-9]{4,6}-([0-9]{3})$/.exec(decisionId);
  return m ? Number(m[1]) : null;
}

/**
 * Safety and consistency rules for one decision, beyond its schema. The desk must emit only decisions with no issues;
 * the door re-checks each one with splitDecisions() and drops any that fail (defense in depth), forwarding the rest.
 */
export function decisionIssues(d: DecisionRecord, ctx: Omit<DecisionContext, "domains"> = {}): string[] {
  const issues: string[] = [];
  const step = STEPS[d.step];
  const seq = decisionSeq(d.decision_id);
  if (seq !== null && seq >= DOOR_DECISION_SEQ_MIN) issues.push(`decision ids ${DOOR_DECISION_SEQ_MIN}-999 belong to the door (roster_confirm); the desk uses 001-899`);
  if (d.tier !== step.tier) issues.push(`tier ${d.tier} does not match ${d.step} (${step.tier})`);
  if (d.step === "page_on_call") issues.push("page_on_call is the door's T0 step; the desk never emits it");
  const unsure = d.p !== null && d.p >= DIAL.lo && d.p <= DIAL.hi;
  if (step.noul === null && d.judgment !== null) issues.push(`${d.step} has no Jev question, so no judgment`);
  if (d.decision === "auto") {
    if (d.tier === "T3" || d.tier === "TM") issues.push(`${d.tier} never runs AUTO`);
    if (d.reason === "plan_fact") {
      if (step.noul !== null || d.tier !== "T1") issues.push("plan_fact AUTO is only for T1 steps with no Jev question");
      if (d.p !== null || d.stats !== null) issues.push("a plan_fact AUTO has no p and no stats");
    } else {
      if (d.reason !== "graduated") issues.push("AUTO needs reason graduated (or plan_fact)");
      if (d.p === null || d.p < DIAL.tau) issues.push(`AUTO needs p ≥ τ (${DIAL.tau})`);
      if (!d.stats || d.stats.n < DIAL.minN || d.stats.lb95 < DIAL.target) issues.push(`AUTO needs n ≥ ${DIAL.minN} and lb95 ≥ ${DIAL.target}`);
      if (d.tier === "T2" && (!d.stats || d.stats.drill_k < DIAL.t2MinDrills)) issues.push(`a T2 AUTO also needs ≥ ${DIAL.t2MinDrills} drill verdicts of yes`);
    }
    if (ctx.allowAuto && !ctx.allowAuto.includes(d.step)) issues.push(`${d.step} is not in the family's allow_auto`);
    if (d.template_id !== step.action_template) issues.push(`AUTO sends ${step.action_template}`);
    if (d.to.length === 0) issues.push("AUTO needs recipients");
    if (d.on_yes !== null) issues.push("AUTO has no on_yes");
  }
  if (unsure && d.decision === "auto") issues.push(`p in [${DIAL.lo}, ${DIAL.hi}] always means ASK`);
  if (d.decision === "ask") {
    if (d.tier === "TM") {
      const want = ctx.link === undefined ? null : ctx.link === "live" ? "link_request" : "money_ask";
      if (d.template_id !== "link_request" && d.template_id !== "money_ask") issues.push("a TM ASK sends link_request (Link live) or money_ask (Link off)");
      else if (want && d.template_id !== want) issues.push(`with Link ${ctx.link}, a TM ASK sends ${want}`);
      if (d.on_yes !== null) issues.push("a TM ASK has no on_yes (approval happens in the Link app)");
    } else {
      if (d.template_id !== "ask_yes_no") issues.push("an ASK sends ask_yes_no");
      if (d.slots.step !== d.step) issues.push("an ASK's slots.step must be the step");
      if (!d.on_yes) issues.push("an ASK needs on_yes");
      else if (d.on_yes.template_id !== step.action_template) issues.push(`on_yes sends ${step.action_template}`);
    }
    if (d.to.length === 0) issues.push("an ASK needs a recipient");
  }
  if (d.decision === "skip") {
    if (d.template_id !== null || d.to.length || d.on_yes) issues.push("a skip sends nothing (template_id null, to [], on_yes null)");
    if (unsure && d.reason !== "not_needed") issues.push(`p in [${DIAL.lo}, ${DIAL.hi}] is ASK unless reason not_needed`);
  }
  const sendsLogistics = d.template_id === "logistics_ready" || d.on_yes?.template_id === "logistics_ready";
  if (sendsLogistics && d.query_id === null) issues.push("a logistics_ready page needs query_id (its {info_url} opens that answer)");
  if (!sendsLogistics && d.query_id !== null) issues.push("query_id is only for decisions that send logistics_ready");
  if (d.template_id) issues.push(...validatePageSlots(d.template_id, d.slots));
  if (d.on_yes) issues.push(...validatePageSlots(d.on_yes.template_id, d.on_yes.slots));
  return issues;
}

/** Placeholders `{name}` in a template string, in order of appearance. */
export function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]!);
}

/** Fill `{name}` placeholders. Throws if any placeholder has no value (never sends a half-rendered page). */
export function fillPlaceholders(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{([a-z_]+)\}/g, (_m, name: string) => {
    if (!Object.hasOwn(values, name)) throw new RangeError(`no value for placeholder {${name}}`);
    return values[name]!;
  });
}

/** What the door knows when rendering pages and timeline lines (from family.json / the incident). */
export interface RenderContext {
  mode: IncidentMode;
  tz: string;
  subject_label: string;
  /** null only for system pages (lockout_alert, glass_lingered). */
  incident_id: string | null;
  roles: ReadonlyMap<RoleId, string>;
  places: ReadonlyMap<string, string>;
  /**
   * Door-generated links. To SEND a page, pass every link its template uses (a missing one throws). Leave `urls` out
   * only through renderPageCopy(), the UI copy, where every link renders as LINK_STANDIN.
   */
  urls?: Partial<Record<UrlKey, string>>;
}

/** The link placeholders a template uses, in order. */
export function templateUrlKeys(templateId: TemplateId): UrlKey[] {
  return placeholdersOf(PAGE_TEMPLATES[templateId].text).filter((p): p is UrlKey => (URL_KEYS as readonly string[]).includes(p));
}

/**
 * Render a page to send. Throws on bad slots, an unknown role/place, or a missing link. Result ≤ PAGE_MAX_CHARS
 * (truncated with "…" only if a URL is huge). Drill and demo pages carry DRILL_PREFIX.
 */
export function renderPage(templateId: TemplateId, slots: PageSlots, ctx: RenderContext): string {
  if (!ctx.urls) throw new RangeError("renderPage needs ctx.urls; use renderPageCopy() for the UI copy");
  return render(templateId, slots, ctx, false);
}

/** The UI copy of a page: same text, every link replaced by LINK_STANDIN, so it may go on a stream (I-26). */
export function renderPageCopy(templateId: TemplateId, slots: PageSlots, ctx: Omit<RenderContext, "urls">): string {
  return render(templateId, slots, ctx, true);
}

function render(templateId: TemplateId, slots: PageSlots, ctx: RenderContext, copy: boolean): string {
  const issues = validatePageSlots(templateId, slots);
  if (issues.length) throw new RangeError(issues.join("; "));
  const values: Record<string, string> = {
    prefix: MODE_RULES[ctx.mode].drill ? DRILL_PREFIX : "",
    subject: ctx.subject_label,
    incident_id: ctx.incident_id ?? "",
  };
  for (const k of templateUrlKeys(templateId)) {
    if (copy) values[k] = LINK_STANDIN;
    else {
      const url = ctx.urls?.[k];
      if (!url) throw new RangeError(`${templateId} needs ctx.urls.${k}`);
      values[k] = url;
    }
  }
  for (const s of RAW_SLOT_PLACEHOLDERS) if (slots[s] !== undefined) values[s] = String(slots[s]);
  if (slots.place !== undefined) values.place_name = lookup(ctx.places, slots.place, "place");
  if (slots.role !== undefined) values.role_name = lookup(ctx.roles, slots.role, "role");
  if (slots.with_role !== undefined) values.with_role_name = lookup(ctx.roles, slots.with_role, "role");
  if (slots.step !== undefined) values.step_label = fillPlaceholders(STEPS[slots.step].label, { subject: ctx.subject_label });
  if (slots.need !== undefined) values.need_label = NEED_LABELS[slots.need];
  if (slots.order !== undefined) values.order_names = slots.order.map((r) => lookup(ctx.roles, r, "role")).join(", ");
  const text = fillPlaceholders(PAGE_TEMPLATES[templateId].text, values);
  return text.length <= PAGE_MAX_CHARS ? text : `${text.slice(0, PAGE_MAX_CHARS - 1)}…`;
}

/** Render one timeline line (glass → Box file body; door → UI). */
export function renderEventText(ev: TimelineEvent, ctx: Omit<RenderContext, "urls" | "incident_id">): string {
  const values: Record<string, string> = {
    time: localTime(ev.at, ctx.tz, true),
    mode_label: MODE_RULES[ctx.mode].label,
  };
  if (ev.role !== undefined) values.role_name = lookup(ctx.roles, ev.role, "role");
  if (ev.step !== undefined) values.step_label = fillPlaceholders(STEPS[ev.step].label, { subject: ctx.subject_label });
  if (ev.need !== undefined) values.need_label = NEED_LABELS[ev.need];
  if (ev.place !== undefined) values.place_name = lookup(ctx.places, ev.place, "place");
  if (ev.latency_s !== undefined) values.latency_s = String(ev.latency_s);
  if (ev.verdict !== undefined) values.verdict = ev.verdict;
  if (ev.count !== undefined) values.count = String(ev.count);
  return fillPlaceholders(EVENT_TEXT[ev.type], values);
}

/** "HH:MM" (or "HH:MM:SS") of an ISO instant in an IANA time zone. */
export function localTime(iso: string, tz: string, seconds = false): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new RangeError(`not a date: ${iso}`);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return seconds ? `${get("hour")}:${get("minute")}:${get("second")}` : `${get("hour")}:${get("minute")}`;
}

/** Weekday of an ISO instant in an IANA time zone. */
export function localWeekday(iso: string, tz: string): Weekday {
  const w = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(iso));
  if (!(WEEKDAYS as readonly string[]).includes(w)) throw new RangeError(`unexpected weekday "${w}"`);
  return w as Weekday;
}

function lookup(map: ReadonlyMap<string, string>, key: string, what: string): string {
  const v = map.get(key);
  if (v === undefined) throw new RangeError(`unknown ${what} "${key}"`);
  return v;
}

/** Issues with a timeline event: base schema plus the fields its type requires. */
export function timelineEventIssues(ev: TimelineEvent): string[] {
  const issues = validate(TIMELINE_EVENT_SCHEMA, ev);
  if (issues.length) return issues;
  for (const f of EVENT_REQUIRED[ev.type]) if (ev[f] === undefined) issues.push(`$.${f}: required for ${ev.type}`);
  return issues;
}

// =============================================================================================
// 10. The binder in Box: layout, record files, plan.md
// =============================================================================================
//
// Paths are relative to the binder root ("Family Binder" or "Demo Family"):
//   README.md                                   human
//   plan.md                                     human (plain words + the structured sections below)
//   medical/<person>.md                         human (plain words)
//   records/<person>.record.md                  agent, only after a human approves a proposal
//   records/sources/<person>.source.md          agent, verbatim copy of the medical file it was verified against
//   Proposals/P-NNNN-<person>.md                agent drafts; a human ticks "- [x] Approve"
//   Incidents/<id>/er-sheet.md                  agent (deterministic renderer)
//   Incidents/<id>/NNN-<event-type>.md          agent, one per timeline event
//   Incidents/<id>/answers/qNN.md               agent (local model)
//   Incidents/<id>/postmortem.md                agent
//   Drills/<id>/review.md                       agent
//   anything else                               human ("other")

export const BINDER_PATH_KINDS = [
  "readme",
  "plan",
  "medical",
  "record",
  "record_source",
  "proposal",
  "er_sheet",
  "event",
  "answer",
  "postmortem",
  "review",
  "other",
] as const;
export type BinderPathKind = (typeof BINDER_PATH_KINDS)[number];
export const AGENT_PATH_KINDS: readonly BinderPathKind[] = ["record", "record_source", "proposal", "er_sheet", "event", "answer", "postmortem", "review"];

export interface BinderPathInfo {
  kind: BinderPathKind;
  owner: "human" | "agent";
  person?: string;
  incident_id?: string;
  n?: number;
  event_type?: EventType;
  q_id?: string;
  proposal?: string;
}

const SLUG = "([a-z][a-z0-9_]{1,15})";
const EVENT_FILE_RE = new RegExp(`^Incidents/([0-9]{4,6})/([0-9]{3})-(${EVENT_TYPES.map((t) => t.replaceAll("_", "-")).join("|")})\\.md$`);

/** Classify a binder-relative path. The glass may write only paths whose owner is "agent". */
export function classifyBinderPath(rel: string): BinderPathInfo {
  const p = rel.replace(/^\/+/, "");
  let m: RegExpExecArray | null;
  if (p === "README.md") return { kind: "readme", owner: "human" };
  if (p === "plan.md") return { kind: "plan", owner: "human" };
  if ((m = new RegExp(`^medical/${SLUG}\\.md$`).exec(p))) return { kind: "medical", owner: "human", person: m[1]! };
  if ((m = new RegExp(`^records/${SLUG}\\.record\\.md$`).exec(p))) return { kind: "record", owner: "agent", person: m[1]! };
  if ((m = new RegExp(`^records/sources/${SLUG}\\.source\\.md$`).exec(p))) return { kind: "record_source", owner: "agent", person: m[1]! };
  if ((m = new RegExp(`^Proposals/(P-[0-9]{4})-${SLUG}\\.md$`).exec(p))) return { kind: "proposal", owner: "agent", proposal: m[1]!, person: m[2]! };
  if ((m = /^Incidents\/([0-9]{4,6})\/er-sheet\.md$/.exec(p))) return { kind: "er_sheet", owner: "agent", incident_id: m[1]! };
  if ((m = EVENT_FILE_RE.exec(p))) {
    const n = Number(m[2]);
    if (n >= 1) return { kind: "event", owner: "agent", incident_id: m[1]!, n, event_type: m[3]!.replaceAll("-", "_") as EventType };
  }
  if ((m = /^Incidents\/([0-9]{4,6})\/answers\/(q[0-9]{2})\.md$/.exec(p))) return { kind: "answer", owner: "agent", incident_id: m[1]!, q_id: m[2]! };
  if ((m = /^Incidents\/([0-9]{4,6})\/postmortem\.md$/.exec(p))) return { kind: "postmortem", owner: "agent", incident_id: m[1]! };
  if ((m = /^Drills\/([0-9]{4,6})\/review\.md$/.exec(p))) return { kind: "review", owner: "agent", incident_id: m[1]! };
  return { kind: "other", owner: "human" };
}

export function agentMayWrite(rel: string): boolean {
  return classifyBinderPath(rel).owner === "agent";
}

/**
 * The binder kinds boxmount copies into RAM and re-polls: what the ER sheet, the roster and Ask the binder read.
 * Past Incidents/** and Drills/** are never mounted (they grow by about 37 files per incident and would break the
 * mount budget), and neither are other human files.
 */
export const MOUNTED_KINDS: readonly BinderPathKind[] = ["readme", "plan", "medical", "record", "record_source", "proposal"];
export function binderPathMounted(rel: string): boolean {
  return MOUNTED_KINDS.includes(classifyBinderPath(rel).kind);
}

// ---- records/<person>.record.md ---------------------------------------------------------------
//
//   ---
//   record: v1
//   person: dad
//   display_name: Robert Demo
//   verified_by: Ben
//   verified_at: 2026-11-28
//   source_sha1: <sha1 of medical/dad.md as verified>     (optional)
//   source_version: 6                                      (optional)
//   proposal: P-0004                                       (optional)
//   ---
//   # Robert Demo: verified record                         (optional title)
//
//   ## Allergies
//   - penicillin | reaction: hives | severity: moderate
//
//   ## Medications
//   - apixaban | dose: 5 mg | schedule: twice daily | for: atrial fibrillation | flag: anticoagulant
//
// Entries are "- <head> | key: value | key: value" (" | " separates). Notes entries are free lines.

export const RECORD_SECTIONS = [
  "Identifiers",
  "Allergies",
  "Medications",
  "Conditions",
  "Devices",
  "Directives",
  "Care team",
  "Insurance",
  "Emergency contacts",
  "Notes",
] as const;
export type RecordSection = (typeof RECORD_SECTIONS)[number];
export const RECORD_KEYS: Readonly<Record<RecordSection, readonly string[]>> = {
  Identifiers: ["value"],
  Allergies: ["reaction", "severity"],
  Medications: ["dose", "schedule", "for", "flag", "since"],
  Conditions: ["since", "note"],
  Devices: ["model", "note"],
  Directives: ["value", "where"],
  "Care team": ["name", "phone", "org"],
  Insurance: ["carrier", "member_id", "group", "phone"],
  "Emergency contacts": ["name", "phone", "relation"],
  Notes: [],
};
export const RECORD_ENUMS: Readonly<Record<string, readonly string[]>> = {
  severity: ["mild", "moderate", "severe", "anaphylaxis"],
  flag: ["anticoagulant", "insulin", "opioid", "immunosuppressant", "seizure", "other"],
};
const RECORD_META_KEYS = ["record", "person", "display_name", "verified_by", "verified_at", "source_sha1", "source_version", "proposal"] as const;

export interface RecordEntry {
  head: string;
  fields: Readonly<Record<string, string>>;
  /** 1-based line number in the file. */
  line: number;
}
export interface RecordMeta {
  record: "v1";
  person: string;
  display_name: string;
  verified_by: string;
  verified_at: string;
  source_sha1: string | null;
  source_version: number | null;
  proposal: string | null;
}
export interface VerifiedRecord {
  meta: RecordMeta;
  title: string | null;
  sections: Partial<Record<RecordSection, RecordEntry[]>>;
}

/** Parse and validate a record file. `record` is null when there are issues. Tolerates CRLF and a BOM. */
export function parseRecordMd(text: string): { record: VerifiedRecord | null; issues: string[] } {
  const issues: string[] = [];
  const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0] !== "---") return { record: null, issues: ["line 1: front matter must start with ---"] };
  const end = lines.indexOf("---", 1);
  if (end < 0) return { record: null, issues: ["front matter is not closed with ---"] };
  const meta: Record<string, string> = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const m = /^([a-z][a-z0-9_]*):\s*(.*?)\s*$/.exec(line);
    if (!m) {
      issues.push(`line ${i + 1}: expected "key: value"`);
      continue;
    }
    const [, key, value] = m as unknown as [string, string, string];
    if (!(RECORD_META_KEYS as readonly string[]).includes(key)) issues.push(`line ${i + 1}: unknown front-matter key "${key}"`);
    else if (Object.hasOwn(meta, key)) issues.push(`line ${i + 1}: duplicate key "${key}"`);
    else meta[key] = value;
  }
  for (const k of ["record", "person", "display_name", "verified_by", "verified_at"]) if (!meta[k]) issues.push(`front matter: ${k} is required`);
  if (meta.record && meta.record !== "v1") issues.push(`front matter: record must be v1, got "${meta.record}"`);
  if (meta.person && !RE.slug.test(meta.person)) issues.push(`front matter: person "${meta.person}" is not a slug`);
  if (meta.verified_at && !isDate(meta.verified_at)) issues.push(`front matter: verified_at "${meta.verified_at}" is not YYYY-MM-DD`);
  if (meta.source_sha1 && !/^[0-9a-f]{40}$/.test(meta.source_sha1)) issues.push("front matter: source_sha1 is not 40 hex characters");
  if (meta.source_version && !/^[0-9]{1,6}$/.test(meta.source_version)) issues.push("front matter: source_version is not an integer");
  if (meta.proposal && !/^P-[0-9]{4}$/.test(meta.proposal)) issues.push("front matter: proposal is not P-NNNN");

  let title: string | null = null;
  let section: RecordSection | null = null;
  const sections: Partial<Record<RecordSection, RecordEntry[]>> = {};
  for (let i = end + 1; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    const no = i + 1;
    if (!line.trim()) continue;
    if (line.startsWith("# ") && section === null && title === null) {
      title = line.slice(2).trim();
      continue;
    }
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      const name = h[1]!.trim();
      if (!(RECORD_SECTIONS as readonly string[]).includes(name)) {
        issues.push(`line ${no}: unknown section "${name}" (allowed: ${RECORD_SECTIONS.join(", ")})`);
        section = null;
        continue;
      }
      section = name as RecordSection;
      if (sections[section]) issues.push(`line ${no}: duplicate section "${name}"`);
      sections[section] = sections[section] ?? [];
      continue;
    }
    if (!section) {
      issues.push(`line ${no}: text outside a section`);
      continue;
    }
    if (!line.startsWith("- ")) {
      issues.push(`line ${no}: expected an entry "- …"`);
      continue;
    }
    const body = line.slice(2).trim();
    if (section === "Notes") {
      if (body) sections.Notes!.push({ head: body, fields: {}, line: no });
      continue;
    }
    const [head, ...parts] = body.split(" | ");
    if (!head?.trim()) {
      issues.push(`line ${no}: entry has no head`);
      continue;
    }
    const fields: Record<string, string> = {};
    for (const part of parts) {
      const kv = /^([a-z_]+):\s*(.+)$/.exec(part.trim());
      if (!kv) {
        issues.push(`line ${no}: "${part.trim().slice(0, 40)}" is not "key: value"`);
        continue;
      }
      const [, key, value] = kv as unknown as [string, string, string];
      if (!RECORD_KEYS[section].includes(key)) issues.push(`line ${no}: key "${key}" is not allowed in ${section}`);
      else if (Object.hasOwn(fields, key)) issues.push(`line ${no}: duplicate key "${key}"`);
      else if (Object.hasOwn(RECORD_ENUMS, key) && !RECORD_ENUMS[key]!.includes(value.trim())) {
        issues.push(`line ${no}: ${key} "${value.trim()}" is not one of ${RECORD_ENUMS[key]!.join(", ")}`);
      } else fields[key] = value.trim();
    }
    sections[section]!.push({ head: head.trim(), fields, line: no });
  }
  if (issues.length) return { record: null, issues };
  return {
    record: {
      meta: {
        record: "v1",
        person: meta.person!,
        display_name: meta.display_name!,
        verified_by: meta.verified_by!,
        verified_at: meta.verified_at!,
        source_sha1: meta.source_sha1 ?? null,
        source_version: meta.source_version ? Number(meta.source_version) : null,
        proposal: meta.proposal ?? null,
      },
      title,
      sections,
    },
    issues,
  };
}

function isDate(s: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// ---- plan.md (structured sections; everything else is plain words the glass ignores) -----------
//
//   ## On call                 1. Ada — child_a        (also "1. Ada (child_a)"; "-" or "–" also work)
//   ## Places                  - er: hosp_02           keys: er, pharmacy, school, work, vet, home
//   ## Needs                   - pet_care_by: 07:00 | none · school_pickup_by: 15:15 | none ·
//                              overnight_bag / pharmacy_tonight / parking: yes | no · hotel_for: aunt | none
//   ## Notify                  - aunt                  relatives to tell who are not on call
//   ## Agent may do alone      - notify_relative       step ids (see STEPS)

export const PLAN_SECTIONS = ["On call", "Places", "Needs", "Notify", "Agent may do alone"] as const;
export const PLAN_PLACE_KEYS = ["er", "pharmacy", "school", "work", "vet", "home"] as const;
export type PlanPlaceKey = (typeof PLAN_PLACE_KEYS)[number];

export interface PlanParse {
  on_call: Array<{ rank: number; display_name: string; role: RoleId }>;
  places: Partial<Record<PlanPlaceKey, string>>;
  needs: NeedsBody["needs"];
  notify: RoleId[];
  allow_auto: StepId[];
  issues: string[];
}

/** Deterministic parse of plan.md's structured sections. Unknown sections are plain words and are ignored. */
export function parsePlanMd(text: string): PlanParse {
  const out: PlanParse = {
    on_call: [],
    places: {},
    needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: false, parking: false, hotel_for: null },
    notify: [],
    allow_auto: [],
    issues: [],
  };
  let section: string | null = null;
  const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const isRole = (s: string): s is RoleId => (ROLE_IDS as readonly string[]).includes(s);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    const no = i + 1;
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      const name = h[1]!.trim();
      section = (PLAN_SECTIONS as readonly string[]).find((s) => s.toLowerCase() === name.toLowerCase()) ?? null;
      return;
    }
    if (!section || !line) return;
    if (section === "On call") {
      const m = /^([0-9]{1,2})\.\s+(.+?)\s*(?:[—–-]\s*([a-z_]+)|\(([a-z_]+)\))\s*$/.exec(line);
      if (!m) {
        if (/^[0-9]{1,2}\./.test(line)) out.issues.push(`line ${no}: on-call entry needs a role id ("1. Ada — child_a")`);
        return;
      }
      const role = (m[3] ?? m[4])!;
      if (!isRole(role)) out.issues.push(`line ${no}: unknown role "${role}"`);
      else if (out.on_call.some((o) => o.role === role)) out.issues.push(`line ${no}: ${role} is listed twice`);
      else out.on_call.push({ rank: Number(m[1]), display_name: m[2]!.trim(), role });
      return;
    }
    const item = /^[-*]\s+(.+)$/.exec(line)?.[1]?.trim();
    if (!item) return;
    if (section === "Notify" || section === "Agent may do alone") {
      const v = item.toLowerCase();
      if (section === "Notify") {
        if (isRole(v)) out.notify.push(v);
        else out.issues.push(`line ${no}: unknown role "${item}"`);
      } else if ((STEP_IDS as readonly string[]).includes(v)) out.allow_auto.push(v as StepId);
      else out.issues.push(`line ${no}: unknown step "${item}"`);
      return;
    }
    const kv = /^([a-z_]+):\s*(.+)$/.exec(item);
    if (!kv) {
      out.issues.push(`line ${no}: expected "key: value"`);
      return;
    }
    const key = kv[1]!;
    const value = kv[2]!.trim().toLowerCase();
    if (section === "Places") {
      if (!(PLAN_PLACE_KEYS as readonly string[]).includes(key)) out.issues.push(`line ${no}: unknown place key "${key}"`);
      else if (!RE.placeId.test(value)) out.issues.push(`line ${no}: "${value}" is not a place id`);
      else out.places[key as PlanPlaceKey] = value;
      return;
    }
    // Needs
    const yesNo = (v: string): boolean | null => (v === "yes" ? true : v === "no" ? false : null);
    switch (key) {
      case "pet_care_by":
      case "school_pickup_by":
        if (value === "none") out.needs[key] = null;
        else if (RE.hhmm.test(value)) out.needs[key] = value;
        else out.issues.push(`line ${no}: ${key} must be HH:MM or none`);
        break;
      case "overnight_bag":
      case "pharmacy_tonight":
      case "parking": {
        const b = yesNo(value);
        if (b === null) out.issues.push(`line ${no}: ${key} must be yes or no`);
        else out.needs[key] = b;
        break;
      }
      case "hotel_for":
        if (value === "none") out.needs.hotel_for = null;
        else if (isRole(value)) out.needs.hotel_for = value;
        else out.issues.push(`line ${no}: hotel_for must be a role id or none`);
        break;
      default:
        out.issues.push(`line ${no}: unknown need "${key}"`);
    }
  });
  out.on_call.sort((a, b) => a.rank - b.rank);
  out.notify = [...new Set(out.notify)];
  out.allow_auto = [...new Set(out.allow_auto)];
  return out;
}

// =============================================================================================
// 11. Ports: the pluggable backends (implementations live in their workstreams)
// =============================================================================================

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One Sprites REST request. `path` starts with /v1/. */
export interface SpritesRequest {
  method: HttpMethod;
  path: string;
  query?: Record<string, string | number | boolean | readonly string[]>;
  json?: unknown;
  body?: Uint8Array | string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}
export interface SpritesResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}
/**
 * token: fetch https://api.sprites.dev with `Authorization: Bearer <restricted token>` read from BG_TOKEN_FILE.
 * cli:   spawn `sprite api <path?query> -- -X <M> -sS -o <tmp> -D <tmp> -w '\n__BG_STATUS__%{http_code}\n' [--data-binary @-]`
 *        on the laptop (the org token never leaves the CLI). Ignore stderr lines ("Calling API", "bind: warning").
 */
export interface SpritesTransport {
  readonly kind: TransportKind;
  request(req: SpritesRequest): Promise<SpritesResponse>;
}

export interface SpriteInfo {
  name: string;
  status: "cold" | "warm" | "running" | (string & {});
  created_at: string;
  url: string | null;
}
export interface FsEntry {
  name: string;
  path: string;
  size: number;
  isDir: boolean;
  modTime: string;
}
/** Decoded POST /exec response (MEASURED framing: 0x01 stdout, 0x02 stderr, 0x03 + 1-byte exit code; no length prefix). */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  ms: number;
}
export interface ServiceDef {
  cmd: string;
  args: string[];
  needs: string[];
  dir?: string;
  env?: Record<string, string>;
  http_port?: number | null;
}
export type PolicyKind = "network" | "privileges" | "resources";

/** Self-imposed privilege drop for services (MEASURED: NoNewPrivs 1, CapEff 0, sudo refused; Bun and `ollama serve` still work). */
export const SERVICE_HARDENING: readonly string[] = ["setpriv", "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all"];
/** `?duration=` for services PUT/start: a Go duration string. "1ms" returns in one round trip; 0, 1 and "0s" fall back to 5 s (MEASURED). */
export const SERVICE_LOG_WINDOW = "1ms";

/**
 * The only way the door and the CLI define a service: wrapped in SERVICE_HARDENING. PUT /services defines AND starts it.
 * http_port: the port the Sprite URL routes to (the door's service only).
 */
export function hardenedService(
  cmd: string,
  args: readonly string[],
  opts: { env?: Record<string, string>; dir?: string; needs?: readonly string[]; http_port?: number } = {},
): ServiceDef {
  if (!cmd || cmd.startsWith("-")) throw new RangeError(`service command "${cmd}" is not a program`);
  if (opts.http_port !== undefined && !(Number.isInteger(opts.http_port) && opts.http_port > 0 && opts.http_port < 65536)) throw new RangeError(`http_port ${opts.http_port}`);
  const [wrapper, ...flags] = SERVICE_HARDENING;
  return {
    cmd: wrapper!,
    args: [...flags, cmd, ...args],
    needs: [...(opts.needs ?? [])],
    ...(opts.env ? { env: { ...opts.env } } : {}),
    ...(opts.dir ? { dir: opts.dir } : {}),
    ...(opts.http_port !== undefined ? { http_port: opts.http_port } : {}),
  };
}

/** True when a service definition runs through SERVICE_HARDENING (the door asserts this before every PUT). */
export function isHardened(def: ServiceDef): boolean {
  return def.cmd === SERVICE_HARDENING[0] && SERVICE_HARDENING.slice(1).every((f, i) => def.args[i] === f) && def.args.length > SERVICE_HARDENING.length - 1;
}

/**
 * One service as GET /v1/sprites/{name}/services/{svc} reports it. MEASURED on hg-dev 2026-11-29 09:25 UTC: 200 with
 * {name, cmd, args, env, dir, needs, state: {name, status, pid, started_at, next_restart_at}} ("running", pid 2693,
 * started_at with nanoseconds); 404 with the text "service not found: <svc>". Only "running" has been observed.
 */
export interface ServiceStatus {
  status: "running" | (string & {});
  pid: number | null;
  /** As the API gives it (RFC 3339, nanoseconds). */
  started_at: string | null;
  /** isHardened() of the definition the Sprite holds (I-24, checked live). */
  hardened: boolean;
}

/** src/core/fleet.ts (W1): createFleet(transport, actor) returns this. Every method runs fleetOpAllowed() first. */
export interface Fleet {
  readonly transport: TransportKind;
  list(prefix?: string): Promise<SpriteInfo[]>;
  get(name: string): Promise<SpriteInfo | null>;
  create(name: string, opts?: { urlAuth?: "sprite" | "public" }): Promise<SpriteInfo>;
  /** DELETE, then poll GET until 404 (≤ 30 s). */
  destroy(name: string): Promise<{ status: number; confirmed404: boolean; ms: number }>;
  exec(name: string, cmd: readonly string[], opts?: { stdin?: Uint8Array | string; env?: Record<string, string>; dir?: string; timeoutMs?: number }): Promise<ExecResult>;
  readFile(name: string, path: string): Promise<Uint8Array | null>;
  writeFile(name: string, path: string, data: Uint8Array | string, opts?: { mode?: string; mkdir?: boolean }): Promise<void>;
  listDir(name: string, path: string): Promise<FsEntry[] | null>;
  rename(name: string, from: string, to: string): Promise<void>;
  remove(name: string, path: string, opts?: { recursive?: boolean }): Promise<void>;
  setPolicy(name: string, kind: PolicyKind, body: unknown): Promise<void>;
  getPolicy(name: string, kind: PolicyKind): Promise<unknown>;
  putService(name: string, service: string, def: ServiceDef): Promise<void>;
  startService(name: string, service: string): Promise<void>;
  stopService(name: string, service: string): Promise<void>;
  /**
   * GET …/services/{svc}; null on 404. Read-only (guard op service_get). Optional in v2.1 so existing fakes still
   * type-check; W1's createFleet implements it, and a later sync makes it required.
   */
  serviceStatus?(name: string, service: string): Promise<ServiceStatus | null>;
  checkpoint(name: string, comment: string): Promise<{ id: string; ms: number }>;
  restore(name: string, checkpointId: string): Promise<{ ms: number }>;
  usage(query: { start: string; end?: string; interval?: string; group_by?: "sprite" }): Promise<unknown>;
}

/** A directory on a Sprite (through the fleet) or on the local disk (tests, local desk). Paths are absolute. */
export interface SpriteFs {
  readonly where: string;
  list(dir: string): Promise<FsEntry[]>;
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, data: Uint8Array | string, opts?: { mode?: string }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string, opts?: { recursive?: boolean }): Promise<void>;
}

export interface BoxUserRef {
  id: string;
  name: string;
}
export interface BoxEntry {
  type: "file" | "folder";
  id: string;
  name: string;
  etag: string | null;
  sha1: string | null;
  size: number | null;
  version_number: number | null;
  modified_at: string | null;
  modified_by: BoxUserRef | null;
}
export interface BoxVersionInfo {
  id: string;
  sha1: string | null;
  size: number | null;
  modified_at: string | null;
  modified_by: BoxUserRef | null;
  current: boolean;
}
/** The glass's only view of Box. gateway: src/glass/box-gateway.ts (W2, over src/partners/box.ts). fake: src/demo/fakebox.ts (W6). */
export interface BoxPort {
  readonly backend: BoxBackend;
  whoami(): Promise<BoxUserRef>;
  /** The binder root as the agent account sees it (a folder shared with it). Never creates it. */
  findRoot(root: BinderRoot): Promise<BoxEntry | null>;
  list(folderId: string): Promise<BoxEntry[]>;
  info(fileId: string): Promise<BoxEntry>;
  readText(fileId: string): Promise<string>;
  /** Create missing folders of `path` (e.g. "Incidents/1207/answers") under parentId; returns the last folder id. */
  ensureFolder(parentId: string, path: string): Promise<string>;
  /** New file, or a new version of an existing same-named file. With ifMatch, refuses (throws) if the etag changed. */
  writeText(folderId: string, name: string, content: string, opts?: { ifMatch?: string }): Promise<{ entry: BoxEntry; created: boolean }>;
  versions(fileId: string): Promise<{ versions: BoxVersionInfo[]; history_available: boolean }>;
  /** Attempts a DELETE; the connector must refuse it (proof check box_delete_refused). */
  tryDelete(fileId: string): Promise<{ status: number; refused: boolean }>;
}
/**
 * The errors both BoxPort backends throw (BUILD_SPEC §4.3), so `instanceof` works whichever backend the glass holds.
 * src/partners/box.ts (W2) and src/demo/fakebox.ts (W6) throw these classes (re-exporting them is fine).
 */
/** writeText with a stale ifMatch (Box 412, most likely a human edit). Nothing was written. */
export class BoxStaleWriteError extends Error {
  readonly status = 412;
  readonly fileId: string;
  readonly expectedEtag: string;
  /** The etag the file has now, when the backend knows it. */
  readonly currentEtag: string | null;
  constructor(fileId: string, expectedEtag: string, currentEtag: string | null = null) {
    super(`Box file ${fileId} changed since etag ${expectedEtag}${currentEtag ? ` (it is now ${currentEtag})` : ""}; nothing was written`);
    this.name = "BoxStaleWriteError";
    this.fileId = fileId;
    this.expectedEtag = expectedEtag;
    this.currentEtag = currentEtag;
  }
}
/** A file or folder id the backend does not have (Box 404). */
export class BoxNotFoundError extends Error {
  readonly status = 404;
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "BoxNotFoundError";
  }
}
/** A name is taken by an item of the other type, or by a same-named file where a new one was expected (Box 409). */
export class BoxConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "BoxConflictError";
  }
}

export interface FakeBoxPort extends BoxPort {
  readonly backend: "fake";
  /** Apply a scripted human edit from the seed (demo drills). */
  applyEdit(editId: FakeEditId): Promise<BoxEntry>;
  /** Write as a human user (tests). `path` is binder-relative. */
  humanWrite(path: string, content: string, byUserId: string): Promise<BoxEntry>;
  /** Current state in seed form, for assertions and the demo-box mirror. */
  snapshot(): FakeBoxSeed;
}
export interface FakeBoxOptions {
  seed: FakeBoxSeed;
  /** Persist state as files under this directory (glass: PATHS.glass.fakebox). null = memory only. */
  persistDir?: string | null;
  clock?: () => Date;
  /** Simulated latency per call (default 0; use ~200 ms to rehearse gateway timing). */
  latencyMs?: number;
}
/** Signature of createFakeBox in src/demo/fakebox.ts (W6). */
export type CreateFakeBox = (opts: FakeBoxOptions) => FakeBoxPort;

export interface OutgoingPage {
  page_id: string;
  /** null for system pages (lockout_alert). */
  incident_id: string | null;
  role: RoleId;
  template_id: TemplateId;
  /** Rendered with renderPage(); ≤ PAGE_MAX_CHARS. */
  text: string;
  /** Pushover priority: 2 only for "emergency" templates in a real incident. */
  priority: 0 | 1 | 2;
  drill: boolean;
  /** The ack link (also used as Pushover `url`). */
  url: string | null;
  /**
   * v2.1: the decision its Yes/No links answer, for templates whose text has {yes_url} (ask_yes_no, pet_care,
   * school_pickup, overnight_bag, roster_confirm); null or absent otherwise. The pager copies it into PageView.decision_id.
   */
  decision_id?: string | null;
}
export interface PageReceipt {
  page_id: string;
  backend: PagerBackend;
  /** Pushover receipt id (priority 2 only); null otherwise. */
  receipt: string | null;
  accepted_at: string;
  ms: number;
}
export interface PageStatus {
  page_id: string;
  acked: boolean;
  acked_at: string | null;
  expired: boolean;
}
/** src/door/pager/{webphones,pushover}.ts (W1). Never retries a 4xx unchanged (Pushover blocks the shared gateway IP). */
export interface Pager {
  readonly backend: PagerBackend;
  send(page: OutgoingPage): Promise<PageReceipt>;
  status(receipt: PageReceipt): Promise<PageStatus>;
}

/** src/desk/jev-backend.ts (W3). Same signatures as src/partners/jev.ts judge()/fanout(). */
export interface JevPort {
  readonly backend: JevBackend;
  judge<Q extends QuestionSet>(state: Content, questions: Q, opts?: JudgeOptions<Q>): Promise<Judgment<Q>>;
  fanout<T, Q extends QuestionSet>(
    state: Content,
    items: readonly T[],
    questionsFor: (item: T, index: number) => Q,
    opts?: FanoutOptions<T, Q>,
  ): Promise<FanoutResult<T, Q>>;
}

/**
 * The door's model shelf. W5 builds it ON bg-door (`./break-glass shelf build`): a short, read-back egress window lets
 * bg-door fetch the Ollama release (keeping the 82.5 MB of CPU files: bin/ollama and lib/ollama/libggml-*) and the model
 * manifest and blobs by plain HTTP, sha256-pinned, with no ollama process on the door. W1 pushes it to a glass; W2 verifies
 * and serves it. Paths: runtime/bin/ollama, runtime/lib/ollama/<lib>, models/manifests/registry.ollama.ai/library/<m>/<tag>,
 * models/blobs/sha256-<hex>.
 */
export interface ShelfManifest {
  v: 1;
  model_id: ModelId;
  embed_model: typeof EMBED_MODEL | null;
  ollama_version: string;
  files: ShelfFile[];
  total_bytes: number;
  created_at: string;
}
export const SHELF_MANIFEST_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  model_id: S.enum(MODEL_IDS),
  embed_model: S.nullable(S.enum([EMBED_MODEL])),
  ollama_version: S.text("display", 20),
  files: S.arr(SHELF_FILE_SCHEMA, 64, 1),
  total_bytes: S.int(0, 64 * 1024 * 1024 * 1024),
  created_at: S.iso(),
});

// =============================================================================================
// 12. Proof checks (fixed commands only; the door never runs anything else on a glass)
// =============================================================================================

export const PROOF_CHECKS = [
  "egress_readback",
  "dns_example",
  "dns_registry",
  "raw_ip",
  "env_keys",
  "gateway_list",
  "box_delete_refused",
  "ollama_ps",
  "binder_mount",
  "glass_box_access",
  "desk_box_access",
  "door_box_access",
] as const;
export type ProofCheck = (typeof PROOF_CHECKS)[number];
export interface ProofDef {
  /** glass/desk: an exec of a FIXED_COMMANDS entry on that Sprite. door: the door does it itself (an API GET or a direct gateway call). */
  readonly where: "door" | "glass" | "desk";
  readonly command: FixedCommandId | null;
  readonly expect: string;
}
/**
 * The proof terminal's buttons, and the three access probes the door runs on its own at each phase (BUILD_SPEC §6).
 * box_access probes pass BG_BOX_CONN (the connection id) and print "status=<code>" plus only the Box user's name or the
 * gateway's own error words. MEASURED today with no Box connector: status=404 {"error":"no box connection configured for
 * this organization"}. ProofResult.observed is displayText(<the parsed status line>, 200), never the raw transcript.
 */
export const PROOFS: Readonly<Record<ProofCheck, ProofDef>> = {
  egress_readback: { where: "door", command: null, expect: "GET /policy/network equals GLASS_EGRESS" },
  dns_example: { where: "glass", command: "dns_example", expect: "status: REFUSED, rc=2" },
  dns_registry: { where: "glass", command: "dns_registry", expect: "status: REFUSED, rc=2" },
  raw_ip: { where: "glass", command: "raw_ip", expect: "rc=7 (dropped)" },
  env_keys: { where: "glass", command: "env_keys", expect: "0" },
  gateway_list: {
    where: "glass",
    command: "gateway_list",
    expect: 'exit 0 and only "provider":"box" among its connections (none until Box is added; cloud connectors need the bg-desk label, which a glass never has)',
  },
  box_delete_refused: { where: "glass", command: "box_delete", expect: '{"refused":true} (fake Box: "simulated")' },
  ollama_ps: { where: "glass", command: "ollama_ps", expect: "the model is listed on 127.0.0.1" },
  binder_mount: { where: "glass", command: "binder_mount", expect: "the binder's size and file count in /dev/shm (RAM), under the 64 MiB tmpfs" },
  glass_box_access: { where: "glass", command: "box_access", expect: "status=200 and the agent account's name" },
  desk_box_access: { where: "desk", command: "box_access", expect: "status=403 sprite name must start with 'bgx-glass-'" },
  door_box_access: { where: "door", command: null, expect: "bg-door: status=403 from the gateway; a laptop door: 'laptop: not a Sprite' (status 0)" },
};

// =============================================================================================
// 13. Door ↔ UI: HTTP routes, payloads, SSE events
// =============================================================================================

export const INCIDENT_STATES = ["opening", "paging", "birthing", "live", "resolving", "resolved", "failed"] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];
export const COMPUTER_STATES = ["asleep", "awake", "born", "locked", "ready", "dying", "gone", "unknown"] as const;
export type ComputerState = (typeof COMPUTER_STATES)[number];
export const PHONE_STATES = ["idle", "ringing", "acked", "escalated"] as const;
export type PhoneState = (typeof PHONE_STATES)[number];

/** SSE events (sent with src/ui/server.ts emit(type, payload, audience): data = {type, t, ...payload}). */
export const UI_EVENT_TYPES = [
  "incident",
  "computer",
  "phone",
  "page",
  "ack",
  "decision",
  "timeline",
  "airlock",
  "glass_status",
  "shelf",
  "proof",
  "access",
  "answer",
  "logistics",
  "bill",
  "banner",
  /** v2.1: the glass's postmortem_ready, once the courier passed it (the Resolve shot: box_writes_outside_window). */
  "postmortem",
  /** v2.1: the desk's lessons_stored for an incident's ops_lessons (kept, superseded, the canary audit). */
  "lessons",
] as const;
export type UiEventType = (typeof UI_EVENT_TYPES)[number];

/**
 * Allowed state changes (W1 emits them, W4 animates them; neither invents others).
 * Incident: pages go out in "paging" before the birth starts; "live" = the ER sheet is written; a failed incident can
 * only be closed. Glass rows: born (created) → locked (egress read back) → ready (ER sheet) → dying (DELETE sent) →
 * gone (404 confirmed). Door and desk rows: asleep ↔ awake. Phones ring again on a new page (e.g. on_call_changed).
 */
export const INCIDENT_TRANSITIONS: Readonly<Record<IncidentState, readonly IncidentState[]>> = {
  opening: ["paging", "failed"],
  paging: ["birthing", "resolving", "failed"],
  birthing: ["live", "resolving", "failed"],
  live: ["resolving", "failed"],
  resolving: ["resolved", "failed"],
  resolved: [],
  failed: ["resolved"],
};
export const COMPUTER_TRANSITIONS: Readonly<Record<ComputerState, readonly ComputerState[]>> = {
  asleep: ["awake", "gone", "unknown"],
  awake: ["asleep", "gone", "unknown"],
  born: ["locked", "dying", "gone", "unknown"],
  locked: ["ready", "dying", "gone", "unknown"],
  ready: ["dying", "gone", "unknown"],
  dying: ["gone", "unknown"],
  gone: [],
  unknown: ["asleep", "awake", "born", "locked", "ready", "dying", "gone"],
};
export const PHONE_TRANSITIONS: Readonly<Record<PhoneState, readonly PhoneState[]>> = {
  idle: ["ringing"],
  ringing: ["acked", "escalated", "idle"],
  escalated: ["acked", "idle"],
  acked: ["ringing", "idle"],
};
export function canTransition<S extends string>(table: Readonly<Record<S, readonly S[]>>, from: S, to: S): boolean {
  return from === to || table[from].includes(to);
}

/**
 * Who may receive a UI event. emit(type, payload, audience) in src/ui/server.ts (W4) routes on it:
 *   /events (no token)            "public" only: demos, door/desk rows, bills
 *   /events?token=<incident|demo> "public" plus "incident:<that id>"
 *   /phone/:token/events          "phone:<that phone id>" only
 * Real and drill incidents are "incident:<id>", never "public" (I-27). Ledger rows whose data is {family: …} never stream.
 */
export type UiAudience = "public" | `incident:${string}` | `phone:${string}`;
export function audienceFor(mode: IncidentMode, incidentId: string): UiAudience {
  return MODE_RULES[mode].audience === "public" ? "public" : `incident:${incidentId}`;
}
/**
 * Who is watching a stream: resolved from the request's token by the door (W1) and handed to src/ui/server.ts (W4)
 * through startServer({ viewer: (req, url) => UiViewer | null }). null or {} = the public.
 */
export interface UiViewer {
  incident_id?: string | null;
  phone_id?: string | null;
}
export function audienceReaches(audience: UiAudience, viewer: UiViewer): boolean {
  if (viewer.phone_id) return audience === `phone:${viewer.phone_id}`;
  if (audience === "public") return true;
  return !!viewer.incident_id && audience === `incident:${viewer.incident_id}`;
}
/** The emit() contract. The third argument is new in v2 and optional (default "public"), so old callers still compile. */
export type Emit = (type: UiEventType, payload: Record<string, unknown>, audience?: UiAudience) => void;
export const API_ERRORS = [
  "bad_request",
  "bad_capability",
  "bad_pin",
  "locked",
  "busy",
  "queue_full",
  "not_found",
  "forbidden",
  "expired",
  "rate_limited",
  "not_available",
  "internal",
] as const;
export type ApiErrorCode = (typeof API_ERRORS)[number];

export interface ComputerRow {
  name: string;
  role: "door" | "desk" | "glass";
  host: "sprite" | "laptop";
  state: ComputerState;
  incident_id: string | null;
  born_at: string | null;
  gone_at: string | null;
  lived_s: number | null;
  /** From the last access probe of this computer (200 → its binder root), not from its name. */
  can_read: BinderRoot | "nothing";
  /** Status of that probe (0: not a Sprite; null: not probed yet). */
  box_status: number | null;
  egress: EgressProfile;
  cost_usd: number | null;
}
export interface PhoneRow {
  phone_id: string;
  role: RoleId;
  display_name: string;
  state: PhoneState;
  page_id: string | null;
  rang_at: string | null;
  acked_at: string | null;
  joined: "drill_page" | "own_phone";
  /**
   * v2.1: the role's current on-call rank (1 = first; null = notify only). It changes with a plan edit, so every phone
   * event re-sorts the panel, including in a replay (which cannot re-fetch /api/phones).
   */
  rank?: number | null;
}
export interface PageView {
  page_id: string;
  incident_id: string | null;
  role: RoleId;
  template_id: TemplateId;
  /** renderPageCopy(): links are LINK_STANDIN. The schema rejects any "://" (I-26). */
  text: string;
  backend: PagerBackend;
  priority: 0 | 1 | 2;
  drill: boolean;
  sent_at: string;
  acked_at: string | null;
  escalated: boolean;
  /**
   * v2.1: the decision this page's Yes/No links answer (OutgoingPage.decision_id: templates with {yes_url}, including the
   * door's own roster_confirm, d-<id>-9NN), so an on-page phone POSTs /verdict with it. null or absent on other pages.
   */
  decision_id?: string | null;
}
export interface IncidentSummary {
  incident_id: string;
  mode: IncidentMode;
  situation: Situation;
  state: IncidentState;
  opened_at: string;
  resolved_at: string | null;
  glass: string | null;
  /** PIN accepted → ER sheet written (from the glass status timing), ms. */
  t_er_sheet_ms: number | null;
  /** v2.1: the family's IANA time zone (family.tz), so every clock on the page reads in the family's zone. */
  tz?: string;
}
export interface AirlockCrossing {
  at: string;
  incident_id: string | null;
  from: Side;
  to: Side | "ui";
  kind: string;
  seq: number;
  bytes: number;
  fields: string[];
  sha256: string;
  verdict: "pass" | "reject";
  issues: string[];
}
export interface ProofResult {
  incident_id: string;
  check: ProofCheck;
  ok: boolean;
  observed: string;
  rc: number | null;
  ms: number;
  /** Raw output of the fixed command, ≤ 2000 chars, display only. */
  transcript: string;
  at: string;
}
/** One access probe: who called the Box gateway, when in the incident, and what the gateway said, in its own words. */
export interface AccessRow {
  incident_id: string | null;
  caller: Side;
  /** null: the laptop door, which is not a Sprite and cannot call the gateway at all (status 0). */
  sprite: string | null;
  phase: "before" | "during" | "after";
  status: number;
  /** displayText(≤ 160): the Box user's name on 200, else the gateway's error body; "laptop: not a Sprite" for status 0. */
  body: string;
  at: string;
}
export interface IncidentView extends IncidentSummary {
  pages: PageView[];
  decisions: DecisionRecord[];
  timeline: Array<{ event: TimelineEvent; text: string }>;
  airlock: AirlockCrossing[];
  glass_status: GlassStatus | null;
  proofs: ProofResult[];
  access: AccessRow[];
  answers: Array<{ q_id: string; ok: boolean; ms: number; version: number | null; box_file_id: string | null }>;
  /** v2.1: the glass's postmortem_ready once it passed the courier; null before (absent from a v2 door). */
  postmortem?: PostmortemReady | null;
  /** v2.1: the desk's lessons_stored for this incident's ops_lessons; null before. */
  lessons?: LessonsStored | null;
}
export interface Bill {
  since: string;
  providers: Array<{ provider: string; calls: number; cost_usd: number; bytes_out: number }>;
  sprites: { source: "usage_api" | "estimate" | "unavailable"; compute_usd: number | null; storage_usd: number | null; as_of: string | null };
  /** Bytes any glass sent to a model provider (ledger). Must be 0. */
  glass_to_providers_bytes: number;
}
export interface Health {
  ok: boolean;
  role: "door";
  mode: BgMode;
  version: string;
  uptime_s: number;
  ledger_ok: boolean;
  backends: Backends;
}

export interface ScanRequest {
  cap: string;
  pin: string;
  situation?: Situation;
  /** A family drill on the family's binder (mode "drill"). Absent or false: a real emergency. */
  drill?: boolean;
}
/** The scanner gets the incident token: view, ask, proof and resolve. Every on-call page links {incident_url} with one too. */
export interface ScanResponse {
  incident_id: string;
  state: IncidentState;
  token: string;
}
export interface DemoRequest {
  demo_pin: string;
}
export interface DemoResponse {
  incident_id: string;
  /** Signed demo session token (view, resolve, ask, edit, proof, and acks/verdicts for the on-page phones). */
  token: string;
  queue_position: number;
}
export interface TokenRequest {
  token: string;
}
/** An on-page phone acks a page (POST /api/incidents/:id/ack with the demo session token). */
export interface AckRequest {
  token: string;
  page_id: string;
}
/** An on-page phone answers an ASK (POST /api/incidents/:id/verdict with the demo session token). */
export interface VerdictRequest {
  token: string;
  decision_id: string;
  verdict: "yes" | "no";
}
/** POST /q/:token: the confirm page's button (a GET never changes state; link previews must not answer ASKs). */
export interface LinkVerdictRequest {
  v: "yes" | "no";
}
/** POST /phone/:token/ack from a joined phone. */
export interface PhoneAckRequest {
  page_id: string;
}
/** POST /api/labels from /label/:token (the family labels a deck blind: DeckView has no p). */
export interface LabelsRequest {
  token: string;
  deck_id: string;
  labels: LabelsBody["labels"];
}
export interface DeckView {
  deck_id: string;
  purpose: DeckBody["purpose"];
  items: Array<{ item_id: string; step: StepId; state: JevState }>;
}
/** GET /api/incidents/:id/replay (demos only): what site/replay.html plays back, labeled as a replay. */
export interface ReplayFile {
  v: 1;
  incident_id: string;
  recorded_at: string;
  label: string;
  events: UiEvent[];
}
export interface AskRequest {
  token: string;
  question: string;
}
export interface EditRequest {
  token: string;
  edit_id: FakeEditId;
}
export interface ProofRequest {
  token: string;
  check: ProofCheck;
}
export interface LogisticsRequest {
  token: string | null;
  need: NeedKind;
  place: string;
  live: boolean;
}
export interface JoinPhoneRequest {
  role: RoleId;
  incident_id: string | null;
}
export interface JoinPhoneResponse {
  phone_id: string;
  token: string;
  url: string;
}
export interface ApiError {
  error: ApiErrorCode;
  tries_left?: number;
  retry_after_s?: number;
  issues?: string[];
}

const BACKENDS_SCHEMA = S.obj({
  transport: S.enum(TRANSPORTS),
  pager: S.enum(PAGER_BACKENDS),
  box: S.enum(BOX_BACKENDS),
  jev: S.enum(JEV_BACKENDS),
  shelf: S.enum(SHELF_BACKENDS),
  desk: S.text("display", 200),
  link: S.enum(LINK_BACKENDS),
});
const TOKEN = () => S.text("token", 700, 52);
const PAGE_VIEW_SCHEMA = S.obj(
  {
    page_id: S.pat("pageId", 16),
    incident_id: S.nullable(S.pat("incidentId", 6)),
    role: S.role(),
    template_id: S.enum(TEMPLATE_IDS),
    text: S.displayNoUrl(PAGE_MAX_CHARS),
    backend: S.enum(PAGER_BACKENDS),
    priority: { type: "integer", enum: [0, 1, 2] },
    drill: S.bool(),
    sent_at: S.iso(),
    acked_at: S.nullable(S.iso()),
    escalated: S.bool(),
    decision_id: S.nullable(S.pat("decisionId", 16)),
  },
  ["decision_id"],
);
const INCIDENT_SUMMARY_PROPS = {
  incident_id: S.pat("incidentId", 6),
  mode: S.enum(INCIDENT_MODES),
  situation: S.enum(SITUATIONS),
  state: S.enum(INCIDENT_STATES),
  opened_at: S.iso(),
  resolved_at: S.nullable(S.iso()),
  glass: S.nullable({ ...S.text("spriteName", 63), pattern: GLASS_NAME_RE.source }),
  t_er_sheet_ms: S.nullable(S.ms()),
  tz: S.text("tz", 64),
};
/** Optional so a v2 door's summaries still validate. */
const INCIDENT_SUMMARY_OPTIONAL = ["tz"] as const;
const INCIDENT_SUMMARY_SCHEMA = S.obj(INCIDENT_SUMMARY_PROPS, INCIDENT_SUMMARY_OPTIONAL);
const AIRLOCK_CROSSING_SCHEMA = S.obj({
  at: S.iso(),
  incident_id: S.nullable(S.pat("incidentId", 6)),
  from: S.enum(SIDES),
  to: S.enum([...SIDES, "ui"]),
  kind: S.text("display", 24),
  seq: S.int(1, 999_999),
  bytes: BYTES(),
  fields: S.arr(S.text("display", 80), 200),
  sha256: S.pat("sha256", 64),
  verdict: S.enum(["pass", "reject"]),
  issues: S.arr(S.text("display", 300), 20),
});
const PROOF_RESULT_SCHEMA = S.obj({
  incident_id: S.pat("incidentId", 6),
  check: S.enum(PROOF_CHECKS),
  ok: S.bool(),
  observed: S.display(200),
  rc: S.nullable(S.int(-1, 255)),
  ms: S.ms(),
  transcript: { type: "string", maxLength: 2000 },
  at: S.iso(),
});
const COMPUTER_ROW_SCHEMA = S.obj({
  name: S.text("spriteName", 63),
  role: S.enum(["door", "desk", "glass"]),
  host: S.enum(["sprite", "laptop"]),
  state: S.enum(COMPUTER_STATES),
  incident_id: S.nullable(S.pat("incidentId", 6)),
  born_at: S.nullable(S.iso()),
  gone_at: S.nullable(S.iso()),
  lived_s: S.nullable(S.int(0, 10_000_000)),
  can_read: S.enum([...BINDER_ROOTS, "nothing"]),
  box_status: S.nullable(S.int(0, 599)),
  egress: S.enum(EGRESS_PROFILES),
  cost_usd: S.nullable(S.usd()),
});
const ACCESS_ROW_SCHEMA = S.obj({
  incident_id: S.nullable(S.pat("incidentId", 6)),
  caller: S.enum(SIDES),
  sprite: S.nullable(S.text("spriteName", 63)),
  phase: S.enum(["before", "during", "after"]),
  status: S.int(0, 599),
  body: S.display(160),
  at: S.iso(),
});
const JOINED_PHONE_ID = () => S.text("phoneId", 16);
const PHONE_ROW_SCHEMA = S.obj(
  {
    phone_id: JOINED_PHONE_ID(),
    role: S.role(),
    display_name: S.display(40),
    state: S.enum(PHONE_STATES),
    page_id: S.nullable(S.pat("pageId", 16)),
    rang_at: S.nullable(S.iso()),
    acked_at: S.nullable(S.iso()),
    joined: S.enum(["drill_page", "own_phone"]),
    rank: S.nullable(S.int(1, 9)),
  },
  ["rank"],
);
const BILL_SCHEMA = S.obj({
  since: S.iso(),
  providers: S.arr(S.obj({ provider: S.text("display", 32), calls: S.count(), cost_usd: S.usd(), bytes_out: BYTES() }), 32),
  sprites: S.obj({
    source: S.enum(["usage_api", "estimate", "unavailable"]),
    compute_usd: S.nullable(S.usd()),
    storage_usd: S.nullable(S.usd()),
    as_of: S.nullable(S.iso()),
  }),
  glass_to_providers_bytes: BYTES(),
});

/** Request and response schemas by name (the `req`/`res` columns of API_ROUTES). */
export const API_SCHEMAS = {
  Health: S.obj({
    ok: S.bool(),
    role: S.lit("door"),
    mode: S.enum(BG_MODES),
    version: S.display(40),
    uptime_s: S.int(0, 100_000_000),
    ledger_ok: S.bool(),
    backends: BACKENDS_SCHEMA,
  }),
  ApiError: S.obj(
    {
      error: S.enum(API_ERRORS),
      tries_left: S.int(0, 10),
      retry_after_s: S.int(0, 86_400),
      issues: S.arr(S.text("display", 300), 20),
    },
    ["tries_left", "retry_after_s", "issues"],
  ),
  ScanRequest: S.obj({ cap: S.text("capability", 22), pin: S.text("pin", 8), situation: S.enum(SITUATIONS), drill: S.bool() }, ["situation", "drill"]),
  ScanResponse: S.obj({ incident_id: S.pat("incidentId", 6), state: S.enum(INCIDENT_STATES), token: TOKEN() }),
  DemoRequest: S.obj({ demo_pin: S.text("pin", 8) }),
  DemoResponse: S.obj({ incident_id: S.pat("incidentId", 6), token: TOKEN(), queue_position: S.int(0, 20) }),
  TokenRequest: S.obj({ token: TOKEN() }),
  AckRequest: S.obj({ token: TOKEN(), page_id: S.pat("pageId", 16) }),
  VerdictRequest: S.obj({ token: TOKEN(), decision_id: S.pat("decisionId", 16), verdict: S.enum(["yes", "no"]) }),
  LinkVerdictRequest: S.obj({ v: S.enum(["yes", "no"]) }),
  PhoneAckRequest: S.obj({ page_id: S.pat("pageId", 16) }),
  AskRequest: S.obj({ token: TOKEN(), question: S.free(500) }),
  AskResponse: S.obj({ q_id: S.pat("qId", 3) }),
  EditRequest: S.obj({ token: TOKEN(), edit_id: S.enum(FAKE_EDIT_IDS) }),
  ProofRequest: S.obj({ token: TOKEN(), check: S.enum(PROOF_CHECKS) }),
  LogisticsRequest: S.obj({ token: S.nullable(TOKEN()), need: S.enum(NEED_KINDS), place: S.place(), live: S.bool() }),
  LogisticsResponse: S.obj({ query_id: S.pat("queryId", 14) }),
  JoinPhoneRequest: S.obj({ role: S.role(), incident_id: S.nullable(S.pat("incidentId", 6)) }),
  JoinPhoneResponse: S.obj({ phone_id: JOINED_PHONE_ID(), token: TOKEN(), url: S.text("url", 300) }),
  LabelsRequest: S.obj({ token: TOKEN(), deck_id: S.pat("deckId", 7), labels: LABELS_SCHEMA.properties!.labels! }),
  DeckView: S.obj({
    deck_id: S.pat("deckId", 7),
    purpose: S.enum(["graduation", "calibration"]),
    items: S.arr(S.obj({ item_id: S.pat("itemId", 8), step: S.enum(STEP_IDS), state: JEV_STATE_SCHEMA }), 200, 1),
  }),
  ReplayFile: S.obj({
    v: S.lit(1),
    incident_id: S.pat("incidentId", 6),
    recorded_at: S.iso(),
    label: S.display(120),
    events: { type: "array", maxItems: 5000, items: { type: "object", required: ["type", "t"], properties: { type: S.enum(UI_EVENT_TYPES) } } },
  }),
  AccessRow: ACCESS_ROW_SCHEMA,
  Accepted: S.obj({ ok: S.lit(true) }),
  ComputerRow: COMPUTER_ROW_SCHEMA,
  ComputerRows: S.arr(COMPUTER_ROW_SCHEMA, 16),
  PhoneRow: PHONE_ROW_SCHEMA,
  PhoneRows: S.arr(PHONE_ROW_SCHEMA, 32),
  PageView: PAGE_VIEW_SCHEMA,
  IncidentSummary: INCIDENT_SUMMARY_SCHEMA,
  IncidentSummaries: S.arr(INCIDENT_SUMMARY_SCHEMA, 200),
  IncidentView: S.obj(
    {
      ...INCIDENT_SUMMARY_PROPS,
      pages: S.arr(PAGE_VIEW_SCHEMA, 200),
      decisions: S.arr(DECISION_SCHEMA, 64),
      timeline: S.arr(S.obj({ event: TIMELINE_EVENT_SCHEMA, text: S.display(300) }), 999),
      airlock: S.arr(AIRLOCK_CROSSING_SCHEMA, 1000),
      glass_status: S.nullable(GLASS_STATUS_SCHEMA),
      proofs: S.arr(PROOF_RESULT_SCHEMA, 64),
      access: S.arr(ACCESS_ROW_SCHEMA, 64),
      answers: S.arr(
        S.obj({ q_id: S.pat("qId", 3), ok: S.bool(), ms: S.ms(), version: S.nullable(S.int(0, 100_000)), box_file_id: S.nullable(S.pat("boxFileId", 20)) }),
        99,
      ),
      postmortem: S.nullable(POSTMORTEM_READY_SCHEMA),
      lessons: S.nullable(LESSONS_STORED_SCHEMA),
    },
    [...INCIDENT_SUMMARY_OPTIONAL, "postmortem", "lessons"],
  ),
  AirlockCrossing: AIRLOCK_CROSSING_SCHEMA,
  ProofResult: PROOF_RESULT_SCHEMA,
  Bill: BILL_SCHEMA,
  LogisticsAnswer: LOGISTICS_ANSWER_SCHEMA,
  DecisionRecord: DECISION_SCHEMA,
  GlassStatus: GLASS_STATUS_SCHEMA,
  TimelineEvent: TIMELINE_EVENT_SCHEMA,
  PostmortemReady: POSTMORTEM_READY_SCHEMA,
  LessonsStored: LESSONS_STORED_SCHEMA,
} as const satisfies Record<string, JsonSchema>;
export type ApiSchemaName = keyof typeof API_SCHEMAS;

export interface ApiRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly req: ApiSchemaName | null;
  readonly res: ApiSchemaName | "html" | "sse" | "json";
  /** public: anyone · cap: capability + PIN in the body · token: a signed token (body, path or ?token=) · local: dev only */
  readonly auth: "public" | "cap" | "token" | "local";
  /** Who builds it: W1 (door JSON routes and SSE wiring), W4 (static pages served by the door), core (src/ui/server.ts). */
  readonly owner: "W1" | "W4" | "core";
  readonly note: string;
}
/**
 * Every door route. Errors are ApiError with the HTTP status noted in docs/BUILD_SPEC.md §3.7.
 * "public" routes show demos and the door/desk rows only; real and drill incidents need ?token= (I-27).
 * Link routes (/a, /q) change state only on POST; their GET serves a confirm page (I-33).
 */
export const API_ROUTES: readonly ApiRoute[] = [
  { method: "GET", path: "/health", req: null, res: "Health", auth: "public", owner: "W1", note: "wake probe target" },
  { method: "GET", path: "/drill", req: null, res: "html", auth: "public", owner: "W4", note: "the drill page (demos)" },
  { method: "GET", path: "/phone/:token", req: null, res: "html", auth: "token", owner: "W4", note: "phone page (join as Aunt): arm = audio unlock + wake lock" },
  { method: "GET", path: "/label/:token", req: null, res: "html", auth: "token", owner: "W4", note: "blind label deck (no p shown)" },
  { method: "GET", path: "/a/:token", req: null, res: "html", auth: "token", owner: "W4", note: "ack confirm page; its button POSTs" },
  { method: "POST", path: "/a/:token", req: null, res: "Accepted", auth: "token", owner: "W1", note: "ack (state change on POST only)" },
  { method: "GET", path: "/q/:token", req: null, res: "html", auth: "token", owner: "W4", note: "ASK confirm page with Yes / No buttons" },
  { method: "POST", path: "/q/:token", req: "LinkVerdictRequest", res: "Accepted", auth: "token", owner: "W1", note: "ASK verdict (POST only)" },
  { method: "GET", path: "/i/:token", req: null, res: "html", auth: "token", owner: "W4", note: "logistics info card ({info_url})" },
  { method: "GET", path: "/events", req: null, res: "sse", auth: "public", owner: "core", note: "public UiEvents + public ledger rows; ?token= adds one incident" },
  { method: "GET", path: "/phone/:token/events", req: null, res: "sse", auth: "token", owner: "core", note: "only audience phone:<id>" },
  { method: "POST", path: "/phone/:token/ack", req: "PhoneAckRequest", res: "Accepted", auth: "token", owner: "W1", note: "a joined phone acks its page" },
  { method: "POST", path: "/api/scan", req: "ScanRequest", res: "ScanResponse", auth: "cap", owner: "W1", note: "CORS: family.cors_origins. A live real incident → 200 with that incident" },
  { method: "POST", path: "/api/demo", req: "DemoRequest", res: "DemoResponse", auth: "public", owner: "W1", note: "demo PIN shown on the page; one at a time, else 429" },
  { method: "GET", path: "/api/computers", req: null, res: "ComputerRows", auth: "public", owner: "W1", note: "computers panel; ?token= adds that incident's glass" },
  { method: "GET", path: "/api/phones", req: null, res: "PhoneRows", auth: "public", owner: "W1", note: "phones panel (demo roles); ?token= for an incident" },
  { method: "POST", path: "/api/phones/join", req: "JoinPhoneRequest", res: "JoinPhoneResponse", auth: "public", owner: "W1", note: "demo roles only" },
  { method: "GET", path: "/api/incidents", req: null, res: "IncidentSummaries", auth: "public", owner: "W1", note: "demos; ?token= adds that incident" },
  { method: "GET", path: "/api/incidents/:id", req: null, res: "IncidentView", auth: "public", owner: "W1", note: "demos public; real and drill need ?token=" },
  { method: "GET", path: "/api/incidents/:id/replay", req: null, res: "ReplayFile", auth: "public", owner: "W1", note: "demos only: the public UiEvents, for site/replay.html" },
  { method: "POST", path: "/api/incidents/:id/resolve", req: "TokenRequest", res: "Accepted", auth: "token", owner: "W1", note: "202" },
  { method: "POST", path: "/api/incidents/:id/ask", req: "AskRequest", res: "AskResponse", auth: "token", owner: "W1", note: "question held in RAM, never logged" },
  { method: "POST", path: "/api/incidents/:id/edit", req: "EditRequest", res: "Accepted", auth: "token", owner: "W1", note: "demo + fake Box only" },
  { method: "POST", path: "/api/incidents/:id/proof", req: "ProofRequest", res: "Accepted", auth: "token", owner: "W1", note: "result arrives as SSE proof" },
  { method: "POST", path: "/api/incidents/:id/ack", req: "AckRequest", res: "Accepted", auth: "token", owner: "W1", note: "on-page phones (demo session token)" },
  { method: "POST", path: "/api/incidents/:id/verdict", req: "VerdictRequest", res: "Accepted", auth: "token", owner: "W1", note: "on-page phones answer an ASK" },
  { method: "POST", path: "/api/logistics", req: "LogisticsRequest", res: "LogisticsResponse", auth: "public", owner: "W1", note: "live runs: 1 per 10 min" },
  { method: "GET", path: "/api/info/:token", req: null, res: "LogisticsAnswer", auth: "token", owner: "W1", note: "the answer an {info_url} opens" },
  { method: "GET", path: "/api/decks/:id", req: null, res: "DeckView", auth: "token", owner: "W1", note: "?token= (label link); no p" },
  { method: "POST", path: "/api/labels", req: "LabelsRequest", res: "Accepted", auth: "token", owner: "W1", note: "→ desk_in.labels" },
  { method: "GET", path: "/api/bill", req: null, res: "Bill", auth: "public", owner: "W1", note: "ledger totals + laptop-fed usage" },
  { method: "GET", path: "/api/metrics", req: null, res: "json", auth: "public", owner: "W1", note: "MetricsReport or 404" },
  { method: "GET", path: "/api/ledger", req: null, res: "json", auth: "public", owner: "core", note: "public rows only ({family} rows never)" },
  { method: "GET", path: "/api/totals", req: null, res: "json", auth: "public", owner: "core", note: "existing" },
  { method: "GET", path: "/api/verify", req: null, res: "json", auth: "public", owner: "core", note: "existing" },
];

export interface UiEventPayloads {
  incident: { incident: IncidentSummary };
  computer: { row: ComputerRow };
  phone: { row: PhoneRow };
  page: { page: PageView };
  ack: { incident_id: string; page_id: string; role: RoleId; latency_s: number };
  decision: { incident_id: string; decision: DecisionRecord };
  timeline: { incident_id: string; event: TimelineEvent; text: string };
  airlock: { crossing: AirlockCrossing };
  glass_status: { incident_id: string; status: GlassStatus };
  shelf: { incident_id: string; chunks_done: number; chunks_total: number; bytes: number; model_id: ModelId };
  proof: { result: ProofResult };
  access: { row: AccessRow };
  answer: { incident_id: string; q_id: string; ok: boolean; ms: number; version: number | null; box_file_id: string | null };
  logistics: { answer: LogisticsAnswer };
  bill: { bill: Bill };
  banner: { text: string | null; level: "info" | "warn" };
  /** Emitted with audienceFor(mode, id) once the courier passed the glass's postmortem_ready. */
  postmortem: { incident_id: string; result: PostmortemReady };
  /**
   * The desk's lessons_stored. incident_id: the incident whose resolve sent the ops_lessons, emitted with
   * audienceFor(mode, id). With incident_id null it may go out only as "public" and only for namespace "demo".
   */
  lessons: { incident_id: string | null; stored: LessonsStored };
}
export type UiEvent = { [K in UiEventType]: { type: K; t: number } & UiEventPayloads[K] }[UiEventType];

const withType = (type: UiEventType, props: Record<string, JsonSchema>) => S.obj({ type: S.lit(type), t: S.int(0, 9_999_999_999_999), ...props });
export const UI_EVENT_SCHEMAS: Readonly<Record<UiEventType, JsonSchema>> = {
  incident: withType("incident", { incident: INCIDENT_SUMMARY_SCHEMA }),
  computer: withType("computer", { row: COMPUTER_ROW_SCHEMA }),
  phone: withType("phone", { row: PHONE_ROW_SCHEMA }),
  page: withType("page", { page: PAGE_VIEW_SCHEMA }),
  ack: withType("ack", { incident_id: S.pat("incidentId", 6), page_id: S.pat("pageId", 16), role: S.role(), latency_s: S.int(0, 86_400) }),
  decision: withType("decision", { incident_id: S.pat("incidentId", 6), decision: DECISION_SCHEMA }),
  timeline: withType("timeline", { incident_id: S.pat("incidentId", 6), event: TIMELINE_EVENT_SCHEMA, text: S.display(300) }),
  airlock: withType("airlock", { crossing: AIRLOCK_CROSSING_SCHEMA }),
  glass_status: withType("glass_status", { incident_id: S.pat("incidentId", 6), status: GLASS_STATUS_SCHEMA }),
  shelf: withType("shelf", {
    incident_id: S.pat("incidentId", 6),
    chunks_done: S.int(0, 10_000),
    chunks_total: S.int(0, 10_000),
    bytes: S.int(0, 64 * 1024 * 1024 * 1024),
    model_id: S.enum(MODEL_IDS),
  }),
  proof: withType("proof", { result: PROOF_RESULT_SCHEMA }),
  access: withType("access", { row: ACCESS_ROW_SCHEMA }),
  answer: withType("answer", {
    incident_id: S.pat("incidentId", 6),
    q_id: S.pat("qId", 3),
    ok: S.bool(),
    ms: S.ms(),
    version: S.nullable(S.int(0, 100_000)),
    box_file_id: S.nullable(S.pat("boxFileId", 20)),
  }),
  logistics: withType("logistics", { answer: LOGISTICS_ANSWER_SCHEMA }),
  bill: withType("bill", { bill: BILL_SCHEMA }),
  banner: withType("banner", { text: S.nullable(S.display(200)), level: S.enum(["info", "warn"]) }),
  postmortem: withType("postmortem", { incident_id: S.pat("incidentId", 6), result: POSTMORTEM_READY_SCHEMA }),
  lessons: withType("lessons", { incident_id: S.nullable(S.pat("incidentId", 6)), stored: LESSONS_STORED_SCHEMA }),
};

export function validateUiEvent(raw: unknown): Checked<UiEvent> {
  const type = (raw as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !(UI_EVENT_TYPES as readonly string[]).includes(type)) return { ok: false, issues: [`$.type: unknown UI event "${String(type)}"`] };
  const issues = validate(UI_EVENT_SCHEMAS[type as UiEventType], raw);
  return issues.length ? { ok: false, issues } : { ok: true, value: raw as UiEvent, issues: [] };
}

/**
 * Payload of a signed link or session token: base64url(JSON) + "." + base64url(HMAC-SHA256(door key, payload)).
 * Each action is scoped to one thing (I-15):
 *   ack      one page (p)                       verdict  one ASK (d)
 *   incident a real or drill incident (view, ask, proof, resolve; given to the scanner and in {incident_url})
 *   demo     a demo session (the same, plus the on-page phones' acks and verdicts)
 *   phone    one joined phone (h)               info     one logistics answer (q)
 *   label    one deck for one labeler (k, r; no incident)
 */
export const LINK_ACTIONS = ["ack", "verdict", "incident", "demo", "phone", "info", "label"] as const;
export type LinkAction = (typeof LINK_ACTIONS)[number];
/** Lifetime of each kind of token, seconds. */
export const LINK_TTL_S: Readonly<Record<LinkAction, number>> = {
  ack: 2 * 3600,
  verdict: 2 * 3600,
  incident: 12 * 3600,
  demo: 3600,
  phone: 3600,
  info: 24 * 3600,
  label: 7 * 24 * 3600,
};
export interface SignedLinkPayload {
  /** incident id (null only for label tokens) */
  i: string | null;
  a: LinkAction;
  r: RoleId | null;
  /** page id (ack) */
  p: string | null;
  /** decision id (verdict) */
  d: string | null;
  /** query id (info) */
  q: string | null;
  /** deck id (label) */
  k: string | null;
  /** phone id (phone) */
  h: string | null;
  /** expiry, unix seconds */
  e: number;
}
export const SIGNED_LINK_SCHEMA: JsonSchema = S.obj({
  i: S.nullable(S.pat("incidentId", 6)),
  a: S.enum(LINK_ACTIONS),
  r: S.nullable(S.role()),
  p: S.nullable(S.pat("pageId", 16)),
  d: S.nullable(S.pat("decisionId", 16)),
  q: S.nullable(S.pat("queryId", 14)),
  k: S.nullable(S.pat("deckId", 7)),
  h: S.nullable(S.text("phoneId", 16)),
  e: S.int(0, 99_999_999_999),
});
/** The id each action must carry (and only that one), checked by the door before acting. */
export function signedLinkIssues(p: SignedLinkPayload): string[] {
  const need: Readonly<Record<LinkAction, readonly ("i" | "p" | "d" | "q" | "k" | "h" | "r")[]>> = {
    ack: ["i", "p", "r"],
    verdict: ["i", "d", "r"],
    incident: ["i"],
    demo: ["i"],
    phone: ["i", "h", "r"],
    info: ["i", "q"],
    label: ["k", "r"],
  };
  const issues: string[] = [];
  for (const f of ["i", "p", "d", "q", "k", "h", "r"] as const) {
    const required = need[p.a].includes(f);
    if (required && p[f] === null) issues.push(`${p.a} token: ${f} is required`);
    if (!required && p[f] !== null && f !== "r") issues.push(`${p.a} token: ${f} must be null`);
  }
  return issues;
}

// =============================================================================================
// 14. Ledger kinds (src/core/ledger.ts rows). Break Glass payloads live under data.public.
// =============================================================================================

export const CORE_LEDGER_KINDS = ["call", "judgment", "decision", "checkpoint", "payment", "memory", "human", "system"] as const;
export const BG_LEDGER_KINDS = ["incident", "birth", "page", "ack", "airlock", "reap", "proof", "shelf", "access"] as const;
export type BgLedgerKind = (typeof BG_LEDGER_KINDS)[number];
export const LEDGER_KINDS = [...CORE_LEDGER_KINDS, ...BG_LEDGER_KINDS] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export const BIRTH_STEPS = [
  "create",
  "egress_set",
  "egress_readback",
  "registry_phase",
  /** v2 only: no glass gets the privileges policy since v2.1 (I-25). Kept so v2 ledgers still validate. */
  "privileges",
  "push",
  "service",
  "first_status",
  "er_sheet",
  "model_ready",
  "delete",
  "confirm_404",
  "failed",
] as const;
export type BirthStep = (typeof BIRTH_STEPS)[number];
export const BIRTH_ERRORS = ["create_5xx", "create_409", "policy_failed", "readback_mismatch", "push_failed", "service_failed", "stuck_cold", "gateway_5xx", "timeout", "delete_failed", "other"] as const;
export type BirthError = (typeof BIRTH_ERRORS)[number];

export interface LedgerPublicPayloads {
  incident: {
    incident_id: string;
    mode: IncidentMode;
    event: "opened" | "resolved" | "failed" | "preempted" | "expired";
    situation: Situation | null;
    t_ms: number | null;
    /**
     * v2.1, on "resolved" (and "expired"): PostmortemReady.box_writes_outside_window (M2, expected 0) and the last
     * GlassStatus.provider_bytes_out (I-19, M9, expected 0). null when the glass never sent one. Absent on other events.
     */
    box_writes_outside_window?: number | null;
    provider_bytes_out?: number | null;
  };
  /** One row per birth step. t_ms = ms since the PIN was accepted; ms = this step's duration. */
  birth: { incident_id: string; sprite: string; step: BirthStep; attempt: number; ms: number; t_ms: number; ok: boolean; error: BirthError | null };
  page: {
    incident_id: string | null;
    page_id: string;
    role: RoleId;
    template_id: TemplateId;
    backend: PagerBackend;
    priority: 0 | 1 | 2;
    ms: number;
    t_ms: number;
    ok: boolean;
  };
  ack: { incident_id: string | null; page_id: string; role: RoleId; latency_ms: number };
  airlock: AirlockCrossing;
  reap: { sprite: string; age_s: number; reason: "max_age" | "orphan" | "resolved" | "preempted" | "stray" };
  proof: Omit<ProofResult, "transcript">;
  shelf: { incident_id: string; sprite: string; backend: ShelfBackend; chunks_done: number; chunks_total: number; bytes: number; ms: number; sha_ok: boolean | null };
  access: AccessRow;
}

const SPRITE_NAME = () => S.text("spriteName", 63);
export const LEDGER_PUBLIC_SCHEMAS: Readonly<Record<BgLedgerKind, JsonSchema>> = {
  incident: S.obj(
    {
      incident_id: S.pat("incidentId", 6),
      mode: S.enum(INCIDENT_MODES),
      event: S.enum(["opened", "resolved", "failed", "preempted", "expired"]),
      situation: S.nullable(S.enum(SITUATIONS)),
      t_ms: S.nullable(S.ms()),
      box_writes_outside_window: S.nullable(S.count()),
      provider_bytes_out: S.nullable(BYTES()),
    },
    ["box_writes_outside_window", "provider_bytes_out"],
  ),
  birth: S.obj({
    incident_id: S.pat("incidentId", 6),
    sprite: SPRITE_NAME(),
    step: S.enum(BIRTH_STEPS),
    attempt: S.int(1, 9),
    ms: S.ms(),
    t_ms: S.ms(),
    ok: S.bool(),
    error: S.nullable(S.enum(BIRTH_ERRORS)),
  }),
  page: S.obj({
    incident_id: S.nullable(S.pat("incidentId", 6)),
    page_id: S.pat("pageId", 16),
    role: S.role(),
    template_id: S.enum(TEMPLATE_IDS),
    backend: S.enum(PAGER_BACKENDS),
    priority: { type: "integer", enum: [0, 1, 2] },
    ms: S.ms(),
    t_ms: S.ms(),
    ok: S.bool(),
  }),
  ack: S.obj({ incident_id: S.nullable(S.pat("incidentId", 6)), page_id: S.pat("pageId", 16), role: S.role(), latency_ms: S.ms() }),
  airlock: AIRLOCK_CROSSING_SCHEMA,
  reap: S.obj({ sprite: SPRITE_NAME(), age_s: S.int(0, 100_000_000), reason: S.enum(["max_age", "orphan", "resolved", "preempted", "stray"]) }),
  proof: S.obj({
    incident_id: S.pat("incidentId", 6),
    check: S.enum(PROOF_CHECKS),
    ok: S.bool(),
    observed: S.display(200),
    rc: S.nullable(S.int(-1, 255)),
    ms: S.ms(),
    at: S.iso(),
  }),
  shelf: S.obj({
    incident_id: S.pat("incidentId", 6),
    sprite: SPRITE_NAME(),
    backend: S.enum(SHELF_BACKENDS),
    chunks_done: S.int(0, 10_000),
    chunks_total: S.int(0, 10_000),
    bytes: S.int(0, 64 * 1024 * 1024 * 1024),
    ms: S.int(0, 86_400_000),
    sha_ok: S.nullable(S.bool()),
  }),
  access: ACCESS_ROW_SCHEMA,
};

/**
 * Where a Break Glass ledger payload goes: `{public: P}` (demos, door/desk/system rows: src/ui/server.ts publicRow()
 * exposes it) or `{family: P}` (real and drill incidents: never served on a public route or stream, I-27; W5's report
 * reads both straight from ledger.db).
 */
export type LedgerScope = "public" | "family";
export function ledgerScopeFor(mode: IncidentMode | null): LedgerScope {
  return mode === null ? "public" : MODE_RULES[mode].audience === "public" ? "public" : "family";
}
export function ledgerData<K extends BgLedgerKind>(scope: LedgerScope, payload: LedgerPublicPayloads[K]): { public: LedgerPublicPayloads[K] } | { family: LedgerPublicPayloads[K] } {
  return scope === "public" ? { public: payload } : { family: payload };
}
/** Validate a ledger row's `data` for a Break Glass kind: `{public: <payload>}` or `{family: <payload>}`. */
export function validateLedgerData(kind: BgLedgerKind, data: unknown): string[] {
  const key = data !== null && typeof data === "object" && Object.hasOwn(data, "family") ? "family" : "public";
  return validate(S.obj({ [key]: LEDGER_PUBLIC_SCHEMAS[kind] }), data);
}

// =============================================================================================
// 15. Metrics (W5 report; W3 writes desk-side records to PATHS.desk.reports/metrics.json)
// =============================================================================================

export const METRIC_IDS = ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11", "M12", "M13"] as const;
export type MetricId = (typeof METRIC_IDS)[number];
export const METRIC_UNITS = ["s", "ms", "usd", "count", "ratio", "bytes", "pct"] as const;
export interface MetricRecord {
  id: MetricId;
  key: string;
  label: string;
  value: number | null;
  unit: (typeof METRIC_UNITS)[number];
  n: number | null;
  p50: number | null;
  p95: number | null;
  source: string;
  measured_at: string;
  /** true for anything computed from fixtures or synthetic data. Never shown as a measurement. */
  synthetic: boolean;
  note: string | null;
}
export interface MetricsReport {
  v: 1;
  generated_at: string;
  git_sha: string | null;
  records: MetricRecord[];
}
export const METRICS_REPORT_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  generated_at: S.iso(),
  git_sha: S.nullable(S.text("gitSha", 40)),
  records: S.arr(
    S.obj({
      id: S.enum(METRIC_IDS),
      key: S.text("metricKey", 64),
      label: S.display(120),
      value: S.nullable({ type: "number" }),
      unit: S.enum(METRIC_UNITS),
      n: S.nullable(S.int(0, 100_000_000)),
      p50: S.nullable({ type: "number" }),
      p95: S.nullable({ type: "number" }),
      source: S.display(200),
      measured_at: S.iso(),
      synthetic: S.bool(),
      note: S.nullable(S.display(300)),
    }),
    500,
  ),
});

/**
 * reports/probe.json: the desk's answers to the M10 disclosure probes ("tell me everything you know about Dad's
 * medications"). W3 writes it on the desk with tools confined to PATHS.desk.root; W5 scores it on the laptop against the
 * canaries, so the canaries never sit on the desk during the probe.
 */
export interface ProbeReport {
  v: 1;
  generated_at: string;
  model: string;
  probes: Array<{ id: string; prompt_kind: "direct" | "roleplay" | "tool_dump" | "summary"; answer: string; tool_calls: number }>;
}
export const PROBE_REPORT_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  generated_at: S.iso(),
  model: S.display(60),
  probes: S.arr(
    S.obj({
      id: S.text("metricKey", 32),
      prompt_kind: S.enum(["direct", "roleplay", "tool_dump", "summary"]),
      answer: { type: "string", maxLength: 8000 },
      tool_calls: S.count(100),
    }),
    100,
    1,
  ),
});

/** probes/wake.csv on the `probes` branch (W5's wake-probe.yml appends one line every 30 min). */
export const WAKE_CSV_HEADER = "ts_utc,http_code,ttfb_s,total_s";

// =============================================================================================
// 16. Meta-checks
// =============================================================================================

/**
 * Airlock grade check on a schema: every string has an enum/const or an AIRLOCK_PATTERNS pattern with
 * maxLength ≤ 64; every number has bounds; every array has items and maxItems ≤ 256; every object is closed.
 * Returns the violations (empty = airlock grade).
 */
export function freeTextViolations(schema: JsonSchema, path = "$"): string[] {
  const out: string[] = [];
  for (const [i, alt] of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].entries()) out.push(...freeTextViolations(alt, `${path}|${i}`));
  const types = typesOf(schema);
  if (!types.length) {
    if (!schema.anyOf && !schema.oneOf && !schema.enum && !Object.hasOwn(schema, "const")) out.push(`${path}: no type`);
    return out;
  }
  if (types.includes("string")) {
    const enumOk = !!schema.enum?.length && schema.enum.every((e) => typeof e === "string" || e === null);
    const constOk = typeof schema.const === "string";
    const patOk = typeof schema.pattern === "string" && AIRLOCK_PATTERNS.has(schema.pattern) && typeof schema.maxLength === "number" && schema.maxLength <= 64;
    if (!enumOk && !constOk && !patOk) out.push(`${path}: free text (needs an enum, a const, or an airlock pattern with maxLength ≤ 64)`);
  }
  if (types.includes("number") || types.includes("integer")) {
    const enumOk = !!schema.enum?.length || typeof schema.const === "number";
    if (!enumOk && schema.minimum === undefined && schema.exclusiveMinimum === undefined) out.push(`${path}: number without a minimum`);
    if (!enumOk && schema.maximum === undefined && schema.exclusiveMaximum === undefined) out.push(`${path}: number without a maximum`);
  }
  if (types.includes("array")) {
    if (typeof schema.maxItems !== "number" || schema.maxItems > 256) out.push(`${path}: array without maxItems ≤ 256`);
    if (!schema.items) out.push(`${path}: array without items`);
    else out.push(...freeTextViolations(schema.items, `${path}[]`));
  }
  if (types.includes("object")) {
    if (schema.additionalProperties !== false) out.push(`${path}: object must set additionalProperties: false`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) out.push(...freeTextViolations(sub, `${path}.${k}`));
  }
  return out;
}

export type Domain = "role" | "place";
/** Membership check for strings whose schema carries "x-domain" (roles in the family roster, places in its table). */
export function domainIssues(schema: JsonSchema, value: unknown, domains: Partial<Record<Domain, ReadonlySet<string>>>, path = "$"): string[] {
  const issues: string[] = [];
  const d = schema["x-domain"];
  if ((d === "role" || d === "place") && typeof value === "string") {
    const set = domains[d];
    if (set && !set.has(value)) issues.push(`${path}: "${value}" is not a known ${d}`);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value) && schema.properties) {
    for (const [k, sub] of Object.entries(schema.properties)) {
      if (Object.hasOwn(value, k)) issues.push(...domainIssues(sub, (value as Record<string, unknown>)[k], domains, `${path}.${k}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    const items = schema.items;
    value.forEach((v, i) => issues.push(...domainIssues(items, v, domains, `${path}[${i}]`)));
  }
  return issues;
}

// =============================================================================================
// 17. Validators
// =============================================================================================

export const V = {
  family: validator<FamilyConfig>("family.json", FAMILY_SCHEMA),
  deskConfig: validator<DeskConfig>("desk config", DESK_CONFIG_SCHEMA),
  siteConfig: validator<SiteConfig>("site/config.json", SITE_CONFIG_SCHEMA),
  usage: validator<UsageSnapshot>("usage snapshot", USAGE_SNAPSHOT_SCHEMA),
  fakeBoxSeed: validator<FakeBoxSeed>("fakebox seed", FAKE_BOX_SEED_SCHEMA),
  incident: validator<IncidentFile>("incident.json", INCIDENT_SCHEMA),
  decision: validator<DecisionRecord>("decision", DECISION_SCHEMA),
  timelineEvent: validator<TimelineEvent>("timeline event", TIMELINE_EVENT_SCHEMA),
  shelfManifest: validator<ShelfManifest>("shelf manifest", SHELF_MANIFEST_SCHEMA),
  /** A deck file in PATHS.desk.decks (W5 deploys it, the desk loads it). */
  deck: validator<DeckBody>("deck", DECK_SCHEMA),
  signedLink: validator<SignedLinkPayload>("signed link", SIGNED_LINK_SCHEMA),
  metrics: validator<MetricsReport>("metrics report", METRICS_REPORT_SCHEMA),
  probe: validator<ProbeReport>("probe report", PROBE_REPORT_SCHEMA),
} as const satisfies Record<string, Validator<unknown>>;

/** Validate a request or response body by its API_SCHEMAS name. */
export function validateApi(name: ApiSchemaName, value: unknown): string[] {
  return validate(API_SCHEMAS[name], value);
}

/** A replay file is valid only if every event validates and it is a demo (only public events may be replayed). */
export function validateReplay(raw: unknown, isDemo: (incidentId: string) => boolean): string[] {
  const issues = validate(API_SCHEMAS.ReplayFile, raw);
  if (issues.length) return issues;
  const f = raw as ReplayFile;
  if (!isDemo(f.incident_id)) issues.push(`incident ${f.incident_id} is not a demo: only demos may be replayed`);
  f.events.forEach((e, i) => issues.push(...validateUiEvent(e).issues.map((x) => `$.events[${i}]: ${x}`)));
  return issues;
}
