// The label page (/label/<token>): one deck, labeled blind. The deck (DeckView) has no p, so the labeler never sees
// what Jev guessed. The answers go to the door in one POST /api/labels.
import { api, linkClaims, pathToken } from "./net.js";
import { errorText, renderLabelItem, sync } from "./render.js";

const token = pathToken(location.pathname);
const claims = linkClaims(token);
const ui = { deck: null, labels: [], busy: false, sent: false };

const $ = (sel) => document.querySelector(sel);
const status = (text) => ($("#status").textContent = text);
const answers = (n) => `${n} ${n === 1 ? "answer" : "answers"}`;

function render() {
  const { deck, labels } = ui;
  const done = deck && labels.length >= deck.items.length;
  sync($("#deck"), deck && !done && !ui.sent ? renderLabelItem(deck.items[labels.length], { index: labels.length, total: deck.items.length, busy: ui.busy }) : []);
  $("#send").hidden = ui.sent || !labels.some((l) => l.label !== "skip");
  $("#send").disabled = ui.busy;
  const kept = labels.filter((l) => l.label !== "skip").length;
  $("#send").textContent = done ? "Send my answers" : `Send the ${answers(kept)} so far`;
  if (done && !ui.sent) status(`That was the last card. ${answers(kept)} ready to send.`);
}

async function load() {
  const r = await api("GET", `/api/decks/${encodeURIComponent(claims.k)}?token=${encodeURIComponent(token)}`);
  if (!r.ok) return status(errorText(r.status, r.body));
  ui.deck = r.body;
  status("");
  render();
}

async function send() {
  ui.busy = true;
  render();
  const labels = ui.labels.filter((l) => l.label !== "skip");
  const r = await api("POST", "/api/labels", { token, deck_id: ui.deck.deck_id, labels });
  ui.busy = false;
  if (r.ok) {
    ui.sent = true;
    status(`Sent ${answers(labels.length)} to the agent's desk. Thank you.`);
  } else status(errorText(r.status, r.body));
  render();
}

document.addEventListener("click", (e) => {
  const btn = e.target instanceof Element ? e.target.closest("button[data-action='label']") : null;
  if (!btn || btn.disabled || !ui.deck) return;
  ui.labels.push({ item_id: ui.deck.items[ui.labels.length].item_id, label: btn.dataset.label });
  render();
});

// linkClaims gives a deck id only when it is one (deck-NN), so the request above stays on /api/decks/ (SEC-09).
if (!token || claims?.a !== "label" || !claims.k) status("This is not a label link.");
else {
  status("Loading the deck…");
  $("#send").addEventListener("click", () => void send());
  void load();
}
