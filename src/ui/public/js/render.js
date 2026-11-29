// View nodes, the drill page's panel renderers, and the only code that turns them into DOM.
// Display text only ever becomes a text node (document.createTextNode); nothing here hands markup to the browser.
// Attributes come from an allow-list and links pass safeHref(). Renderers are pure: model in, view nodes out.
import { EGRESS_LABELS, MODE_LABELS } from "./contract.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const BLOCKED_TAGS = new Set(["script", "style", "iframe", "object", "embed", "link", "meta", "base", "template"]);
const ATTRS = new Set([
  "class",
  "id",
  "href",
  "title",
  "role",
  "type",
  "name",
  "value",
  "disabled",
  "hidden",
  "datetime",
  "for",
  "placeholder",
  "inputmode",
  "autocomplete",
  "maxlength",
  "viewBox",
  "d",
  "fill",
  "width",
  "height",
  "shape-rendering",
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

/** An HTML view node. Children: strings (text), numbers, nodes, arrays; null, undefined and booleans are skipped. */
export function h(tag, attrs, ...children) {
  return node(tag, null, attrs, children);
}

/** An SVG view node. */
export function s(tag, attrs, ...children) {
  return node(tag, SVG_NS, attrs, children);
}

/** Links the pages may render: same-origin paths, fragments, http(s) and tel:. Anything else (javascript:, data:) is null. */
export function safeHref(href) {
  const v = String(href);
  return /^(\/(?!\/)|#|https?:\/\/|tel:)/i.test(v) ? v : null;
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

/**
 * Make the container's children match `nodes`. An element whose data-key matches an existing child of the same tag is
 * kept and updated in place, so CSS transitions run on it; a new keyed element gets class "enter" (the slide-in).
 */
export function sync(container, nodes, doc = globalThis.document) {
  const old = new Map();
  for (const el of Array.from(container.children)) {
    const k = el.getAttribute("data-key");
    if (k !== null) old.set(k, el);
  }
  const next = nodes.map((n) => {
    const key = keyOf(n);
    const prev = key === null ? undefined : old.get(key);
    if (!prev || prev.localName !== n.tag) {
      const el = mount(n, doc);
      if (key !== null) el.classList.add("enter");
      return el;
    }
    const entering = prev.classList.contains("enter");
    for (const a of Array.from(prev.attributes)) if (!(a.name in n.attrs) || n.attrs[a.name] === null || n.attrs[a.name] === false) prev.removeAttribute(a.name);
    for (const [k, v] of Object.entries(n.attrs)) setAttr(prev, k, v);
    if (entering) prev.classList.add("enter");
    sync(prev, n.children, doc);
    return prev;
  });
  container.replaceChildren(...next);
}

const cls = (...names) => names.filter(Boolean).join(" ");

/** "02:07:16" at a fixed UTC offset in minutes (the family's, see familyOffset), an IANA zone, or the viewer's zone. */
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

function windowText(w, tz) {
  if (!w) return "Only a glass computer can open the binder, and none exists right now.";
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
    h("p", { class: "access-window", "data-key": "window" }, windowText(model.window, tz)),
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

/** The computers panel: one card per computer. can_read and the Box status come from the access probes. */
export function renderComputers(rows, { tz, now } = {}) {
  if (!rows.length) return [h("p", { class: "muted", "data-key": "none" }, "No computers reported yet.")];
  return rows.map((c) =>
    h(
      "article",
      { class: cls("computer", `role-${c.role}`, `state-${c.state}`), "data-key": c.name },
      h("header", {}, h("span", { class: "name" }, c.name), h("span", { class: "state" }, c.state)),
      h(
        "dl",
        {},
        fact("born", c.born_at ? clock(c.born_at, tz) : "–"),
        fact("lived", livedText(c, now)),
        fact("can read", c.can_read),
        fact("Box", boxText(c.box_status)),
        fact("egress", egressText(c)),
        fact("cost", c.cost_usd === null ? "–" : `$${c.cost_usd.toFixed(4)} (estimate)`),
        c.host === "laptop" && fact("host", "laptop: not a Sprite"),
      ),
    ),
  );
}

const PHONE_STATE_TEXT = { idle: "idle", ringing: "ringing", acked: "acked", escalated: "no answer: escalated" };

function message(m, { tz, busy }) {
  const answer = (verdict, label) =>
    h("button", { type: "button", "data-action": "verdict", "data-decision-id": m.ask.decision_id, "data-verdict": verdict, disabled: busy.has(m.ask.decision_id) }, label);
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

function phoneCard(p, opts) {
  return h(
    "article",
    { class: cls("phone", `state-${p.state}`), "data-key": p.phone_id },
    h("header", {}, h("span", { class: "who" }, p.display_name), h("span", { class: "state" }, PHONE_STATE_TEXT[p.state])),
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
    h("button", { type: "button", "data-action": "join", disabled: join.state === "busy" }, join.state === "busy" ? "Joining…" : "Join as Aunt"),
    join.error && h("p", { class: "error" }, join.error),
  );
}

/**
 * The phones panel: each on-page phone with its messages (Ack on the page that rings it, Yes/No on an ASK still waiting),
 * and on a public demo "Join as Aunt". busy: page and decision ids with a request in flight.
 */
export function renderPhones(model, { tz, busy = new Set() } = {}) {
  const cards = model.phones.length ? model.phones.map((p) => phoneCard(p, { tz, busy })) : [h("p", { class: "muted", "data-key": "none" }, "No phones yet.")];
  return model.join ? [...cards, joinBlock(model.join)] : cards;
}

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
  const base = API_ERROR_TEXT[code] ?? `The door answered ${status}.`;
  const wait = Number.isInteger(body?.retry_after_s) ? ` Try again in ${body.retry_after_s} s.` : "";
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
