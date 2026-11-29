/**
 * site/sw.js, run on a stand-in worker scope (CacheStorage, fetch, Request) at a Pages-like base URL. The kept copy of
 * the scan page must be one release, whole (R4): an old index.html beside a new scan.js stopped a tap.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITE_COPY_COMMAND, SITE_ROOT, SW_CODE, SW_RELEASE_RE, swRelease } from "./ui.site-files.test.ts";

const SW = readFileSync(join(SITE_ROOT, "sw.js"), "utf8");
const BASE = "https://pages.example/break-glass/";
const P = (f: string) => new URL(f, BASE).pathname;
type Kept = { status: number; body: string };
type Net = (path: string) => Kept | "down";

/** A release on the server: every file's body names the release and the path; `down` paths do not answer. */
const release =
  (tag: string, down: string[] = []): Net =>
  (path) =>
    down.includes(path) ? "down" : { status: 200, body: `${tag}:${path}` };

/** Run sw.js against a stand-in scope. `stores` is the browser's CacheStorage (shared by workers of one origin). */
function runWorker(src: string, net: () => Net, stores = new Map<string, Map<string, Kept>>()) {
  const handlers = new Map<string, (e: unknown) => void>();
  const pathOf = (r: Request | string) => new URL(typeof r === "string" ? r : r.url, BASE).pathname;
  const fetchFn = async (r: Request | string) => {
    const a = net()(pathOf(r));
    if (a === "down") throw new TypeError("Failed to fetch");
    return new Response(a.body, { status: a.status });
  };
  const store = (name: string) => {
    let s = stores.get(name);
    if (!s) stores.set(name, (s = new Map()));
    return s;
  };
  const cache = (name: string) => ({
    // All or nothing, as Cache.addAll is.
    async addAll(reqs: Array<Request | string>) {
      const got: Array<[string, Kept]> = [];
      for (const r of reqs) {
        const res = await fetchFn(r);
        if (!res.ok) throw new TypeError(`addAll: ${res.status}`);
        got.push([pathOf(r), { status: res.status, body: await res.text() }]);
      }
      for (const [k, v] of got) store(name).set(k, v);
    },
    async put(r: Request | string, res: Response) {
      store(name).set(pathOf(r), { status: res.status, body: await res.text() });
    },
    async match(r: Request | string) {
      const v = stores.get(name)?.get(pathOf(r));
      return v ? new Response(v.body, { status: v.status }) : undefined;
    },
  });
  const caches = {
    open: async (name: string) => (store(name), cache(name)),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    async match(r: Request | string) {
      for (const name of stores.keys()) {
        const m = await cache(name).match(r);
        if (m) return m;
      }
      return undefined;
    },
  };
  const scope = {
    location: { href: `${BASE}sw.js`, origin: new URL(BASE).origin },
    addEventListener: (type: string, fn: (e: unknown) => void) => void handlers.set(type, fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  class ScopedRequest extends Request {
    constructor(url: string, init?: RequestInit) {
      super(new URL(url, BASE).href, init);
    }
  }
  // The network wait never fires here: the stand-in network answers or fails at once.
  new Function("self", "caches", "fetch", "Request", "setTimeout", src)(scope, caches, fetchFn, ScopedRequest, () => 0);
  const lifecycle = async (type: string) => {
    let done: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ waitUntil: (p: Promise<unknown>) => void (done = p) });
    await done;
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return {
    stores,
    install: () => lifecycle("install"),
    activate: () => lifecycle("activate"),
    /** A page's GET through the worker: the body it gets, "error", or "passthrough" when the worker stays out of it. */
    async get(url: string): Promise<string> {
      let answer: Promise<Response> | null = null;
      handlers.get("fetch")!({ request: new Request(new URL(url, BASE).href), respondWith: (p: Promise<Response>) => void (answer = p) });
      if (!answer) return "passthrough";
      const res: Response = await answer;
      await settle();
      return res.type === "error" ? "error" : await res.text();
    },
    kept: (name: string) => Object.fromEntries([...(stores.get(name) ?? [])].map(([k, v]) => [k, v.body])),
  };
}

const CACHE = `break-glass-scan-${SW_RELEASE_RE.exec(SW)?.[1]}`;
const SHELL_PATHS = ["./", "index.html", "favicon.svg", "config.json", "css/base.css", "css/page.css", "js/scan.js"].map(P);

describe("site/sw.js (R4)", () => {
  test("its release names the shell's code as it is now", () => {
    expect({ release: SW_RELEASE_RE.exec(SW)?.[1] ?? null, fix: SITE_COPY_COMMAND }).toEqual({ release: swRelease(), fix: SITE_COPY_COMMAND });
    for (const f of SW_CODE) expect(SW).toContain(`"${f}"`);
  });

  test("the kept copy stays one release, whole: a network answer never replaces a kept code file; config.json is refreshed", async () => {
    let net = release("r1");
    const w = runWorker(SW, () => net);
    await w.install();
    await w.activate();
    expect([...w.stores.keys()]).toEqual([CACHE]);
    expect(Object.keys(w.kept(CACHE)).sort()).toEqual([...SHELL_PATHS].sort());

    // Release r2 is out but this worker is still r1's, and the network drops scan.js: the page gets what answers.
    net = release("r2", [P("js/scan.js")]);
    expect(await w.get("index.html")).toBe(`r2:${P("index.html")}`);
    expect(await w.get("js/scan.js")).toBe(`r1:${P("js/scan.js")}`);
    expect(await w.get("config.json")).toBe(`r2:${P("config.json")}`);

    // Offline later: r1's code, whole, beside the newest config.json.
    net = () => "down";
    const offline = Object.fromEntries(await Promise.all(["./", "index.html", "js/scan.js", "css/page.css", "config.json"].map(async (f) => [f, await w.get(f)])));
    expect(offline).toEqual({
      "./": `r1:${P("./")}`,
      "index.html": `r1:${P("index.html")}`,
      "js/scan.js": `r1:${P("js/scan.js")}`,
      "css/page.css": `r1:${P("css/page.css")}`,
      "config.json": `r2:${P("config.json")}`,
    });
    // Nothing else goes through it: the door's scan POST target, other pages, other origins.
    expect(await w.get("replay.html")).toBe("passthrough");
    expect(await w.get("https://door.example/api/scan")).toBe("passthrough");
  });

  test("a new release installs whole into its own cache, and its activate drops only the scan page's older caches", async () => {
    const stores = new Map<string, Map<string, Kept>>([["someone-else", new Map([["/x", { status: 200, body: "x" }]])]]);
    const w1 = runWorker(SW, () => release("r1"), stores);
    await w1.install();
    await w1.activate();
    const next = SW.replace(SW_RELEASE_RE, 'const RELEASE = "ffffffffffff";');
    const w2 = runWorker(next, () => release("r2"), stores);
    await w2.install();
    expect([...stores.keys()].sort()).toEqual([CACHE, "break-glass-scan-ffffffffffff", "someone-else"].sort());
    await w2.activate();
    expect([...stores.keys()].sort()).toEqual(["break-glass-scan-ffffffffffff", "someone-else"]);
    expect(new Set(Object.values(w2.kept("break-glass-scan-ffffffffffff")).map((b) => b.split(":")[0]))).toEqual(new Set(["r2"]));

    // An install whose network drops one file keeps nothing (that worker never takes over), and r2 stays whole.
    const w3 = runWorker(SW.replace(SW_RELEASE_RE, 'const RELEASE = "eeeeeeeeeeee";'), () => release("r3", [P("css/page.css")]), stores);
    expect(await w3.install().then(() => "installed", () => "failed")).toBe("failed");
    expect(w3.kept("break-glass-scan-eeeeeeeeeeee")).toEqual({});
    expect(new Set(Object.values(w2.kept("break-glass-scan-ffffffffffff")).map((b) => b.split(":")[0]))).toEqual(new Set(["r2"]));
  });
});
