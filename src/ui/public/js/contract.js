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
  "postmortem",
  "lessons",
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

/** Templates whose text carries Yes/No links ({yes_url}); their PageView.decision_id names the decision they answer. */
export const YES_NO_TEMPLATES = ["roster_confirm", "ask_yes_no", "pet_care", "school_pickup", "overnight_bag"];

/** Signed link and session tokens (TEXT_PATTERNS.token). */
export const TOKEN_RE = /^[A-Za-z0-9_-]{8,600}\.[A-Za-z0-9_-]{43}$/;

/**
 * The claims a token carries (SignedLinkPayload: base64url(JSON) before the dot), read without checking the HMAC: the
 * door checks it on every request. Pages use it only to know which incident, deck or action a link is for. null when
 * the token is malformed.
 */
export function tokenClaims(token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  try {
    const b64 = token.split(".")[0].replaceAll("-", "+").replaceAll("_", "/");
    const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0))));
    return json && typeof json === "object" && typeof json.a === "string" ? json : null;
  } catch {
    return null;
  }
}

/** The autonomy dial's graduation rule (DIAL): n ≥ minN labels with p ≥ tau, and a Wilson 95% lower bound ≥ target. */
export const DIAL = { tau: 0.85, target: 0.9, minN: 30 };

/** PROOF_CHECKS, in order, with where each runs and what it should show (PROOFS[check]). */
export const PROOFS = {
  egress_readback: { where: "door", expect: "GET /policy/network equals GLASS_EGRESS" },
  dns_example: { where: "glass", expect: "status: REFUSED, rc=2" },
  dns_registry: { where: "glass", expect: "status: REFUSED, rc=2" },
  raw_ip: { where: "glass", expect: "rc=7 (dropped)" },
  env_keys: { where: "glass", expect: "0" },
  gateway_list: {
    where: "glass",
    expect: 'exit 0 and only "provider":"box" among its connections (none until Box is added; cloud connectors need the bg-desk label, which a glass never has)',
  },
  box_delete_refused: { where: "glass", expect: '{"refused":true} (fake Box: "simulated")' },
  ollama_ps: { where: "glass", expect: "the model is listed on 127.0.0.1" },
  binder_mount: { where: "glass", expect: "the binder's size and file count in /dev/shm (RAM), under the 64 MiB tmpfs" },
  glass_box_access: { where: "glass", expect: "status=200 and the agent account's name" },
  desk_box_access: { where: "desk", expect: "status=403 sprite name must start with 'bgx-glass-'" },
  door_box_access: { where: "door", expect: "bg-door: status=403 from the gateway; a laptop door: 'laptop: not a Sprite' (status 0)" },
};

/** NEED_LABELS, in NEED_KINDS order. */
export const NEED_LABELS = {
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

/** The Demo Family's places (demo/family.demo.json), for the public logistics dropdown. Fictional people, real hospital. */
export const DEMO_PLACES = [
  { id: "hosp_02", name: "Northwestern Memorial ER" },
  { id: "home", name: "Home" },
];
