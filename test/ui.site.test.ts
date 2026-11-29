/**
 * M3 and M4: the link pages the door serves (phone, label, ack and verdict confirm, info, the scan page), and site/
 * (the GitHub Pages fallback: the scan page with 911 first, config.json, and the replay page with its synthetic replay).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V, validateReplay, type PageView, type ReplayFile } from "../src/shared/contracts.ts";
import { pathToken } from "../src/ui/public/js/net.js";
import { labelQuestion, renderInbox, renderLabelItem, sync } from "../src/ui/public/js/render.js";
import { RETRY_DELAYS_MS, TREE_AFTER_MS, retryable, scanError, scanWithRetries } from "../src/ui/public/js/scan.js";
import * as siteStore from "../src/ui/public/js/store.js";
import { syntheticDeck } from "../src/ui/fake-door.ts";
import { startServer } from "../src/ui/server.ts";
import { SITE_SHARED, siteIndex } from "../src/ui/site-files.ts";
import { allElements, doc, fakeDocument, type FakeElement } from "./ui.helpers.test.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-ui-site-"));
const ROOT = join(import.meta.dir, "..");
const PUBLIC = join(ROOT, "src/ui/public");
const SITE = join(ROOT, "site");
const read = (path: string) => readFileSync(path, "utf8");
const TOKEN = "aaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** Every page: module scripts from its own origin only, nothing inline, no event-handler attributes. */
function expectSelfContained(html: string, name: string) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  expect({ name, scripts: scripts.length > 0 }).toEqual({ name, scripts: true });
  for (const [, attrs, body] of scripts) {
    expect({ name, attrs }).toEqual({ name, attrs: expect.stringMatching(/type="module"/) });
    expect(attrs).not.toMatch(/src="(https?:)?\/\//);
    expect(body!.trim()).toBe("");
  }
  expect(html).not.toMatch(/<style\b/);
  expect(html).not.toMatch(/\sstyle=/);
  expect(html).not.toMatch(/\son[a-z]+=/);
  expect(html).not.toMatch(/(src|href)="(https?:)?\/\/(?!.*tel:)/);
  expect(html).not.toMatch(/http-equiv="refresh"/i);
}

function mountAll(nodes: ReturnType<typeof renderInbox>): FakeElement {
  const root = fakeDocument.createElement("div");
  sync(root as unknown as Element, nodes, doc);
  return root;
}

describe("the pages behind links (M3)", () => {
  let server: ReturnType<typeof startServer>;
  let base = "";
  beforeAll(() => {
    server = startServer({ port: 0 });
    base = `http://localhost:${server.port}`;
  });
  afterAll(() => server.stop(true));

  const pages: Array<[string, string]> = [
    [`/phone/${TOKEN}`, "phone.js"],
    [`/label/${TOKEN}`, "label.js"],
    [`/a/${TOKEN}`, "confirm.js"],
    [`/q/${TOKEN}?v=yes`, "confirm.js"],
    [`/i/${TOKEN}`, "info.js"],
    ["/", "scan.js"],
  ];
  for (const [path, script] of pages) {
    test(`GET ${path.split("/")[1] || "/"} serves its page, self-contained, with the strict headers`, async () => {
      const res = await fetch(base + path, { redirect: "manual" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const html = await res.text();
      expect(html).toContain(script);
      expectSelfContained(html, path);
    });
  }

  test("the confirm pages hold no form and change nothing on load: their only POST is a button's click (I-33)", () => {
    for (const name of ["ack.html", "verdict.html"]) {
      const html = read(join(PUBLIC, name));
      expect(html).not.toMatch(/<form\b/);
      expect(html).toContain('data-kind="');
    }
    const js = read(join(PUBLIC, "js/confirm.js"));
    const sends = [...js.matchAll(/api\("POST"/g)].length;
    expect(sends).toBe(2);
    expect(js).toMatch(/addEventListener\("click"/);
  });

  test("every module a page loads is served", async () => {
    for (const f of readdirSync(join(PUBLIC, "js")).filter((x) => x.endsWith(".js"))) {
      const res = await fetch(`${base}/js/${f}`);
      expect({ f, status: res.status }).toEqual({ f, status: 200 });
    }
    for (const f of ["base.css", "page.css", "drill.css"]) expect((await fetch(`${base}/css/${f}`)).status).toBe(200);
  });

  test("pathToken takes the token from a link page's path, and nothing else", () => {
    expect(pathToken(`/phone/${TOKEN}`)).toBe(TOKEN);
    expect(pathToken(`/q/${TOKEN}`)).toBe(TOKEN);
    expect(pathToken("/phone/not-a-token")).toBeNull();
    expect(pathToken("/drill")).toBeNull();
  });

  test("the phone inbox: newest first, Ack only on an unacked page that carries an ack link", () => {
    const page = (n: number, patch: Partial<PageView>): PageView => ({ page_id: `p-800123-00${n}`, incident_id: "800123", role: "aunt", template_id: "notify_relative", text: `DRILL · page ${n}`, backend: "webphones", priority: 0, drill: true, sent_at: `2026-11-29T08:0${n}:00Z`, acked_at: null, escalated: false, ...patch });
    const root = mountAll(renderInbox([page(1, { template_id: "incident_open" }), page(2, {}), page(3, { template_id: "escalation", acked_at: "2026-11-29T08:04:00Z" }), page(4, { template_id: "on_call_changed" })], { tz: "America/Chicago" }));
    const items = allElements(root).filter((e) => e.localName === "li");
    expect(items.map((li) => li.getAttribute("data-key"))).toEqual(["p-800123-004", "p-800123-003", "p-800123-002", "p-800123-001"]);
    expect(items.map((li) => allElements(li).some((e) => e.getAttribute("data-action") === "ack"))).toEqual([true, false, false, true]);
    expect(mountAll(renderInbox([])).textContent).toContain("No page yet.");
  });

  test("the label page is blind: a deck item shows the night and the question, never a probability", () => {
    const deck = syntheticDeck();
    expect(labelQuestion("notify_relative")).toBe("Would you want the agent to tell the rest of the family tonight?");
    expect(labelQuestion("tell_employer")).toBe("Would you want the agent to remind you to tell the patient's employer?");
    const root = mountAll(renderLabelItem(deck.items[1]!, { index: 1, total: deck.items.length, busy: false }));
    const text = root.textContent;
    expect(text).toContain("Item 2 of 5");
    expect(text).toContain("Tuesday 19:30");
    expect(text).toContain("a pharmacy tonight, an overnight bag");
    expect(text).not.toMatch(/\b0\.[0-9]+\b/);
    expect(allElements(root).filter((e) => e.getAttribute("data-action") === "label").map((b) => b.getAttribute("data-label"))).toEqual(["yes", "no", "skip"]);
  });
});

describe("the scan page (M4)", () => {
  test("911 comes before the PIN form, then the binder link; the capability is read from #c=", () => {
    for (const html of [read(join(SITE, "index.html")), read(join(PUBLIC, "index.html"))]) {
      const tel = html.indexOf('href="tel:911"');
      const form = html.indexOf("<form");
      expect(tel).toBeGreaterThan(-1);
      expect(form).toBeGreaterThan(tel);
      expect(html.indexOf('id="binder"')).toBeLessThan(form);
      expect(html).toContain("This is a drill");
      expectSelfContained(html, "index.html");
    }
    expect(read(join(PUBLIC, "js/scan.js"))).toContain('get("c")');
  });

  test("retries after 1, 2 and 4 s on no answer or a 5xx; a 4xx is final; the phone tree after 10 s", async () => {
    expect([...RETRY_DELAYS_MS]).toEqual([1000, 2000, 4000]);
    expect(TREE_AFTER_MS).toBe(10_000);
    const run = async (answers: number[]) => {
      const slept: number[] = [];
      let tries = 0;
      const last = await scanWithRetries(
        async () => ({ status: answers[Math.min(tries++, answers.length - 1)]!, body: null }),
        async (ms) => void slept.push(ms),
      );
      return { tries, slept, status: last.status };
    };
    expect(await run([0])).toEqual({ tries: 4, slept: [1000, 2000, 4000], status: 0 });
    expect(await run([503, 200])).toEqual({ tries: 2, slept: [1000], status: 200 });
    expect(await run([401])).toEqual({ tries: 1, slept: [], status: 401 });
    expect(retryable(0) && retryable(502) && !retryable(423) && !retryable(200)).toBe(true);
    expect(scanError(401, { error: "bad_pin", tries_left: 2 })).toBe("That PIN is not right. 2 tries left.");
    expect(scanError(423, { error: "locked" })).toContain("locked for an hour");
  });
});

describe("site/ (M4)", () => {
  test("the Pages copy keeps the scan page for offline use: the worker holds exactly the page's own files", () => {
    const sw = read(join(SITE, "sw.js"));
    const shell = JSON.parse(/const SHELL = (\[[^\]]*\])/.exec(sw)![1]!.replaceAll("'", '"')) as string[];
    const html = read(join(SITE, "index.html"));
    const refs = [...html.matchAll(/(?:href|src)="([^"#:]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(2);
    for (const r of refs) expect(shell).toContain(r);
    expect(shell).toContain("config.json");
    expect(shell).toContain("index.html");
    expect(sw).toContain('e.request.method !== "GET"');
    expect(sw).toContain("url.origin !== self.location.origin");
    const scan = read(join(PUBLIC, "js/scan.js"));
    expect(scan).toMatch(/if \(!document\.body\.dataset\.config \|\| !\("serviceWorker" in navigator\)\) return;/);
    expect(read(join(PUBLIC, "index.html"))).not.toContain("data-config");
  });

  test("config.json passes V.siteConfig", () => {
    const checked = V.siteConfig.check(JSON.parse(read(join(SITE, "config.json"))));
    expect(checked.issues).toEqual([]);
  });

  test("the site's shared files are byte-identical to the ones the door serves", () => {
    for (const f of SITE_SHARED) expect({ f, same: read(join(SITE, f)) === read(join(PUBLIC, f)), fix: "bun run src/ui/site-files.ts" }).toEqual({ f, same: true, fix: "bun run src/ui/site-files.ts" });
    expect(read(join(SITE, "index.html"))).toBe(siteIndex(read(join(PUBLIC, "index.html"))));
    expect(read(join(SITE, "index.html"))).toContain('<body data-config="config.json">');
    const imported = [...read(join(SITE, "js/replay.js")).matchAll(/from\s+"\.\/([a-z]+\.js)"/g)].map((m) => `js/${m[1]}`);
    for (const f of imported) expect(SITE_SHARED as readonly string[]).toContain(f);
  });

  test("replay.html has the drill page's panels (no charts), module scripts of its own origin only", () => {
    const html = read(join(SITE, "replay.html"));
    expectSelfContained(html, "replay.html");
    const ids = [...html.matchAll(/data-testid="([a-z]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["access", "computers", "phones", "resolve", "timeline", "decisions", "proof", "airlock", "ask", "logistics", "bill"]);
    for (const m of read(join(SITE, "js/replay.js")).matchAll(/^import\s.*?from\s+"([^"]+)"/gm)) expect(m[1]).toMatch(/^\.\/[a-z]+\.js$/);
  });

  // site/js/store.js is byte-identical to the door's store (tested above), so the door's copy stands in for it here.
  test("the published synthetic replay validates as a demo, says it is synthetic, and replays to the end", () => {
    const file = JSON.parse(read(join(SITE, "replays/synthetic.json"))) as ReplayFile;
    expect(validateReplay(file, (id) => id === file.incident_id)).toEqual([]);
    expect(file.label).toContain("synthetic");
    expect(file.events[0]).toMatchObject({ type: "banner", text: expect.stringContaining("synthetic") });
    const s = siteStore.createState();
    for (const e of file.events) siteStore.applyEvent(s, e);
    expect(s.refusals).toEqual([]);
    expect(s.incidents.get(file.incident_id)?.state).toBe("resolved");
    expect(siteStore.accessModel(s, file.incident_id, Date.now()).window?.to).not.toBeNull();
    expect(siteStore.resolveModel(s, file.incident_id, Date.now()).postmortem?.box_writes_outside_window).toBe(0);
    expect(JSON.stringify(file)).not.toMatch(/"text":"[^"]*:\/\//);
  });
});
