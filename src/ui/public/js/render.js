// View nodes, the pages' renderers, and the only code that turns them into DOM.
// Display text only ever becomes a text node (document.createTextNode); nothing here hands markup to the browser.
// Attributes come from an allow-list and links pass safeHref(). Renderers are pure: model in, view nodes out.
import { ACK_TEMPLATES, DIAL, EGRESS_LABELS, MODE_LABELS, NEED_LABELS, STEP_LABELS } from "./contract.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const BLOCKED_TAGS = new Set(["script", "style", "iframe", "object", "embed", "link", "meta", "base", "template", "foreignObject"]);
const ATTRS = new Set([
  "class",
  "id",
  "href",
  "target",
  "rel",
  "title",
  "role",
  "type",
  "name",
  "value",
  "disabled",
  "hidden",
  "checked",
  "selected",
  "datetime",
  "for",
  "placeholder",
  "inputmode",
  "autocomplete",
  "maxlength",
  "rows",
  "scope",
  "viewBox",
  "d",
  "x",
  "y",
  "width",
  "height",
  "fill",
  "stroke",
  "stroke-width",
  "text-anchor",
  "shape-rendering",
  "preserveAspectRatio",
]);

function node(tag, ns, attrs, children) {
  if (BLOCKED_TAGS.has(tag)) throw new Error(`render: <${tag}> is not allowed`);
  return { tag, ns, attrs: attrs ?? {}, children: flatten(children, []) };
}

function flatten(children, out) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) flatten(c, out);
    else out.push(typeof c === "number" ? String(c) : c);
  }
  return out;
}

/** A panel's top-level list: nested arrays flattened, null, undefined and booleans dropped (what sync() expects). */
export function nodes(...items) {
  return flatten(items, []);
}

/** An HTML view node. Children: strings (text), numbers, nodes, arrays; null, undefined and booleans are skipped. */
export function h(tag, attrs, ...children) {
  return node(tag, null, attrs, children);
}

/** An SVG view node. */
export function s(tag, attrs, ...children) {
  return node(tag, SVG_NS, attrs, children);
}

/**
 * Links the pages may render: same-origin paths, fragments, http(s) and tel:. Anything else (javascript:, data:) is
 * null. A browser reads "\\" in a path as "/" and drops tabs and newlines, so "/\\host" and "/<tab>/host" would leave the
 * origin: a path may not start with either slash twice, and no link may hold a tab or a newline (SEC-25).
 */
export function safeHref(href) {
  const v = String(href);
  return /^(\/(?![\/\\])|#|https?:\/\/|tel:)/i.test(v) && !/[\t\n\r]/.test(v) ? v : null;
}

function allowedAttr(name) {
  return ATTRS.has(name) || /^data-[a-z0-9-]+$/.test(name) || /^aria-[a-z]+$/.test(name);
}

function setAttr(el, name, value) {
  if (!allowedAttr(name)) throw new Error(`render: attribute ${name} is not allowed`);
  if (value === null || value === undefined || value === false) return;
  if (name === "href") {
    const href = safeHref(value);
    if (href !== null) el.setAttribute("href", href);
    return;
  }
  el.setAttribute(name, value === true ? "" : String(value));
}

/** Build DOM from a view node. Strings become text nodes. */
export function mount(n, doc = globalThis.document) {
  if (typeof n === "string") return doc.createTextNode(n);
  const el = n.ns ? doc.createElementNS(n.ns, n.tag) : doc.createElement(n.tag);
  for (const [k, v] of Object.entries(n.attrs)) setAttr(el, k, v);
  for (const c of n.children) el.appendChild(mount(c, doc));
  return el;
}

const keyOf = (n) => (typeof n === "string" || n.attrs["data-key"] === undefined ? null : String(n.attrs["data-key"]));

/** Form controls keep what the viewer is typing: sync never resets a value the viewer changed. */
const LIVE_INPUTS = new Set(["input", "textarea", "select"]);

/**
 * Make the container's children match `nodes`. An element whose data-key matches an existing child of the same tag is
 * kept and updated in place, so CSS transitions run on it; a new keyed element gets class "enter" (the slide-in). Text
 * nodes are reused in order. Nothing that stays in place is detached, because re-inserting an element restarts its
 * animation: only new or re-ordered children move.
 */
export function sync(container, nodes, doc = globalThis.document) {
  const old = new Map();
  const texts = [];
  for (const c of Array.from(container.childNodes)) {
    if (c.nodeType === TEXT_NODE) texts.push(c);
    else if (c.getAttribute("data-key") !== null) old.set(c.getAttribute("data-key"), c);
  }
  let t = 0;
  const next = nodes.map((n) => {
    if (typeof n === "string") {
      const reuse = texts[t++];
      if (!reuse) return doc.createTextNode(n);
      if (reuse.data !== n) reuse.data = n;
      return reuse;
    }
    const key = keyOf(n);
    const prev = key === null ? undefined : old.get(key);
    if (!prev || prev.localName !== n.tag) {
      const el = mount(n, doc);
      if (key !== null) el.classList.add("enter");
      return el;
    }
    old.delete(key);
    const entering = prev.classList.contains("enter");
    for (const a of Array.from(prev.attributes)) if (!(a.name in n.attrs) || n.attrs[a.name] === null || n.attrs[a.name] === false) prev.removeAttribute(a.name);
    for (const [k, v] of Object.entries(n.attrs)) if (!(LIVE_INPUTS.has(n.tag) && k === "value")) setAttr(prev, k, v);
    if (entering) prev.classList.add("enter");
    if (n.tag !== "textarea") sync(prev, n.children, doc);
    return prev;
  });
  place(container, next);
}

const TEXT_NODE = 3;

/** Put `next` into the container in order: drop what is gone, then insert only the nodes not already in position. */
function place(container, next) {
  const keep = new Set(next);
  for (const c of Array.from(container.childNodes)) if (!keep.has(c)) container.removeChild(c);
  let cursor = container.firstChild;
  for (const n of next) {
    if (n === cursor) cursor = cursor.nextSibling;
    else container.insertBefore(n, cursor);
  }
}

const cls = (...names) => names.filter(Boolean).join(" ");

// ---- formatting -----------------------------------------------------------------------------------

/** "02:07:16" in an IANA zone (the family's, IncidentSummary.tz), at a fixed UTC offset in minutes, or in the viewer's zone. */
export function clock(iso, tz) {
  if (typeof tz === "number") return new Date(Date.parse(iso) + tz * 60_000).toISOString().slice(11, 19);
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

/** "52 s", "4 m 24 s", "1 h 02 m". */
export function duration(seconds) {
  const t = Math.max(0, Math.round(seconds));
  if (t < 60) return `${t} s`;
  if (t < 3600) return `${Math.floor(t / 60)} m ${String(t % 60).padStart(2, "0")} s`;
  return `${Math.floor(t / 3600)} h ${String(Math.floor((t % 3600) / 60)).padStart(2, "0")} m`;
}

/** "0 B", "980 B", "48.2 KB", "2.58 GB" (decimal units). */
export function bytes(n) {
  if (n < 1000) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`;
}

/** "$0.0021", "$1.25": four decimals below a dollar, so Sprites estimates stay readable. */
export function usd(x) {
  return x < 1 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`;
}

/** A probability or bound with three decimals, or "–". */
export function prob(x) {
  return x === null || x === undefined ? "–" : x.toFixed(3);
}

/** "3 days ago", "40 min ago", "just now", from two instants. */
export function age(iso, nowMs) {
  const s = Math.max(0, (nowMs - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129_600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
}

// ---- the access strip and computers (M1) ----------------------------------------------------------

function windowText(w, tz) {
  // The page follows its own incident's glass only (the demo's, or the family view's), so it cannot say none exists (SEC-49).
  if (!w) return "No glass computer is open for this page right now.";
  return `Access window: ${clock(w.from, tz)} → ${w.to ? clock(w.to, tz) : "now"} (${duration(w.seconds)})`;
}

function accessRow(r, tz) {
  const status = r.deleted ? "deleted · 404" : r.status === null ? "–" : String(r.status);
  return h(
    "li",
    { "data-key": r.name, class: cls("access-row", `role-${r.role}`, r.deleted && "deleted", r.status === 200 && !r.deleted && "open") },
    h("span", { class: "who" }, r.name),
    h("span", { class: "code" }, status),
    h("span", { class: "words" }, r.deleted ? "the glass is gone" : (r.body ?? "not probed yet")),
    r.at && h("time", { datetime: r.at }, `${r.phase} · ${clock(r.at, tz)}`),
  );
}

/** The access strip: one row per computer with its live status and the gateway's own words, then the window. */
export function renderAccess(model, { tz } = {}) {
  return [
    h("ul", { class: "access-rows", "data-key": "rows" }, model.rows.map((r) => accessRow(r, tz))),
    h("p", { class: cls("access-window", model.window && !model.window.to && "live"), "data-key": "window" }, windowText(model.window, tz)),
  ];
}

function boxText(status) {
  if (status === null) return "not probed yet";
  return status === 0 ? "0 · not a Sprite" : String(status);
}

function livedText(c, nowMs) {
  if (c.lived_s !== null) return duration(c.lived_s);
  if (!c.born_at || c.state === "gone") return "–";
  return duration((nowMs - Date.parse(c.born_at)) / 1000);
}

function egressText(c) {
  return c.role === "glass" && c.state === "born" ? "not locked yet" : EGRESS_LABELS[c.egress];
}

function fact(label, value) {
  return h("div", { class: "fact" }, h("dt", {}, label), h("dd", {}, value));
}

const COMPUTER_ROLE_TEXT = { door: "the door", desk: "the desk", glass: "the glass" };

/** The computers panel: one card per computer. can_read and the Box status come from the access probes. */
export function renderComputers(rows, { tz, now } = {}) {
  if (!rows.length) return [h("p", { class: "muted", "data-key": "none" }, "No computers reported yet.")];
  return rows.map((c) =>
    h(
      "article",
      { class: cls("computer", `role-${c.role}`, `state-${c.state}`), "data-key": c.name },
      h("header", {}, h("span", { class: "name" }, c.name), h("span", { class: "state" }, c.state)),
      h("p", { class: "role" }, COMPUTER_ROLE_TEXT[c.role]),
      h(
        "dl",
        {},
        fact("born", c.born_at ? clock(c.born_at, tz) : "–"),
        fact("lived", livedText(c, now)),
        fact("can read", c.can_read),
        fact("Box", boxText(c.box_status)),
        fact("egress", egressText(c)),
        fact("cost", c.cost_usd === null ? "–" : `${usd(c.cost_usd)} (estimate)`),
        c.host === "laptop" && fact("host", "laptop: not a Sprite"),
      ),
    ),
  );
}

// ---- phones (M1) ----------------------------------------------------------------------------------

const PHONE_STATE_TEXT = { idle: "idle", ringing: "ringing", acked: "acked", escalated: "no answer: escalated" };

function message(m, { tz, busy }) {
  const answer = (verdict, label) =>
    h(
      "button",
      { type: "button", class: verdict === "no" ? "quiet" : null, "data-action": "verdict", "data-decision-id": m.ask.decision_id, "data-verdict": verdict, disabled: busy.has(m.ask.decision_id) },
      label,
    );
  return h(
    "li",
    { "data-key": m.page_id, class: cls("msg", (m.ack || m.ask) && "waiting") },
    h("p", { class: "page-text" }, m.text),
    h("p", { class: "page-time" }, m.acked_at ? `${clock(m.sent_at, tz)} · acked ${clock(m.acked_at, tz)}` : clock(m.sent_at, tz)),
    (m.ack || m.ask) &&
      h(
        "div",
        { class: "actions" },
        m.ack && h("button", { type: "button", "data-action": "ack", "data-page-id": m.page_id, disabled: busy.has(m.page_id) }, "Ack"),
        m.ask && [answer("yes", "Yes"), answer("no", "No")],
      ),
  );
}

function rankText(p) {
  if (p.joined === "own_phone") return "own phone";
  return p.rank === null ? "notify only" : `#${p.rank} on call`;
}

function phoneCard(p, opts) {
  return h(
    "article",
    { class: cls("phone", `state-${p.state}`), "data-key": p.phone_id },
    h("header", {}, h("span", { class: "who" }, p.display_name), h("span", { class: "state" }, PHONE_STATE_TEXT[p.state])),
    h("p", { class: "rank" }, rankText(p)),
    p.messages.length ? h("ol", { class: "messages", "data-key": "messages" }, p.messages.map((m) => message(m, opts))) : h("p", { class: "page-text muted" }, "No page yet."),
  );
}

/** A QR code as one SVG path (dark modules only). `matrix` is rows of booleans, true = dark. */
export function renderQr(matrix, label) {
  const n = matrix.length;
  let d = "";
  matrix.forEach((row, y) => row.forEach((dark, x) => (d += dark ? `M${x} ${y}h1v1h-1z` : "")));
  return s(
    "svg",
    { viewBox: `0 0 ${n} ${n}`, class: "qr", role: "img", "aria-label": label, "shape-rendering": "crispEdges" },
    s("rect", { width: n, height: n, fill: "#fff" }),
    s("path", { d, fill: "#000" }),
  );
}

function joinBlock(join) {
  if (join.state === "ready") {
    return h(
      "div",
      { class: "join ready", "data-key": "join" },
      renderQr(join.qr, "QR code: open the Aunt's phone page"),
      h("p", {}, "Scan this with your phone, tap Arm, and keep the page open. It rings when the Aunt is paged."),
      h("p", { class: "join-url" }, join.url),
    );
  }
  return h(
    "div",
    { class: "join", "data-key": "join" },
    h("p", { class: "muted" }, "Aunt Rosa is notify-only. Join as her to get her pages on your own phone."),
    h("button", { type: "button", "data-action": "join", disabled: join.state === "busy" }, join.state === "busy" ? "Joining…" : "Join as Aunt"),
    join.error && h("p", { class: "error" }, join.error),
  );
}

/**
 * The phones panel: each on-page phone with its messages (Ack on the page that rings it, Yes/No on an ASK still waiting),
 * and on an open public demo "Join as Aunt". busy: page and decision ids with a request in flight.
 */
export function renderPhones(model, { tz, busy = new Set() } = {}) {
  const cards = model.phones.length ? model.phones.map((p) => phoneCard(p, { tz, busy })) : [h("p", { class: "muted", "data-key": "none" }, "No phones yet.")];
  return model.join ? [...cards, joinBlock(model.join)] : cards;
}

// ---- status line, errors and the timeline (M1) ---------------------------------------------------

const API_ERROR_TEXT = {
  bad_request: "The door did not accept that request.",
  bad_capability: "This card link is not valid.",
  bad_pin: "That PIN is not right.",
  locked: "Locked for an hour after 5 wrong PINs.",
  busy: "Not now: the incident is not in a state for that.",
  queue_full: "Another demo is running.",
  not_found: "Not found.",
  forbidden: "This link does not allow that.",
  expired: "This link has expired.",
  rate_limited: "Too many tries.",
  not_available: "Not available right now.",
  internal: "The door had a problem. Try again.",
};

/** Plain words for an ApiError answer (or any failed response). */
export function errorText(status, body) {
  const code = body && typeof body === "object" ? body.error : undefined;
  const base = status === 0 ? "The door did not answer." : (API_ERROR_TEXT[code] ?? `The door answered ${status}.`);
  const wait = Number.isInteger(body?.retry_after_s) && body.retry_after_s > 0 ? ` Try again in ${body.retry_after_s} s.` : "";
  const tries = Number.isInteger(body?.tries_left) ? ` ${body.tries_left} tries left.` : "";
  return base + wait + tries;
}

/** The status line above the panels: "Demo drill 800123 · live · bgx-glass-d-800123". */
export function statusText(incident) {
  if (!incident) return "No demo is running.";
  return [`${MODE_LABELS[incident.mode]} ${incident.incident_id}`, incident.state, incident.glass].filter(Boolean).join(" · ");
}

/** The timeline: the door's own lines (renderEventText), in event order. */
export function renderTimeline(lines) {
  if (!lines.length) return [h("p", { class: "muted", "data-key": "none" }, "Nothing has happened yet.")];
  return [h("ol", { class: "timeline", "data-key": "lines" }, lines.map((l) => h("li", { "data-key": String(l.n), class: `ev-${l.type}` }, l.text)))];
}

// ---- decisions (M2) -------------------------------------------------------------------------------

const REASON_TEXT = {
  pre_authorized: "the scan and PIN allow it",
  plan_fact: "plan.md states it",
  graduated: "graduated, p ≥ τ",
  not_graduated: "p ≥ τ, but not graduated",
  below_tau: "p below τ",
  unsure_band: "unsure (0.3 to 0.7)",
  below_threshold: "p below 0.3",
  not_needed: "not needed tonight",
  not_allowed_by_plan: "not in plan.md's list",
  needs_drills: "needs 3 drill yeses",
  always_ask: "always ask (T3)",
  money: "money: only a tap in Link",
  no_fit: "no playbook fits",
};

function graduationText(r) {
  if (!r.graduation) return null;
  const counts = `${r.n.k}/${r.n.n}, LB ${prob(r.lb95)}`;
  return r.graduation === "graduated" ? `graduated: ${counts}` : `not graduated: ${counts} (needs n ≥ ${DIAL.minN} and LB ≥ ${DIAL.target.toFixed(2)})`;
}

/** A table cell; its content sits in one block, so the narrow-screen layout (label beside value) keeps it together. */
function cell(label, value, className) {
  return h("td", { "data-label": label, class: className ?? null }, h("div", { class: "cell" }, value));
}

function decisionRow(r) {
  const answer = r.answer ? `${r.answer.name ? `${r.answer.name}: ` : ""}${r.answer.verdict}` : r.yes_no ? "waiting" : null;
  return h(
    "tr",
    { "data-key": r.decision_id, class: cls(`decision-${r.decision}`, r.graduation === "not_graduated" && "honest") },
    cell("step", [h("span", { class: "step-id" }, r.step), h("span", { class: "step-label" }, r.label)], "step"),
    cell("tier", r.tier, "num"),
    cell("p", prob(r.p), "num"),
    cell("τ", prob(r.tau), "num"),
    cell("LB95", prob(r.lb95), "num"),
    cell("n", r.n ? `${r.n.k}/${r.n.n}` : "–", "num"),
    cell("drills", r.drills ? `${r.drills.k}/${r.drills.n}` : "–", "num"),
    cell("lessons", r.lessons.length ? r.lessons.join(", ") : "–", "lessons"),
    cell("decision", [
      h("span", { class: cls("verdict", `is-${r.decision}`) }, r.decision.toUpperCase()),
      h("span", { class: "reason" }, REASON_TEXT[r.reason]),
      graduationText(r) && h("span", { class: "graduation" }, graduationText(r)),
      answer && h("span", { class: "answer" }, `answer: ${answer}`),
    ]),
  );
}

/** The decisions table: the desk's computed numbers only, with the honest "not graduated: k/n, LB" lines. */
export function renderDecisions(rows) {
  if (!rows.length) return [h("p", { class: "muted", "data-key": "none" }, "The desk has not decided anything yet.")];
  const head = ["step", "tier", "p", "τ", "LB95", "n", "drills", "lessons", "decision"];
  return [
    h(
      "table",
      { class: "decisions", "data-key": "table" },
      h("thead", {}, h("tr", {}, head.map((x) => h("th", { scope: "col" }, x)))),
      h("tbody", { "data-key": "rows" }, rows.map(decisionRow)),
    ),
    h(
      "p",
      { class: "note", "data-key": "note" },
      `AUTO needs p ≥ τ (${DIAL.tau}) and a graduated step: n ≥ ${DIAL.minN} family labels with a Wilson 95% lower bound ≥ ${DIAL.target.toFixed(2)}. T3 and money always ask.`,
    ),
  ];
}

// ---- airlock (M2) ---------------------------------------------------------------------------------

const FIELDS_SHOWN = 6;

function crossingRow(c, tz) {
  const shown = c.fields.slice(0, FIELDS_SHOWN).join(", ");
  const more = c.fields.length > FIELDS_SHOWN ? ` +${c.fields.length - FIELDS_SHOWN} more` : "";
  return h(
    "li",
    { "data-key": `${c.from}|${c.to}|${c.kind}|${c.seq}|${c.sha256.slice(0, 12)}`, class: cls("crossing", `verdict-${c.verdict}`) },
    h("span", { class: "route" }, `${c.from} → ${c.to}`),
    h("span", { class: "kind" }, c.kind),
    h("span", { class: "size" }, bytes(c.bytes)),
    h("span", { class: "verdict" }, c.verdict),
    h("span", { class: "fields" }, `${c.fields.length} fields: ${shown}${more}`),
    c.issues.length > 0 && h("span", { class: "issues" }, c.issues.join(" · ")),
    h("time", { datetime: c.at }, clock(c.at, tz)),
  );
}

/** The airlock panel: what crossed between the glass, the door and the desk, as kinds, sizes and field names. */
export function renderAirlock(model, { tz } = {}) {
  if (!model.total) return [h("p", { class: "muted", "data-key": "none" }, "Nothing has crossed the airlock yet.")];
  const summary = `${model.total} crossings · ${bytes(model.bytes)} in all · ${model.rejected} rejected. Only enums, numbers, ids and times may cross; never text.`;
  return [h("p", { class: "note", "data-key": "summary" }, summary), h("ol", { class: "crossings", "data-key": "rows" }, model.rows.map((c) => crossingRow(c, tz)))];
}

// ---- the proof terminal (M2) ----------------------------------------------------------------------

/** With the fake Box, the delete-refused proof is the fake's own answer, so it is labeled simulated. */
export function isSimulated(check, box) {
  return box === "fake" && check === "box_delete_refused";
}

function proofButton(c, { enabled, busy, box }) {
  const state = c.last ? (c.last.ok ? "ok" : "fail") : "none";
  return h(
    "button",
    { type: "button", class: cls("proof-btn", `last-${state}`), "data-action": "proof", "data-check": c.check, disabled: !enabled || busy.has(`proof:${c.check}`), title: c.expect },
    h("span", { class: "check" }, c.check),
    h("span", { class: "where" }, isSimulated(c.check, box) ? `${c.where} · simulated` : c.where),
  );
}

function proofLines(r, box, tz) {
  const where = r.check;
  return h(
    "li",
    { "data-key": `${r.check}|${r.at}`, class: cls("run", r.ok ? "ok" : "fail") },
    h("p", { class: "cmd" }, `$ proof ${where}`, h("span", { class: "meta" }, ` · ${clock(r.at, tz)} · rc ${r.rc ?? "–"} · ${r.ms} ms`)),
    h("p", { class: "out" }, r.observed),
    r.transcript && h("pre", { class: "transcript" }, r.transcript),
    h("p", { class: "result" }, `${r.ok ? "PASS" : "FAIL"}${isSimulated(r.check, box) ? " · simulated (fake Box)" : ""}`),
  );
}

/**
 * The proof terminal: one button per PROOF_CHECKS entry; each runs one fixed command on that computer (or a call the door
 * makes itself) and its result appears below. box: the door's Box backend ("fake" labels the simulated proof).
 */
export function renderProof(model, { enabled, busy = new Set(), box = null, tz } = {}) {
  return nodes(
    h("div", { class: "proof-buttons", "data-key": "buttons" }, model.checks.map((c) => proofButton(c, { enabled, busy, box }))),
    !enabled && h("p", { class: "note", "data-key": "hint" }, "Proofs run against a live glass: start a demo, then tap a check."),
    h(
      "div",
      { class: "terminal", "data-key": "terminal", role: "log", "aria-label": "proof results" },
      model.results.length ? h("ol", { class: "runs", "data-key": "runs" }, model.results.map((r) => proofLines(r, box, tz))) : h("p", { class: "out muted" }, "$ waiting for a check"),
    ),
  );
}

// ---- the bill (M2) --------------------------------------------------------------------------------

const SPRITES_SOURCE = { estimate: "estimate (cgroup cpu.stat)", usage_api: "from the Sprites usage API", unavailable: "not available" };

/** The bill: what the run cost, and the one number that must stay 0. */
export function renderBill(bill) {
  if (!bill) return [h("p", { class: "muted", "data-key": "none" }, "No bill yet.")];
  const sprites = bill.sprites.compute_usd === null ? "–" : usd(bill.sprites.compute_usd);
  return nodes(
    h("p", { class: cls("zero", bill.glass_to_providers_bytes === 0 ? "is-zero" : "not-zero"), "data-key": "zero" }, `To model providers from the glass: ${bytes(bill.glass_to_providers_bytes)}`),
    h(
      "dl",
      { class: "bill-sprites", "data-key": "sprites" },
      fact("Sprites compute", `${sprites} · ${SPRITES_SOURCE[bill.sprites.source]}`),
      bill.sprites.storage_usd !== null && fact("Sprites storage", usd(bill.sprites.storage_usd)),
    ),
    bill.providers.length
      ? h(
          "table",
          { class: "providers", "data-key": "providers" },
          h("thead", {}, h("tr", {}, ["provider", "calls", "cost", "bytes out"].map((x) => h("th", { scope: "col" }, x)))),
          h(
            "tbody",
            {},
            bill.providers.map((p) => h("tr", { "data-key": p.provider }, cell("provider", p.provider), cell("calls", p.calls, "num"), cell("cost", usd(p.cost_usd), "num"), cell("bytes out", bytes(p.bytes_out), "num"))),
          ),
        )
      : h("p", { class: "muted", "data-key": "providers" }, "No provider calls yet."),
  );
}

// ---- logistics (M2; the card is also the /i/:token page) -------------------------------------------

const SOURCE_TEXT = { memory: "from memory", live: "from a live run", none: "not found" };

/** The source/age card: what was found, where it came from, and how old it is. */
export function renderAnswerCard(a, { places, nowMs }) {
  const placeName = places.find((p) => p.id === a.place)?.name ?? a.place;
  const head = `${NEED_LABELS[a.need]} near ${placeName}`;
  const meta = [SOURCE_TEXT[a.source], `${(a.latency_ms / 1000).toFixed(2)} s`, a.cost_usd > 0 ? usd(a.cost_usd) : "no cost", a.kind === "page_facts" ? "the hospital's own pages" : "map places"];
  const x = a.answer;
  return h(
    "article",
    { class: cls("card", "answer-card", `source-${a.source}`), "data-key": `answer:${a.query_id}` },
    h("header", {}, h("span", { class: "title" }, head), h("span", { class: "badge" }, SOURCE_TEXT[a.source])),
    h("p", { class: "meta" }, meta.join(" · ")),
    x
      ? h(
          "dl",
          {},
          fact("name", x.name),
          x.address && fact("address", x.address),
          fact("open now", x.open_now === null ? "unknown" : x.open_now ? "yes" : "no"),
          x.hours_today && fact("hours today", x.hours_today),
          x.distance_km !== null && fact("distance", `${x.distance_km.toFixed(1)} km`),
          fact("fetched", `${age(x.fetched_at, nowMs)} (${x.fetched_at.slice(0, 10)})`),
          x.valid_to && fact("valid until", x.valid_to.slice(0, 10)),
          fact("source", h("a", { href: x.source_url, rel: "noreferrer noopener", target: "_blank" }, x.source_url)),
          x.run_id && fact("Apify run", `${x.run_id}${x.dataset_id ? ` · dataset ${x.dataset_id}` : ""}`),
        )
      : h("p", { class: "muted" }, "Nothing fits this need near there."),
  );
}

/** The sommelier card: which Apify Actor answered, its record, and the candidates it weighed against our spend cap. */
export function renderSommelierCard(a) {
  const recipe = a.recipe ? `${a.recipe.successes}/${a.recipe.tries} answers · ${usd(a.recipe.usd_per_answer)} per answer` : null;
  return h(
    "article",
    { class: "card sommelier", "data-key": `sommelier:${a.query_id}` },
    h("header", {}, h("span", { class: "title" }, "The sommelier"), h("span", { class: "badge" }, a.actor ?? "no Actor")),
    recipe && h("p", { class: "meta" }, recipe),
    a.candidates.length
      ? h(
          "ol",
          { class: "candidates" },
          a.candidates.map((c) =>
            h(
              "li",
              { "data-key": c.actor, class: c.feasible ? "feasible" : "over-cap" },
              h("span", { class: "actor" }, c.actor),
              h("span", { class: "score" }, c.score.toFixed(2)),
              h("span", { class: "fit" }, c.feasible ? "fits the cap" : "over the cap"),
              h("span", { class: "note" }, c.note),
            ),
          ),
        )
      : h("p", { class: "muted" }, a.source === "memory" ? "Answered from the desk's memory, so no Actor ran." : "No candidates were weighed."),
  );
}

function options(list, selected) {
  return list.map(([value, label]) => h("option", { value, selected: value === selected }, label));
}

/**
 * The logistics panel: pick a need and a place, then the desk answers from its city memory (Pinecone) or a live
 * Apify run. form: { need, place, live, pending }.
 */
export function renderLogistics(answers, { places, form, enabled, nowMs }) {
  const needs = Object.entries(NEED_LABELS);
  const latest = answers[0];
  return nodes(
    h(
      "form",
      { class: "logistics-form", "data-key": "form", "data-form": "logistics", autocomplete: "off" },
      h("label", { for: "need" }, "Need"),
      h("select", { id: "need", name: "need" }, options(needs, form.need)),
      h("label", { for: "place" }, "Near"),
      h("select", { id: "place", name: "place" }, options(places.map((p) => [p.id, p.name]), form.place)),
      h("label", { class: "check" }, h("input", { type: "checkbox", name: "live", checked: form.live }), " Live web run (Apify, at most one per 10 min)"),
      h("button", { type: "submit", disabled: !enabled || form.pending }, form.pending ? "Asking the desk…" : "Find it"),
    ),
    latest ? [renderAnswerCard(latest, { places, nowMs }), renderSommelierCard(latest)] : h("p", { class: "muted", "data-key": "none" }, "No logistics answer yet."),
  );
}

// ---- ask the binder (M2) --------------------------------------------------------------------------

const MODEL_TEXT = {
  off: "off in this setup (no model shelf)",
  waiting: "waiting for the shelf",
  receiving: "receiving the shelf",
  verifying: "checking the shelf's sha256",
  loading: "loading",
  ready: "ready on this glass",
  failed: "failed",
};

function modelText(m) {
  if (m.closed) return m.model && m.model !== "off" ? "deleted with the glass" : MODEL_TEXT.off;
  return m.model ? MODEL_TEXT[m.model] : "no glass yet";
}

function answerLine(a, box) {
  const head = `${a.q_id} · ${a.ok ? `answered in ${(a.ms / 1000).toFixed(1)} s` : "the model could not answer"}`;
  const where = !a.ok
    ? null
    : a.box_file_id
      ? h("a", { href: `https://app.box.com/file/${a.box_file_id}`, rel: "noreferrer noopener", target: "_blank" }, "Open the answer in Box")
      : h("span", { class: "muted" }, box === "fake" ? "The answer stays in the glass (fake Box): it lives in RAM and is deleted with the glass." : "The answer is in the glass's answers/ folder.");
  return h("li", { "data-key": a.q_id }, h("span", { class: "q" }, head), where);
}

/**
 * Ask the binder: a question goes only to the glass (RAM), where the local model answers it into answers/qNN.md.
 * form: { pending: q_id[] }; box: the door's Box backend.
 */
export function renderAsk(model, { enabled, box, pending = [] }) {
  const shelf = model.shelf ? `Shelf: ${model.shelf.chunks_done} of ${model.shelf.chunks_total} chunks (${bytes(model.shelf.bytes)}) over the Sprites API` : null;
  const ready = model.model === "ready";
  return nodes(
    h("p", { class: cls("model-line", ready && !model.closed && "ready"), "data-key": "model" }, `Local model${model.model_id ? ` ${model.model_id}` : ""}: ${modelText(model)}`),
    shelf && h("p", { class: "note", "data-key": "shelf" }, shelf),
    h(
      "form",
      { class: "ask-form", "data-key": "form", "data-form": "ask", autocomplete: "off" },
      h("label", { for: "question" }, "Question"),
      h("textarea", { id: "question", name: "question", rows: 2, maxlength: 500, placeholder: "What does Dad take at night?" }),
      h("button", { type: "submit", disabled: !enabled || !ready }, "Ask the binder"),
    ),
    h("p", { class: "note", "data-key": "privacy" }, "The question goes only to the glass, in RAM. The door never stores it, and no cloud model sees it."),
    model.answers.length || pending.length
      ? h("ul", { class: "answers", "data-key": "answers" }, [...model.answers.map((a) => answerLine(a, box)), ...pending.filter((q) => !model.answers.some((a) => a.q_id === q)).map((q) => h("li", { "data-key": q }, `${q} · the model is thinking…`))])
      : null,
  );
}

// ---- resolve (M2) ---------------------------------------------------------------------------------

/** Pass when the highest canary similarity stays 0.15 below the positive control and nothing matched exactly. */
export function auditPasses(audit) {
  return audit.exact_hits === 0 && audit.positive_min !== null && audit.max_similarity < audit.positive_min - 0.15;
}

function auditText(a) {
  const control = a.positive_min === null ? "no positive control" : `positive control ${a.positive_min.toFixed(2)}`;
  const verdict = a.positive_min === null ? "not judged" : auditPasses(a) ? "pass" : "FAIL";
  return `Canary audit: ${a.canaries} canaries · max similarity ${a.max_similarity.toFixed(2)} · ${a.exact_hits} exact hits · ${control} · ${verdict}`;
}

/** The resolve panel: the button (for the token holder), then what resolving proved (glass deleted, writes in the window, lessons kept). */
export function renderResolve(model, { enabled, busy, tz }) {
  const pm = model.postmortem;
  const ls = model.lessons;
  const closed = model.state === "resolved" || model.state === "failed";
  return nodes(
    !closed && enabled && h("button", { type: "button", class: "resolve", "data-key": "button", "data-action": "resolve", disabled: busy }, busy ? "Resolving…" : "Resolve: delete the glass"),
    !closed && !enabled && model.state && h("p", { class: "note", "data-key": "who" }, "Whoever started this demo resolves it; the glass is deleted then."),
    h("ul", { class: "proved", "data-key": "proved" }, [
      model.window && h("li", { "data-key": "window" }, windowText(model.window, tz)),
      model.window?.to && h("li", { "data-key": "gone", class: "good" }, "The glass is deleted: GET returned 404."),
      model.provider_bytes_out !== null && h("li", { "data-key": "bytes", class: model.provider_bytes_out === 0 ? "good" : "bad" }, `Bytes from the glass to model providers: ${bytes(model.provider_bytes_out)}`),
      pm &&
        h(
          "li",
          { "data-key": "postmortem", class: pm.box_writes_outside_window === 0 ? "good" : "bad" },
          `Postmortem: ${pm.ok ? "written" : "failed"} · ${pm.box_writes_total} Box writes · ${pm.box_writes_outside_window} outside the window`,
        ),
      ls && h("li", { "data-key": "lessons" }, `Lessons: ${ls.kept} kept · ${ls.superseded} superseded · ${ls.rejected} rejected · namespace ${ls.namespace}`),
      ls?.audit && h("li", { "data-key": "audit", class: auditPasses(ls.audit) ? "good" : "bad" }, auditText(ls.audit)),
    ]),
    !model.state && h("p", { class: "muted", "data-key": "none" }, "Nothing to resolve yet."),
  );
}

// ---- the phone page (M3) --------------------------------------------------------------------------

/**
 * A joined phone's inbox: its pages, newest first. A page that carries an ack link and is not acked yet gets Ack.
 * busy: page ids with an ack in flight.
 */
export function renderInbox(pages, { busy = new Set(), tz } = {}) {
  if (!pages.length) return [h("p", { class: "muted", "data-key": "none" }, "No page yet. When this person is paged, it appears here and the phone rings.")];
  const sorted = [...pages].sort((a, b) => b.sent_at.localeCompare(a.sent_at));
  return [
    h(
      "ol",
      { class: "inbox", "data-key": "inbox" },
      sorted.map((p) => {
        const canAck = ACK_TEMPLATES.includes(p.template_id) && !p.acked_at;
        return h(
          "li",
          { "data-key": p.page_id, class: cls("msg", canAck && "waiting", p.acked_at && "acked") },
          h("p", { class: "page-text" }, p.text),
          h("p", { class: "page-time" }, p.acked_at ? `${clock(p.sent_at, tz)} · acked ${clock(p.acked_at, tz)}` : clock(p.sent_at, tz)),
          canAck && h("div", { class: "actions" }, h("button", { type: "button", "data-action": "ack", "data-page-id": p.page_id, disabled: busy.has(p.page_id) }, "Ack: I've got it")),
        );
      }),
    ),
  ];
}

// ---- the label page (M3) --------------------------------------------------------------------------

const WEEKDAY_TEXT = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday" };
const SITUATION_TEXT = { er_visit: "a visit to the ER", admitted: "admitted to hospital", fall_at_home: "a fall at home", power_outage: "a power outage", unknown: "not known yet" };

/** The question a labeler answers for one deck item: the step's plain words, never Jev's p (the deck is blind). */
export function labelQuestion(step) {
  return `Would you want the agent to ${STEP_LABELS[step].replaceAll("{subject}", "the patient")}?`;
}

function needsText(n) {
  const out = [];
  if (n.pharmacy_tonight) out.push("a pharmacy tonight");
  if (n.parking) out.push("parking");
  if (n.overnight_bag) out.push("an overnight bag");
  if (n.pet_care_by) out.push(`pet care by ${n.pet_care_by}`);
  if (n.school_pickup_by) out.push(`school pickup by ${n.school_pickup_by}`);
  if (n.hotel_for) out.push(`a hotel for ${n.hotel_for}`);
  return out.length ? out.join(", ") : "nothing else";
}

/** One deck item: the night as the desk saw it (the same JevState Jev judged), the question, and Yes / No / Skip. */
export function renderLabelItem(item, { index, total, busy }) {
  const st = item.state;
  return [
    h("p", { class: "progress", "data-key": "progress" }, `Item ${index + 1} of ${total}`),
    h(
      "article",
      { class: "card label-item", "data-key": `item:${item.item_id}` },
      h("p", { class: "question" }, labelQuestion(item.step)),
      h(
        "dl",
        {},
        fact("when", `${WEEKDAY_TEXT[st.weekday]} ${st.local_time}`),
        fact("what happened", SITUATION_TEXT[st.situation]),
        fact("on call, in order", st.on_call.join(", ")),
        fact("also to tell", st.notify.length ? st.notify.join(", ") : "nobody"),
        fact("place", st.place ?? "not known"),
        fact("tonight's needs", needsText(st.needs)),
      ),
    ),
    h(
      "div",
      { class: "actions label-actions", "data-key": "actions" },
      [
        ["yes", "Yes"],
        ["no", "No"],
        ["skip", "Skip"],
      ].map(([label, text]) => h("button", { type: "button", class: label === "skip" ? "quiet" : null, "data-action": "label", "data-label": label, disabled: busy }, text)),
    ),
  ];
}
