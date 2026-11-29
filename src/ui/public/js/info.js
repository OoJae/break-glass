// The info page behind a logistics page's {info_url} (/i/<token>): the answer card and where it came from.
import { DEMO_PLACES } from "./contract.js";
import { api, pathToken } from "./net.js";
import { errorText, renderAnswerCard, renderSommelierCard, sync } from "./render.js";

const token = pathToken(location.pathname);
const $ = (sel) => document.querySelector(sel);

async function load() {
  if (!token) return ($("#status").textContent = "This link is not valid.");
  const r = await api("GET", `/api/info/${token}`);
  if (!r.ok) return ($("#status").textContent = errorText(r.status, r.body));
  $("#status").textContent = "";
  sync($("#card"), [renderAnswerCard(r.body, { places: DEMO_PLACES, nowMs: Date.now() }), renderSommelierCard(r.body)]);
}

void load();
