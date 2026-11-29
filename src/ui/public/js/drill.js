// The drill page controller: loads the door's snapshot, follows /events, and re-renders the panels through render.js.
// Public by default (demos); /drill#t=<incident token> is the family view of a real or drill incident.
import { encode } from "../vendor/uqr.mjs";
import { TOKEN_RE, UI_EVENT_TYPES } from "./contract.js";
import { errorText, renderAccess, renderComputers, renderPhones, renderTimeline, statusText, sync } from "./render.js";
import { accessModel, applyEvent, computersModel, createState, familyOffset, focusIncident, loadSnapshot, phonesModel, timelineModel } from "./store.js";

const SESSION_KEY = "bg.demo";
const ALL = ["controls", "access", "computers", "phones", "timeline", "banner"];

const state = createState();
const busy = new Set();
const ui = { familyToken: hashToken(), session: readSession(), focus: null, join: { state: "idle" }, message: null };

const $ = (sel) => document.querySelector(sel);
const bodyOf = (testid) => document.querySelector(`[data-testid="${testid}"] [data-body]`);

function hashToken() {
  const t = new URLSearchParams(location.hash.slice(1)).get("t");
  return t && TOKEN_RE.test(t) ? t : null;
}
function readSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
    return s && TOKEN_RE.test(s.token) ? s : null;
  } catch {
    return null;
  }
}
function saveSession(s) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  } catch {
    /* private mode: the session lasts as long as the page */
  }
}

/** Family links widen what the door shows; demos are public, so their token is only for actions. */
const withToken = (path) => (ui.familyToken ? `${path}?token=${encodeURIComponent(ui.familyToken)}` : path);
const actToken = () => ui.familyToken ?? (ui.session?.incident_id === ui.focus ? ui.session.token : null);
const focused = () => (ui.focus ? (state.incidents.get(ui.focus) ?? null) : null);
const isOpen = (inc) => !!inc && inc.state !== "resolved" && inc.state !== "failed";

async function api(method, path, payload) {
  const init = method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
  try {
    const res = await fetch(path, init);
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

function renderControls() {
  const inc = focused();
  const open = isOpen(inc);
  $("#status").textContent = statusText(inc);
  $("#start").hidden = !!ui.familyToken || (open && !!actToken());
  $("#lede").hidden = !!ui.familyToken;
  const resolve = $('[data-testid="resolve"]');
  resolve.hidden = !(open && actToken());
  resolve.disabled = busy.has("resolve");
  $("#message").textContent = ui.message ?? "";
}

function renderBanner() {
  const el = $("#banner");
  el.hidden = !state.banner;
  el.textContent = state.banner?.text ?? "";
}

/** Times on the page use the family's clock, the same one the door's timeline lines are written in. */
function render(panels) {
  const now = Date.now();
  const id = ui.focus;
  const inc = focused();
  const tz = familyOffset(state, id) ?? undefined;
  for (const p of new Set(panels)) {
    if (p === "access") sync(bodyOf("access"), renderAccess(accessModel(state, id, now), { tz }));
    if (p === "computers") sync(bodyOf("computers"), renderComputers(computersModel(state, id), { tz, now }));
    if (p === "phones") {
      const join = !ui.familyToken && inc?.mode === "demo" && isOpen(inc) ? ui.join : null;
      const canAct = !ui.familyToken && !!actToken() && isOpen(inc);
      sync(bodyOf("phones"), renderPhones({ phones: phonesModel(state, id, canAct), join }, { tz, busy }));
    }
    if (p === "timeline") sync(bodyOf("timeline"), renderTimeline(timelineModel(state, id)));
    if (p === "controls") renderControls();
    if (p === "banner") renderBanner();
  }
}

function refocus() {
  const next = ui.familyToken ? ui.focus : focusIncident(state, ui.session?.incident_id ?? null);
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

function onEvent(ev) {
  const panels = applyEvent(state, ev);
  if (ev.type === "incident" && refocus()) panels.push(...ALL);
  if (ev.type === "timeline" && ev.event.type === "roster_updated") void refreshPhones();
  render(panels);
}

async function loadAll() {
  const [computers, phones, incidents] = await Promise.all(["/api/computers", "/api/phones", "/api/incidents"].map((p) => api("GET", withToken(p))));
  loadSnapshot(state, { computers: computers.ok ? computers.body : [], phones: phones.ok ? phones.body : [], incidents: incidents.ok ? incidents.body : [] });
  refocus();
  if (ui.focus) {
    const view = await api("GET", withToken(`/api/incidents/${ui.focus}`));
    if (view.ok) loadSnapshot(state, { view: view.body });
  }
}

/** Follow /events; events that arrive before the snapshot is loaded are applied after it. */
function follow() {
  let buffer = [];
  let stale = false;
  const es = new EventSource(withToken("/events"));
  const hello = new Promise((resolve) => es.addEventListener("hello", (e) => resolve(JSON.parse(e.data)), { once: true }));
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
  });
  es.addEventListener("open", async () => {
    if (!stale) return;
    stale = false;
    await loadAll();
    render(ALL);
  });
  return {
    hello,
    flush() {
      const pending = buffer;
      buffer = null;
      for (const ev of pending) applyEvent(state, ev);
      refocus();
      render(ALL);
    },
  };
}

async function boot() {
  const stream = follow();
  const hello = await stream.hello;
  if (ui.familyToken) {
    if (hello.incident_id) ui.focus = hello.incident_id;
    else {
      ui.familyToken = null;
      ui.message = "This link has expired or is not valid, so this is the public page.";
    }
  }
  await loadAll();
  stream.flush();
  setInterval(() => {
    const glassLive = [...state.computers.values()].some((c) => c.role === "glass" && c.incident_id === ui.focus && c.state !== "gone");
    if (glassLive) render(["access", "computers"]);
  }, 1000);
}

async function act(key, path, payload) {
  busy.add(key);
  render(["phones", "controls"]);
  const r = await api("POST", path, payload);
  if (!r.ok) {
    busy.delete(key);
    ui.message = errorText(r.status, r.body);
  }
  render(["phones", "controls"]);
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
  const { action, pageId, decisionId, verdict } = btn.dataset;
  ui.message = null;
  if (action === "ack") void act(pageId, `${base}/ack`, { token, page_id: pageId });
  if (action === "verdict") void act(decisionId, `${base}/verdict`, { token, decision_id: decisionId, verdict });
  if (action === "resolve") void act("resolve", `${base}/resolve`, { token });
  if (action === "join") void join();
});

$("#start").addEventListener("submit", async (e) => {
  e.preventDefault();
  ui.message = null;
  const r = await api("POST", "/api/demo", { demo_pin: $("#demo-pin").value.trim() });
  if (r.ok) {
    ui.session = { incident_id: r.body.incident_id, token: r.body.token };
    saveSession(ui.session);
    ui.focus = r.body.incident_id;
    if (r.body.queue_position > 0) ui.message = `You are number ${r.body.queue_position} in the queue.`;
  } else ui.message = errorText(r.status, r.body);
  render(ALL);
});

// A new #t= means a different viewer: start over rather than mix two incidents' state.
window.addEventListener("hashchange", () => location.reload());

void boot();
