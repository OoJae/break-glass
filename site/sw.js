// The Pages copy of the scan page, kept for offline use: after one visit, the page with 911, the binder link and the
// phone tree loads with no network. Network first, so a changed page or config.json wins whenever the network answers
// within NETWORK_WAIT_MS; the cache is only the fallback. Only the scan page's own files are kept; the scan POST goes to the door, never here.
// The kept copy is one release, whole: this worker's install puts every file into a cache named for its release (all or
// nothing), and a network answer never replaces a kept code file, so the cache cannot hold one release's index.html
// beside another's scan.js. Only config.json, which is data, is refreshed from the network.
// RELEASE is a hash of the code files, set by `bun run test/ui.site-files.test.ts --write` (a test fails when it is stale):
// a changed file changes this file, so the browser installs a new worker, and with it the whole new release.
const RELEASE = "7e5b07d5f824";
const CACHE = `break-glass-scan-${RELEASE}`;
const SHELL = ["./", "index.html", "favicon.svg", "config.json", "css/base.css", "css/page.css", "js/scan.js"];
const DATA = "config.json";
const KEPT = new Set(SHELL.map((p) => new URL(p, self.location.href).pathname));
const DATA_PATH = new URL(DATA, self.location.href).pathname;
// A network that hangs counts as down after this long, so the kept copy answers before the page's own 5 s limit.
const NETWORK_WAIT_MS = 3000;
const network = (request) =>
  Promise.race([fetch(request), new Promise((_, reject) => setTimeout(() => reject(new Error("no answer")), NETWORK_WAIT_MS))]);

// Fresh from the server, past the browser's HTTP cache, so one install never mixes two releases either.
self.addEventListener("install", (e) =>
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL.map((p) => new Request(p, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  ),
);
// The release before this one goes; caches that are not the scan page's are left alone.
self.addEventListener("activate", (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n.startsWith("break-glass-scan-") && n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  ),
);

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin || !KEPT.has(url.pathname)) return;
  e.respondWith(
    network(e.request)
      .then((res) => {
        if (res.ok && url.pathname === DATA_PATH) {
          const copy = res.clone();
          void caches.open(CACHE).then((c) => c.put(url.pathname, copy));
        }
        return res;
      })
      .catch(async () => (await (await caches.open(CACHE)).match(url.pathname)) ?? Response.error()),
  );
});
