// The Pages copy of the scan page, kept for offline use: after one visit, the page with 911, the binder link and the
// phone tree loads with no network. Network first, so a changed page or config.json wins whenever the network answers;
// the cache is only the fallback. Only the scan page's own files are kept; the scan POST goes to the door, never here.
const CACHE = "break-glass-scan-v1";
const SHELL = ["./", "index.html", "favicon.svg", "config.json", "css/base.css", "css/page.css", "js/scan.js"];
const KEPT = new Set(SHELL.map((p) => new URL(p, self.location.href).pathname));

self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin || !KEPT.has(url.pathname)) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          void caches.open(CACHE).then((c) => c.put(url.pathname, copy));
        }
        return res;
      })
      .catch(async () => (await caches.match(url.pathname)) ?? Response.error()),
  );
});
