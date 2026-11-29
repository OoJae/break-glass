/**
 * /drill as the door serves it: the M1 testids, the access strip first, nothing inline or external (the CSP forbids
 * both), and no browser module that parses markup.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/ui/server.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-ui-page-"));
const PUBLIC = join(import.meta.dir, "../src/ui/public");

let server: ReturnType<typeof startServer>;
let html = "";
let headers: Headers;
beforeAll(async () => {
  server = startServer({ port: 0 });
  const res = await fetch(`http://localhost:${server.port}/drill`);
  expect(res.status).toBe(200);
  headers = res.headers;
  html = await res.text();
});
afterAll(() => server.stop(true));

describe("/drill", () => {
  test("has the 12 panels BUILD_SPEC §5 W4 requires, with the access strip first", () => {
    const ids = [...html.matchAll(/data-testid="([a-z]+)"/g)].map((m) => m[1]);
    const required = ["access", "computers", "phones", "timeline", "decisions", "airlock", "proof", "bill", "logistics", "ask", "resolve", "charts"];
    expect([...ids].sort()).toEqual([...required].sort());
    expect(ids[0]).toBe("access");
    expect(html).toContain("Who can open the binder right now");
    for (const id of required) expect(html).toMatch(new RegExp(`data-testid="${id}"[^>]*>\\s*<h2>[^<]+</h2>\\s*<div data-body`));
  });

  test("the start form's hint names no demo length: the door's demo max age is set per door (BG_DEMO_MAX_AGE_S), not here (SEC-50)", () => {
    const hint = /<p class="hint">([^<]*)<\/p>/.exec(html)?.[1] ?? "";
    expect(hint).toContain("The demo PIN is 4242.");
    expect(hint).toContain("One demo runs at a time");
    expect(hint).not.toMatch(/[0-9]+ (minutes?|min|seconds?|s)\b/);
  });

  test("is HTML with no-store, no-referrer and a strict CSP", () => {
    expect(headers.get("content-type")).toContain("text/html");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("content-security-policy")).toContain("default-src 'self'");
  });

  test("loads only same-origin module scripts and has no inline script or style", () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/type="module"/);
      expect(attrs).toMatch(/src="\/js\/[a-z-]+\.js"/);
      expect(body!.trim()).toBe("");
    }
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
  });

  test("its scripts and stylesheet are served", async () => {
    for (const path of ["/js/drill.js", "/js/render.js", "/js/store.js", "/js/contract.js", "/js/view.js", "/js/charts.js", "/vendor/uqr.mjs", "/css/drill.css", "/favicon.svg"]) {
      const res = await fetch(`http://localhost:${server.port}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toMatch(path.endsWith(".css") ? /text\/css/ : path.endsWith(".svg") ? /image\/svg/ : /javascript/);
    }
  });
});

describe("browser modules", () => {
  const files = [...readdirSync(join(PUBLIC, "js")).map((f) => join(PUBLIC, "js", f)), join(PUBLIC, "vendor", "uqr.mjs")].filter((f) => /\.m?js$/.test(f));

  test("none of them parses markup or evaluates strings", () => {
    expect(files.length).toBeGreaterThan(4);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "setAttribute(\"style\"", "srcdoc"]) {
        expect({ file: f, banned, found: src.includes(banned) }).toEqual({ file: f, banned, found: false });
      }
    }
  });

  test("they import only each other and the vendored QR module", () => {
    for (const f of files) {
      for (const m of readFileSync(f, "utf8").matchAll(/^import\s.*?from\s+"([^"]+)"/gm)) expect(m[1]).toMatch(/^\.\.?\/(vendor\/uqr\.mjs|[a-z-]+\.js)$/);
    }
  });
});
