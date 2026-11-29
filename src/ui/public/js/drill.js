// The drill page controller: loads the door's snapshot, follows /events, and re-renders the panels through view.js.
// Public by default (demos). /drill#t=<token>: a demo session token (the page that started the demo keeps it there, so
// it survives a reload and can be handed to scripts/beats.ts), or a family's incident token (the family view of a
// real or drill incident, which never follows public demos).
import { encode } from "../vendor/uqr.mjs";
import { renderCharts } from "./charts.js";
import { DEMO_PLACES, TOKEN_RE, UI_EVENT_TYPES, tokenClaims } from "./contract.js";
import { api } from "./net.js";
import { errorText, statusText, sync } from "./render.js";
import { PANELS, applyEvent, focusIncident, isOpen, loadSnapshot, markAnswered, phonesNeedRefetch, createState } from "./store.js";
import { panelNodes } from "./view.js";

/** How long boot waits for the stream's hello before it loads the REST snapshot anyway. */
const HELLO_WAIT_MS = 3000;
/** A proof whose result has not arrived by then frees its button. */
const PROOF_WAIT_MS = 30_000;
/** A stream the door refused is tried again this much later (it says retry_after_s 30). */
const REOPEN_MS = 30_000;

const state = createState();
const busy = new Set();
const ui = {
  token: hashToken(),
  claims: null,
  focus: null,
  join: { state: "idle" },
  message: null,
  box: null,
  metrics: null,
  logistics: { need: "pharmacy_24h", place: DEMO_PLACES[0].id, live: false, pending: false },
  ownQueries: [],
  pendingAsks: [],
};
ui.claims = tokenClaims(ui.token);

const $ = (sel) => document.querySelector(sel);
const bodyOf = (testid) => document.querySelector(`[data-testid="${testid}"] [data-body]`);

function hashToken() {
  const t = new URLSearchParams(location.hash.slice(1)).get("t");
  return t && TOKEN_RE.test(t) ? t : null;
}

/** The family view: an incident token for a real or drill incident. Its page stays on that incident. */
const familyView = () => ui.claims?.a === "incident";
/** REST and stream URLs carry the token, so a family view sees its incident (demos are public anyway). */
const withToken = (path) => (ui.token ? `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(ui.token)}` : path);
/** The token acts only on the incident it was issued for. */
const actToken = () => (ui.token && ui.claims?.i === ui.focus ? ui.token : null);
const focused = () => (ui.focus ? (state.incidents.get(ui.focus) ?? null) : null);

function renderControls() {
  const inc = focused();
  $("#status").textContent = familyView() && !inc ? "Loading the incident…" : statusText(inc);
  $("#start").hidden = familyView() || isOpen(inc);
  $("#lede").hidden = familyView();
  $("#message").textContent = ui.message ?? "";
}

function renderBanner() {
  const el = $("#banner");
  el.hidden = !state.banner;
  el.textContent = state.banner?.text ?? "";
  el.className = `banner level-${state.banner?.level ?? "info"}`;
}

function ctx() {
  return {
    focus: ui.focus,
    now: Date.now(),
    live: true,
    token: actToken(),
    busy,
    join: ui.join,
    box: ui.box,
    places: familyView() ? [] : DEMO_PLACES,
    logistics: ui.logistics,
    ownQueries: ui.ownQueries,
    pendingAsks: ui.pendingAsks,
  };
}

function render(panels) {
  const c = ctx();
  for (const p of new Set(panels)) {
    if (p === "controls") renderControls();
    else if (p === "banner") renderBanner();
    else if (p === "charts") sync(bodyOf("charts"), renderCharts(ui.metrics));
    else sync(bodyOf(p), panelNodes(p, state, c));
  }
}
const ALL = [...PANELS, "charts"];

function refocus() {
  const own = ui.claims?.i ?? null;
  const next = familyView() ? own : focusIncident(state, own);
  if (next === ui.focus) return false;
  ui.focus = next;
  ui.join = { state: "idle" };
  return true;
}

async function refreshPhones() {
  const r = await api("GET", withToken("/api/phones"));
  if (r.ok) {
    loadSnapshot(state, { phones: r.body });
    render(["phones"]);
  }
}

/** A result or answer the page was waiting for frees its button. */
function settle(ev) {
  if (ev.type === "proof") busy.delete(`proof:${ev.result.check}`);
  if (ev.type === "logistics" && ui.ownQueries.includes(ev.answer.query_id)) ui.logistics.pending = false;
  if (ev.type === "incident" && !isOpen(ev.incident)) busy.delete("resolve");
}

function onEvent(ev) {
  const panels = applyEvent(state, ev);
  settle(ev);
  if (ev.type === "incident" && refocus()) panels.push(...ALL);
  if (ev.type === "timeline" && ev.event.type === "roster_updated" && phonesNeedRefetch(state)) void refreshPhones();
  render(panels);
}

async function loadAll() {
  const paths = ["/api/computers", "/api/phones", "/api/incidents", "/api/bill"];
  const [computers, phones, incidents, bill] = await Promise.all(paths.map((p) => api("GET", withToken(p))));
  loadSnapshot(state, { computers: computers.ok ? computers.body : [], phones: phones.ok ? phones.body : [], incidents: incidents.ok ? incidents.body : [], bill: bill.ok ? bill.body : undefined });
  refocus();
  if (ui.focus) {
    const view = await api("GET", withToken(`/api/incidents/${ui.focus}`));
    if (view.ok) loadSnapshot(state, { view: view.body });
  }
}

/** The door's backends (the Box decides what "simulated" means) and its metrics report. */
async function loadDoor() {
  const [health, metrics] = await Promise.all([api("GET", "/health"), api("GET", "/api/metrics")]);
  ui.box = health.ok ? health.body.backends.box : null;
  ui.metrics = metrics.ok ? metrics.body : null;
}

/**
 * Follow /events; events that arrive before the snapshot is loaded are applied after it. EventSource gives up on a
 * stream the door refused (429 or 503 while it has as many streams open as it allows), so the page opens a new one
 * REOPEN_MS later.
 */
function follow() {
  let buffer = [];
  let stale = false;
  let heard = (_hello) => {};
  const hello = new Promise((resolve) => {
    heard = resolve;
    setTimeout(() => resolve(null), HELLO_WAIT_MS);
  });
  const connect = () => {
    const es = new EventSource(withToken("/events"));
    es.addEventListener("hello", (e) => heard(JSON.parse(e.data)), { once: true });
    for (const type of UI_EVENT_TYPES) {
      es.addEventListener(type, (e) => {
        const ev = JSON.parse(e.data);
        if (buffer) buffer.push(ev);
        else onEvent(ev);
      });
    }
    es.addEventListener("error", () => {
      stale = true;
      $("#status").textContent = "Reconnecting to the door…";
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, REOPEN_MS);
    });
    es.addEventListener("open", async () => {
      if (!stale) return;
      stale = false;
      await loadAll();
      render(ALL);
    });
  };
  connect();
  return {
    hello,
    flush() {
      const pending = buffer;
      buffer = null;
      for (const ev of pending) {
        applyEvent(state, ev);
        settle(ev);
      }
      refocus();
      render(ALL);
    },
  };
}

/** A token the door does not accept (expired, forged) turns the page back into the public page. */
function dropToken(why) {
  ui.token = null;
  ui.claims = null;
  ui.message = why;
  history.replaceState(null, "", location.pathname);
}

async function boot() {
  // Only the token the page was opened with is checked here: a demo started while boot runs brings its own.
  const opened = ui.token;
  const still = () => opened !== null && ui.token === opened;
  const stream = follow();
  const [hello] = await Promise.all([stream.hello, loadDoor()]);
  if (still() && !ui.claims) dropToken("This link is not valid, so this is the public page.");
  if (still() && hello && hello.incident_id !== ui.claims.i) dropToken("This link has expired or is not valid, so this is the public page.");
  await loadAll();
  if (still() && !state.incidents.has(ui.claims.i)) dropToken("This link has expired or is not valid, so this is the public page.");
  stream.flush();
  setInterval(() => {
    const live = [...state.computers.values()].some((c) => c.role === "glass" && c.incident_id === ui.focus && c.state !== "gone");
    if (live) render(["access", "computers", "resolve"]);
  }, 1000);
}

/**
 * POST an action with `key` marked busy. untilEvent: keep it busy after a success until the event that reports the
 * result arrives (settle): the incident closing for resolve, the proof result for a proof.
 */
async function act(key, path, payload, { untilEvent = false, onDone } = {}) {
  busy.add(key);
  render(ALL);
  const r = await api("POST", path, payload);
  if (!r.ok) ui.message = errorText(r.status, r.body);
  onDone?.(r);
  if (!r.ok || !untilEvent) busy.delete(key);
  render(ALL);
}

async function join() {
  ui.join = { state: "busy" };
  render(["phones"]);
  const r = await api("POST", "/api/phones/join", { role: "aunt", incident_id: ui.focus });
  ui.join = r.ok ? { state: "ready", url: r.body.url, qr: encode(r.body.url, { ecc: "M", border: 2 }).data } : { state: "error", error: errorText(r.status, r.body) };
  render(["phones"]);
}

document.addEventListener("click", (e) => {
  const btn = e.target instanceof Element ? e.target.closest("button[data-action]") : null;
  if (!btn || btn.disabled || !ui.focus) return;
  const base = `/api/incidents/${ui.focus}`;
  const token = actToken();
  const { action, pageId, decisionId, verdict, check } = btn.dataset;
  ui.message = null;
  if (action === "ack") void act(pageId, `${base}/ack`, { token, page_id: pageId });
  if (action === "verdict") {
    const onDone = (r) => (r.ok || r.status === 409) && markAnswered(state, decisionId, r.ok ? verdict : "answered");
    void act(decisionId, `${base}/verdict`, { token, decision_id: decisionId, verdict }, { onDone });
  }
  if (action === "resolve") void act("resolve", `${base}/resolve`, { token }, { untilEvent: true });
  if (action === "proof") {
    const key = `proof:${check}`;
    void act(key, `${base}/proof`, { token, check }, { untilEvent: true });
    setTimeout(() => busy.delete(key) && render(["proof"]), PROOF_WAIT_MS);
  }
  if (action === "join") void join();
});

document.addEventListener("change", (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || !el.closest('[data-form="logistics"]')) return;
  if (el.name === "need" || el.name === "place") ui.logistics[el.name] = el.value;
  if (el.name === "live") ui.logistics.live = el.checked;
});

async function submitLogistics() {
  const f = ui.logistics;
  f.pending = true;
  render(["logistics"]);
  const r = await api("POST", "/api/logistics", { token: actToken(), need: f.need, place: f.place, live: f.live });
  if (r.ok) ui.ownQueries.push(r.body.query_id);
  else {
    f.pending = false;
    ui.message = errorText(r.status, r.body);
  }
  render(["logistics", "controls"]);
}

async function submitAsk(form) {
  const field = form.elements.namedItem("question");
  const question = field.value.trim();
  if (!question || !ui.focus) return;
  const r = await api("POST", `/api/incidents/${ui.focus}/ask`, { token: actToken(), question });
  if (r.ok) {
    ui.pendingAsks.push(r.body.q_id);
    field.value = "";
  } else ui.message = errorText(r.status, r.body);
  render(["ask", "controls"]);
}

document.addEventListener("submit", (e) => {
  const form = e.target;
  if (!(form instanceof HTMLFormElement)) return;
  e.preventDefault();
  ui.message = null;
  if (form.dataset.form === "logistics") void submitLogistics();
  if (form.dataset.form === "ask") void submitAsk(form);
});

$("#start").addEventListener("submit", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  ui.message = null;
  const r = await api("POST", "/api/demo", { demo_pin: $("#demo-pin").value.trim() });
  if (r.ok) {
    ui.token = r.body.token;
    ui.claims = tokenClaims(r.body.token);
    history.replaceState(null, "", `#t=${r.body.token}`);
    ui.focus = r.body.incident_id;
    ui.join = { state: "idle" };
    ui.pendingAsks = [];
    if (r.body.queue_position > 0) ui.message = `You are number ${r.body.queue_position} in the queue.`;
  } else ui.message = errorText(r.status, r.body);
  render(ALL);
});

// A new #t= typed or pasted in means a different viewer: start over rather than mix two incidents' state.
window.addEventListener("hashchange", () => location.reload());

void boot();
