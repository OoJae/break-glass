// The phone page (/phone/<token>): a joined phone's pager. "Arm" unlocks audio and takes a screen Wake Lock (a tap is
// needed for both); the page then rings on every page event for its person and acks with POST /phone/<token>/ack.
import { api, linkClaims, pathToken } from "./net.js";
import { errorText, renderInbox, sync } from "./render.js";

const token = pathToken(location.pathname);
// Claims that fit the contract (a role id, an incident id) or null, so a forged link cannot put a sentence on the page.
const claims = linkClaims(token);
const pages = new Map();
const busy = new Set();
const ring = { ctx: null, lock: null };
/** The family's zone for the page times, from the incident's summary (a demo's is public). */
let tz;
const who = claims?.r === "aunt" ? "the Aunt" : (claims?.r ?? "this person");

const $ = (sel) => document.querySelector(sel);
const status = (text) => ($("#status").textContent = text);

function render() {
  sync($("#inbox"), renderInbox([...pages.values()], { busy, tz }));
}

/** Three short tones and a vibration. Without Arm (no audio context yet), only the vibration and the page itself. */
function ringNow() {
  navigator.vibrate?.([300, 150, 300, 150, 300]);
  const ctx = ring.ctx;
  if (!ctx) return;
  const t0 = ctx.currentTime;
  for (let i = 0; i < 3; i++) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, t0 + i * 0.4);
    gain.gain.exponentialRampToValueAtTime(0.4, t0 + i * 0.4 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.4 + 0.3);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0 + i * 0.4);
    osc.stop(t0 + i * 0.4 + 0.32);
  }
}

async function wakeLock() {
  try {
    ring.lock = await navigator.wakeLock?.request("screen");
  } catch {
    ring.lock = null;
  }
}

async function arm() {
  const Ctx = window.AudioContext ?? window.webkitAudioContext;
  ring.ctx = ring.ctx ?? (Ctx ? new Ctx() : null);
  await ring.ctx?.resume();
  await wakeLock();
  ringNow();
  $("#arm").hidden = true;
  $("#armed").hidden = false;
  $("#armed").textContent = ring.lock ? "Armed: it will ring here, and the screen stays on. Keep this page open." : "Armed: it will ring here. Keep this page open, and keep the screen on (this browser cannot hold it on).";
}

/** A new page, or one rung again, rings; an ack or an escalation re-sends the same page without ringing. */
function onPage(page) {
  const before = pages.get(page.page_id);
  pages.set(page.page_id, before?.acked_at && !page.acked_at ? { ...page, acked_at: before.acked_at } : page);
  if (!page.acked_at && !page.escalated) ringNow();
  render();
}

function follow() {
  const es = new EventSource(`/phone/${token}/events`);
  es.addEventListener("hello", () => status(`Connected. This phone gets the pages for ${who} in incident ${claims.i}.`));
  es.addEventListener("page", (e) => onPage(JSON.parse(e.data).page));
  es.addEventListener("error", () => status(es.readyState === EventSource.CLOSED ? "This phone link has expired or is not valid. Join again from the drill page." : "Reconnecting to the door…"));
}

document.addEventListener("click", async (e) => {
  const btn = e.target instanceof Element ? e.target.closest("button[data-action='ack']") : null;
  if (!btn || btn.disabled) return;
  const id = btn.dataset.pageId;
  busy.add(id);
  render();
  const r = await api("POST", `/phone/${token}/ack`, { page_id: id });
  busy.delete(id);
  if (r.ok) onPage({ ...pages.get(id), acked_at: new Date().toISOString() });
  else status(errorText(r.status, r.body));
  render();
});

document.addEventListener("visibilitychange", () => {
  // The browser releases a wake lock when the page is hidden; take it again when the page is back.
  if (document.visibilityState === "visible" && ring.ctx && (!ring.lock || ring.lock.released)) void wakeLock();
});

if (!token || claims?.a !== "phone") {
  status("This is not a phone link. Join from the drill page to get one.");
  $("#arm").hidden = true;
} else {
  $("#who").textContent = `Phone of ${who}`;
  $("#arm").addEventListener("click", () => void arm());
  render();
  follow();
  void api("GET", `/api/incidents/${claims.i}`).then((r) => {
    if (r.ok && r.body.tz) {
      tz = r.body.tz;
      render();
    }
  });
}
