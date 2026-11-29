// What the drill page knows: REST snapshots plus UiEvents, merged so that a late or repeated event never moves a row
// backwards. Pure functions over a plain state object (no DOM), unit-tested in test/ui.store.test.ts.
import {
  ACK_TEMPLATES,
  COMPUTER_TRANSITIONS,
  DIAL,
  INCIDENT_TRANSITIONS,
  PHONE_TRANSITIONS,
  PROOFS,
  STEP_LABELS,
  YES_NO_TEMPLATES,
  canTransition,
} from "./contract.js";

const MAX_REFUSALS = 20;
/** Messages per phone shown besides the ones waiting for an Ack or a Yes/No. */
const QUIET_MESSAGES = 2;
/** Airlock crossings listed on the panel (the totals count all of them). */
const AIRLOCK_ROWS = 12;
/** Every panel an incident's state can change: its buttons depend on whether the incident is open. */
export const PANELS = ["controls", "access", "computers", "phones", "timeline", "decisions", "airlock", "proof", "bill", "logistics", "ask", "resolve", "banner"];

export function createState() {
  return {
    incidents: new Map(), // incident_id → IncidentSummary
    computers: new Map(), // name → ComputerRow, in API order
    phones: new Map(), // phone_id → PhoneRow, in API order
    pages: new Map(), // page_id → PageView
    decisions: new Map(), // decision_id → { incident_id, decision }
    answered: new Map(), // decision_id → "yes" | "no" | "answered": answers this page saw or gave
    timeline: new Map(), // incident_id → Map(n → { event, text })
    access: [], // AccessRow[], in arrival order
    airlock: new Map(), // incident_id → AirlockCrossing[], in arrival order
    glass: new Map(), // incident_id → GlassStatus
    shelf: new Map(), // incident_id → { chunks_done, chunks_total, bytes, model_id }
    proofs: new Map(), // incident_id → ProofResult[], in arrival order
    answers: new Map(), // incident_id → Map(q_id → answer)
    logistics: new Map(), // query_id → LogisticsAnswer
    bill: null, // the latest Bill
    postmortem: new Map(), // incident_id → PostmortemReady
    lessons: new Map(), // incident_id → LessonsStored
    banner: null, // { text, level } | null
    refusals: [], // the last updates refused by the contract's state machines, newest last
  };
}

export const isOpen = (inc) => !!inc && inc.state !== "resolved" && inc.state !== "failed";

function refuse(state, why) {
  state.refusals.push(why);
  if (state.refusals.length > MAX_REFUSALS) state.refusals.shift();
  return false;
}

function upsertIncident(state, inc) {
  const cur = state.incidents.get(inc.incident_id);
  if (cur && !canTransition(INCIDENT_TRANSITIONS, cur.state, inc.state)) return refuse(state, `incident ${inc.incident_id}: ${cur.state} → ${inc.state}`);
  state.incidents.set(inc.incident_id, inc);
  return true;
}

function upsertComputer(state, row) {
  const cur = state.computers.get(row.name);
  if (cur && !canTransition(COMPUTER_TRANSITIONS, cur.state, row.state)) return refuse(state, `computer ${row.name}: ${cur.state} → ${row.state}`);
  state.computers.set(row.name, row);
  return true;
}

/** A phone update is stale when it belongs to an older ring, or re-reports a ring that was already answered. */
function staleRing(row, cur) {
  const a = row.rang_at ?? "";
  const b = cur.rang_at ?? "";
  if (row.state === "idle") return false;
  return a < b || (a === b && row.state === "ringing" && cur.state !== "ringing" && cur.state !== "idle");
}

function upsertPhone(state, row) {
  const cur = state.phones.get(row.phone_id);
  if (cur && !canTransition(PHONE_TRANSITIONS, cur.state, row.state)) return refuse(state, `phone ${row.phone_id}: ${cur.state} → ${row.state}`);
  if (cur && staleRing(row, cur)) return refuse(state, `phone ${row.phone_id}: stale ${row.state}`);
  state.phones.set(row.phone_id, row);
  return true;
}

function upsertPage(state, page) {
  const cur = state.pages.get(page.page_id);
  state.pages.set(page.page_id, cur?.acked_at && !page.acked_at ? { ...page, acked_at: cur.acked_at } : page);
}

function markAcked(state, pageId, at) {
  const cur = state.pages.get(pageId);
  if (cur && !cur.acked_at) state.pages.set(pageId, { ...cur, acked_at: at });
}

function addDecision(state, incidentId, decision) {
  state.decisions.set(decision.decision_id, { incident_id: incidentId, decision });
}

function addTimeline(state, incidentId, event, text) {
  if (!state.timeline.has(incidentId)) state.timeline.set(incidentId, new Map());
  state.timeline.get(incidentId).set(event.n, { event, text });
}

function addAccess(state, row) {
  const same = (a) => a.incident_id === row.incident_id && a.caller === row.caller && a.sprite === row.sprite && a.phase === row.phase && a.at === row.at;
  if (!state.access.some(same)) state.access.push(row);
}

/** Append to a per-incident list unless an entry with the same key is already there. */
function addOnce(map, incidentId, item, key) {
  const list = map.get(incidentId) ?? [];
  if (!list.some((x) => key(x) === key(item))) list.push(item);
  map.set(incidentId, list);
}
const crossingKey = (c) => `${c.from}|${c.to}|${c.kind}|${c.seq}|${c.sha256}`;
const proofKey = (p) => `${p.check}|${p.at}`;

function addAnswer(state, incidentId, a) {
  if (!state.answers.has(incidentId)) state.answers.set(incidentId, new Map());
  state.answers.get(incidentId).set(a.q_id, a);
}

/** Record that this page saw or gave an answer to a decision (a 200 or a 409 to its own POST). */
export function markAnswered(state, decisionId, verdict = "answered") {
  if (!state.answered.has(decisionId)) state.answered.set(decisionId, verdict);
}

const isoOf = (t) => new Date(t).toISOString();

/** Apply one UiEvent. Returns the panels whose content may have changed. */
export function applyEvent(state, ev) {
  switch (ev.type) {
    case "incident":
      return upsertIncident(state, ev.incident) ? [...PANELS] : [];
    case "computer":
      return upsertComputer(state, ev.row) ? ["computers", "access", "proof", "resolve"] : [];
    case "phone":
      return upsertPhone(state, ev.row) ? ["phones"] : [];
    case "page":
      upsertPage(state, ev.page);
      return ["phones"];
    case "ack":
      markAcked(state, ev.page_id, isoOf(ev.t));
      return ["phones"];
    case "decision":
      addDecision(state, ev.incident_id, ev.decision);
      return ["decisions", "phones"];
    case "timeline":
      addTimeline(state, ev.incident_id, ev.event, ev.text);
      return ["timeline", "phones", "decisions"];
    case "airlock":
      addOnce(state.airlock, ev.crossing.incident_id ?? "", ev.crossing, crossingKey);
      return ["airlock"];
    case "glass_status":
      state.glass.set(ev.incident_id, ev.status);
      return ["ask", "resolve", "proof"];
    case "shelf":
      state.shelf.set(ev.incident_id, { chunks_done: ev.chunks_done, chunks_total: ev.chunks_total, bytes: ev.bytes, model_id: ev.model_id });
      return ["ask"];
    case "proof":
      addOnce(state.proofs, ev.result.incident_id, ev.result, proofKey);
      return ["proof"];
    case "access":
      addAccess(state, ev.row);
      return ["access"];
    case "answer":
      addAnswer(state, ev.incident_id, { q_id: ev.q_id, ok: ev.ok, ms: ev.ms, version: ev.version, box_file_id: ev.box_file_id });
      return ["ask"];
    case "logistics":
      state.logistics.set(ev.answer.query_id, ev.answer);
      return ["logistics"];
    case "bill":
      state.bill = ev.bill;
      return ["bill"];
    case "banner":
      state.banner = ev.text === null ? null : { text: ev.text, level: ev.level };
      return ["banner"];
    case "postmortem":
      state.postmortem.set(ev.incident_id, ev.result);
      return ["resolve"];
    case "lessons":
      state.lessons.set(ev.incident_id ?? "", ev.stored);
      return ["resolve"];
    default:
      return [];
  }
}

/**
 * Load REST snapshots (each part optional). Rows from the door are authoritative, so they replace what is there; events
 * that arrive later still go through applyEvent's checks.
 */
export function loadSnapshot(state, { computers, phones, incidents, view, bill } = {}) {
  if (computers) state.computers = new Map(computers.map((c) => [c.name, c]));
  if (phones) state.phones = new Map(phones.map((p) => [p.phone_id, p]));
  for (const inc of incidents ?? []) state.incidents.set(inc.incident_id, inc);
  if (bill) state.bill = bill;
  if (!view) return;
  const { pages, decisions, timeline, airlock, glass_status, proofs, access, answers, postmortem, lessons, ...summary } = view;
  const id = summary.incident_id;
  state.incidents.set(id, summary);
  for (const p of pages) upsertPage(state, p);
  for (const d of decisions) addDecision(state, id, d);
  for (const line of timeline) addTimeline(state, id, line.event, line.text);
  for (const c of airlock) addOnce(state.airlock, id, c, crossingKey);
  if (glass_status) state.glass.set(id, glass_status);
  for (const p of proofs) addOnce(state.proofs, id, p, proofKey);
  for (const a of access) addAccess(state, a);
  for (const a of answers) addAnswer(state, id, a);
  if (postmortem) state.postmortem.set(id, postmortem);
  if (lessons) state.lessons.set(id, lessons);
}

const newestFirst = (a, b) => (a.opened_at < b.opened_at ? 1 : a.opened_at > b.opened_at ? -1 : 0);

/**
 * The incident the page is about. The preferred one (the viewer's own demo) while it is open; once it is closed, the
 * newest open incident if there is one (another demo started), else the preferred one; with no preference, the newest
 * open one, else the newest.
 */
export function focusIncident(state, preferred = null) {
  const all = [...state.incidents.values()].sort(newestFirst);
  const open = all.find(isOpen);
  const own = preferred ? state.incidents.get(preferred) : undefined;
  if (own && (isOpen(own) || !open)) return own.incident_id;
  return (open ?? all[0])?.incident_id ?? null;
}

/**
 * What the viewer may do on the focused incident. token: a session token for this incident (the demo token from
 * POST /api/demo, or a family's incident token). On-page phones act only in a demo (the door's /ack and /verdict take
 * a demo token); anyone may join a demo as the Aunt; nothing is offered once the incident is closed.
 */
export function allowed(state, incidentId, token) {
  const inc = incidentId ? state.incidents.get(incidentId) : undefined;
  const open = isOpen(inc);
  const demo = inc?.mode === "demo";
  const glass = !!inc?.glass && [...state.computers.values()].some((c) => c.name === inc.glass && c.state !== "gone" && c.state !== "dying");
  return {
    open,
    phones: open && demo && !!token,
    join: open && demo,
    resolve: open && !!token,
    ask: open && !!token,
    proof: open && !!token && glass,
    logistics: !inc || open,
  };
}

const probesOf = (state, c) => state.access.filter((a) => a.caller === c.role && (a.sprite === null ? c.host === "laptop" : a.sprite === c.name));

/**
 * The access strip: the door and the desk with their latest probe, and the incident's glass once it has been probed
 * (struck through when its delete is confirmed). The window runs from the newest glass's birth (its name carries the
 * grant from creation) to its confirmed 404.
 */
const ROLE_ORDER = { door: 0, desk: 1, glass: 2 };

export function accessModel(state, incidentId, nowMs) {
  const rows = [];
  let windowGlass = null;
  for (const c of state.computers.values()) {
    if (c.role === "glass" && c.incident_id !== incidentId) continue;
    if (c.role === "glass" && (!windowGlass || (c.born_at ?? "") > (windowGlass.born_at ?? ""))) windowGlass = c;
    const seen = probesOf(state, c).filter((a) => c.role !== "glass" || a.incident_id === incidentId);
    if (c.role === "glass" && !seen.length) continue;
    const last = seen[seen.length - 1] ?? null;
    rows.push({
      name: c.name,
      role: c.role,
      status: last?.status ?? null,
      body: last?.body ?? null,
      phase: last?.phase ?? null,
      at: last?.at ?? null,
      deleted: c.role === "glass" && c.state === "gone",
    });
  }
  const from = windowGlass?.born_at ?? null;
  const to = windowGlass?.state === "gone" ? windowGlass.gone_at : null;
  const window = from ? { from, to, seconds: Math.max(0, Math.round(((to ? Date.parse(to) : nowMs) - Date.parse(from)) / 1000)) } : null;
  return { rows: rows.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]), window };
}

/** The computers panel: the door, the desk, then the glasses this viewer can see (the incident's own first). */
export function computersModel(state, incidentId) {
  return [...state.computers.values()]
    .filter((c) => c.role !== "glass" || c.incident_id === incidentId || c.state !== "gone")
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || (a.born_at ?? "").localeCompare(b.born_at ?? ""));
}

/**
 * Steps of an incident's ASKs answered so far (timeline ask_answered), with who answered what. The first answer per
 * step is the ASK's own: the first answer wins, and a later line for the step answers a page that came after it.
 */
function answeredSteps(state, incidentId) {
  const out = new Map();
  for (const { event: e } of timelineLines(state, incidentId)) if (e.type === "ask_answered" && !out.has(e.step)) out.set(e.step, { role: e.role, verdict: e.verdict });
  return out;
}

function isAnswered(state, incidentId, decisionId, steps) {
  if (state.answered.has(decisionId)) return true;
  const d = state.decisions.get(decisionId);
  return !!d && d.incident_id === incidentId && steps.has(d.decision.step);
}

/** True when an ask_yes_no page copy asks about `step` ("May I {step_label}?"; the label may contain {subject}). */
export function asksAbout(text, step) {
  return STEP_LABELS[step].split("{subject}").every((part) => text.includes(part));
}

/** The decision a Yes/No page answers: PageView.decision_id, or (a v2 door) the pending ASK whose label it quotes. */
function decisionOf(state, page, steps) {
  if (!YES_NO_TEMPLATES.includes(page.template_id)) return null;
  if (page.decision_id) return page.decision_id;
  if (page.template_id !== "ask_yes_no") return null;
  const pending = [...state.decisions.values()].find(
    (d) => d.incident_id === page.incident_id && d.decision.template_id === "ask_yes_no" && !steps.has(d.decision.step) && asksAbout(page.text, d.decision.step),
  );
  return pending?.decision.decision_id ?? null;
}

/** Phones in on-call order once rows carry rank (#1 first, then notify-only); a v2 door's API order otherwise. */
function onCallOrder(phones) {
  if (!phones.some((p) => p.rank !== undefined)) return phones;
  const key = (p) => (typeof p.rank === "number" ? p.rank : p.rank === null ? 100 : 200);
  return phones.map((p, i) => ({ p, i })).sort((a, b) => key(a.p) - key(b.p) || a.i - b.i).map((x) => x.p);
}

/**
 * The phones panel, as each phone's messages, newest first. canAct: the viewer holds a demo session token and the
 * incident is open, so on-page phones may act: the newest unacked page that carries an ack link gets Ack, and a Yes/No
 * page whose decision is still waiting gets Yes/No (an ASK re-sent to a new #1 can be answered on either phone; the
 * first answer wins).
 */
export function phonesModel(state, incidentId, canAct) {
  const pages = [...state.pages.values()].filter((p) => p.incident_id === incidentId).sort((a, b) => b.sent_at.localeCompare(a.sent_at));
  const steps = answeredSteps(state, incidentId);
  return onCallOrder([...state.phones.values()]).map((ph) => {
    const mine = pages.filter((p) => p.role === ph.role);
    const toAck = canAct ? mine.find((p) => ACK_TEMPLATES.includes(p.template_id) && !p.acked_at) : undefined;
    let quiet = 0;
    const messages = [];
    for (const p of mine) {
      const decisionId = canAct ? decisionOf(state, p, steps) : null;
      const ask = decisionId && !isAnswered(state, incidentId, decisionId, steps) ? { decision_id: decisionId } : null;
      const ack = p === toAck;
      if (!ack && !ask && quiet++ >= QUIET_MESSAGES) continue;
      messages.push({ page_id: p.page_id, text: p.text, sent_at: p.sent_at, acked_at: p.acked_at, ack, ask });
    }
    return { phone_id: ph.phone_id, role: ph.role, display_name: ph.display_name, state: ph.state, joined: ph.joined, rank: ph.rank ?? null, messages };
  });
}

/** True while the page should re-fetch /api/phones after a plan edit: the door's rows carry no rank (a v2 door). */
export function phonesNeedRefetch(state) {
  return state.phones.size > 0 && [...state.phones.values()].every((p) => p.rank === undefined);
}

/**
 * The family's UTC offset in minutes, read from the door's first timeline line: its text starts with the family's local
 * "HH:MM:SS" (EVENT_TEXT), and its event carries the same instant in UTC. null until a line exists. A v2 door's
 * fallback: a v2.1 door sends IncidentSummary.tz.
 */
export function familyOffset(state, incidentId) {
  const first = timelineLines(state, incidentId)[0];
  const m = first && /^([0-2][0-9]):([0-5][0-9]):([0-5][0-9]) · /.exec(first.text);
  if (!m) return null;
  const at = new Date(first.event.at);
  const utc = at.getUTCHours() * 3600 + at.getUTCMinutes() * 60 + at.getUTCSeconds();
  const minutes = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) - utc) / 60;
  const wrapped = minutes > 14 * 60 ? minutes - 1440 : minutes < -12 * 60 ? minutes + 1440 : minutes;
  return Math.round(wrapped / 15) * 15;
}

/** The zone every clock on the page uses: the family's IANA zone (IncidentSummary.tz), else the offset read from the timeline. */
export function familyTz(state, incidentId) {
  return state.incidents.get(incidentId)?.tz ?? familyOffset(state, incidentId) ?? undefined;
}

/** An incident's timeline lines as received, in event order. */
function timelineLines(state, incidentId) {
  return [...(state.timeline.get(incidentId)?.values() ?? [])].sort((a, b) => a.event.n - b.event.n);
}

/** Timeline lines of an incident, in event order. */
export function timelineModel(state, incidentId) {
  return timelineLines(state, incidentId).map((l) => ({ n: l.event.n, type: l.event.type, text: l.text }));
}

/** Graduation per the dial: n ≥ minN labels with p ≥ τ and a Wilson lower bound ≥ target. */
export function graduated(stats) {
  return !!stats && stats.n >= DIAL.minN && stats.lb95 >= DIAL.target;
}

/**
 * The decisions table: the desk's numbers as computed, one row per decision. stats null (a step with no labels, a plan
 * fact, T3) leaves those cells empty; a step with labels says whether it graduated, with k/n and the bound.
 */
export function decisionsModel(state, incidentId) {
  const steps = answeredSteps(state, incidentId);
  const names = new Map([...state.phones.values()].filter((p) => p.joined === "drill_page").map((p) => [p.role, p.display_name]));
  const answerOf = (d) => {
    const a = steps.get(d.step) ?? (state.answered.has(d.decision_id) ? { role: null, verdict: state.answered.get(d.decision_id) } : null);
    return a && { ...a, name: a.role ? (names.get(a.role) ?? a.role) : null };
  };
  return [...state.decisions.values()]
    .filter((d) => d.incident_id === incidentId)
    .map(({ decision: d }) => ({
      decision_id: d.decision_id,
      step: d.step,
      label: STEP_LABELS[d.step].replaceAll("{subject}", "the patient"),
      tier: d.tier,
      p: d.p,
      tau: d.stats?.tau ?? DIAL.tau,
      lb95: d.stats?.lb95 ?? null,
      n: d.stats ? { k: d.stats.k, n: d.stats.n } : null,
      drills: d.stats && (d.tier === "T2" || d.stats.drill_n > 0) ? { k: d.stats.drill_k, n: d.stats.drill_n } : null,
      lessons: d.lesson_ids,
      decision: d.decision,
      reason: d.reason,
      graduation: d.stats ? (graduated(d.stats) ? "graduated" : "not_graduated") : null,
      yes_no: d.template_id === "ask_yes_no",
      answer: d.template_id === "ask_yes_no" ? answerOf(d) : null,
    }))
    .sort((a, b) => a.decision_id.localeCompare(b.decision_id));
}

/** The airlock panel: the newest crossings of an incident and the totals over all of them. */
export function airlockModel(state, incidentId) {
  const all = state.airlock.get(incidentId) ?? [];
  return {
    rows: all.slice(-AIRLOCK_ROWS).reverse(),
    total: all.length,
    bytes: all.reduce((n, c) => n + c.bytes, 0),
    rejected: all.filter((c) => c.verdict === "reject").length,
  };
}

/** The proof terminal: one button per PROOF_CHECKS entry with its latest result, and every result in arrival order. */
export function proofModel(state, incidentId) {
  const results = state.proofs.get(incidentId) ?? [];
  const checks = Object.keys(PROOFS).map((check) => ({ check, where: PROOFS[check].where, expect: PROOFS[check].expect, last: results.filter((r) => r.check === check).at(-1) ?? null }));
  return { checks, results };
}

/** The Ask panel: the local model's state on the glass, the shelf push, and the answers so far. */
export function askModel(state, incidentId) {
  const status = state.glass.get(incidentId) ?? null;
  const inc = incidentId ? state.incidents.get(incidentId) : undefined;
  return {
    closed: !!inc && !isOpen(inc),
    model: status?.model ?? null,
    model_id: status?.model_id ?? null,
    shelf: state.shelf.get(incidentId) ?? null,
    answers: [...(state.answers.get(incidentId)?.values() ?? [])].sort((a, b) => a.q_id.localeCompare(b.q_id)),
  };
}

/** Logistics answers for this incident (query ids l-<id>-NNN) or the given incident-less queries, newest first. */
export function logisticsModel(state, incidentId, ownQueries = []) {
  const mine = (q) => (incidentId && q.startsWith(`l-${incidentId}-`)) || ownQueries.includes(q);
  return [...state.logistics.values()].filter((a) => mine(a.query_id)).sort((a, b) => b.query_id.localeCompare(a.query_id));
}

/** The resolve panel: where the incident is, the glass's lifetime, the postmortem and the lessons. */
export function resolveModel(state, incidentId, nowMs) {
  const inc = incidentId ? (state.incidents.get(incidentId) ?? null) : null;
  return {
    state: inc?.state ?? null,
    phase: state.glass.get(incidentId)?.phase ?? null,
    window: accessModel(state, incidentId, nowMs).window,
    postmortem: state.postmortem.get(incidentId) ?? null,
    lessons: state.lessons.get(incidentId) ?? null,
    provider_bytes_out: state.glass.get(incidentId)?.provider_bytes_out ?? null,
  };
}
