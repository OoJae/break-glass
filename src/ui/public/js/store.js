// What the drill page knows: REST snapshots plus UiEvents, merged so that a late or repeated event never moves a row
// backwards. Pure functions over a plain state object (no DOM), unit-tested in test/ui.store.test.ts.
import { ACK_TEMPLATES, COMPUTER_TRANSITIONS, INCIDENT_TRANSITIONS, PHONE_TRANSITIONS, STEP_LABELS, canTransition } from "./contract.js";

const MAX_REFUSALS = 20;
/** Messages per phone shown besides the ones waiting for an Ack or a Yes/No. */
const QUIET_MESSAGES = 2;
const SUMMARY_KEYS = ["incident_id", "mode", "situation", "state", "opened_at", "resolved_at", "glass", "t_er_sheet_ms"];

export function createState() {
  return {
    incidents: new Map(), // incident_id → IncidentSummary
    computers: new Map(), // name → ComputerRow, in API order
    phones: new Map(), // phone_id → PhoneRow, in API order
    pages: new Map(), // page_id → PageView
    decisions: new Map(), // decision_id → { incident_id, decision }
    timeline: new Map(), // incident_id → Map(n → { event, text })
    access: [], // AccessRow[], in arrival order
    banner: null, // { text, level } | null
    refusals: [], // the last updates refused by the contract's state machines, newest last
  };
}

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

const isoOf = (t) => new Date(t).toISOString();

/** Apply one UiEvent. Returns the panels whose content may have changed. */
export function applyEvent(state, ev) {
  switch (ev.type) {
    case "incident":
      return upsertIncident(state, ev.incident) ? ["controls", "access", "computers"] : [];
    case "computer":
      return upsertComputer(state, ev.row) ? ["computers", "access"] : [];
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
      return ["phones"];
    case "timeline":
      addTimeline(state, ev.incident_id, ev.event, ev.text);
      return ["timeline", "phones"];
    case "access":
      addAccess(state, ev.row);
      return ["access"];
    case "banner":
      state.banner = ev.text === null ? null : { text: ev.text, level: ev.level };
      return ["banner"];
    default:
      return [];
  }
}

/**
 * Load REST snapshots (each part optional). Rows from the door are authoritative, so they replace what is there; events
 * that arrive later still go through applyEvent's checks.
 */
export function loadSnapshot(state, { computers, phones, incidents, view } = {}) {
  if (computers) state.computers = new Map(computers.map((c) => [c.name, c]));
  if (phones) state.phones = new Map(phones.map((p) => [p.phone_id, p]));
  for (const inc of incidents ?? []) state.incidents.set(inc.incident_id, inc);
  if (!view) return;
  state.incidents.set(view.incident_id, Object.fromEntries(SUMMARY_KEYS.map((k) => [k, view[k]])));
  for (const p of view.pages) upsertPage(state, p);
  for (const d of view.decisions) addDecision(state, view.incident_id, d);
  for (const line of view.timeline) addTimeline(state, view.incident_id, line.event, line.text);
  for (const a of view.access) addAccess(state, a);
}


/** The incident the page is about: the preferred one if known, else the newest open one, else the newest. */
export function focusIncident(state, preferred = null) {
  if (preferred && state.incidents.has(preferred)) return preferred;
  const all = [...state.incidents.values()].sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1));
  return (all.find((i) => i.state !== "resolved" && i.state !== "failed") ?? all[0])?.incident_id ?? null;
}

const probes = (state, c) => state.access.filter((a) => a.caller === c.role && (a.sprite === null ? c.host === "laptop" : a.sprite === c.name));

/**
 * The access strip: the door and the desk with their latest probe, and the incident's glass once a probe got 200 (then
 * struck through when its delete is confirmed). The window runs from the newest glass's birth (its name carries the grant
 * from creation) to its confirmed 404.
 */
export function accessModel(state, incidentId, nowMs) {
  const rows = [];
  let windowGlass = null;
  for (const c of state.computers.values()) {
    if (c.role === "glass" && c.incident_id !== incidentId) continue;
    if (c.role === "glass" && (!windowGlass || (c.born_at ?? "") > (windowGlass.born_at ?? ""))) windowGlass = c;
    const seen = probes(state, c).filter((a) => c.role !== "glass" || a.incident_id === incidentId);
    if (c.role === "glass" && !seen.some((a) => a.status === 200)) continue;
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
  return { rows, window };
}

const ROLE_ORDER = { door: 0, desk: 1, glass: 2 };

/** The computers panel: the door, the desk, then the glasses this viewer can see (the incident's own first). */
export function computersModel(state, incidentId) {
  return [...state.computers.values()]
    .filter((c) => c.role !== "glass" || c.incident_id === incidentId || c.state !== "gone")
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || (a.born_at ?? "").localeCompare(b.born_at ?? ""));
}

function pendingAsks(state, incidentId) {
  const answered = new Set([...(state.timeline.get(incidentId)?.values() ?? [])].filter((l) => l.event.type === "ask_answered").map((l) => l.event.step));
  return [...state.decisions.values()].filter(
    (d) => d.incident_id === incidentId && d.decision.decision === "ask" && d.decision.template_id === "ask_yes_no" && !answered.has(d.decision.step),
  );
}

/** True when an ask_yes_no page copy asks about `step` ("May I {step_label}?"; the label may contain {subject}). */
export function asksAbout(text, step) {
  return STEP_LABELS[step].split("{subject}").every((part) => text.includes(part));
}

/**
 * The phones panel, as each phone's messages, newest first. canAct: the viewer holds a demo session token, so on-page
 * phones may act: the newest unacked page that carries an ack link gets Ack, and an ASK page still waiting for its
 * answer gets Yes/No (an ASK re-sent to a new #1 can be answered on either phone; the first answer wins).
 */
export function phonesModel(state, incidentId, canAct) {
  const pages = [...state.pages.values()].filter((p) => p.incident_id === incidentId).sort((a, b) => b.sent_at.localeCompare(a.sent_at));
  const pending = canAct ? pendingAsks(state, incidentId) : [];
  return [...state.phones.values()].map((ph) => {
    const mine = pages.filter((p) => p.role === ph.role);
    const toAck = canAct ? mine.find((p) => ACK_TEMPLATES.includes(p.template_id) && !p.acked_at) : undefined;
    let quiet = 0;
    const messages = [];
    for (const p of mine) {
      const ask = p.template_id === "ask_yes_no" ? pending.find((d) => asksAbout(p.text, d.decision.step)) : undefined;
      const ack = p === toAck;
      if (!ack && !ask && quiet++ >= QUIET_MESSAGES) continue;
      messages.push({ page_id: p.page_id, text: p.text, sent_at: p.sent_at, acked_at: p.acked_at, ack, ask: ask ? { decision_id: ask.decision.decision_id, step: ask.decision.step } : null });
    }
    return { phone_id: ph.phone_id, role: ph.role, display_name: ph.display_name, state: ph.state, joined: ph.joined, messages };
  });
}

/**
 * The family's UTC offset in minutes, read from the door's first timeline line: its text starts with the family's local
 * "HH:MM:SS" (EVENT_TEXT), and its event carries the same instant in UTC. null until a line exists.
 */
export function familyOffset(state, incidentId) {
  const first = [...(state.timeline.get(incidentId)?.values() ?? [])].sort((a, b) => a.event.n - b.event.n)[0];
  const m = first && /^([0-2][0-9]):([0-5][0-9]):([0-5][0-9]) · /.exec(first.text);
  if (!m) return null;
  const at = new Date(first.event.at);
  const utc = at.getUTCHours() * 3600 + at.getUTCMinutes() * 60 + at.getUTCSeconds();
  const minutes = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) - utc) / 60;
  const wrapped = minutes > 14 * 60 ? minutes - 1440 : minutes < -12 * 60 ? minutes + 1440 : minutes;
  return Math.round(wrapped / 15) * 15;
}

/** Timeline lines of an incident, in event order. */
export function timelineModel(state, incidentId) {
  return [...(state.timeline.get(incidentId)?.values() ?? [])]
    .sort((a, b) => a.event.n - b.event.n)
    .map((l) => ({ n: l.event.n, type: l.event.type, text: l.text }));
}
