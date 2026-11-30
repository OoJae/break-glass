/**
 * src/ui/public/js/render.js: display text only ever becomes text nodes (escaped, never parsed), attributes and links
 * are allow-listed, sync() keeps keyed elements, and the M1 panels say what the spec says.
 */
import { describe, expect, test } from "bun:test";
import type { ComputerRow } from "../src/shared/contracts.ts";
import { encode } from "../src/ui/public/vendor/uqr.mjs";
import { clock, duration, errorText, h, mount, renderAccess, renderComputers, renderPhones, renderQr, renderTimeline, safeHref, statusText, sync } from "../src/ui/public/js/render.js";
import type { PhoneModel } from "../src/ui/public/js/store.js";
import { allElements, doc, FakeElement, FakeText, fakeDocument, toHtml } from "./ui.helpers.test.ts";

const TZ = "America/Chicago";
const HOSTILE = `<img src=x onerror="alert(1)"> & <script>alert(2)</script>`;

function mountAll(nodes: ReturnType<typeof renderAccess>): FakeElement {
  const root = fakeDocument.createElement("div");
  sync(root as unknown as Element, nodes, doc);
  return root;
}

describe("escaping and the allow-lists", () => {
  test("display text becomes one text node and serializes escaped", () => {
    const el = mount(h("p", { class: "page-text" }, HOSTILE), doc) as unknown as FakeElement;
    expect(el.childNodes).toHaveLength(1);
    expect(el.childNodes[0]).toBeInstanceOf(FakeText);
    expect((el.childNodes[0] as FakeText).data).toBe(HOSTILE);
    const html = toHtml(el);
    expect(html).toBe(`<p class="page-text">&lt;img src=x onerror="alert(1)"&gt; &amp; &lt;script&gt;alert(2)&lt;/script&gt;</p>`);
    expect(el.children).toHaveLength(0);
  });

  test("hostile text inside every M1 panel stays text", () => {
    const row: ComputerRow = { name: "bgx-glass-d-800123", role: "glass", host: "sprite", state: "ready", incident_id: "800123", born_at: "2026-11-29T08:07:16Z", gone_at: null, lived_s: null, can_read: "Demo Family", box_status: 200, egress: "gateway_only", cost_usd: null };
    const phone: PhoneModel = { phone_id: "ph-ben001", role: "child_b", display_name: HOSTILE, state: "ringing", joined: "drill_page", rank: 1, messages: [{ page_id: "p-800123-001", text: HOSTILE, sent_at: "2026-11-29T08:07:16Z", acked_at: null, ack: true, ask: null }] };
    const trees = [
      ...renderAccess({ rows: [{ name: "hg-dev", role: "desk", status: 403, body: HOSTILE, phase: "before", at: "2026-11-29T08:07:16Z", deleted: false }], window: null }, { tz: TZ }),
      ...renderComputers([row], { tz: TZ, now: Date.parse("2026-11-29T08:08:00Z") }),
      ...renderPhones({ phones: [phone], join: null }, { tz: TZ }),
      ...renderTimeline([{ n: 1, type: "incident_opened", text: HOSTILE }]),
    ];
    const root = mountAll(trees);
    const tags = allElements(root).map((e) => e.localName);
    expect(tags).not.toContain("script");
    expect(tags).not.toContain("img");
    expect(toHtml(root)).not.toContain("<script");
    expect(root.textContent).toContain(HOSTILE);
  });

  test("event-handler and style attributes, and markup tags, are refused", () => {
    expect(() => mount(h("button", { onclick: "alert(1)" }), doc)).toThrow(/not allowed/);
    expect(() => mount(h("div", { style: "color:red" }), doc)).toThrow(/not allowed/);
    expect(() => h("script", {})).toThrow(/not allowed/);
    expect(() => h("iframe", {})).toThrow(/not allowed/);
  });

  test("safeHref allows same-origin paths, fragments, http(s) and tel:, nothing else", () => {
    for (const ok of ["/drill", "#t=abc", "https://app.box.com/file/1", "http://192.168.1.20:8080/drill", "tel:911"]) expect(safeHref(ok)).toBe(ok);
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", "//evil.example/x", "vbscript:x"]) expect(safeHref(bad)).toBeNull();
    // A browser resolves each of these off the origin: "\\" is "/" in a path, and tabs and newlines are dropped (SEC-25).
    for (const bad of ["/\\evil.example/x", "/\\\\evil.example/x", "/\t/evil.example/x", "/\n/evil.example/x", "/\r\\evil.example/x", "https://app.box.com/\tx"]) expect({ bad, href: safeHref(bad) }).toEqual({ bad, href: null });
    for (const ok of ["/drill#t=abc", "/a/x.y", "/i/tok?v=yes"]) expect(safeHref(ok)).toBe(ok);
    const a = mount(h("a", { href: "javascript:alert(1)" }, "x"), doc) as unknown as FakeElement;
    expect(a.hasAttribute("href")).toBe(false);
  });
});

describe("sync", () => {
  test("keyed elements are kept and updated in place; new ones enter; gone ones leave", () => {
    const root = fakeDocument.createElement("div");
    const list = (items: Array<[string, string, string]>) => items.map(([k, cls, text]) => h("article", { "data-key": k, class: cls }, text));
    sync(root as unknown as Element, list([["a", "x", "one"], ["b", "x", "two"]]), doc);
    const [a1, b1] = root.children;
    expect(a1!.classList.contains("enter")).toBe(true);
    sync(root as unknown as Element, list([["b", "y", "two!"], ["c", "x", "three"]]), doc);
    const [b2, c2] = root.children;
    expect(b2).toBe(b1!);
    expect(b2!.getAttribute("class")).toBe("y enter");
    expect(b2!.textContent).toBe("two!");
    expect(c2!.classList.contains("enter")).toBe(true);
    expect(root.children).toHaveLength(2);
  });

  test("nested keyed lists are reconciled too", () => {
    const root = fakeDocument.createElement("div");
    const tree = (n: number) => [h("ol", { "data-key": "lines" }, Array.from({ length: n }, (_, i) => h("li", { "data-key": String(i + 1) }, `line ${i + 1}`)))];
    sync(root as unknown as Element, tree(2), doc);
    const first = root.children[0]!.children[0];
    sync(root as unknown as Element, tree(3), doc);
    expect(root.children[0]!.children[0]).toBe(first!);
    expect(root.children[0]!.children).toHaveLength(3);
  });
});

describe("formatting", () => {
  test("durations and clocks", () => {
    expect(duration(52)).toBe("52 s");
    expect(duration(264)).toBe("4 m 24 s");
    expect(duration(3720)).toBe("1 h 02 m");
    expect(clock("2026-11-29T08:07:16Z", TZ)).toBe("02:07:16");
    expect(clock("2026-11-29T08:07:16Z", -360)).toBe("02:07:16");
    expect(clock("2026-11-29T23:30:00Z", 60)).toBe("00:30:00");
  });

  test("status line and error words", () => {
    expect(statusText(null)).toBe("No demo is running.");
    expect(statusText({ incident_id: "800123", mode: "demo", situation: "er_visit", state: "live", opened_at: "2026-11-29T08:07:16Z", resolved_at: null, glass: "bgx-glass-d-800123", t_er_sheet_ms: 5800 })).toBe(
      "Demo drill 800123 · live · bgx-glass-d-800123",
    );
    expect(errorText(429, { error: "queue_full", retry_after_s: 30 })).toBe("Another demo is running. Try again in 30 s.");
    expect(errorText(401, { error: "bad_pin", tries_left: 3 })).toBe("That PIN is not right. 3 tries left.");
    expect(errorText(502, null)).toBe("The door answered 502.");
  });
});

describe("the M1 panels", () => {
  test("access strip: the laptop door, the desk's 403 in the gateway's words, the deleted glass and the window", () => {
    const root = mountAll(
      renderAccess(
        {
          rows: [
            { name: "laptop", role: "door", status: 0, body: "laptop: not a Sprite", phase: "after", at: "2026-11-29T08:11:41Z", deleted: false },
            { name: "hg-dev", role: "desk", status: 403, body: "sprite name must start with 'bgx-glass-'", phase: "after", at: "2026-11-29T08:11:41Z", deleted: false },
            { name: "bgx-glass-d-800123", role: "glass", status: 200, body: "Break Glass (agent)", phase: "during", at: "2026-11-29T08:07:18Z", deleted: true },
          ],
          window: { from: "2026-11-29T08:07:16Z", to: "2026-11-29T08:11:40Z", seconds: 264 },
        },
        { tz: TZ },
      ),
    );
    const text = root.textContent;
    expect(text).toContain("laptop: not a Sprite");
    expect(text).toContain("sprite name must start with 'bgx-glass-'");
    expect(text).toContain("deleted · 404");
    expect(text).toContain("Access window: 02:07:16 → 02:11:40 (4 m 24 s)");
    const glass = allElements(root).find((e) => e.getAttribute("data-key") === "bgx-glass-d-800123")!;
    expect(glass.classList.contains("deleted")).toBe(true);
  });

  test("access strip with no glass of its own says none is open for this page, not that none exists (SEC-49)", () => {
    expect(mountAll(renderAccess({ rows: [], window: null })).textContent).toBe("No glass computer is open for this page right now.");
  });

  test("computers: probes give can_read and Box status; a born glass is not locked yet; costs are estimates", () => {
    const born: ComputerRow = { name: "bgx-glass-d-800123", role: "glass", host: "sprite", state: "born", incident_id: "800123", born_at: "2026-11-29T08:07:16Z", gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null };
    const gone: ComputerRow = { ...born, state: "gone", gone_at: "2026-11-29T08:11:40Z", lived_s: 264, can_read: "Demo Family", box_status: 200, egress: "gateway_only", cost_usd: 0.0021 };
    const laptop: ComputerRow = { name: "laptop", role: "door", host: "laptop", state: "awake", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: 0, egress: "unrestricted", cost_usd: null };
    const now = Date.parse("2026-11-29T08:08:16Z");
    expect(mountAll(renderComputers([born], { tz: TZ, now })).textContent).toContain("not locked yet");
    expect(mountAll(renderComputers([born], { tz: TZ, now })).textContent).toContain("1 m 00 s");
    const g = mountAll(renderComputers([gone], { tz: TZ, now })).textContent;
    expect(g).toContain("Demo Family");
    expect(g).toContain("api.sprites.dev only");
    expect(g).toContain("4 m 24 s");
    expect(g).toContain("$0.0021 (estimate)");
    expect(mountAll(renderComputers([laptop], { tz: TZ, now })).textContent).toContain("0 · not a Sprite");
  });

  test("phones: each message carries its own action (Yes/No on the ASK, Ack on the page that rings), and Join as Aunt shows a QR", () => {
    const ben: PhoneModel = {
      phone_id: "ph-ben001",
      role: "child_b",
      display_name: "Ben",
      state: "ringing",
      joined: "drill_page",
      rank: 1,
      messages: [
        { page_id: "p-800123-009", text: "DRILL · May I ask someone to look after the pets? Yes: [link] · No: [link]", sent_at: "2026-11-29T08:07:24Z", acked_at: null, ack: false, ask: { decision_id: "d-800123-003" } },
        { page_id: "p-800123-001", text: "DRILL · Dad → Northwestern Memorial ER. You're #1 on call (02:07). Ack: [link] · Incident: [link]", sent_at: "2026-11-29T08:07:16Z", acked_at: null, ack: true, ask: null },
        { page_id: "p-800123-005", text: "DRILL · The ER sheet for Dad is in Box: [link]", sent_at: "2026-11-29T08:07:22Z", acked_at: null, ack: false, ask: null },
      ],
    };
    const url = "http://192.168.1.20:8090/phone/aaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const root = mountAll(renderPhones({ phones: [ben], join: { state: "ready", url, qr: encode(url, { ecc: "M", border: 2 }).data } }, { tz: TZ }));
    const items = allElements(root).filter((e) => e.localName === "li");
    const actionsOf = (li: FakeElement) => allElements(li).filter((e) => e.localName === "button").map((b) => [b.getAttribute("data-action"), b.textContent]);
    expect(items.map(actionsOf)).toEqual([[["verdict", "Yes"], ["verdict", "No"]], [["ack", "Ack"]], []]);
    expect(items[0]!.textContent).toContain("look after the pets");
    const buttons = allElements(root).filter((e) => e.localName === "button");
    expect(buttons[0]!.getAttribute("data-decision-id")).toBe("d-800123-003");
    expect(buttons[2]!.getAttribute("data-page-id")).toBe("p-800123-001");
    const svg = allElements(root).find((e) => e.localName === "svg")!;
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.children.find((c) => c.localName === "path")!.getAttribute("d")!.length).toBeGreaterThan(100);
    expect(root.textContent).toContain(url);
    const busy = mountAll(renderPhones({ phones: [ben], join: { state: "idle" } }, { tz: TZ, busy: new Set(["p-800123-001"]) }));
    expect(allElements(busy).find((e) => e.getAttribute("data-action") === "ack")!.hasAttribute("disabled")).toBe(true);
    expect(busy.textContent).toContain("Join as Aunt");
  });

  test("renderQr draws one path of dark modules over a white square", () => {
    const svg = renderQr([[true, false], [false, true]], "test");
    expect(svg.children.map((c) => (typeof c === "string" ? c : c.tag))).toEqual(["rect", "path"]);
    expect((svg.children[1] as { attrs: Record<string, unknown> }).attrs.d).toBe("M0 0h1v1h-1zM1 1h1v1h-1z");
  });

  test("timeline lines stay in event order", () => {
    const root = mountAll(renderTimeline([{ n: 1, type: "incident_opened", text: "02:07:16 · Demo drill opened from the fridge card." }, { n: 2, type: "page_sent", text: "02:07:16 · Paged Ben." }]));
    expect(allElements(root).filter((e) => e.localName === "li").map((li) => li.textContent)).toEqual(["02:07:16 · Demo drill opened from the fridge card.", "02:07:16 · Paged Ben."]);
  });
});

describe("sync keeps what stays in place attached", () => {
  test("re-rendering the same view moves nothing, so no slide-in replays; only a new or moved child is inserted", () => {
    const root = fakeDocument.createElement("div");
    const view = (texts: string[]) => texts.map((t, i) => h("li", { "data-key": `k${i}` }, t));
    sync(root as unknown as Element, view(["a", "b", "c"]), doc);
    const first = root.inserts;
    const kept = [...root.children];
    sync(root as unknown as Element, view(["a", "b2", "c"]), doc);
    expect(root.inserts).toBe(first);
    expect(root.children).toEqual(kept);
    expect(root.textContent).toBe("ab2c");
    const textNode = kept[1]!.childNodes[0];
    sync(root as unknown as Element, view(["a", "b3", "c"]), doc);
    expect(kept[1]!.childNodes[0]).toBe(textNode!);
    sync(root as unknown as Element, [h("li", { "data-key": "k2" }, "c"), h("li", { "data-key": "k0" }, "a")], doc);
    expect(root.children.map((c) => c.getAttribute("data-key"))).toEqual(["k2", "k0"]);
    expect(root.children[0]).toBe(kept[2]!);
  });
});
