// The confirm pages behind page links: /a/<token> (ack) and /q/<token>?v=yes|no (an ASK). Opening one changes nothing
// (I-33: link previews open links too); only a tap POSTs. Until the door has checked the token (the tap), the page
// shows only claims that fit the contract (linkClaims) and a ?v= that is yes or no, so a forged link prints ids at
// most, never a sentence (SEC-09).
import { api, linkClaims, linkVerdict, pathToken } from "./net.js";
import { errorText, h, sync } from "./render.js";

const kind = document.body.dataset.kind;
const token = pathToken(location.pathname);
const claims = linkClaims(token);
const tapped = linkVerdict(new URLSearchParams(location.search).get("v"));
const ui = { busy: false, done: null };

const $ = (sel) => document.querySelector(sel);
const status = (text) => ($("#status").textContent = text);

function buttons() {
  if (ui.done) return [];
  if (kind === "ack") return [h("button", { type: "button", class: "primary", "data-v": "ack", disabled: ui.busy }, "I've got it")];
  return ["yes", "no"].map((v) => h("button", { type: "button", class: v === tapped ? "primary" : "quiet", "data-v": v, disabled: ui.busy }, v === "yes" ? "Yes" : "No"));
}

function render() {
  sync($("#buttons"), buttons());
}

const DONE_TEXT = {
  ack: "Acknowledged. The family's pages show that you have it.",
  yes: "Answer sent: yes. The agent goes ahead.",
  no: "Answer sent: no. The agent will not do it.",
};

async function send(v) {
  ui.busy = true;
  render();
  const r = kind === "ack" ? await api("POST", `/a/${token}`) : await api("POST", `/q/${token}`, { v });
  ui.busy = false;
  if (r.ok) {
    ui.done = v;
    status(DONE_TEXT[v]);
  } else status(r.status === 409 ? "This was already answered, or the incident is over." : errorText(r.status, r.body));
  render();
}

document.addEventListener("click", (e) => {
  const btn = e.target instanceof Element ? e.target.closest("button[data-v]") : null;
  if (btn && !btn.disabled) void send(btn.dataset.v);
});

const want = kind === "ack" ? "ack" : "verdict";
if (!token || claims?.a !== want) status("This link is not valid.");
else {
  $("#what").textContent = kind === "ack" ? `Incident ${claims.i} · page ${claims.p}` : `Incident ${claims.i} · question ${claims.d}${tapped ? ` · you tapped ${tapped}` : ""}`;
  render();
}
