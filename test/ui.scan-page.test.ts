/**
 * The scan page as it runs: scan.js's boot() on a stand-in page made from index.html's markup, with a scripted fetch and
 * a virtual clock. R1: a POST the door is still answering is never sent again. R3: a tap starts with the phone tree
 * hidden, and the tree's heading is true whenever it shows. R4: an index.html from another release (a cached copy)
 * never stops a tap.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCAN_TIMEOUT_MS, boot } from "../src/ui/public/js/scan.js";
import { virtualClock, type VirtualClock } from "./ui.helpers.test.ts";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const CAP = "c".repeat(22);
const TOKEN = "aaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SCANNED = { incident_id: "800123", state: "paging", token: TOKEN };

/** site/index.html before commit 45897e4: no #trying, #tree-plain or #tree-binder. A browser may still hold it. */
const OLD_INDEX = `<!doctype html>
<html lang="en">
<head>
  <script type="module" src="js/scan.js"></script>
</head>
<body data-config="config.json">
  <main class="page">
    <h1 id="family">Break Glass</h1>
    <a class="call911" href="tel:911">Call 911 first</a>
    <a id="binder" class="binder-link" hidden>Open the family binder in Box</a>
    <form id="scan" class="pin-form" autocomplete="off">
      <label for="pin">Family PIN</label>
      <input id="pin" name="pin" inputmode="numeric" pattern="[0-9]*" minlength="4" maxlength="8" required>
      <label class="drill"><input type="checkbox" name="drill"> This is a drill</label>
      <button type="submit" class="primary">Page everyone on call</button>
    </form>
    <p id="status" class="status" role="status"></p>
    <div id="tree" class="tree" role="alert" hidden>
      <p><strong>The door has not answered.</strong> Call 911 if you have not. Then call the people on the family's plan yourself, in order: the binder link above has the plan.</p>
      <p class="note">This page keeps trying in the background.</p>
    </div>
  </main>
</body>
</html>`;

type SubmitEvent = { preventDefault(): void };

/** One element of a stand-in page: its attributes (hidden reflects one), text, a control's value, submit listeners. */
class Stub {
  textContent = "";
  value = "";
  checked = false;
  disabled = false;
  elements?: { namedItem(name: string): Stub | null };
  button: Stub | null = null;
  readonly submits: Array<(e: SubmitEvent) => unknown> = [];
  constructor(
    readonly tag: string,
    readonly attrs: Map<string, string>,
  ) {}
  get hidden(): boolean {
    return this.attrs.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }
  get dataset(): Record<string, string> {
    const d: Record<string, string> = {};
    for (const [k, v] of this.attrs) if (k.startsWith("data-")) d[k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
    return d;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  querySelector(sel: string): Stub | null {
    return sel === "button" ? this.button : null;
  }
  addEventListener(type: string, fn: (e: SubmitEvent) => unknown) {
    if (type === "submit") this.submits.push(fn);
  }
}

/** The page's elements from its markup: those with an id, the form's named inputs and its button. */
function stubPage(html: string) {
  const ids = new Map<string, Stub>();
  const names = new Map<string, Stub>();
  let body: Stub | null = null;
  let button: Stub | null = null;
  for (const m of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    const attrs = new Map<string, string>();
    for (const a of m[2]!.matchAll(/([a-z][a-z0-9-]*)(?:="([^"]*)")?/g)) attrs.set(a[1]!, a[2] ?? "");
    const el = new Stub(m[1]!, attrs);
    if (el.tag === "body") body = el;
    if (el.tag === "button") button ??= el;
    if (attrs.has("id")) ids.set(attrs.get("id")!, el);
    if (el.tag === "input" && attrs.has("name")) names.set(attrs.get("name")!, el);
  }
  const form = ids.get("scan");
  if (form) {
    form.elements = { namedItem: (n) => names.get(n) ?? null };
    form.button = button;
  }
  return {
    document: { body, querySelector: (sel: string) => (sel.startsWith("#") ? (ids.get(sel.slice(1)) ?? null) : null) },
    el: (id: string) => ids.get(id) ?? null,
    button: () => button,
    /** Type the PIN, set the drill box, submit. Resolves when the page has handled the tap's answer. */
    tap(pin: string, drill = false): Promise<unknown> {
      names.get("pin")!.value = pin;
      const box = names.get("drill");
      if (box) box.checked = drill;
      expect(form!.submits.length).toBe(1);
      return Promise.resolve(form!.submits[0]!({ preventDefault: () => {} }));
    },
  };
}

type Answer = { after: number; status: number; body?: unknown } | "hang" | "network";

/** A fetch that answers from a script (by URL and how many times that URL was asked before) on the virtual clock. */
function stubFetch(clock: VirtualClock, script: (url: string, n: number) => Answer) {
  const calls: Array<{ at: number; url: string; method: string; body: unknown }> = [];
  const aborts: Array<{ at: number; url: string }> = [];
  const fetch = (url: string, init: RequestInit): Promise<Response> => {
    const n = calls.filter((c) => c.url === url).length;
    calls.push({ at: clock.now(), url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : null });
    const a = script(url, n);
    return new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        aborts.push({ at: clock.now(), url });
        reject(new DOMException("aborted", "AbortError"));
      });
      if (a === "hang") return;
      if (a === "network") return reject(new TypeError("Failed to fetch"));
      clock.after(a.after, () => resolve(Response.json(a.body ?? null, { status: a.status })));
    });
  };
  return { fetch, calls, aborts, posts: () => calls.filter((c) => c.method === "POST") };
}

function start(html: string, script: (url: string, n: number) => Answer, hash = `#c=${CAP}`) {
  const clock = virtualClock();
  const page = stubPage(html);
  const net = stubFetch(clock, script);
  const opened: string[] = [];
  boot({ document: page.document, hash, fetch: net.fetch, assign: (url) => void opened.push(url), clock });
  return { clock, page, net, opened, status: () => page.el("status")?.textContent ?? null };
}

const DOOR_INDEX = read("src/ui/public/index.html");
const SITE_INDEX = read("site/index.html");

describe("the scan page's tries (R1)", () => {
  test("the door's copy: a scan the door answers after 7 s goes once, and the page opens its incident", async () => {
    const s = start(DOOR_INDEX, () => ({ after: 7000, status: 200, body: SCANNED }));
    const tapped = s.page.tap(" 1234 ", true);
    expect(s.page.el("trying")!.hidden).toBe(false);
    expect(s.page.button()!.disabled).toBe(true);
    expect(s.status()).toBe("Paging everyone on call…");
    await s.clock.run(200_000);
    await tapped;
    expect(s.net.posts()).toEqual([{ at: 0, url: "/api/scan", method: "POST", body: { cap: CAP, pin: "1234", drill: true } }]);
    expect(s.net.aborts).toEqual([]);
    expect(s.opened).toEqual([`/drill#t=${TOKEN}`]);
    expect(s.page.el("tree")!.hidden).toBe(true);
    expect(s.status()).toBe("Everyone on call has been paged (incident 800123). Opening it…");
  });

  test("a wrong PIN the door answers after 6 s uses one try, and the page says so", async () => {
    const s = start(DOOR_INDEX, () => ({ after: 6000, status: 401, body: { error: "bad_pin", tries_left: 4 } }));
    const tapped = s.page.tap("0000");
    await s.clock.run(200_000);
    await tapped;
    expect(s.net.posts().map((p) => p.at)).toEqual([0]);
    expect(s.status()).toBe("That PIN is not right. 4 tries left.");
    expect(s.opened).toEqual([]);
    expect(s.page.el("tree")!.hidden).toBe(true);
    expect(s.page.el("trying")!.hidden).toBe(true);
    expect(s.page.button()!.disabled).toBe(false);
  });

  test("a door that never answers: each POST waits SCAN_TIMEOUT_MS before the next, the tree shows at 10 s, and the page says so at the end", async () => {
    const s = start(DOOR_INDEX, () => "hang");
    const tapped = s.page.tap("1234", true);
    await s.clock.run(9_999);
    expect(s.page.el("tree")!.hidden).toBe(true);
    await s.clock.run(10_000);
    expect(s.page.el("tree")!.hidden).toBe(false);
    expect(s.page.el("trying")!.hidden).toBe(false);
    await s.clock.run(400_000);
    await tapped;
    const t = SCAN_TIMEOUT_MS;
    expect(s.net.posts().map((p) => p.at)).toEqual([0, t + 1000, 2 * t + 3000, 3 * t + 7000]);
    expect(s.net.aborts.map((a) => a.at)).toEqual([t, 2 * t + 1000, 3 * t + 3000, 4 * t + 7000]);
    expect(s.status()).toBe("The door did not answer.");
    expect(s.page.el("tree")!.hidden).toBe(false);
    expect(s.page.el("trying")!.hidden).toBe(true);
    expect(s.page.button()!.disabled).toBe(false);
  });

  test("the Pages copy: each config.json try gives up after 5 s, and the POST goes once to config.json's door", async () => {
    const config = { door_url: "https://door.example/", family_label: "Demo Family", box_binder_url: "https://app.box.com/folder/123" };
    const s = start(SITE_INDEX, (url, n) => (url === "config.json" ? (n === 0 ? "hang" : { after: 100, status: 200, body: config }) : { after: 7000, status: 200, body: SCANNED }));
    await s.clock.run(6_100);
    expect(s.net.calls.map((c) => `${c.url} at ${c.at}`)).toEqual(["config.json at 0", "config.json at 6000"]);
    expect(s.net.aborts).toEqual([{ at: 5000, url: "config.json" }]);
    expect(s.page.el("family")!.textContent).toBe("Break Glass · Demo Family");
    expect(s.page.el("binder")!.hidden).toBe(false);
    expect(s.page.el("binder")!.attrs.get("href")).toBe("https://app.box.com/folder/123");
    expect([s.page.el("tree-plain")!.hidden, s.page.el("tree-binder")!.hidden]).toEqual([true, false]);
    const tapped = s.page.tap("1234", true);
    await s.clock.run(100_000);
    await tapped;
    expect(s.net.posts().map((p) => `${p.url} at ${p.at}`)).toEqual(["https://door.example/api/scan at 6100"]);
    expect(s.opened).toEqual([`https://door.example/drill#t=${TOKEN}`]);
  });
});

describe("the phone tree (R3)", () => {
  test("its heading holds whenever it shows: nobody is told the door is silent when it answered", () => {
    for (const html of [DOOR_INDEX, SITE_INDEX]) {
      const tree = /<div id="tree"[^>]*>([\s\S]*?)<\/div>/.exec(html)![1]!;
      expect(tree).toContain("<strong>The people on call may not have been paged.</strong> Call 911 if you have not.");
      expect(tree).not.toMatch(/has not answered|did not answer/);
    }
  });

  test("a new tap starts with the tree hidden; it comes back only by that tap's own timer or a retryable answer", async () => {
    // First tap: the door never answers (4 tries). Second: a fast 401. Third: 503 on every try.
    const s = start(DOOR_INDEX, (_url, n) => (n < 4 ? "hang" : n === 4 ? { after: 2000, status: 401, body: { error: "bad_pin", tries_left: 3 } } : { after: 100, status: 503, body: { error: "not_available" } }));
    let tapped = s.page.tap("1234");
    await s.clock.run(200_000);
    await tapped;
    expect([s.page.el("tree")!.hidden, s.status()]).toEqual([false, "The door did not answer."]);

    tapped = s.page.tap("0000");
    expect([s.page.el("tree")!.hidden, s.status()]).toEqual([true, "Paging everyone on call…"]);
    await s.clock.run(205_000);
    await tapped;
    expect([s.page.el("tree")!.hidden, s.status()]).toEqual([true, "That PIN is not right. 3 tries left."]);

    tapped = s.page.tap("1234");
    expect(s.page.el("tree")!.hidden).toBe(true);
    await s.clock.run(300_000);
    await tapped;
    expect(s.net.posts().slice(5).map((p) => p.at)).toEqual([205_000, 206_100, 208_200, 212_300]);
    expect([s.page.el("tree")!.hidden, s.status()]).toEqual([false, "The door has no family set up."]);
  });
});

describe("a page from another release (R4)", () => {
  test("index.html from before 45897e4 still pages: the POST goes at the tap, the tree at 10 s, and a 200 opens the incident", async () => {
    const config = { door_url: "https://door.example", box_binder_url: "https://app.box.com/folder/123" };
    const s = start(OLD_INDEX, (url) => (url === "config.json" ? { after: 0, status: 200, body: config } : { after: 12_000, status: 200, body: SCANNED }));
    for (const id of ["trying", "tree-plain", "tree-binder"]) expect(s.page.el(id)).toBeNull();
    await s.clock.run(100);
    expect(s.page.el("binder")!.hidden).toBe(false);
    const tapped = s.page.tap("1234", true);
    await s.clock.run(100);
    expect(s.net.posts().map((p) => `${p.url} at ${p.at}`)).toEqual(["https://door.example/api/scan at 100"]);
    await s.clock.run(10_100);
    expect(s.page.el("tree")!.hidden).toBe(false);
    await s.clock.run(100_000);
    await tapped;
    expect(s.net.posts()).toHaveLength(1);
    expect(s.opened).toEqual([`https://door.example/drill#t=${TOKEN}`]);
    expect(s.page.el("tree")!.hidden).toBe(true);
    expect(s.status()).toBe("Everyone on call has been paged (incident 800123). Opening it…");
  });

  test("a page with nothing but the form still pages and opens the incident", async () => {
    const bare = `<body data-config="config.json"><form id="scan"><input name="pin"><button type="submit">Page</button></form></body>`;
    const s = start(bare, (url) => (url === "config.json" ? { after: 0, status: 200, body: { door_url: "https://door.example", family_label: "X", box_binder_url: "https://app.box.com/f" } } : { after: 500, status: 200, body: SCANNED }));
    const tapped = s.page.tap("1234");
    await s.clock.run(100_000);
    await tapped;
    expect(s.net.posts().map((p) => p.body)).toEqual([{ cap: CAP, pin: "1234", drill: false }]);
    expect(s.opened).toEqual([`https://door.example/drill#t=${TOKEN}`]);
  });

  test("without the card's capability a tap sends nothing, and the page says why", async () => {
    const s = start(DOOR_INDEX, () => ({ after: 0, status: 200, body: SCANNED }), "#c=short");
    expect(s.status()).toContain("This page needs the link from the fridge card");
    const tapped = s.page.tap("1234");
    await s.clock.run(100_000);
    await tapped;
    expect(s.net.calls).toEqual([]);
    expect(s.opened).toEqual([]);
  });
});
