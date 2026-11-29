// The scan page the fridge card's QR opens: <page>#c=<capability>. The door serves it at its root; the GitHub Pages
// copy (site/) reads the door's URL from config.json and POSTs across origins (the door allows the family's origins).
// Nothing here needs the network to show 911, the binder link or the phone-tree message, and the Pages copy keeps itself
// for offline use after one visit (site/sw.js). No imports, so the Pages copy stands alone.

/** Waits before the 2nd, 3rd and 4th tries (BUILD_SPEC §5 W4); after TREE_AFTER_MS without an answer, the phone tree. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000];
export const TREE_AFTER_MS = 10_000;
const CAPABILITY_RE = /^[A-Za-z0-9_-]{22}$/;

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

/** POST the scan, retrying after 1, 2 and 4 s. post(): one attempt, resolving to { status, body }. */
export async function scanWithRetries(post, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  let last = await post();
  for (const ms of RETRY_DELAYS_MS) {
    if (!retryable(last.status)) break;
    await sleep(ms);
    last = await post();
  }
  return last;
}

/** The Pages copy names its config file on <body data-config>; the door's own copy has none and posts to its origin. */
async function config() {
  const file = document.body.dataset.config;
  if (!file) return null;
  try {
    const res = await fetch(file, { cache: "no-store" });
    if (res.ok) return await res.json();
  } catch {
    /* offline: 911 and the phone tree still show */
  }
  return null;
}

function boot() {
  const $ = (sel) => document.querySelector(sel);
  const status = (text) => ($("#status").textContent = text);
  const cap = new URLSearchParams(location.hash.slice(1)).get("c");
  let door = "";

  // The first POST waits for config.json: on the Pages copy it names the door.
  const ready = config().then((c) => {
    if (!c) return;
    door = String(c.door_url).replace(/\/$/, "");
    if (c.family_label) $("#family").textContent = `Break Glass · ${c.family_label}`;
    if (typeof c.box_binder_url === "string" && c.box_binder_url.startsWith("https://")) {
      $("#binder").setAttribute("href", c.box_binder_url);
      $("#binder").hidden = false;
    }
  });

  if (!cap || !CAPABILITY_RE.test(cap)) status("This page needs the link from the fridge card (it ends in #c=…). You can still call 911 and the people on the plan.");

  $("#scan").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!cap || !CAPABILITY_RE.test(cap)) return;
    const form = e.currentTarget;
    const pin = form.elements.namedItem("pin").value.trim();
    const drill = form.elements.namedItem("drill").checked;
    form.querySelector("button").disabled = true;
    status("Paging everyone on call…");
    await ready;
    const tree = setTimeout(() => ($("#tree").hidden = false), TREE_AFTER_MS);
    const post = async () => {
      try {
        const res = await fetch(`${door}/api/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cap, pin, drill }) });
        return { status: res.status, body: await res.json().catch(() => null) };
      } catch {
        return { status: 0, body: null };
      }
    };
    const r = await scanWithRetries(post);
    clearTimeout(tree);
    form.querySelector("button").disabled = false;
    if (r.status === 200 && r.body?.token) {
      $("#tree").hidden = true;
      status(`Everyone on call has been paged (incident ${r.body.incident_id}). Opening it…`);
      location.assign(`${door}/drill#t=${r.body.token}`);
      return;
    }
    if (r.status === 0 || r.status >= 500) $("#tree").hidden = false;
    status(r.status === 0 ? "The door did not answer." : scanError(r.status, r.body));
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
