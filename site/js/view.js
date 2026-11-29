// Which renderer fills which panel, from the store's models. Shared by /drill (live, with actions) and replay.html
// (read-only), so a replay looks exactly like the page it was recorded from.
import {
  renderAccess,
  renderAirlock,
  renderAsk,
  renderBill,
  renderComputers,
  renderDecisions,
  renderLogistics,
  renderPhones,
  renderProof,
  renderResolve,
  renderTimeline,
} from "./render.js";
import {
  accessModel,
  airlockModel,
  allowed,
  askModel,
  computersModel,
  decisionsModel,
  familyTz,
  logisticsModel,
  phonesModel,
  proofModel,
  resolveModel,
  timelineModel,
} from "./store.js";

/** Nothing is allowed on a replay. */
const READ_ONLY = { open: false, phones: false, join: false, resolve: false, ask: false, proof: false, logistics: false };
const IDLE_FORM = { need: "pharmacy_24h", place: null, live: false, pending: false };

/** The view nodes of one panel. Returns null for a panel this module does not draw (controls, banner, charts). */
export function panelNodes(panel, state, ctx) {
  const id = ctx.focus;
  const tz = familyTz(state, id);
  const can = ctx.live ? allowed(state, id, ctx.token) : READ_ONLY;
  const busy = ctx.busy ?? new Set();
  const places = ctx.places ?? [];
  switch (panel) {
    case "access":
      return renderAccess(accessModel(state, id, ctx.now), { tz });
    case "computers":
      return renderComputers(computersModel(state, id), { tz, now: ctx.now });
    case "phones":
      return renderPhones({ phones: phonesModel(state, id, can.phones), join: can.join && ctx.join ? ctx.join : null }, { tz, busy });
    case "timeline":
      return renderTimeline(timelineModel(state, id));
    case "decisions":
      return renderDecisions(decisionsModel(state, id));
    case "airlock":
      return renderAirlock(airlockModel(state, id), { tz });
    case "proof":
      return renderProof(proofModel(state, id), { enabled: can.proof, busy, box: ctx.box, tz });
    case "bill":
      return renderBill(state.bill);
    case "logistics":
      return renderLogistics(logisticsModel(state, id, ctx.ownQueries), { places, form: ctx.logistics ?? IDLE_FORM, enabled: can.logistics && places.length > 0, nowMs: ctx.now });
    case "ask":
      return renderAsk(askModel(state, id), { enabled: can.ask, box: ctx.box, pending: ctx.pendingAsks ?? [] });
    case "resolve":
      return renderResolve(resolveModel(state, id, ctx.now), { enabled: can.resolve, busy: busy.has("resolve"), tz });
    default:
      return null;
  }
}
