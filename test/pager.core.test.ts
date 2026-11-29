/**
 * The pager (BUILD_SPEC §4.2, §3.5): webphones emit only renderPageCopy text, to the right audiences (I-26, I-27);
 * priority 2 only for emergency templates in real incidents; re-rings every 60 s at most 5 times; escalation at 3 min;
 * a stop at 30 min; a cap of 60 pages; and a Pushover 4xx is never sent again unchanged. Driven by a fake clock and a
 * fake Pushover transport, the way the door (W1) drives it.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MODE_RULES,
  PAGE_TEMPLATES,
  TEMPLATE_IDS,
  V,
  renderPage,
  renderPageCopy,
  validateApi,
  type FamilyConfig,
  type IncidentMode,
  type OutgoingPage,
  type PageSlots,
  type PageView,
  type RenderContext,
  type RoleId,
  type TemplateId,
  type UiAudience,
} from "../src/shared/contracts.ts";
import {
  ESCALATION,
  PageCapError,
  PageDeliveryError,
  PushoverRejectedError,
  createPager,
  createPushover,
  pageCopyOf,
  pageOnCall,
  pagePriority,
  type DoorPager,
  type PagerEvent,
  type PushoverCall,
} from "../src/door/pager/index.ts";

const DEMO: FamilyConfig = V.family.parse(JSON.parse(readFileSync(join(import.meta.dir, "../demo/family.demo.json"), "utf8")));
const key = (role: string) => `${role.replace(/_/g, "")}${"K".repeat(30)}`.slice(0, 30);
/** A real family for drills and real nights: the same people, with Pushover keys for everyone but Mom. */
const REAL: FamilyConfig = {
  ...DEMO,
  family_id: "fam-test1",
  label: "Test Family",
  box_root: "Family Binder",
  auth: { ...DEMO.auth, demo_pin: null },
  roster: DEMO.roster.map((m) => ({ ...m, pushover_user: m.role === "spouse" ? null : key(m.role) })),
};
const MODES = new Map<string, IncidentMode>([
  ["800101", "demo"],
  ["800102", "drill"],
  ["800103", "real"],
]);
const familyOf = (mode: IncidentMode) => (mode === "demo" ? DEMO : REAL);
const SAMPLE: Required<PageSlots> = {
  rank: 1,
  place: "hosp_02",
  local_time: "02:07",
  role: "child_b",
  with_role: "child_a",
  minutes: 3,
  step: "tell_employer",
  time: "07:00",
  need: "pharmacy_24h",
  amount_usd: 180,
  order: ["child_a", "child_b", "spouse"],
};
const slotsFor = (id: TemplateId): PageSlots => Object.fromEntries(PAGE_TEMPLATES[id].slots.map((s) => [s, SAMPLE[s]]));
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, "Z");

interface Door {
  pager: DoorPager;
  emitted: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience | undefined }>;
  events: PagerEvent[];
  calls: Array<{ path: string; method: string; json?: unknown }>;
  /** The fake clock, in ms. */
  at: () => number;
  advance: (s: number) => void;
  /** From now on the clock throws (a broken tick). */
  breakClock: () => void;
  /** The door renders a page the way W1 does: renderPage with signed links, the priority rule, the ack link. */
  page: (incidentId: string | null, role: RoleId, templateId: TemplateId, slots?: PageSlots) => OutgoingPage;
  copy: (incidentId: string | null, templateId: TemplateId, slots?: PageSlots) => string;
  scan: (incidentId: string) => Promise<OutgoingPage[]>;
  /** Deliveries of one page: its first send plus every re-ring. */
  sendsOf: (pageId: string) => number;
}

interface DoorOptions {
  backend?: "webphones" | "pushover";
  pushover?: (path: string, o: { method: string; json?: unknown }) => unknown;
  phones?: Record<string, string[]>;
  family?: (mode: IncidentMode) => FamilyConfig | null;
  /** The family the door names for system pages (absent: the pager's default). */
  systemMode?: IncidentMode | null;
  onEvent?: (e: PagerEvent) => void;
}

function door(opts: DoorOptions = {}): Door {
  let t = Date.parse("2026-11-29T08:07:16Z");
  let broken = false;
  let n = 0;
  const emitted: Door["emitted"] = [];
  const events: PagerEvent[] = [];
  const calls: Door["calls"] = [];
  const systemMode = opts.systemMode ?? "real";
  const ctx = (incidentId: string | null): Omit<RenderContext, "urls"> => {
    const mode = incidentId ? MODES.get(incidentId)! : systemMode;
    const f = familyOf(mode);
    return { mode, tz: f.tz, subject_label: f.subject.label, incident_id: incidentId, roles: new Map(f.roster.map((m) => [m.role, m.display_name])), places: new Map(f.places.map((p) => [p.id, p.name])) };
  };
  const page: Door["page"] = (incidentId, role, templateId, slots = slotsFor(templateId)) => {
    const page_id = `p-${incidentId ?? "sys"}-${String(++n).padStart(3, "0")}`;
    const base = "https://bg-door-b642d.sprites.app";
    const urls = { ack_url: `${base}/a/${page_id}`, yes_url: `${base}/q/y${n}`, no_url: `${base}/q/n${n}`, info_url: `${base}/i/${n}`, incident_url: `${base}/drill#t=${n}`, sheet_url: "https://app.box.com/file/1234567890123" };
    const drill = MODE_RULES[incidentId === null ? systemMode : MODES.get(incidentId)!].drill;
    return { page_id, incident_id: incidentId, role, template_id: templateId, text: renderPage(templateId, slots, { ...ctx(incidentId), urls }), priority: pagePriority(templateId, drill), drill, url: PAGE_TEMPLATES[templateId].ack ? urls.ack_url : null };
  };
  const transport: PushoverCall = async (path, o) => {
    calls.push({ path, ...o });
    const r = opts.pushover?.(path, o);
    if (r instanceof Error) throw r;
    if (r !== undefined) return r;
    if (path === "/1/messages.json") return { status: 1, request: `req${calls.length}`, ...((o.json as { priority: number }).priority === 2 ? { receipt: `rcpt${calls.length}` } : {}) };
    if (path.startsWith("/1/receipts/") && o.method === "GET") return { status: 1, acknowledged: 0, acknowledged_at: 0, expired: 0 };
    return { status: 1, devices: ["iphone"] };
  };
  const pager = createPager(opts.backend ?? "webphones", {
    emit: (type, payload, audience) => void emitted.push({ type, payload, audience }),
    family: opts.family ?? familyOf,
    now: () => {
      if (broken) throw new Error("clock is broken");
      return new Date(t);
    },
    modeOf: (id) => MODES.get(id) ?? null,
    ...(opts.systemMode !== undefined ? { systemMode: () => opts.systemMode ?? null } : {}),
    escalationPage: (incidentId, to, slots) => page(incidentId, to, "escalation", slots),
    phonesFor: (incidentId, role) => opts.phones?.[`${incidentId}:${role}`] ?? [],
    onEvent: (e) => {
      events.push(e);
      opts.onEvent?.(e);
    },
    pushover: transport,
  });
  const scan: Door["scan"] = async (incidentId) => {
    const pages: OutgoingPage[] = [];
    const settled = await pageOnCall(pager, familyOf(MODES.get(incidentId)!), (role, rank) => {
      const p = page(incidentId, role, "incident_open", { rank, place: "hosp_02", local_time: "02:07" });
      pages.push(p);
      return p;
    });
    expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
    return pages;
  };
  return {
    pager,
    emitted,
    events,
    calls,
    at: () => t,
    advance: (s) => void (t += s * 1000),
    breakClock: () => void (broken = true),
    page,
    copy: (incidentId, templateId, slots = slotsFor(templateId)) => renderPageCopy(templateId, slots, ctx(incidentId)),
    scan,
    sendsOf: (pageId) => events.filter((e) => e.kind === "sent" && e.view.page_id === pageId).length,
  };
}
/** BUILD_SPEC §4.2: "The cap is 60 pages per incident". A literal, so a wrong constant in the pager cannot pass. */
const PAGE_CAP = 60;
const pageViews = (d: Door) => d.emitted.filter((e) => e.type === "page").map((e) => ({ view: (e.payload as { page: PageView }).page, audience: e.audience }));
const escalations = (d: Door) => d.events.flatMap((e) => (e.kind === "escalated" ? [[e.from, e.to]] : []));
/** Every ring a role got (first sends and re-rings): [seconds after t0, template, attempt]. */
const ringsOf = (d: Door, role: RoleId, t0: number) =>
  d.events.flatMap((e) => (e.kind === "sent" && e.view.role === role ? [[(Date.parse(e.view.sent_at) - t0) / 1000, e.view.template_id, e.attempt] as const] : []));
/** First sends of a template, by recipient. */
const firstSends = (d: Door, templateId: TemplateId) => d.events.flatMap((e) => (e.kind === "sent" && e.attempt === 1 && e.view.template_id === templateId ? [e.view] : []));
/** Advance second by second, ticking like the door does. */
async function run(d: Door, seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    d.advance(1);
    await d.pager.tick();
  }
}

describe("webphones: the UI copy only (I-26)", () => {
  test("for every template, the copy of a sent page is exactly renderPageCopy, with no link", async () => {
    for (const mode of ["demo", "drill", "real"] as const) {
      const id = [...MODES].find(([, m]) => m === mode)![0];
      for (const t of TEMPLATE_IDS) {
        const d = door();
        const incidentId = t === "lockout_alert" || t === "glass_lingered" ? null : id;
        const p = d.page(incidentId, "child_b", t);
        expect(pageCopyOf(t, p.text)).toBe(d.copy(incidentId, t));
        if (incidentId === null) continue;
        await d.pager.send(p);
        const shown = pageViews(d).map((v) => v.view.text);
        expect(shown).toEqual([d.copy(incidentId, t)]);
        expect(shown[0]).not.toContain("://");
        expect(validateApi("PageView", pageViews(d)[0]!.view)).toEqual([]);
      }
    }
  });

  test("a demo page goes to the public audience; a drill or real page only to its incident; joined phones to phone:<id>", async () => {
    const d = door({ phones: { "800102:child_a": ["ph-aunt01"], "800101:child_b": ["ph-ben001"] } });
    await d.pager.send(d.page("800101", "child_b", "er_sheet_ready"));
    await d.pager.send(d.page("800102", "child_a", "er_sheet_ready"));
    await d.pager.send(d.page("800103", "child_b", "er_sheet_ready"));
    expect(d.emitted.map((e) => e.audience)).toEqual(["public", "phone:ph-ben001", "incident:800102", "phone:ph-aunt01", "incident:800103"]);
  });

  test("a system page reaches only joined phones, never a public or incident stream", async () => {
    const d = door({ phones: { "null:child_b": ["ph-ben001"] } });
    await d.pager.send(d.page(null, "child_b", "lockout_alert"));
    await d.pager.send(d.page(null, "child_a", "lockout_alert"));
    expect(d.emitted.map((e) => e.audience)).toEqual(["phone:ph-ben001"]);
  });

  test("a system page is checked against the family the door names, and refused in plain words when there is none", async () => {
    // Setup B with BG_FAMILY unset: only the Demo Family is configured.
    const onlyDemo = (mode: IncidentMode) => (mode === "demo" ? DEMO : null);
    const real = door({ family: onlyDemo });
    await expect(real.pager.send(real.page(null, "child_b", "lockout_alert"))).rejects.toThrow("no family is configured for real pages");
    const demo = door({ family: onlyDemo, systemMode: "demo", phones: { "null:child_b": ["ph-ben001"] } });
    const lingered = demo.page(null, "child_b", "glass_lingered", { minutes: 12 });
    expect(lingered.drill).toBe(true);
    await demo.pager.send(lingered);
    expect(pageViews(demo).map((v) => [v.audience, v.view.text])).toEqual([["phone:ph-ben001", demo.copy(null, "glass_lingered", { minutes: 12 })]]);
    const unnamed = door({ systemMode: null });
    await expect(unnamed.pager.send(unnamed.page(null, "child_b", "lockout_alert"))).rejects.toThrow("did not say which family");
  });

  test("the decision a page's Yes/No links answer is copied into its view", async () => {
    const d = door();
    await d.pager.send({ ...d.page("800101", "child_b", "ask_yes_no"), decision_id: "d-800101-001" });
    await d.pager.send(d.page("800101", "child_b", "er_sheet_ready"));
    expect(d.pager.views("800101").map((v) => v.decision_id)).toEqual(["d-800101-001", null]);
    expect(pageViews(d).map((v) => v.view.decision_id)).toEqual(["d-800101-001", null]);
    await expect(d.pager.send({ ...d.page("800101", "child_b", "ask_yes_no"), decision_id: "d-1" })).rejects.toThrow("not safe to show");
  });

  test("refuses a page whose priority, drill flag, incident, role or text does not fit, and shows nothing", async () => {
    const d = door();
    const ok = d.page("800102", "child_b", "incident_open");
    await expect(d.pager.send({ ...ok, priority: 2 })).rejects.toThrow("goes out at priority 0, not 2");
    await expect(d.pager.send({ ...ok, drill: false })).rejects.toThrow("drill must be true");
    await expect(d.pager.send({ ...ok, incident_id: "800199" })).rejects.toThrow("no incident 800199");
    await expect(d.pager.send({ ...ok, role: "uncle" })).rejects.toThrow("uncle is not in the family");
    await expect(d.pager.send({ ...ok, text: `${ok.text} https://evil.example/x` })).rejects.toThrow("does not fit template");
    const leaky = { ...ok, text: ok.text.replace("Dad →", "Dad http://x →") };
    await expect(d.pager.send(leaky)).rejects.toThrow("not safe to show");
    expect(d.emitted).toEqual([]);
    await d.pager.send(ok);
    await expect(d.pager.send(ok)).rejects.toThrow("already sent");
  });

  test("pager events carry only the link-free view, never the page's signed links", async () => {
    const d = door({ backend: "pushover" });
    await d.scan("800103");
    await d.pager.ack(d.pager.views("800103")[0]!.page_id);
    await run(d, 200);
    expect(d.events.length).toBeGreaterThan(5);
    for (const e of d.events) expect(JSON.stringify(e)).not.toContain("://");
  });
});

describe("priority 2 only for emergency templates in real incidents", () => {
  test("the rule over every template and mode", () => {
    for (const t of TEMPLATE_IDS) {
      for (const mode of ["real", "drill", "demo"] as const) {
        const want = mode === "real" && PAGE_TEMPLATES[t].priority === "emergency" ? 2 : 0;
        expect({ t, mode, p: pagePriority(t, MODE_RULES[mode].drill) }).toEqual({ t, mode, p: want });
      }
    }
  });

  test("Pushover gets priority 2 with retry 60 and expire 1800 only for a real emergency page, and no app token", async () => {
    const d = door({ backend: "pushover" });
    await d.pager.send(d.page("800103", "child_b", "incident_open"));
    await d.pager.send(d.page("800103", "child_b", "er_sheet_ready"));
    await d.pager.send(d.page("800102", "child_b", "incident_open"));
    const sent = d.calls.map((c) => c.json as Record<string, unknown>);
    expect(sent.map((m) => [m.priority, m.retry, m.expire])).toEqual([
      [2, 60, 1800],
      [0, undefined, undefined],
      [0, undefined, undefined],
    ]);
    expect(sent[0]).toMatchObject({ user: key("child_b"), title: "Break Glass", url_title: "Acknowledge" });
    expect(String(sent[0]!.url)).toContain("/a/p-800103-");
    expect(sent.every((m) => !("token" in m))).toBe(true);
  });
});

describe("re-rings", () => {
  test("drill and demo: an unacked page is re-rung every 60 s, exactly 5 times, each with a new sent_at", async () => {
    for (const id of ["800102", "800101"]) {
      const d = door();
      const t0 = d.at();
      const [ben] = await d.scan(id);
      await run(d, 900);
      const rings = d.events.flatMap((e) => (e.kind === "sent" && e.view.page_id === ben!.page_id ? [(Date.parse(e.view.sent_at) - t0) / 1000] : []));
      expect({ id, rings }).toEqual({ id, rings: [0, 60, 120, 180, 240, 300] });
      // On the stream too: each ring is the same page_id with a later sent_at (the escalated flag re-emits it in between).
      const shown = new Set(pageViews(d).flatMap((v) => (v.view.page_id === ben!.page_id ? [v.view.sent_at] : [])));
      expect([...shown]).toEqual([0, 60, 120, 180, 240, 300].map((s) => iso(t0 + s * 1000)));
    }
  });

  test("an ack update keeps the last ring's sent_at and sets acked_at; latency counts from the first send", async () => {
    const d = door();
    const t0 = d.at();
    const [ben] = await d.scan("800101");
    await run(d, 90);
    await d.pager.ack(ben!.page_id);
    const last = pageViews(d).filter((v) => v.view.page_id === ben!.page_id).at(-1)!.view;
    expect([last.sent_at, last.acked_at]).toEqual([iso(t0 + 60_000), iso(t0 + 90_000)]);
    expect(d.events.find((e) => e.kind === "acked")).toMatchObject({ kind: "acked", latency_s: 90 });
    await run(d, 600);
    expect(d.sendsOf(ben!.page_id)).toBe(2);
  });

  test("re-rings stop at the cap too", async () => {
    const d = door();
    for (let i = 0; i < PAGE_CAP - 4; i++) await d.pager.send(d.page("800101", "child_b", "auto_done"));
    await d.scan("800101");
    await run(d, 60);
    expect(d.events.filter((e) => e.kind === "sent").length).toBe(PAGE_CAP);
    expect(d.events.filter((e) => e.kind === "stopped")).toEqual([{ kind: "stopped", incident_id: "800101", reason: "cap" }]);
  });
});

describe("escalation", () => {
  test("the policy is §4.2's numbers: re-ring every 60 s at most 5 times, escalate at 3 min, stop at 30 min, cap 60", () => {
    expect(ESCALATION).toEqual({ reRingS: 60, maxReRings: 5, escalateAfterS: 180, stopAfterS: 1800, receiptPollS: 10, pageCap: PAGE_CAP });
  });

  test("the scan pages every on-call role at once with its rank; the notify-only aunt is not paged", async () => {
    const d = door();
    const pages = await d.scan("800101");
    expect(pages.map((p) => p.role)).toEqual(["child_b", "child_a", "spouse"]);
    expect(pageViews(d).map((v) => v.view.text)).toEqual([1, 2, 3].map((rank) => d.copy("800101", "incident_open", { rank, place: "hosp_02", local_time: "02:07" })));
  });

  test("after 3 min with no ack from #1, the next gets `escalation`; then the next, 3 min later", async () => {
    const d = door();
    const [ben] = await d.scan("800101");
    await run(d, 179);
    expect(escalations(d)).toEqual([]);
    await run(d, 1);
    expect(d.events.filter((e) => e.kind === "escalated")).toEqual([{ kind: "escalated", incident_id: "800101", from: "child_b", to: "child_a", minutes: 3 }]);
    expect(firstSends(d, "escalation").map((v) => [v.role, v.text])).toEqual([["child_a", d.copy("800101", "escalation", { role: "child_b", minutes: 3 })]]);
    expect(d.pager.views("800101").find((v) => v.page_id === ben!.page_id)!.escalated).toBe(true);
    await run(d, 180);
    expect(escalations(d)).toEqual([
      ["child_b", "child_a"],
      ["child_a", "spouse"],
    ]);
    await run(d, 600);
    expect(escalations(d).length).toBe(2);
  });

  test("an ack from #1 before 3 min means no escalation, and stops ringing that phone", async () => {
    const d = door();
    const [ben] = await d.scan("800101");
    await run(d, 30);
    const status = await d.pager.ack(ben!.page_id);
    expect(status).toEqual({ page_id: ben!.page_id, acked: true, acked_at: "2026-11-29T08:07:46Z", expired: false });
    expect(d.events.find((e) => e.kind === "acked")).toMatchObject({ kind: "acked", latency_s: 30 });
    expect(await d.pager.ack(ben!.page_id)).toEqual(status);
    await run(d, 600);
    expect(escalations(d)).toEqual([]);
    expect(d.sendsOf(ben!.page_id)).toBe(1);
    expect(await d.pager.ack("p-800101-999")).toBeNull();
  });

  test("#1 acking after the escalation to #2 stops the chain: #3 is never paged", async () => {
    const d = door();
    const [ben] = await d.scan("800101");
    await run(d, 240);
    await d.pager.ack(ben!.page_id);
    await run(d, 900);
    expect(escalations(d)).toEqual([["child_b", "child_a"]]);
    expect(firstSends(d, "escalation").map((v) => v.role)).toEqual(["child_a"]);
  });

  test("#2 acking her first page after she was escalated to stops the chain", async () => {
    const d = door();
    const [, ada] = await d.scan("800101");
    await run(d, 210);
    await d.pager.ack(ada!.page_id);
    await run(d, 900);
    expect(escalations(d)).toEqual([["child_b", "child_a"]]);
  });

  test("#2 who acked at 30 s hears that #1 hasn't answered; #3 never gets 'Ada hasn't answered'", async () => {
    const d = door();
    const [, ada] = await d.scan("800101");
    await run(d, 30);
    await d.pager.ack(ada!.page_id);
    await run(d, 900);
    expect(escalations(d)).toEqual([["child_b", "child_a"]]);
    expect(firstSends(d, "escalation").map((v) => [v.role, v.text])).toEqual([["child_a", d.copy("800101", "escalation", { role: "child_b", minutes: 3 })]]);
    expect(pageViews(d).some((v) => v.view.role === "spouse" && v.view.template_id === "escalation")).toBe(false);
  });

  test("the role an escalation pages rings once in that pass: the new page, not also a re-ring of its old one", async () => {
    const d = door();
    const t0 = d.at();
    await d.scan("800101");
    await run(d, 900);
    expect(ringsOf(d, "child_a", t0).slice(0, 5)).toEqual([
      [0, "incident_open", 1],
      [60, "incident_open", 2],
      [120, "incident_open", 3],
      [180, "escalation", 1],
      [240, "escalation", 2],
    ]);
    expect(ringsOf(d, "spouse", t0).filter(([s]) => s === 360)).toEqual([[360, "escalation", 1]]);
    for (const role of ["child_b", "child_a", "spouse"] as const) {
      const at = ringsOf(d, role, t0).map(([s]) => s);
      expect({ role, twice: at.filter((s, i) => at.indexOf(s) !== i) }).toEqual({ role, twice: [] });
    }
  });

  test("a role whose ack already counts is told once that #1 has not answered, and never chased", async () => {
    const d = door();
    const t0 = d.at();
    const [, ada] = await d.scan("800101");
    await run(d, 30);
    await d.pager.ack(ada!.page_id);
    await run(d, 900);
    expect(ringsOf(d, "child_a", t0)).toEqual([
      [0, "incident_open", 1],
      [180, "escalation", 1],
    ]);
    expect(escalations(d)).toEqual([["child_b", "child_a"]]);
  });

  test("in a real incident Pushover rings that escalation once: its priority-2 receipt is cancelled as it goes out", async () => {
    const d = door({ backend: "pushover" });
    const [, ada] = await d.scan("800103");
    await run(d, 30);
    await d.pager.ack(ada!.page_id);
    await run(d, 900);
    const sent = d.calls.flatMap((c, i) => (c.path === "/1/messages.json" && (c.json as { user: string }).user === key("child_a") ? [i] : []));
    expect(sent.map((i) => (d.calls[i]!.json as { priority: number }).priority)).toEqual([2, 2]);
    const receipt = `rcpt${sent[1]! + 1}`;
    expect(d.calls[sent[1]! + 1]!.path).toBe(`/1/receipts/${receipt}/cancel.json`);
    expect(d.calls.filter((c) => c.path === `/1/receipts/${receipt}.json`)).toEqual([]);
    // Ben has not answered: his own page keeps ringing until he acks or it expires.
    expect(d.calls.filter((c) => c.path === "/1/receipts/rcpt1.json").length).toBeGreaterThan(80);
  });

  test("a plan edit makes the new #1 responsible from that moment", async () => {
    const d = door();
    await d.scan("800101");
    await run(d, 100);
    d.pager.setOnCall("800101", ["child_a", "child_b", "spouse"]);
    await d.pager.send(d.page("800101", "child_a", "on_call_changed", { rank: 1, place: "hosp_02" }));
    await run(d, 179);
    expect(escalations(d)).toEqual([]);
    await run(d, 1);
    expect(d.events.filter((e) => e.kind === "escalated")).toEqual([{ kind: "escalated", incident_id: "800101", from: "child_a", to: "child_b", minutes: 3 }]);
  });

  test("after a plan edit the new #1 must ack after the edit: her earlier ack does not count, her ack of on_call_changed does", async () => {
    for (const ackChange of [false, true]) {
      const d = door();
      const [, ada] = await d.scan("800101");
      await run(d, 30);
      await d.pager.ack(ada!.page_id);
      await run(d, 70);
      d.pager.setOnCall("800101", ["child_a", "child_b", "spouse"]);
      const changed = d.page("800101", "child_a", "on_call_changed", { rank: 1, place: "hosp_02" });
      await d.pager.send(changed);
      await run(d, 50);
      if (ackChange) await d.pager.ack(changed.page_id);
      await run(d, 600);
      expect({ ackChange, escalations: escalations(d) }).toEqual({ ackChange, escalations: ackChange ? [] : [["child_a", "child_b"], ["child_b", "spouse"]] });
    }
  });

  test("everything stops 30 min after the first page, even re-rings and an escalation that would be due later", async () => {
    const d = door();
    await d.scan("800102");
    await run(d, 28 * 60);
    expect(escalations(d)).toEqual([
      ["child_b", "child_a"],
      ["child_a", "spouse"],
    ]);
    // A plan edit at 28:00 makes Ada #1: her re-ring is due at 29:00 and 30:00, an escalation at 31:00.
    d.pager.setOnCall("800102", ["child_a", "child_b", "spouse"]);
    const ada = d.page("800102", "child_a", "on_call_changed", { rank: 1, place: "hosp_02" });
    await d.pager.send(ada);
    await run(d, 90);
    // An ack page at 29:30 would be re-rung at 30:30.
    const mom = d.page("800102", "spouse", "on_call_changed", { rank: 3, place: "hosp_02" });
    await d.pager.send(mom);
    await run(d, 29);
    expect(d.events.filter((e) => e.kind === "stopped")).toEqual([]);
    await run(d, 1);
    expect(d.events.filter((e) => e.kind === "stopped")).toEqual([{ kind: "stopped", incident_id: "800102", reason: "timeout" }]);
    const before = d.events.length;
    await run(d, 600);
    expect(d.events.length).toBe(before);
    expect([d.sendsOf(ada.page_id), d.sendsOf(mom.page_id)]).toEqual([2, 1]);
    expect(escalations(d).length).toBe(2);
  });

  test("an incident never gets more than 60 pages; system pages belong to none", async () => {
    const d = door();
    for (let i = 0; i < PAGE_CAP; i++) await d.pager.send(d.page("800101", "child_b", "auto_done"));
    await expect(d.pager.send(d.page("800101", "child_b", "auto_done"))).rejects.toBeInstanceOf(PageCapError);
    await d.pager.send(d.page(null, "child_b", "lockout_alert"));
  });

  test("an exception in onEvent never drops a page; run() logs a failed tick instead of leaving an unhandled rejection", async () => {
    const logged: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((m: unknown) => void logged.push(String(m)));
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => void unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      const d = door({
        onEvent: (e) => {
          if (e.kind === "escalated" || e.kind === "sent") throw new Error("ledger is down");
        },
      });
      await d.scan("800101");
      await run(d, 180);
      expect(firstSends(d, "escalation").map((v) => v.role)).toEqual(["child_a"]);
      expect(pageViews(d).filter((v) => v.view.template_id === "escalation").map((v) => v.view.role)).toEqual(["child_a"]);
      expect(logged.some((m) => m.includes("onEvent(escalated) threw: ledger is down"))).toBe(true);
      const stop = d.pager.run(5);
      d.breakClock();
      await Bun.sleep(40);
      stop();
      expect(logged.some((m) => m.includes("pager: tick failed: clock is broken"))).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      spy.mockRestore();
    }
  });
});

describe("resolve", () => {
  test("a resolved page ends the incident's escalation and cancels Pushover receipts, even without close()", async () => {
    const d = door({ backend: "pushover" });
    await d.scan("800103");
    await run(d, 60);
    for (const role of ["child_b", "child_a", "spouse"] as const) await d.pager.send(d.page("800103", role, "resolved", { minutes: 1 }));
    expect(d.calls.filter((c) => c.path.endsWith("/cancel.json")).map((c) => c.path)).toEqual(["/1/receipts/rcpt1/cancel.json", "/1/receipts/rcpt2/cancel.json"]);
    expect(d.events.filter((e) => e.kind === "stopped")).toEqual([{ kind: "stopped", incident_id: "800103", reason: "closed" }]);
    const calls = d.calls.length;
    const events = d.events.length;
    await run(d, ESCALATION.stopAfterS);
    expect([d.calls.length, d.events.length]).toEqual([calls, events]);
    expect(d.pager.views("800103").map((v) => v.template_id)).toEqual(["incident_open", "incident_open", "incident_open", "resolved", "resolved", "resolved"]);
  });

  test("close() stops escalation and keeps the views; a later page is shown but never re-rung, and no stop fires 30 min on", async () => {
    const d = door();
    await d.scan("800101");
    await d.pager.close("800101");
    await d.pager.close("800101");
    expect(d.events.filter((e) => e.kind === "stopped")).toEqual([{ kind: "stopped", incident_id: "800101", reason: "closed" }]);
    await d.pager.send(d.page("800101", "child_b", "resolved", { minutes: 4 }));
    const late = d.page("800101", "child_a", "on_call_changed", { rank: 1, place: "hosp_02" });
    await d.pager.send(late);
    const before = d.events.length;
    await run(d, 31 * 60);
    expect(d.events.length).toBe(before);
    expect(d.pager.views("800101").map((v) => v.template_id)).toEqual(["incident_open", "incident_open", "incident_open", "resolved", "on_call_changed"]);
  });

  test("close() of an incident this pager never paged: its later pages are delivered but not tracked", async () => {
    const d = door();
    await d.pager.close("800102");
    const p = d.page("800102", "child_b", "incident_open");
    await d.pager.send(p);
    await run(d, 600);
    expect([d.sendsOf(p.page_id), escalations(d).length]).toEqual([1, 0]);
  });
});

describe("pushover", () => {
  const status = (s: number) => Object.assign(new Error(`HTTP ${s}`), { status: s });
  /** A refusal as core's GatewayError carries it: the HTTP status, and Pushover's answer as the response text. */
  const refused = (s: number, body: unknown) => Object.assign(new Error(`HTTP ${s}: ${JSON.stringify(body)}`), { status: s, body: JSON.stringify(body) });

  test("a priority-2 page is re-rung by Pushover, not the door; its receipt is polled every 10 s until acked", async () => {
    let acked = false;
    const d = door({ backend: "pushover", pushover: (path, o) => (path.startsWith("/1/receipts/") && o.method === "GET" && acked ? { status: 1, acknowledged: 1, acknowledged_at: 1_795_939_700, expired: 0 } : undefined) });
    const [ben] = await d.scan("800103");
    const polls = () => d.calls.filter((c) => c.path === "/1/receipts/rcpt1.json").length;
    await run(d, 9);
    expect(polls()).toBe(0);
    await run(d, 1);
    expect(polls()).toBe(1);
    await run(d, 60);
    expect(d.calls.filter((c) => c.path === "/1/messages.json" && (c.json as { user: string }).user === key("child_b")).length).toBe(1);
    acked = true;
    await run(d, 10);
    expect(d.events.find((e) => e.kind === "acked" && e.view.page_id === ben!.page_id)).toBeDefined();
    expect(d.pager.views("800103").find((v) => v.page_id === ben!.page_id)!.acked_at).toBe("2026-11-29T08:08:20Z");
  });

  test("receipts are still polled after the 30-min stop, so a late Pushover ack is recorded", async () => {
    let acked = false;
    const d = door({ backend: "pushover", pushover: (path, o) => (path === "/1/receipts/rcpt1.json" && o.method === "GET" && acked ? { status: 1, acknowledged: 1, acknowledged_at: Math.floor(d.at() / 1000), expired: 0 } : undefined) });
    const [ben] = await d.scan("800103");
    await run(d, ESCALATION.stopAfterS);
    expect(d.events.filter((e) => e.kind === "stopped")).toEqual([{ kind: "stopped", incident_id: "800103", reason: "timeout" }]);
    acked = true;
    await run(d, 10);
    expect(d.events.filter((e) => e.kind === "acked").map((e) => e.kind === "acked" && e.view.page_id)).toEqual([ben!.page_id]);
  });

  test("a priority-0 page is re-rung by the door; a recipient without a key gets the UI copy only", async () => {
    const d = door({ backend: "pushover" });
    const pages = await d.scan("800102");
    const mom = pages.find((p) => p.role === "spouse")!;
    expect(d.events.find((e) => e.kind === "sent" && e.view.page_id === mom.page_id)).toMatchObject({ receipt: { backend: "webphones", receipt: null } });
    await run(d, 60);
    const toBen = d.calls.filter((c) => (c.json as { user?: string } | undefined)?.user === key("child_b"));
    expect(toBen.length).toBe(2);
    expect(toBen[1]!.json).toEqual(toBen[0]!.json);
    expect(d.calls.some((c) => (c.json as { user?: string } | undefined)?.user === null)).toBe(false);
  });

  test("a 4xx is never retried unchanged: the page is not re-rung and the same request is refused locally", async () => {
    const d = door({ backend: "pushover", pushover: (path, o) => (path === "/1/messages.json" && (o.json as { user: string }).user === key("child_b") ? status(400) : undefined) });
    const t0 = d.at();
    const ben = d.page("800102", "child_b", "incident_open");
    const err = await d.pager.send(ben).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PageDeliveryError);
    expect((err as PageDeliveryError).status).toBe(400);
    expect(d.events.find((e) => e.kind === "send_failed")).toMatchObject({ status: 400 });
    expect(pageViews(d).length).toBe(1);
    await run(d, 600);
    const toBen = d.calls.filter((c) => c.path === "/1/messages.json" && (c.json as { user: string }).user === key("child_b"));
    expect(toBen.length).toBe(1);
    // Not re-rung anywhere: one failed attempt, and the UI showed Ben's page only at its send and when he was escalated past.
    expect(d.events.filter((e) => e.kind === "send_failed").map((e) => e.kind === "send_failed" && e.attempt)).toEqual([1]);
    expect(pageViews(d).flatMap((v) => (v.view.page_id === ben.page_id ? [[v.view.sent_at, v.view.escalated]] : []))).toEqual([
      [iso(t0), false],
      [iso(t0), true],
    ]);
    // Ben's page never reached him, so escalation at 3 min still pages Ada, who has a key.
    expect(escalations(d).map(([, to]) => to)).toEqual(["child_a", "spouse"]);

    const calls: string[] = [];
    const client = createPushover(async (path) => {
      calls.push(path);
      throw status(429);
    });
    const msg = { user: key("child_b"), title: "Break Glass", message: "x", priority: 0 as const };
    await expect(client.send(msg)).rejects.toThrow("HTTP 429");
    await expect(client.send(msg)).rejects.toBeInstanceOf(PushoverRejectedError);
    await expect(client.send({ ...msg, message: "y" })).rejects.toThrow("HTTP 429");
    expect(calls.length).toBe(2);
  });

  test("at the scan, one page Pushover refuses does not stop the others", async () => {
    const d = door({ backend: "pushover", pushover: (path, o) => (path === "/1/messages.json" && (o.json as { user: string }).user === key("child_b") ? status(400) : undefined) });
    const settled = await pageOnCall(d.pager, REAL, (role, rank) => d.page("800103", role, "incident_open", { rank, place: "hosp_02", local_time: "02:07" }));
    expect(settled.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(d.pager.views("800103").map((v) => v.role)).toEqual(["child_b", "child_a", "spouse"]);
  });

  test("a 5xx is not retried at once; the next 60 s re-ring tries again", async () => {
    let fail = true;
    const d = door({ backend: "pushover", pushover: (path) => (path === "/1/messages.json" && fail ? status(502) : undefined) });
    const ben = d.page("800102", "child_b", "incident_open");
    await expect(d.pager.send(ben)).rejects.toBeInstanceOf(PageDeliveryError);
    expect(d.calls.length).toBe(1);
    fail = false;
    await run(d, 59);
    expect(d.calls.length).toBe(1);
    await run(d, 1);
    expect(d.calls.length).toBe(2);
    expect(d.events.filter((e) => e.kind === "sent").length).toBe(1);
  });

  test("an ack through our own link cancels the Pushover receipt; close cancels the rest", async () => {
    const d = door({ backend: "pushover" });
    const [ben, ada] = await d.scan("800103");
    await d.pager.ack(ben!.page_id);
    expect(d.calls.filter((c) => c.path.endsWith("/cancel.json")).map((c) => c.path)).toEqual(["/1/receipts/rcpt1/cancel.json"]);
    await d.pager.close("800103");
    expect(d.calls.filter((c) => c.path.endsWith("/cancel.json")).map((c) => c.path)).toEqual(["/1/receipts/rcpt1/cancel.json", "/1/receipts/rcpt2/cancel.json"]);
    expect(ada!.role).toBe("child_a");
  });

  test("users/validate: a valid key lists devices; an invalid one is asked once", async () => {
    const calls: string[] = [];
    const client = createPushover(async (path, o) => {
      calls.push(path);
      if ((o.json as { user: string }).user === "bad") throw refused(400, { user: "invalid", errors: ["user key is invalid"], status: 0, request: "r1" });
      return { status: 1, devices: ["iphone", "pixel"] };
    });
    expect(await client.validate("good")).toEqual({ valid: true, devices: ["iphone", "pixel"] });
    expect(await client.validate("bad")).toEqual({ valid: false, devices: [] });
    expect(await client.validate("bad")).toEqual({ valid: false, devices: [] });
    expect(calls).toEqual(["/1/users/validate.json", "/1/users/validate.json"]);
  });

  test("users/validate: only Pushover's own 'this user key is invalid' makes a key unknown; any other answer is thrown", async () => {
    const answers: Record<string, unknown> = {
      typo: refused(400, { user: "invalid", errors: ["user key is invalid"], status: 0, request: "r1" }),
      // A fake that gives the body as an object, not as the response text core's GatewayError carries.
      typo2: Object.assign(new Error("HTTP 400"), { status: 400, body: { user: "invalid", errors: ["user identifier is invalid"], status: 0 } }),
      token: refused(400, { token: "invalid", errors: ["application token is invalid"], status: 0, request: "r2" }),
      both: refused(400, { user: "invalid", token: "invalid", errors: ["user key is invalid", "application token is invalid"], status: 0 }),
      no_device: refused(400, { user: "invalid", errors: ["user has no active devices"], status: 0, request: "r3" }),
      bare: status(400),
      html: Object.assign(new Error("HTTP 400"), { status: 400, body: "<html><body>400 Bad Request</body></html>" }),
      server: refused(500, { user: "invalid", errors: ["user key is invalid"], status: 0 }),
    };
    const calls: string[] = [];
    const client = createPushover(async (_path, o) => {
      const user = (o.json as { user: string }).user;
      calls.push(user);
      throw answers[user];
    });
    const outcome = (user: string) => client.validate(user).then(
      (r) => r.valid,
      (e: unknown) => `thrown ${(e as { status?: number }).status}`,
    );
    const users = Object.keys(answers);
    const want = [false, false, "thrown 400", "thrown 400", "thrown 400", "thrown 400", "thrown 400", "thrown 500"];
    expect(await Promise.all(users.map(outcome))).toEqual(want);
    // Asked again: the same outcome, and only the 5xx goes out again (a 4xx is never re-sent unchanged).
    expect(await Promise.all(users.map(outcome))).toEqual(want);
    expect(calls).toEqual([...users, "server"]);
  });
});
