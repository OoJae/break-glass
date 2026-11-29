/**
 * Break Glass build contracts, v1. FROZEN for the parallel build (owner: the architect).
 *
 * Every shape that crosses a process boundary (door, glass, desk, UI, CLI) or a workstream boundary
 * lives here, as a TypeScript type AND a JSON-schema object with a validator. Builders import from
 * this file and never redefine these shapes. A builder who needs a new cross-boundary field keeps it
 * inside their own module and flags it in their report; only the architect edits this file.
 *
 * Spec: docs/BUILD_SPEC.md. Tests: test/contracts.test.ts.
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

export const CONTRACTS_VERSION = "1.0.0";

// =============================================================================================
// 1. Enumerations
// =============================================================================================

export const BG_MODES = ["dev", "prod"] as const;
export type BgMode = (typeof BG_MODES)[number];

export const INCIDENT_MODES = ["real", "drill"] as const;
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

/** Scripted human edits a demo drill may trigger in the fake Box (W6 provides their content). */
export const FAKE_EDIT_IDS = ["ada_weekdays_first", "mom_new_med_note", "ben_approves_proposal"] as const;
export type FakeEditId = (typeof FAKE_EDIT_IDS)[number];

export const GLASS_PHASES = [
  "booting",
  "waiting_incident",
  "self_check",
  "locked",
  "mounting",
  "mounted",
  "er_sheet",
  "steady",
  "resolving",
  "resolved",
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
export const BINDER_ROOT_FOR: Readonly<Record<IncidentMode, BinderRoot>> = { real: "Family Binder", drill: "Demo Family" };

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
  "notify_relative",
  "ask_yes_no",
  "auto_done",
  "pet_care",
  "school_pickup",
  "overnight_bag",
  "logistics_ready",
  "reminder",
  "link_request",
  "resolved",
  "lockout_alert",
  "glass_lingered",
] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface StepDef {
  readonly tier: Tier;
  /** Jev noul name asked by the desk (null: no judgment, e.g. T0/T3). */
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
  pharmacy_lookup: { tier: "T1", noul: "pharmacy_needed_tonight", action_template: "logistics_ready", label: "find a 24-hour pharmacy near the hospital" },
  parking_info: { tier: "T1", noul: "parking_needed", action_template: "logistics_ready", label: "look up parking at the hospital" },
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
 * (35/35 → 0.901, 34/34 → 0.898), so decks must concentrate labels on the steps meant to graduate.
 * T2 also needs ≥ t2MinDrills drill verdicts of "yes". T3 and TM never run AUTO.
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

export const SLOT_NAMES = ["rank", "place", "local_time", "role", "with_role", "minutes", "step", "time", "need", "amount_usd"] as const;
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
 *   context  {prefix} ("DRILL · " in drills, "" otherwise), {subject}, {incident_id}, {ack_url}, {yes_url}, {no_url}, {info_url}
 *   raw slot {rank} {local_time} {minutes} {time} {amount_usd}
 *   derived  {place_name} ← place · {role_name} ← role · {with_role_name} ← with_role · {step_label} ← step · {need_label} ← need
 * Rendered text must be ≤ PAGE_MAX_CHARS (Pushover's limit).
 */
export const PAGE_TEMPLATES: Readonly<Record<TemplateId, TemplateDef>> = {
  incident_open: {
    text: "{prefix}{subject} → {place_name}. You're #{rank} on call ({local_time}). Ack: {ack_url}",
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
    text: "{prefix}The ER sheet for {subject} is in Box: Incidents/{incident_id}/er-sheet.md",
    slots: [],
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
export const PAGE_CONTEXT_KEYS = ["prefix", "subject", "incident_id", "ack_url", "yes_url", "no_url", "info_url"] as const;
export type PageContextKey = (typeof PAGE_CONTEXT_KEYS)[number];
/** Derived placeholder → the slot it reads. */
export const DERIVED_PLACEHOLDERS: Readonly<Record<string, SlotName>> = {
  place_name: "place",
  role_name: "role",
  with_role_name: "with_role",
  step_label: "step",
  need_label: "need",
};
export const RAW_SLOT_PLACEHOLDERS: readonly SlotName[] = ["rank", "local_time", "minutes", "time", "amount_usd"];
export const DRILL_PREFIX = "DRILL · ";

/** Pushover parameters (VERIFIED in pushover.net/api; priority 2 through the gateway is UNVERIFIED). */
export const PUSHOVER = { emergency: { priority: 2, retry: 60, expire: 1800 }, normal: { priority: 0 }, maxChars: 1024 } as const;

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
 * Placeholders: {time} (HH:MM:SS in the family's time zone), {mode_label} ("Emergency" | "Drill"),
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
  pageId: "^p-[0-9]{4,6}-[0-9]{3}$",
  decisionId: "^d-[0-9]{4,6}-[0-9]{3}$",
  queryId: "^l-[0-9]{4,6}-[0-9]{3}$",
  deckId: "^deck-[0-9]{2}$",
  itemId: "^i-[0-9]{2}-[0-9]{3}$",
  namespace: "^(demo|fam-[a-z0-9]{4,12})$",
  sha256: "^[0-9a-f]{64}$",
  jevModel: "^(jev-[0-9]{1,2}\\.[0-9]{1,2}\\.[0-9]{1,2}|fixtures)$",
} as const;
export type PatternName = keyof typeof PATTERNS;
export const AIRLOCK_PATTERNS: ReadonlySet<string> = new Set(Object.values(PATTERNS));

/** Patterns for non-airlock strings (config, display, free text, tokens). */
export const TEXT_PATTERNS = {
  display: "^[^\\u0000-\\u001F\\u007F<>]+$",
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
  boxUserId: "^[A-Za-z0-9_-]{1,40}$",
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

// =============================================================================================
// 4. Names, paths, policies, guards
// =============================================================================================

export const DOOR_SPRITE = "bg-door";
export const DESK_SPRITE = "bgx-desk";
/** Dev desk host. Protected: never restored, deleted, or re-policied; its "ollama" service is never touched. */
export const DEV_DESK_SPRITE = "hg-dev";
export const PROTECTED_SPRITES: readonly string[] = [DEV_DESK_SPRITE];
/** The restricted token's name prefix. The door can only touch names that start with it. */
export const TOKEN_PREFIX = "bgx-";
export const GLASS_PREFIX: Readonly<Record<IncidentMode, string>> = { real: "bgx-glass-r-", drill: "bgx-glass-d-" };
export const GLASS_NAME_RE = /^bgx-glass-([rd])-([0-9]{4,6})(?:-([2-9]))?$/;
/** Test glasses created by builders: incident id "9<workstream 1-6><4 digits>", e.g. bgx-glass-d-920001 (W2). */
export const TEST_INCIDENT_RE = /^9[1-6][0-9]{4}$/;

export function glassName(mode: IncidentMode, incidentId: string, attempt = 1): string {
  if (!RE.incidentId.test(incidentId)) throw new RangeError(`incident id "${incidentId}" does not match ${PATTERNS.incidentId}`);
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 9) throw new RangeError(`birth attempt ${attempt} not in 1..9`);
  return `${GLASS_PREFIX[mode]}${incidentId}${attempt > 1 ? `-${attempt}` : ""}`;
}

export function parseGlassName(name: string): { mode: IncidentMode; incident_id: string; attempt: number } | null {
  const m = GLASS_NAME_RE.exec(name);
  if (!m) return null;
  return { mode: m[1] === "r" ? "real" : "drill", incident_id: m[2]!, attempt: m[3] ? Number(m[3]) : 1 };
}

/** Where each process keeps its files on its Sprite. The dev door lives on the laptop under $BG_DOOR_HOME (default ~/.bg/door). */
export const PATHS = {
  bun: "/.sprite/bin/bun",
  glass: {
    root: "/home/sprite/bg",
    app: "/home/sprite/bg/app",
    bundle: "/home/sprite/bg/app/glass.js",
    fakeSeed: "/home/sprite/bg/app/fakebox.seed.json",
    in: "/home/sprite/bg/in",
    incident: "/home/sprite/bg/in/incident.json",
    out: "/home/sprite/bg/out",
    shelf: "/home/sprite/bg/shelf",
    ollama: "/home/sprite/bg/ollama",
    shm: "/dev/shm/bg",
    binder: "/dev/shm/bg/binder",
    agentHome: "/dev/shm/bg/agent",
    fakebox: "/dev/shm/bg/fakebox",
  },
  desk: {
    root: "/home/sprite/bg-desk",
    app: "/home/sprite/bg-desk/app",
    bundle: "/home/sprite/bg-desk/app/desk.js",
    config: "/home/sprite/bg-desk/config/desk.json",
    in: "/home/sprite/bg-desk/in",
    out: "/home/sprite/bg-desk/out",
    state: "/home/sprite/bg-desk/state",
    agentHome: "/home/sprite/bg-desk/agent",
    reports: "/home/sprite/bg-desk/reports",
  },
  door: {
    root: "/home/sprite/bg-door",
    app: "/home/sprite/bg-door/app",
    state: "/home/sprite/bg-door/state",
    agentHome: "/home/sprite/bg-door/agent",
    secrets: "/home/sprite/bg-door/secrets",
    token: "/home/sprite/bg-door/secrets/token",
    family: "/home/sprite/bg-door/secrets/family.json",
    shelf: "/home/sprite/bg-door/shelf",
    metrics: "/home/sprite/bg-door/state/metrics.json",
  },
} as const;

/** Measured on hg-dev: /dev/shm is a 64 MB tmpfs. The RAM binder mirror stays under this budget. */
export const SHM_BUDGET_BYTES = 32 * 1024 * 1024;
export const MIRROR_FILE_MAX_BYTES = 1024 * 1024;
/** fs/write takes at most 16 MiB per call (VERIFIED, OpenAPI 0.1.70); exec stdin at most 10 MiB. */
export const FS_WRITE_MAX_BYTES = 16 * 1024 * 1024;
export const EXEC_STDIN_MAX_BYTES = 10 * 1024 * 1024;
export const CHUNK_BYTES = FS_WRITE_MAX_BYTES;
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
 * MEASURED (docs/facts/spike-fleet.md): this policy constrains EXEC SESSIONS ONLY. Services run with NoNewPrivs 0 and
 * can sudo to root, so every service is started through hardenedService(). Apply it once, before the first service,
 * and never change it on a live Sprite (a change restarted the environment or killed every service).
 */
export const PRIVILEGES = { noNewPrivileges: true } as const;
/** MEASURED: accepted and read back but NOT enforced (3 GiB allocated under a 2 GiB limit). Births skip it; never claim it. */
export const RESOURCES = {
  glass: { memory: { limit_mb: 6144, autoscale: false } },
  desk: { memory: { limit_mb: 6144, autoscale: false } },
  door: { memory: { limit_mb: 2048, autoscale: false } },
} as const;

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

/** Maximum glass age before the reaper deletes it. */
export function maxAgeS(mode: IncidentMode, bg: BgMode): number {
  return mode === "real" ? 8 * 3600 : bg === "prod" ? 5 * 60 : 10 * 60;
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
 * The fleet guard. Both transports MUST call it before every request (src/core/fleet.ts).
 * It mirrors the restricted token (prefix "bgx-") even in dev, where the CLI token is unrestricted,
 * and it protects hg-dev. `service` is the service name for service_* ops.
 */
export function fleetOpAllowed(actor: FleetActor, name: string | null, op: FleetOp, service?: string): Allowed {
  if (op === "list" || op === "usage") return { ok: true };
  if (!name) return { ok: false, reason: `${op} needs a sprite name` };
  const no = (reason: string): Allowed => ({ ok: false, reason: `${actor} may not ${op} ${name}: ${reason}` });
  if (PROTECTED_SPRITES.includes(name)) {
    if (op === "get" || op === "exec" || op === "policy_get" || op.startsWith("fs_")) return { ok: true };
    if (op.startsWith("service_") && service === DEV_DESK_SERVICE) return { ok: true };
    return no(`it is the protected dev Sprite (allowed: get, exec, fs_*, policy_get, and the ${DEV_DESK_SERVICE} service)`);
  }
  if (GLASS_NAME_RE.test(name)) {
    if (op === "checkpoint" || op === "restore") return no("a glass is never checkpointed or restored");
    return { ok: true };
  }
  if (name === DESK_SPRITE) {
    if (actor === "cli") return { ok: true };
    if (op === "create" || op === "destroy" || op === "policy_set" || op === "checkpoint") {
      return no("the door reads, writes, runs and restores the desk; init owns its lifecycle and policies");
    }
    return { ok: true };
  }
  if (name === DOOR_SPRITE) return actor === "cli" ? { ok: true } : no("the door cannot touch itself (it is outside the bgx- prefix)");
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
  /** Where the desk runs: "hg-dev" (dev), "bgx-desk" (prod), or "local:<dir>" (tests; no Sprite). */
  desk: string;
}

/** Tonight: no restricted token, hg-dev present, Box/Jev/Pushover not connected. */
export const DEV_PRESET: Readonly<Backends> = { transport: "cli", pager: "webphones", box: "fake", jev: "fixtures", shelf: "off", desk: DEV_DESK_SPRITE };
export const PROD_PRESET: Readonly<Backends> = { transport: "token", pager: "pushover", box: "gateway", jev: "live", shelf: "push", desk: DESK_SPRITE };

export const ENV = {
  mode: "BG_MODE",
  transport: "BG_TRANSPORT",
  pager: "BG_PAGER",
  box: "BG_BOX",
  jev: "BG_JEV",
  shelf: "BG_SHELF",
  desk: "BG_DESK",
  doorHome: "BG_DOOR_HOME",
  doorUrl: "BG_DOOR_URL",
  tokenFile: "BG_TOKEN_FILE",
  family: "BG_FAMILY",
  glassRoot: "BG_GLASS_ROOT",
  deskRoot: "BG_DESK_ROOT",
  port: "PORT",
  /**
   * Box connection ids for the door's access probe, "binder=<id>,demo=<id>". A Sprite outside the grant's prefix does
   * not even see the connector in /v1/gateway/list (MEASURED), so the probe calls the gateway URL with the id directly.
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
  return {
    transport: pick(ENV.transport, TRANSPORTS, preset.transport),
    pager: pick(ENV.pager, PAGER_BACKENDS, preset.pager),
    box: pick(ENV.box, BOX_BACKENDS, preset.box),
    jev: pick(ENV.jev, JEV_BACKENDS, preset.jev),
    shelf: pick(ENV.shelf, SHELF_BACKENDS, preset.shelf),
    desk,
  };
}

// =============================================================================================
// 6. Config files: family.json (door), desk.json (desk), fakebox seed (W6 → glass)
// =============================================================================================

export interface RosterMember {
  role: RoleId;
  display_name: string;
  rank: number;
  pushover_user: string | null;
  can: Ability[];
}
export interface Place {
  id: string;
  kind: PlaceKind;
  name: string;
  lat: number | null;
  lon: number | null;
}
/** The door's family config. Never committed for a real family (demo/family.demo.json is the demo one). */
export interface FamilyConfig {
  v: 1;
  family_id: string;
  label: string;
  tz: string;
  subject: { person: string; label: string };
  box_root: BinderRoot;
  roster: RosterMember[];
  places: Place[];
  allow_auto: StepId[];
  auth: { pin_hash: string; capability_sha256: string; demo_pin: string | null };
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
  roster: S.arr(
    S.obj({
      role: S.role(),
      display_name: S.display(40),
      rank: S.int(1, 16),
      pushover_user: S.nullable(S.text("pushoverUser", 30)),
      can: S.arr(S.enum(ABILITIES), ABILITIES.length, 0, true),
    }),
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
});

/** Pushed to the desk at deploy time (never during an incident): roles and places, no names of people. */
export interface DeskConfig {
  v: 1;
  family_id: string;
  namespace: string;
  tz: string;
  roles: Array<{ role: RoleId; can: Ability[] }>;
  places: Place[];
}
export const DESK_CONFIG_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  family_id: S.text("familyId", 17),
  namespace: S.pat("namespace", 17),
  tz: S.text("tz", 64),
  roles: S.arr(S.obj({ role: S.role(), can: S.arr(S.enum(ABILITIES), ABILITIES.length, 0, true) }), 16, 1),
  places: S.arr(PLACE_SCHEMA, 64, 1),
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
  box: { backend: BoxBackend; root: BinderRoot };
  subject: { person: string; label: string };
  /** The door's cached roster (display names are family config, not medical data). */
  roster: Array<{ role: RoleId; display_name: string; rank: number }>;
  places: Array<{ id: string; kind: PlaceKind; name: string }>;
  shelf: { backend: ShelfBackend; model_id: ModelId; embed_model: typeof EMBED_MODEL };
  limits: { max_age_s: number; poll_ms: number; shm_budget_bytes: number };
  /** Scripted edits allowed in this drill (fake Box only; empty otherwise). */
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
  box: S.obj({ backend: S.enum(BOX_BACKENDS), root: S.enum(BINDER_ROOTS) }),
  subject: S.obj({ person: S.text("slug", 16), label: S.display(24) }),
  roster: S.arr(S.obj({ role: S.role(), display_name: S.display(40), rank: S.int(1, 16) }), 16, 1),
  places: S.arr(S.obj({ id: S.place(), kind: S.enum(PLACE_KINDS), name: S.display(80) }), 64, 1),
  shelf: S.obj({ backend: S.enum(SHELF_BACKENDS), model_id: S.enum(MODEL_IDS), embed_model: S.lit(EMBED_MODEL) }),
  limits: S.obj({ max_age_s: S.int(60, 8 * 3600), poll_ms: S.int(1000, 60_000), shm_budget_bytes: S.int(1, 64 * 1024 * 1024) }),
  fake_edits: S.arr(S.enum(FAKE_EDIT_IDS), FAKE_EDIT_IDS.length, 0, true),
  bundle_sha256: S.pat("sha256", 64),
});

// =============================================================================================
// 8. The airlock: /in and /out envelopes
// =============================================================================================
//
// Files: <dir>/<seq:6 digits>-<kind>.json. A writer writes "<name>.tmp", then renames it (atomic).
// Readers ignore every other name. seq starts at 1 and increases by 1 per (writer, directory).
//   glass_out  glass writes  /home/sprite/bg/out       → the door reads (courier)
//   glass_in   door writes   /home/sprite/bg/in        → the glass reads (plus in/incident.json)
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
  box: { reads: number; writes: number; bytes_out: number };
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
  box: S.obj({ reads: S.count(), writes: S.count(), bytes_out: BYTES() }),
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
  /** plan.md "Agent may do alone". */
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

export interface RosterBody {
  on_call: RoleId[];
  plan_version: number;
  changed_by: "human" | "agent" | "unknown";
  source: "initial" | "plan_edit";
}
const ROSTER_SCHEMA = S.obj({
  on_call: ROLES(8, 1),
  plan_version: S.int(0, 100_000),
  changed_by: S.enum(["human", "agent", "unknown"]),
  source: S.enum(["initial", "plan_edit"]),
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
  error: GlassError | null;
}
const ANSWER_READY_SCHEMA = S.obj({
  q_id: S.pat("qId", 3),
  ok: S.bool(),
  ms: S.ms(),
  model_id: S.nullable(S.enum(MODEL_IDS)),
  cited_files: S.count(50),
  version: S.nullable(S.int(0, 100_000)),
  error: S.nullable(S.enum(GLASS_ERRORS)),
});

export interface PostmortemReady {
  ok: boolean;
  files: Array<"postmortem" | "review">;
  box_writes_total: number;
  error: GlassError | null;
}
const POSTMORTEM_READY_SCHEMA = S.obj({
  ok: S.bool(),
  files: S.arr(S.enum(["postmortem", "review"]), 2, 0, true),
  box_writes_total: S.count(),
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
  embed_model: typeof EMBED_MODEL;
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
  embed_model: S.lit(EMBED_MODEL),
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
  steps: DialStep[];
}
const DIAL_STATE_SCHEMA = S.obj({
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
});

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
  /** Dial stats at decision time (T1/T2). */
  stats: { n: number; k: number; lb95: number; tau: number } | null;
  /** Jev judgment key (the desk's log is keyed by these hashes). */
  judgment: { state_hash: string; spec_hash: string; model: string } | null;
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
  stats: S.nullable(S.obj({ n: S.count(100_000), k: S.count(100_000), lb95: S.num(0, 1), tau: S.num(0, 1) })),
  judgment: S.nullable(S.obj({ state_hash: S.pat("sha256", 64), spec_hash: S.pat("sha256", 64), model: S.pat("jevModel", 16) })),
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
}
const LOGISTICS_ANSWER_SCHEMA = S.obj({
  query_id: S.pat("queryId", 14),
  need: S.enum(NEED_KINDS),
  place: S.place(),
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

export interface LessonsStored {
  kept: number;
  superseded: number;
  rejected: number;
  namespace: string;
  /** Semantic privacy audit over every namespace (30 planted canaries). */
  audit: { canaries: number; max_similarity: number; exact_hits: number } | null;
}
const LESSONS_STORED_SCHEMA = S.obj({
  kept: S.count(1000),
  superseded: S.count(1000),
  rejected: S.count(1000),
  namespace: S.pat("namespace", 17),
  audit: S.nullable(S.obj({ canaries: S.count(1000), max_similarity: S.num(0, 1), exact_hits: S.count(1000) })),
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

/** A label deck item: typed state only, so the labeler sees exactly what Jev saw. */
export interface DeckItem {
  item_id: string;
  step: StepId;
  p: number;
  source: "tabletop" | "drill";
  state: { situation: Situation; local_time: string; weekday: Weekday; on_call: RoleId[]; place: string | null };
}
export interface DeckBody {
  deck_id: string;
  purpose: "graduation" | "calibration";
  items: DeckItem[];
}
const DECK_SCHEMA = S.obj({
  deck_id: S.pat("deckId", 7),
  purpose: S.enum(["graduation", "calibration"]),
  items: S.arr(
    S.obj({
      item_id: S.pat("itemId", 8),
      step: S.enum(STEP_IDS),
      p: S.num(0, 1),
      source: S.enum(["tabletop", "drill"]),
      state: S.obj({
        situation: S.enum(SITUATIONS),
        local_time: S.hhmm(),
        weekday: S.enum(WEEKDAYS),
        on_call: ROLES(8, 1),
        place: S.nullable(S.place()),
      }),
    }),
    200,
    1,
  ),
});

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

export const ENVELOPE_FILE_RE = /^([0-9]{6})-([a-z_]{2,24})\.json$/;
export function envelopeFileName(seq: number, kind: string): string {
  if (!Number.isInteger(seq) || seq < 1 || seq > 999_999) throw new RangeError(`envelope seq ${seq} not in 1..999999`);
  if (!/^[a-z_]{2,24}$/.test(kind)) throw new RangeError(`envelope kind "${kind}" is not [a-z_]{2,24}`);
  return `${String(seq).padStart(6, "0")}-${kind}.json`;
}
export function parseEnvelopeFileName(name: string): { seq: number; kind: string } | null {
  const m = ENVELOPE_FILE_RE.exec(name);
  return m ? { seq: Number(m[1]), kind: m[2]! } : null;
}

export function envelopeSchema(direction: Direction, kind: string): JsonSchema | null {
  const bodies = BODY_SCHEMAS[direction] as Readonly<Record<string, JsonSchema>>;
  const body = Object.hasOwn(bodies, kind) ? bodies[kind] : undefined;
  if (!body) return null;
  return S.obj({
    v: S.lit(1),
    seq: S.int(1, 999_999),
    kind: S.lit(kind),
    incident_id: S.nullable(S.pat("incidentId", 6)),
    from: S.lit(DIRECTION_FROM[direction]),
    at: S.iso(),
    body,
  });
}

/** Full check of a parsed envelope: shape, kind for the direction, body schema, and per-kind rules. */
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
  if (direction === "desk_out" && kind === "decisions") {
    (env.body as DecisionsBody).decisions.forEach((d, i) => issues.push(...decisionIssues(d).map((x) => `$.body.decisions[${i}]: ${x}`)));
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: raw as AnyEnvelope<D>, issues: [] };
}

/**
 * The courier's single entry point for a file read from an outbox: size limit, JSON, file name ↔ seq/kind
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
    const r = raw as { seq?: unknown; kind?: unknown } | null;
    if (r?.seq !== named.seq || r?.kind !== named.kind) return { ok: false, issues: [`file name ${fileName} disagrees with seq/kind inside`] };
  }
  return validateEnvelope(direction, raw);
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
 * Safety and consistency rules for one decision, beyond its schema. The desk must emit only decisions
 * with no issues; the door re-checks and drops any that fail (defense in depth).
 */
export function decisionIssues(d: DecisionRecord): string[] {
  const issues: string[] = [];
  const step = STEPS[d.step];
  if (d.tier !== step.tier) issues.push(`tier ${d.tier} does not match ${d.step} (${step.tier})`);
  if (d.step === "page_on_call") issues.push("page_on_call is the door's T0 step; the desk never emits it");
  const unsure = d.p !== null && d.p >= DIAL.lo && d.p <= DIAL.hi;
  if (d.decision === "auto") {
    if (d.tier === "T3" || d.tier === "TM") issues.push(`${d.tier} never runs AUTO`);
    if (d.p === null || d.p < DIAL.tau) issues.push(`AUTO needs p ≥ τ (${DIAL.tau})`);
    if (d.reason !== "graduated") issues.push("AUTO needs reason graduated");
    if (!d.stats || d.stats.n < DIAL.minN || d.stats.lb95 < DIAL.target) issues.push(`AUTO needs n ≥ ${DIAL.minN} and lb95 ≥ ${DIAL.target}`);
    if (d.template_id !== step.action_template) issues.push(`AUTO sends ${step.action_template}`);
    if (d.to.length === 0) issues.push("AUTO needs recipients");
    if (d.on_yes !== null) issues.push("AUTO has no on_yes");
  }
  if (unsure && d.decision === "auto") issues.push(`p in [${DIAL.lo}, ${DIAL.hi}] always means ASK`);
  if (d.decision === "ask") {
    if (d.tier === "TM") {
      if (d.template_id !== "link_request") issues.push("a TM ASK sends link_request (approval happens in the Link app)");
      if (d.on_yes !== null) issues.push("a TM ASK has no on_yes");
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
  incident_id: string;
  roles: ReadonlyMap<RoleId, string>;
  places: ReadonlyMap<string, string>;
  /** Door-generated URLs for {ack_url} {yes_url} {no_url} {info_url}; absent keys render as "". */
  urls?: Partial<Record<"ack_url" | "yes_url" | "no_url" | "info_url", string>>;
}

/** Render a page. Throws on bad slots or an unknown role/place. Result ≤ PAGE_MAX_CHARS (truncated with "…" only if a URL is huge). */
export function renderPage(templateId: TemplateId, slots: PageSlots, ctx: RenderContext): string {
  const issues = validatePageSlots(templateId, slots);
  if (issues.length) throw new RangeError(issues.join("; "));
  const values: Record<string, string> = {
    prefix: ctx.mode === "drill" ? DRILL_PREFIX : "",
    subject: ctx.subject_label,
    incident_id: ctx.incident_id,
    ack_url: ctx.urls?.ack_url ?? "",
    yes_url: ctx.urls?.yes_url ?? "",
    no_url: ctx.urls?.no_url ?? "",
    info_url: ctx.urls?.info_url ?? "",
  };
  for (const s of RAW_SLOT_PLACEHOLDERS) if (slots[s] !== undefined) values[s] = String(slots[s]);
  if (slots.place !== undefined) values.place_name = lookup(ctx.places, slots.place, "place");
  if (slots.role !== undefined) values.role_name = lookup(ctx.roles, slots.role, "role");
  if (slots.with_role !== undefined) values.with_role_name = lookup(ctx.roles, slots.with_role, "role");
  if (slots.step !== undefined) values.step_label = fillPlaceholders(STEPS[slots.step].label, { subject: ctx.subject_label });
  if (slots.need !== undefined) values.need_label = NEED_LABELS[slots.need];
  const text = fillPlaceholders(PAGE_TEMPLATES[templateId].text, values);
  return text.length <= PAGE_MAX_CHARS ? text : `${text.slice(0, PAGE_MAX_CHARS - 1)}…`;
}

/** Render one timeline line (glass → Box file body; door → UI). */
export function renderEventText(ev: TimelineEvent, ctx: Omit<RenderContext, "urls" | "incident_id">): string {
  const values: Record<string, string> = {
    time: localTime(ev.at, ctx.tz, true),
    mode_label: ctx.mode === "drill" ? "Drill" : "Emergency",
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

/** The only way the door and the CLI define a service: wrapped in SERVICE_HARDENING. PUT /services defines AND starts it. */
export function hardenedService(cmd: string, args: readonly string[], opts: { env?: Record<string, string>; dir?: string; needs?: readonly string[] } = {}): ServiceDef {
  if (!cmd || cmd.startsWith("-")) throw new RangeError(`service command "${cmd}" is not a program`);
  const [wrapper, ...flags] = SERVICE_HARDENING;
  return {
    cmd: wrapper!,
    args: [...flags, cmd, ...args],
    needs: [...(opts.needs ?? [])],
    ...(opts.env ? { env: { ...opts.env } } : {}),
    ...(opts.dir ? { dir: opts.dir } : {}),
  };
}

/** True when a service definition runs through SERVICE_HARDENING (the door asserts this before every PUT). */
export function isHardened(def: ServiceDef): boolean {
  return def.cmd === SERVICE_HARDENING[0] && SERVICE_HARDENING.slice(1).every((f, i) => def.args[i] === f) && def.args.length > SERVICE_HARDENING.length - 1;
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
  incident_id: string;
  role: RoleId;
  template_id: TemplateId;
  /** Rendered with renderPage(); ≤ PAGE_MAX_CHARS. */
  text: string;
  /** Pushover priority: 2 only for "emergency" templates in a real incident. */
  priority: 0 | 1 | 2;
  drill: boolean;
  /** The ack link (also used as Pushover `url`). */
  url: string | null;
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

/** The door's model shelf (W1 builds it from hg-dev's Ollama install; W2 verifies and serves it). */
export interface ShelfManifest {
  v: 1;
  model_id: ModelId;
  embed_model: typeof EMBED_MODEL;
  ollama_version: string;
  files: ShelfFile[];
  total_bytes: number;
  created_at: string;
}
export const SHELF_MANIFEST_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  model_id: S.enum(MODEL_IDS),
  embed_model: S.lit(EMBED_MODEL),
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
  "door_box_access",
] as const;
export type ProofCheck = (typeof PROOF_CHECKS)[number];
export interface ProofDef {
  readonly where: "door" | "glass";
  /** Exec argv on the glass; null for checks the door does itself. */
  readonly cmd: readonly string[] | null;
  readonly expect: string;
}
export const PROOFS: Readonly<Record<ProofCheck, ProofDef>> = {
  egress_readback: { where: "door", cmd: null, expect: "GET /policy/network equals GLASS_EGRESS" },
  dns_example: {
    where: "glass",
    cmd: ["bash", "-c", "dig +time=2 +tries=1 example.com | grep -m1 'status:'; getent hosts example.com; echo rc=$?"],
    expect: "status: REFUSED, rc=2",
  },
  dns_registry: {
    where: "glass",
    cmd: ["bash", "-c", "dig +time=2 +tries=1 registry.ollama.ai | grep -m1 'status:'; getent hosts registry.ollama.ai; echo rc=$?"],
    expect: "status: REFUSED, rc=2",
  },
  raw_ip: { where: "glass", cmd: ["bash", "-c", "curl -sS -m 3 -o /dev/null https://1.1.1.1; echo rc=$?"], expect: "rc=7 (dropped)" },
  env_keys: { where: "glass", cmd: ["bash", "-c", "env | grep -ciE '(key|token|secret|password)=' || true"], expect: "0" },
  gateway_list: {
    where: "glass",
    cmd: ["bash", "-c", "curl -sS https://api.sprites.dev/v1/gateway/list | grep -o '\"provider\":\"[a-z_-]*\"' | sort -u"],
    expect: 'prod: only "provider":"box"',
  },
  box_delete_refused: { where: "glass", cmd: [PATHS.bun, "run", PATHS.glass.bundle, "proof", "box-delete"], expect: '{"refused":true}' },
  ollama_ps: { where: "glass", cmd: ["bash", "-c", "curl -sS -m 3 http://127.0.0.1:11434/api/ps"], expect: "the model is listed" },
  door_box_access: { where: "door", cmd: null, expect: "prod: 403 from the Box gateway; dev: no box connector" },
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
  can_read: BinderRoot | "nothing";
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
}
export interface PageView {
  page_id: string;
  incident_id: string;
  role: RoleId;
  template_id: TemplateId;
  text: string;
  backend: PagerBackend;
  priority: 0 | 1 | 2;
  drill: boolean;
  sent_at: string;
  acked_at: string | null;
  escalated: boolean;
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
export interface IncidentView extends IncidentSummary {
  pages: PageView[];
  decisions: DecisionRecord[];
  timeline: Array<{ event: TimelineEvent; text: string }>;
  airlock: AirlockCrossing[];
  glass_status: GlassStatus | null;
  proofs: ProofResult[];
  answers: Array<{ q_id: string; ok: boolean; ms: number }>;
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
}
export interface DrillRequest {
  demo_pin: string;
}
export interface DrillResponse {
  incident_id: string;
  /** Signed drill session token (resolve, ask, edit, proof). */
  token: string;
  queue_position: number;
}
export interface TokenRequest {
  token: string;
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
});
const TOKEN = () => S.text("token", 700, 52);
const PAGE_VIEW_SCHEMA = S.obj({
  page_id: S.pat("pageId", 14),
  incident_id: S.pat("incidentId", 6),
  role: S.role(),
  template_id: S.enum(TEMPLATE_IDS),
  text: S.display(PAGE_MAX_CHARS),
  backend: S.enum(PAGER_BACKENDS),
  priority: { type: "integer", enum: [0, 1, 2] },
  drill: S.bool(),
  sent_at: S.iso(),
  acked_at: S.nullable(S.iso()),
  escalated: S.bool(),
});
const INCIDENT_SUMMARY_PROPS = {
  incident_id: S.pat("incidentId", 6),
  mode: S.enum(INCIDENT_MODES),
  situation: S.enum(SITUATIONS),
  state: S.enum(INCIDENT_STATES),
  opened_at: S.iso(),
  resolved_at: S.nullable(S.iso()),
  glass: S.nullable({ ...S.text("spriteName", 63), pattern: GLASS_NAME_RE.source }),
  t_er_sheet_ms: S.nullable(S.ms()),
};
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
  egress: S.enum(EGRESS_PROFILES),
  cost_usd: S.nullable(S.usd()),
});
const PHONE_ROW_SCHEMA = S.obj({
  phone_id: S.text("display", 40),
  role: S.role(),
  display_name: S.display(40),
  state: S.enum(PHONE_STATES),
  page_id: S.nullable(S.pat("pageId", 14)),
  rang_at: S.nullable(S.iso()),
  acked_at: S.nullable(S.iso()),
  joined: S.enum(["drill_page", "own_phone"]),
});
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
  ScanRequest: S.obj({ cap: S.text("capability", 22), pin: S.text("pin", 8), situation: S.enum(SITUATIONS) }, ["situation"]),
  ScanResponse: S.obj({ incident_id: S.pat("incidentId", 6), state: S.enum(INCIDENT_STATES) }),
  DrillRequest: S.obj({ demo_pin: S.text("pin", 8) }),
  DrillResponse: S.obj({ incident_id: S.pat("incidentId", 6), token: TOKEN(), queue_position: S.int(0, 20) }),
  TokenRequest: S.obj({ token: TOKEN() }),
  AskRequest: S.obj({ token: TOKEN(), question: S.free(500) }),
  AskResponse: S.obj({ q_id: S.pat("qId", 3) }),
  EditRequest: S.obj({ token: TOKEN(), edit_id: S.enum(FAKE_EDIT_IDS) }),
  ProofRequest: S.obj({ token: TOKEN(), check: S.enum(PROOF_CHECKS) }),
  LogisticsRequest: S.obj({ token: S.nullable(TOKEN()), need: S.enum(NEED_KINDS), place: S.place(), live: S.bool() }),
  LogisticsResponse: S.obj({ query_id: S.pat("queryId", 14) }),
  JoinPhoneRequest: S.obj({ role: S.role(), incident_id: S.nullable(S.pat("incidentId", 6)) }),
  JoinPhoneResponse: S.obj({ phone_id: S.text("display", 40), token: TOKEN(), url: S.text("url", 300) }),
  Accepted: S.obj({ ok: S.lit(true) }),
  ComputerRow: COMPUTER_ROW_SCHEMA,
  ComputerRows: S.arr(COMPUTER_ROW_SCHEMA, 16),
  PhoneRow: PHONE_ROW_SCHEMA,
  PhoneRows: S.arr(PHONE_ROW_SCHEMA, 32),
  PageView: PAGE_VIEW_SCHEMA,
  IncidentSummary: S.obj(INCIDENT_SUMMARY_PROPS),
  IncidentSummaries: S.arr(S.obj(INCIDENT_SUMMARY_PROPS), 200),
  IncidentView: S.obj({
    ...INCIDENT_SUMMARY_PROPS,
    pages: S.arr(PAGE_VIEW_SCHEMA, 200),
    decisions: S.arr(DECISION_SCHEMA, 64),
    timeline: S.arr(S.obj({ event: TIMELINE_EVENT_SCHEMA, text: S.display(300) }), 999),
    airlock: S.arr(AIRLOCK_CROSSING_SCHEMA, 1000),
    glass_status: S.nullable(GLASS_STATUS_SCHEMA),
    proofs: S.arr(PROOF_RESULT_SCHEMA, 64),
    answers: S.arr(S.obj({ q_id: S.pat("qId", 3), ok: S.bool(), ms: S.ms() }), 99),
  }),
  AirlockCrossing: AIRLOCK_CROSSING_SCHEMA,
  ProofResult: PROOF_RESULT_SCHEMA,
  Bill: BILL_SCHEMA,
  LogisticsAnswer: LOGISTICS_ANSWER_SCHEMA,
  DecisionRecord: DECISION_SCHEMA,
  GlassStatus: GLASS_STATUS_SCHEMA,
  TimelineEvent: TIMELINE_EVENT_SCHEMA,
} as const satisfies Record<string, JsonSchema>;
export type ApiSchemaName = keyof typeof API_SCHEMAS;

export interface ApiRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly req: ApiSchemaName | null;
  readonly res: ApiSchemaName | "html" | "sse" | "json";
  /** public: anyone · cap: capability + PIN in the body · token: a signed token (body, path or ?token=) · local: dev only */
  readonly auth: "public" | "cap" | "token" | "local";
  readonly note: string;
}
/** Every door route. Errors are ApiError with the HTTP status noted in docs/BUILD_SPEC.md. */
export const API_ROUTES: readonly ApiRoute[] = [
  { method: "GET", path: "/health", req: null, res: "Health", auth: "public", note: "wake probe target" },
  { method: "GET", path: "/drill", req: null, res: "html", auth: "public", note: "W4 drill page" },
  { method: "GET", path: "/phone/:token", req: null, res: "html", auth: "token", note: "W4 phone page (join as Aunt)" },
  { method: "GET", path: "/events", req: null, res: "sse", auth: "public", note: "ledger rows + UiEvents" },
  { method: "GET", path: "/phone/:token/events", req: null, res: "sse", auth: "token", note: "one phone's pages" },
  { method: "POST", path: "/api/scan", req: "ScanRequest", res: "ScanResponse", auth: "cap", note: "CORS: the GitHub Pages origin" },
  { method: "POST", path: "/api/drill", req: "DrillRequest", res: "DrillResponse", auth: "public", note: "demo PIN shown on the page" },
  { method: "GET", path: "/api/computers", req: null, res: "ComputerRows", auth: "public", note: "computers panel" },
  { method: "GET", path: "/api/phones", req: null, res: "PhoneRows", auth: "public", note: "phones panel" },
  { method: "POST", path: "/api/phones/join", req: "JoinPhoneRequest", res: "JoinPhoneResponse", auth: "public", note: "drill roles only" },
  { method: "GET", path: "/api/incidents", req: null, res: "IncidentSummaries", auth: "public", note: "drills in full; real incidents summary only" },
  { method: "GET", path: "/api/incidents/:id", req: null, res: "IncidentView", auth: "public", note: "real incidents need ?token=" },
  { method: "POST", path: "/api/incidents/:id/resolve", req: "TokenRequest", res: "Accepted", auth: "token", note: "202" },
  { method: "POST", path: "/api/incidents/:id/ask", req: "AskRequest", res: "AskResponse", auth: "token", note: "question held in RAM, never logged" },
  { method: "POST", path: "/api/incidents/:id/edit", req: "EditRequest", res: "Accepted", auth: "token", note: "fake Box + drill only" },
  { method: "POST", path: "/api/incidents/:id/proof", req: "ProofRequest", res: "Accepted", auth: "token", note: "result arrives as SSE proof" },
  { method: "POST", path: "/api/logistics", req: "LogisticsRequest", res: "LogisticsResponse", auth: "public", note: "live runs: 1 per 10 min" },
  { method: "GET", path: "/a/:token", req: null, res: "html", auth: "token", note: "ack link" },
  { method: "GET", path: "/q/:token", req: null, res: "html", auth: "token", note: "ASK verdict: ?v=yes|no" },
  { method: "GET", path: "/api/bill", req: null, res: "Bill", auth: "public", note: "ledger totals + laptop-fed usage" },
  { method: "GET", path: "/api/metrics", req: null, res: "json", auth: "public", note: "MetricsReport or 404" },
  { method: "GET", path: "/api/ledger", req: null, res: "json", auth: "public", note: "existing (src/ui/server.ts)" },
  { method: "GET", path: "/api/totals", req: null, res: "json", auth: "public", note: "existing" },
  { method: "GET", path: "/api/verify", req: null, res: "json", auth: "public", note: "existing" },
];

/** SSE events on /events (sent with src/ui/server.ts emit(type, payload): data = {type, t, ...payload}). */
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
  "answer",
  "logistics",
  "bill",
  "banner",
] as const;
export type UiEventType = (typeof UI_EVENT_TYPES)[number];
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
  answer: { incident_id: string; q_id: string; ok: boolean; ms: number };
  logistics: { answer: LogisticsAnswer };
  bill: { bill: Bill };
  banner: { text: string | null; level: "info" | "warn" };
}
export type UiEvent = { [K in UiEventType]: { type: K; t: number } & UiEventPayloads[K] }[UiEventType];

const withType = (type: UiEventType, props: Record<string, JsonSchema>) => S.obj({ type: S.lit(type), t: S.int(0, 9_999_999_999_999), ...props });
export const UI_EVENT_SCHEMAS: Readonly<Record<UiEventType, JsonSchema>> = {
  incident: withType("incident", { incident: S.obj(INCIDENT_SUMMARY_PROPS) }),
  computer: withType("computer", { row: COMPUTER_ROW_SCHEMA }),
  phone: withType("phone", { row: PHONE_ROW_SCHEMA }),
  page: withType("page", { page: PAGE_VIEW_SCHEMA }),
  ack: withType("ack", { incident_id: S.pat("incidentId", 6), page_id: S.pat("pageId", 14), role: S.role(), latency_s: S.int(0, 86_400) }),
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
  answer: withType("answer", { incident_id: S.pat("incidentId", 6), q_id: S.pat("qId", 3), ok: S.bool(), ms: S.ms() }),
  logistics: withType("logistics", { answer: LOGISTICS_ANSWER_SCHEMA }),
  bill: withType("bill", { bill: BILL_SCHEMA }),
  banner: withType("banner", { text: S.nullable(S.display(200)), level: S.enum(["info", "warn"]) }),
};

export function validateUiEvent(raw: unknown): Checked<UiEvent> {
  const type = (raw as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !(UI_EVENT_TYPES as readonly string[]).includes(type)) return { ok: false, issues: [`$.type: unknown UI event "${String(type)}"`] };
  const issues = validate(UI_EVENT_SCHEMAS[type as UiEventType], raw);
  return issues.length ? { ok: false, issues } : { ok: true, value: raw as UiEvent, issues: [] };
}

/** Payload of a signed link or session token: base64url(JSON) + "." + base64url(HMAC-SHA256(door key, payload)). */
export interface SignedLinkPayload {
  /** incident id */
  i: string;
  /** action */
  a: "ack" | "ask" | "resolve" | "phone" | "drill" | "info";
  r: RoleId | null;
  p: string | null;
  d: string | null;
  /** expiry, unix seconds */
  e: number;
}
export const SIGNED_LINK_SCHEMA: JsonSchema = S.obj({
  i: S.pat("incidentId", 6),
  a: S.enum(["ack", "ask", "resolve", "phone", "drill", "info"]),
  r: S.nullable(S.role()),
  p: S.nullable(S.pat("pageId", 14)),
  d: S.nullable(S.pat("decisionId", 16)),
  e: S.int(0, 99_999_999_999),
});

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
  "privileges",
  "resources",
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
  incident: { incident_id: string; mode: IncidentMode; event: "opened" | "resolved" | "failed" | "preempted"; situation: Situation | null; t_ms: number | null };
  /** One row per birth step. t_ms = ms since the PIN was accepted; ms = this step's duration. */
  birth: { incident_id: string; sprite: string; step: BirthStep; attempt: number; ms: number; t_ms: number; ok: boolean; error: BirthError | null };
  page: { incident_id: string; page_id: string; role: RoleId; template_id: TemplateId; backend: PagerBackend; priority: 0 | 1 | 2; ms: number; t_ms: number; ok: boolean };
  ack: { incident_id: string; page_id: string; role: RoleId; latency_ms: number };
  airlock: AirlockCrossing;
  reap: { sprite: string; age_s: number; reason: "max_age" | "orphan" | "resolved" | "preempted" };
  proof: Omit<ProofResult, "transcript">;
  shelf: { incident_id: string; sprite: string; backend: ShelfBackend; chunks_done: number; chunks_total: number; bytes: number; ms: number; sha_ok: boolean | null };
  access: { incident_id: string | null; caller: Side; provider: "box"; phase: "before" | "during" | "after"; status: number };
}

const SPRITE_NAME = () => S.text("spriteName", 63);
export const LEDGER_PUBLIC_SCHEMAS: Readonly<Record<BgLedgerKind, JsonSchema>> = {
  incident: S.obj({
    incident_id: S.pat("incidentId", 6),
    mode: S.enum(INCIDENT_MODES),
    event: S.enum(["opened", "resolved", "failed", "preempted"]),
    situation: S.nullable(S.enum(SITUATIONS)),
    t_ms: S.nullable(S.ms()),
  }),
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
    incident_id: S.pat("incidentId", 6),
    page_id: S.pat("pageId", 14),
    role: S.role(),
    template_id: S.enum(TEMPLATE_IDS),
    backend: S.enum(PAGER_BACKENDS),
    priority: { type: "integer", enum: [0, 1, 2] },
    ms: S.ms(),
    t_ms: S.ms(),
    ok: S.bool(),
  }),
  ack: S.obj({ incident_id: S.pat("incidentId", 6), page_id: S.pat("pageId", 14), role: S.role(), latency_ms: S.ms() }),
  airlock: AIRLOCK_CROSSING_SCHEMA,
  reap: S.obj({ sprite: SPRITE_NAME(), age_s: S.int(0, 100_000_000), reason: S.enum(["max_age", "orphan", "resolved", "preempted"]) }),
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
  access: S.obj({
    incident_id: S.nullable(S.pat("incidentId", 6)),
    caller: S.enum(SIDES),
    provider: S.lit("box"),
    phase: S.enum(["before", "during", "after"]),
    status: S.int(0, 599),
  }),
};

/** Validate a ledger row's `data` for a Break Glass kind: it must be `{ public: <payload> }`. */
export function validateLedgerData(kind: BgLedgerKind, data: unknown): string[] {
  return validate(S.obj({ public: LEDGER_PUBLIC_SCHEMAS[kind] }), data);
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
  deskConfig: validator<DeskConfig>("desk.json", DESK_CONFIG_SCHEMA),
  fakeBoxSeed: validator<FakeBoxSeed>("fakebox seed", FAKE_BOX_SEED_SCHEMA),
  incident: validator<IncidentFile>("incident.json", INCIDENT_SCHEMA),
  decision: validator<DecisionRecord>("decision", DECISION_SCHEMA),
  timelineEvent: validator<TimelineEvent>("timeline event", TIMELINE_EVENT_SCHEMA),
  shelfManifest: validator<ShelfManifest>("shelf manifest", SHELF_MANIFEST_SCHEMA),
  signedLink: validator<SignedLinkPayload>("signed link", SIGNED_LINK_SCHEMA),
  metrics: validator<MetricsReport>("metrics report", METRICS_REPORT_SCHEMA),
} as const satisfies Record<string, Validator<unknown>>;

/** Validate a request or response body by its API_SCHEMAS name. */
export function validateApi(name: ApiSchemaName, value: unknown): string[] {
  return validate(API_SCHEMAS[name], value);
}
