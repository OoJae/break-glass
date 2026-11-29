// site/replay.html: plays a ReplayFile (a demo's public UiEvents, from GET /api/incidents/:id/replay) through the same
// store and panels as /drill, read-only. It is the live-URL insurance: it runs from GitHub Pages with no door at all.
// Sources, first found: ?src=<name> (replays/<name>.json), replays/latest.json, replays/synthetic.json.
import { DEMO_PLACES, UI_EVENT_TYPES } from "./contract.js";
import { statusText, sync } from "./render.js";
import { PANELS, applyEvent, createState } from "./store.js";
import { panelNodes } from "./view.js";

/** A pause longer than this in the recording is shortened, so a replay never sits still. */
const MAX_GAP_MS = 5000;
const NAME_RE = /^[a-z0-9-]{1,40}$/;
const DRAWN = PANELS.filter((p) => p !== "controls" && p !== "banner");

const $ = (sel) => document.querySelector(sel);
const bodyOf = (testid) => document.querySelector(`[data-testid="${testid}"] [data-body]`);
const ui = { file: null, timer: null, state: createState(), next: 0, now: 0 };

function sources() {
  const src = new URLSearchParams(location.search).get("src");
  return [...(src && NAME_RE.test(src) ? [src] : []), "latest", "synthetic"];
}

/** The shape replay.html relies on; the door already validated every event (validateReplay) when it served the file. */
function looksLikeReplay(f) {
  return !!f && f.v === 1 && typeof f.incident_id === "string" && typeof f.recorded_at === "string" && Array.isArray(f.events) && f.events.every((e) => UI_EVENT_TYPES.includes(e?.type) && Number.isInteger(e.t));
}

async function load() {
  for (const name of sources()) {
    try {
      const res = await fetch(`replays/${name}.json`, { cache: "no-store" });
      if (!res.ok) continue;
      const f = await res.json();
      if (looksLikeReplay(f)) return f;
    } catch {
      /* try the next source */
    }
  }
  return null;
}

function render() {
  const { state, file } = ui;
  const ctx = { focus: file.incident_id, now: ui.now, live: false, places: DEMO_PLACES };
  for (const p of DRAWN) sync(bodyOf(p), panelNodes(p, state, ctx));
  $("#status").textContent = `${statusText(state.incidents.get(file.incident_id) ?? null)} · replay`;
  $("#banner").hidden = !state.banner;
  $("#banner").textContent = state.banner?.text ?? "";
}

function reset() {
  clearTimeout(ui.timer);
  ui.state = createState();
  ui.next = 0;
  ui.now = ui.file.events[0]?.t ?? Date.parse(ui.file.recorded_at);
}

function step(speed) {
  const events = ui.file.events;
  const ev = events[ui.next++];
  applyEvent(ui.state, ev);
  ui.now = ev.t;
  render();
  if (ui.next >= events.length) return;
  const gap = Math.min(MAX_GAP_MS, Math.max(0, events[ui.next].t - ev.t));
  ui.timer = setTimeout(() => step(speed), gap / speed);
}

function play(speed) {
  reset();
  if (speed === "end") {
    for (const ev of ui.file.events) applyEvent(ui.state, ev);
    ui.now = ui.file.events.at(-1)?.t ?? ui.now;
    return render();
  }
  if (ui.file.events.length) step(Number(speed));
}

async function boot() {
  ui.file = await load();
  if (!ui.file) {
    $("#status").textContent = "No replay is published here yet.";
    return;
  }
  const at = ui.file.recorded_at.slice(0, 16).replace("T", " ");
  $("#label").textContent = `Replay of demo ${ui.file.incident_id}, recorded ${at} UTC · ${ui.file.label}`;
  document.addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest("button[data-speed]") : null;
    if (btn) play(btn.dataset.speed);
  });
  play("1");
}

void boot();
