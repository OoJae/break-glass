// Browser copy of the contract values the pages use. src/shared/contracts.ts is TypeScript and is not served, so the
// values are repeated here; test/ui.contract.test.ts fails if any of them drifts from the contract.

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
];

export const INCIDENT_TRANSITIONS = {
  opening: ["paging", "failed"],
  paging: ["birthing", "resolving", "failed"],
  birthing: ["live", "resolving", "failed"],
  live: ["resolving", "failed"],
  resolving: ["resolved", "failed"],
  resolved: [],
  failed: ["resolved"],
};

export const COMPUTER_TRANSITIONS = {
  asleep: ["awake", "gone", "unknown"],
  awake: ["asleep", "gone", "unknown"],
  born: ["locked", "dying", "gone", "unknown"],
  locked: ["ready", "dying", "gone", "unknown"],
  ready: ["dying", "gone", "unknown"],
  dying: ["gone", "unknown"],
  gone: [],
  unknown: ["asleep", "awake", "born", "locked", "ready", "dying", "gone"],
};

export const PHONE_TRANSITIONS = {
  idle: ["ringing"],
  ringing: ["acked", "escalated", "idle"],
  escalated: ["acked", "idle"],
  acked: ["ringing", "idle"],
};

/** Same rule as canTransition() in the contract: staying put is always allowed. */
export function canTransition(table, from, to) {
  return from === to || table[from].includes(to);
}

export const EGRESS_LABELS = {
  gateway_only: "api.sprites.dev only",
  gateway_and_apify: "api.sprites.dev and api.apify.com",
  registry_phase: "api.sprites.dev and the Ollama registry (before the binder is read)",
  unrestricted: "unrestricted (dev host)",
};

/** MODE_RULES[mode].label. */
export const MODE_LABELS = { real: "Emergency", drill: "Drill", demo: "Demo drill" };

/** STEPS[step].label: the plain words in {step_label}. */
export const STEP_LABELS = {
  page_on_call: "page the on-call list",
  notify_relative: "tell the rest of the family tonight",
  pharmacy_lookup: "find a 24-hour pharmacy near the hospital",
  parking_info: "look up parking at the hospital",
  pet_care: "ask someone to look after the pets",
  school_pickup: "ask someone to do school pickup",
  overnight_bag: "ask someone to bring an overnight bag",
  tell_employer: "remind you to tell {subject}'s employer",
  tell_school: "remind you to tell the school",
  hotel_for_relative: "request a hotel through Link",
};

/** Templates that carry an ack link (PAGE_TEMPLATES[t].ack). */
export const ACK_TEMPLATES = ["incident_open", "escalation", "on_call_changed"];

/** Signed link and session tokens (TEXT_PATTERNS.token). */
export const TOKEN_RE = /^[A-Za-z0-9_-]{8,600}\.[A-Za-z0-9_-]{43}$/;
