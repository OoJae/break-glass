// The scan page the fridge card's QR opens: <page>#c=<capability>. The door serves it at its root; the GitHub Pages
// copy (site/) reads the door's URL from config.json and POSTs across origins (the door allows the family's origins).
// 911 and the phone-tree message never wait for the network: the tree shows TREE_AFTER_MS after the tap, whatever
// config.json or the door do. The PIN goes only to the door: a Pages copy whose config.json names no door sends nothing.
// The Pages copy keeps itself for offline use after one visit (site/sw.js). No imports, so the Pages copy stands alone.

/** Waits before the 2nd, 3rd and 4th tries (BUILD_SPEC §5 W4); after TREE_AFTER_MS without an answer, the phone tree. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000];
export const TREE_AFTER_MS = 10_000;
/** A try (config.json or one POST) with no answer after this long counts as no answer at all (status 0). */
export const ATTEMPT_TIMEOUT_MS = 5000;
const CAPABILITY_RE = /^[A-Za-z0-9_-]{22}$/;
const NO_ANSWER = { status: 0, body: null };
const NO_DOOR_TEXT = "This copy of the page does not know the family's door, so your PIN was not sent. Call 911, then the people on the plan.";

const ERROR_TEXT = {
  bad_capability: "This card's link is not valid. Call 911 and the people on the plan.",
  bad_pin: "That PIN is not right.",
  locked: "Too many wrong PINs: the door is locked for an hour, and the family has been told.",
  not_available: "The door has no family set up.",
  bad_request: "The door did not accept that.",
};

/** Plain words for a failed scan. */
export function scanError(status, body) {
  const base = ERROR_TEXT[body?.error] ?? `The door answered ${status}.`;
  return base + (Number.isInteger(body?.tries_left) ? ` ${body.tries_left} tries left.` : "");
}

/** Retry only what may succeed later: no answer at all, or a 5xx. A 4xx is the door's final word. */
export function retryable(status) {
  return status === 0 || status >= 500;
}

/** The page's timers. after(ms, fn) returns its cancel function. Tests pass a virtual clock. */
const realClock = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  after: (ms, fn) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
};

/** send(signal) once. No answer within `ms`, or a network error, resolves to { status: 0 }; the abort stops the request. */
export async function attempt(send, ms = ATTEMPT_TIMEOUT_MS, clock = realClock) {
  const ctrl = new AbortController();
  let cancel = () => {};
  const late = new Promise((resolve) => {
    cancel = clock.after(ms, () => {
      ctrl.abort();
      resolve(NO_ANSWER);
    });
  });
  try {
    return await Promise.race([send(ctrl.signal), late]);
  } catch {
    return NO_ANSWER;
  } finally {
    cancel();
  }
}

/** Try once, then again after 1, 2 and 4 s while the answer is retryable. once(): one attempt, resolving to { status, body }. */
export async function withRetries(once, sleep = realClock.sleep) {
  let last = await once();
  for (const ms of RETRY_DELAYS_MS) {
    if (!retryable(last.status)) break;
    await sleep(ms);
    last = await once();
  }
  return last;
}

/**
 * Where the PIN goes: "" (this origin) on the door's own copy. On the Pages copy, the origin of config.json's door_url,
 * or null when config.json did not come or names no http(s) door: then nothing is sent, never to the page's own origin.
 */
export function doorOrigin(pagesCopy, config) {
  if (!pagesCopy) return "";
  try {
    const url = new URL(String(config?.door_url));
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * One tap of "Page everyone on call". The phone tree shows TREE_AFTER_MS after the tap unless the door answered first.
 * door() resolves to doorOrigin(); post(origin) is one attempt. Resolves to the door's last answer and its origin, with
 * sent: false (and the tree shown at once) when there was no door to send to.
 */
export async function tap({ door, post, showTree, clock = realClock }) {
  const cancelTree = clock.after(TREE_AFTER_MS, showTree);
  const origin = await door();
  if (origin === null) {
    cancelTree();
    showTree();
    return { ...NO_ANSWER, origin, sent: false };
  }
  const last = await withRetries(() => post(origin), clock.sleep);
  cancelTree();
  return { ...last, origin, sent: true };
}

/**
 * The Pages copy names its config file on <body data-config>: its JSON, with the same tries as the POST, or null (the
 * door's own copy, or no file after the last try).
 */
async function config() {
  const file = document.body.dataset.config;
  if (!file) return null;
  const r = await withRetries(() =>
    attempt(async (signal) => {
      const res = await fetch(file, { cache: "no-store", signal });
      return { status: res.status, body: res.ok ? await res.json() : null };
    }),
  );
  return r.status === 200 && r.body && typeof r.body === "object" ? r.body : null;
}

function boot() {
  const $ = (sel) => document.querySelector(sel);
  const status = (text) => ($("#status").textContent = text);
  const pagesCopy = Boolean(document.body.dataset.config);
  const cap = new URLSearchParams(location.hash.slice(1)).get("c");
  const show = (c) => {
    if (!c) return null;
    if (typeof c.family_label === "string" && c.family_label) $("#family").textContent = `Break Glass · ${c.family_label}`;
    if (typeof c.box_binder_url === "string" && c.box_binder_url.startsWith("https://")) {
      $("#binder").setAttribute("href", c.box_binder_url);
      $("#binder").hidden = false;
      $("#tree-plain").hidden = true;
      $("#tree-binder").hidden = false;
    }
    return c;
  };
  let loaded = config().then(show);
  // The door for a tap: config.json from page load, or one more try if that one did not come.
  const door = async () => doorOrigin(pagesCopy, (await loaded) ?? (await (loaded = config().then(show))));

  if (!cap || !CAPABILITY_RE.test(cap)) status("This page needs the link from the fridge card (it ends in #c=…). You can still call 911 and the people on the plan.");

  $("#scan").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!cap || !CAPABILITY_RE.test(cap)) return;
    const form = e.currentTarget;
    const pin = form.elements.namedItem("pin").value.trim();
    const drill = form.elements.namedItem("drill").checked;
    const button = form.querySelector("button");
    button.disabled = true;
    $("#trying").hidden = false;
    status("Paging everyone on call…");
    const r = await tap({
      door,
      post: (origin) =>
        attempt(async (signal) => {
          const res = await fetch(`${origin}/api/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cap, pin, drill }), signal });
          return { status: res.status, body: await res.json().catch(() => null) };
        }),
      showTree: () => ($("#tree").hidden = false),
    });
    button.disabled = false;
    $("#trying").hidden = true;
    if (r.status === 200 && r.body?.token) {
      $("#tree").hidden = true;
      status(`Everyone on call has been paged (incident ${r.body.incident_id}). Opening it…`);
      location.assign(`${r.origin}/drill#t=${r.body.token}`);
      return;
    }
    if (retryable(r.status)) $("#tree").hidden = false;
    status(!r.sent ? NO_DOOR_TEXT : r.status === 0 ? "The door did not answer." : scanError(r.status, r.body));
  });
}

/** The Pages copy keeps itself for offline use (site/sw.js); the door's own copy never registers a worker. */
function keepOffline() {
  if (!document.body.dataset.config || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("sw.js").catch(() => {
    /* no worker (a private window, an old browser): the page still works online */
  });
}

if (typeof document !== "undefined") {
  boot();
  keepOffline();
}
