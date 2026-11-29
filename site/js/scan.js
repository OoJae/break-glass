// The scan page the fridge card's QR opens: <page>#c=<capability>. The door serves it at its root; the GitHub Pages
// copy (site/) reads the door's URL from config.json and POSTs across origins (the door allows the family's origins).
// 911 and the phone-tree message never wait for the network: the tree shows TREE_AFTER_MS after the tap, whatever
// config.json or the door do. The PIN goes only to the door: a Pages copy whose config.json names no door sends nothing.
// The Pages copy keeps itself for offline use after one visit (site/sw.js). No imports, so the Pages copy stands alone.
// The page may run with an index.html from another release (a cached copy), so every element but the form is optional.

/** Waits before the 2nd, 3rd and 4th tries (BUILD_SPEC §5 W4); after TREE_AFTER_MS without an answer, the phone tree. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000];
export const TREE_AFTER_MS = 10_000;
/** A config.json try (a small static file) with no answer after this long counts as no answer at all (status 0). */
export const CONFIG_TIMEOUT_MS = 5000;
/**
 * A scan POST with no answer after this long counts as no answer, and only then is it sent again. The door answers
 * after it has paged everyone on call, and one Pushover call may take 15 s, after a cold wake and argon2id. A POST the
 * door is still answering must not go again: each copy would open another drill incident or use another PIN try. The
 * phone tree never waits for it.
 */
export const SCAN_TIMEOUT_MS = 25_000;
const CAPABILITY_RE = /^[A-Za-z0-9_-]{22}$/;
const NO_ANSWER = { status: 0, body: null };
const NO_DOOR_TEXT = "This copy of the page does not know the family's door, so your PIN was not sent. Call 911, then the people on the plan.";
const NEEDS_CARD_TEXT = "This page needs the link from the fridge card (it ends in #c=…). You can still call 911 and the people on the plan.";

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

/**
 * send(signal) once. No answer within `ms`, or a network error, resolves to { status: 0 }; the abort stops the request.
 * Every caller names its limit (CONFIG_TIMEOUT_MS or SCAN_TIMEOUT_MS): a shared default once cut the scan POST short (R1).
 */
export async function attempt(send, ms, clock = realClock) {
  if (!Number.isFinite(ms) || ms <= 0) throw new TypeError("attempt() needs its limit in ms");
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

/** The Pages copy's config.json, each try limited to CONFIG_TIMEOUT_MS with the POST's retries; null when no good file came. */
export async function loadConfig(file, fetchFn, clock = realClock) {
  const r = await withRetries(
    () =>
      attempt(
        async (signal) => {
          const res = await fetchFn(file, { cache: "no-store", signal });
          return { status: res.status, body: res.ok ? await res.json() : null };
        },
        CONFIG_TIMEOUT_MS,
        clock,
      ),
    clock.sleep,
  );
  return r.status === 200 && r.body && typeof r.body === "object" ? r.body : null;
}

/** One scan POST to the door, limited to SCAN_TIMEOUT_MS: the door's JSON answer, or null for a body that is not JSON. */
export function postScan(fetchFn, origin, scan, clock = realClock) {
  return attempt(
    async (signal) => {
      const res = await fetchFn(`${origin}/api/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(scan), signal });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    SCAN_TIMEOUT_MS,
    clock,
  );
}

/** What the page takes from the browser. Tests pass a fake page, a fake fetch and a virtual clock. */
function browser() {
  return { document, hash: location.hash, fetch: (url, init) => fetch(url, init), assign: (url) => location.assign(url), clock: realClock };
}

/**
 * Wire the page. The Pages copy names its config file on <body data-config>; the door's own copy has none. A tap starts
 * its tree timer and its POST before it touches anything optional on the page.
 */
export function boot(env = browser()) {
  const { clock } = env;
  const $ = (sel) => env.document.querySelector(sel);
  const hide = (sel, hidden) => {
    const el = $(sel);
    if (el) el.hidden = hidden;
  };
  const status = (text) => {
    const el = $("#status");
    if (el) el.textContent = text;
  };
  const file = env.document.body?.dataset?.config ?? "";
  const pagesCopy = Boolean(file);
  const cap = new URLSearchParams(String(env.hash ?? "").slice(1)).get("c");
  const capOk = typeof cap === "string" && CAPABILITY_RE.test(cap);
  /** What config.json says for people (the family's name, the binder link); the door never waits on it. */
  const show = (c) => {
    if (!c) return;
    const family = $("#family");
    if (family && typeof c.family_label === "string" && c.family_label) family.textContent = `Break Glass · ${c.family_label}`;
    const binder = $("#binder");
    if (binder && typeof c.box_binder_url === "string" && c.box_binder_url.startsWith("https://")) {
      binder.setAttribute("href", c.box_binder_url);
      binder.hidden = false;
      hide("#tree-plain", true);
      hide("#tree-binder", false);
    }
  };
  const config = () => {
    const p = file ? loadConfig(file, env.fetch, clock) : Promise.resolve(null);
    void p.then(show);
    return p;
  };
  let loaded = config();
  // The door for a tap: config.json from page load, or one more round of tries if that one did not come.
  const door = async () => {
    let c = await loaded;
    if (c === null && pagesCopy) c = await (loaded = config());
    return doorOrigin(pagesCopy, c);
  };

  if (!capOk) status(NEEDS_CARD_TEXT);
  const form = $("#scan");
  if (!form) return;
  let busy = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!capOk || busy) return;
    busy = true;
    const pin = String(form.elements?.namedItem("pin")?.value ?? "").trim();
    const drill = form.elements?.namedItem("drill")?.checked === true;
    const running = tap({ door, post: (origin) => postScan(env.fetch, origin, { cap, pin, drill }, clock), showTree: () => hide("#tree", false), clock });
    // A tap starts clean: the tree comes back by this tap's own timer or answer, never left over from an earlier tap.
    hide("#tree", true);
    hide("#trying", false);
    const button = form.querySelector("button");
    if (button) button.disabled = true;
    status("Paging everyone on call…");
    const r = await running.catch(() => ({ ...NO_ANSWER, origin: null, sent: true }));
    busy = false;
    if (button) button.disabled = false;
    hide("#trying", true);
    if (r.status === 200 && r.body?.token) {
      hide("#tree", true);
      status(`Everyone on call has been paged (incident ${r.body.incident_id}). Opening it…`);
      env.assign(`${r.origin}/drill#t=${r.body.token}`);
      return;
    }
    if (retryable(r.status)) hide("#tree", false);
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
