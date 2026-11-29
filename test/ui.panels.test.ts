/**
 * The M2 panels: the store's models (decisions, airlock, proof, bill, logistics, ask, resolve) and their renderers, the
 * D1 rule (nothing to act on once an incident is closed), ranks and decision ids from the door, the family's zone,
 * and the charts with their synthetic badges.
 */
import { describe, expect, test } from "bun:test";
import type { AirlockCrossing, Bill, DecisionRecord, IncidentSummary, LessonsStored, LogisticsAnswer, MetricsReport, PageView, PhoneRow, PostmortemReady, ProofResult, UiEvent } from "../src/shared/contracts.ts";
import { PROOF_CHECKS } from "../src/shared/contracts.ts";
import { renderCharts } from "../src/ui/public/js/charts.js";
import { auditPasses, clock, renderAirlock, renderAsk, renderBill, renderDecisions, renderLogistics, renderPhones, renderProof, renderResolve, sync } from "../src/ui/public/js/render.js";
import {
  PANELS,
  airlockModel,
  allowed,
  applyEvent,
  askModel,
  createState,
  decisionsModel,
  familyTz,
  loadSnapshot,
  logisticsModel,
  markAnswered,
  phonesModel,
  phonesNeedRefetch,
  proofModel,
  resolveModel,
} from "../src/ui/public/js/store.js";
import { panelNodes } from "../src/ui/public/js/view.js";
import { demoDecisions } from "../src/ui/fake-door.ts";
import { allElements, doc, fakeDocument, type FakeElement } from "./ui.helpers.test.ts";

const ID = "800123";
const HOSTILE = `<img src=x onerror="alert(1)"> & <script>alert(2)</script>`;
let t = Date.parse("2026-11-29T08:07:16Z");
type WithoutT<E> = E extends unknown ? Omit<E, "t"> : never;
const ev = (e: WithoutT<UiEvent>): UiEvent => ({ ...e, t: (t += 1000) }) as UiEvent;
const summary = (patch: Partial<IncidentSummary> = {}): IncidentSummary => ({ incident_id: ID, mode: "demo", situation: "er_visit", state: "live", opened_at: "2026-11-29T08:07:16Z", resolved_at: null, glass: `bgx-glass-d-${ID}`, t_er_sheet_ms: 5800, ...patch });
const phone = (patch: Partial<PhoneRow>): PhoneRow => ({ phone_id: "ph-ben001", role: "child_b", display_name: "Ben", state: "ringing", page_id: null, rang_at: null, acked_at: null, joined: "drill_page", ...patch });
const page = (patch: Partial<PageView>): PageView => ({ page_id: `p-${ID}-001`, incident_id: ID, role: "child_b", template_id: "incident_open", text: "DRILL · Paged. Ack: [link]", backend: "webphones", priority: 0, drill: true, sent_at: "2026-11-29T08:07:16Z", acked_at: null, escalated: false, ...patch });
const TOKEN = "aaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function mountAll(nodes: ReturnType<typeof renderBill>): FakeElement {
  const root = fakeDocument.createElement("div");
  sync(root as unknown as Element, nodes, doc);
  return root;
}
const buttons = (root: FakeElement) => allElements(root).filter((e) => e.localName === "button");

/** A demo with Ben ringing on an ack page and an ASK page carrying its decision id. */
function liveDemo(patch: Partial<IncidentSummary> = {}) {
  const s = createState();
  loadSnapshot(s, { incidents: [summary(patch)], phones: [phone({ rank: 1 })] });
  applyEvent(s, ev({ type: "computer", row: { name: `bgx-glass-d-${ID}`, role: "glass", host: "sprite", state: "ready", incident_id: ID, born_at: "2026-11-29T08:07:16Z", gone_at: null, lived_s: null, can_read: "Demo Family", box_status: 200, egress: "gateway_only", cost_usd: null } }));
  applyEvent(s, ev({ type: "page", page: page({}) }));
  applyEvent(s, ev({ type: "page", page: page({ page_id: `p-${ID}-002`, template_id: "ask_yes_no", text: "DRILL · May I ask someone to bring an overnight bag? Yes: [link] · No: [link]", sent_at: "2026-11-29T08:07:30Z", decision_id: `d-${ID}-004` }) }));
  for (const d of demoDecisions(ID)) applyEvent(s, ev({ type: "decision", incident_id: ID, decision: d }));
  return s;
}

describe("nothing to act on once the incident is closed (D1)", () => {
  test("an incident event re-renders every panel, the phones included", () => {
    const s = liveDemo();
    const panels = applyEvent(s, ev({ type: "incident", incident: summary({ state: "resolving" }) }));
    expect(panels).toContain("phones");
    expect(new Set(panels)).toEqual(new Set(PANELS));
  });

  for (const closed of ["resolved", "failed"] as const) {
    test(`${closed}: no Ack, no Yes/No, no Join, no resolve, ask or proof`, () => {
      const s = liveDemo();
      expect(allowed(s, ID, TOKEN)).toMatchObject({ phones: true, join: true, resolve: true, ask: true, proof: true });
      if (closed === "resolved") applyEvent(s, ev({ type: "incident", incident: summary({ state: "resolving" }) }));
      applyEvent(s, ev({ type: "incident", incident: summary({ state: closed }) }));
      expect(allowed(s, ID, TOKEN)).toEqual({ open: false, phones: false, join: false, resolve: false, ask: false, proof: false, logistics: false });
      const nodes = panelNodes("phones", s, { focus: ID, now: t, live: true, token: TOKEN, join: { state: "idle" } })!;
      const root = mountAll(nodes);
      expect(buttons(root)).toEqual([]);
      expect(root.textContent).not.toContain("Join as Aunt");
    });
  }

  test("on-page phones act only with a token, and only in a demo", () => {
    const s = liveDemo();
    expect(allowed(s, ID, null)).toMatchObject({ phones: false, join: true, resolve: false });
    const drill = liveDemo({ mode: "drill" });
    expect(allowed(drill, ID, TOKEN)).toMatchObject({ phones: false, join: false, resolve: true, ask: true });
  });
});

describe("v2.1 fields from the door", () => {
  test("Yes/No uses PageView.decision_id, and an answer this page gave hides it", () => {
    const s = liveDemo();
    const msgs = () => phonesModel(s, ID, true)[0]!.messages;
    expect(msgs().find((m) => m.page_id === `p-${ID}-002`)!.ask).toEqual({ decision_id: `d-${ID}-004` });
    markAnswered(s, `d-${ID}-004`, "yes");
    expect(msgs().find((m) => m.page_id === `p-${ID}-002`)!.ask).toBeNull();
  });

  test("a door-made Yes/No (d-<id>-9NN, no DecisionRecord) still gets its buttons", () => {
    const s = liveDemo();
    applyEvent(s, ev({ type: "page", page: page({ page_id: `p-${ID}-003`, template_id: "pet_care", text: "DRILL · Can you look after the pets by 07:30? Yes: [link] · No: [link]", sent_at: "2026-11-29T08:08:00Z", decision_id: `d-${ID}-901` }) }));
    expect(phonesModel(s, ID, true)[0]!.messages[0]).toMatchObject({ page_id: `p-${ID}-003`, ask: { decision_id: `d-${ID}-901` } });
  });

  test("phones sort by rank on every phone event (a plan edit makes Ada #1); a v2 door keeps its order and is re-fetched", () => {
    const s = createState();
    loadSnapshot(s, { phones: [phone({ rank: 1 }), phone({ phone_id: "ph-ada001", role: "child_a", display_name: "Ada", state: "idle", rank: 2 }), phone({ phone_id: "ph-aunt01", role: "aunt", display_name: "Aunt Rosa", state: "idle", rank: null })] });
    expect(phonesModel(s, ID, false).map((p) => p.display_name)).toEqual(["Ben", "Ada", "Aunt Rosa"]);
    applyEvent(s, ev({ type: "phone", row: phone({ phone_id: "ph-ada001", role: "child_a", display_name: "Ada", state: "idle", rank: 1 }) }));
    applyEvent(s, ev({ type: "phone", row: phone({ rank: 2 }) }));
    expect(phonesModel(s, ID, false).map((p) => [p.display_name, p.rank])).toEqual([["Ada", 1], ["Ben", 2], ["Aunt Rosa", null]]);
    expect(phonesNeedRefetch(s)).toBe(false);
    const v2 = createState();
    loadSnapshot(v2, { phones: [phone({ phone_id: "ph-ada001" }), phone({})] });
    expect(phonesModel(v2, ID, false).map((p) => p.phone_id)).toEqual(["ph-ada001", "ph-ben001"]);
    expect(phonesNeedRefetch(v2)).toBe(true);
  });

  test("clocks use IncidentSummary.tz when the door sends it", () => {
    const s = createState();
    loadSnapshot(s, { incidents: [summary({ tz: "America/Chicago" })] });
    expect(familyTz(s, ID)).toBe("America/Chicago");
    expect(clock("2026-11-29T08:07:16Z", familyTz(s, ID))).toBe("02:07:16");
  });

  test("postmortem and lessons arrive as events or in the incident view", () => {
    const pm: PostmortemReady = { ok: true, files: ["postmortem", "review"], box_writes_total: 21, box_writes_outside_window: 0, error: null };
    const ls: LessonsStored = { kept: 4, superseded: 2, rejected: 0, namespace: "demo", audit: { canaries: 30, max_similarity: 0.41, exact_hits: 0, positive_min: 0.83, baseline_max: 0.44 } };
    const s = createState();
    expect(applyEvent(s, ev({ type: "postmortem", incident_id: ID, result: pm }))).toEqual(["resolve"]);
    expect(applyEvent(s, ev({ type: "lessons", incident_id: ID, stored: ls }))).toEqual(["resolve"]);
    expect(resolveModel(s, ID, t)).toMatchObject({ postmortem: pm, lessons: ls });
    const fromView = createState();
    loadSnapshot(fromView, { view: { ...summary({ state: "resolved" }), pages: [], decisions: [], timeline: [], airlock: [], glass_status: null, proofs: [], access: [], answers: [], postmortem: pm, lessons: ls } });
    expect(resolveModel(fromView, ID, t)).toMatchObject({ state: "resolved", postmortem: pm, lessons: ls });
    const text = mountAll(renderResolve(resolveModel(fromView, ID, t), { enabled: false, busy: false })).textContent;
    expect(text).toContain("21 Box writes · 0 outside the window");
    expect(text).toContain("Lessons: 4 kept · 2 superseded · 0 rejected · namespace demo");
    expect(text).toContain("Canary audit: 30 canaries · max similarity 0.41 · 0 exact hits · positive control 0.83 · pass");
    expect(text).not.toContain("Resolve: delete the glass");
  });

  test("the canary audit passes only 0.15 below the positive control with no exact hit", () => {
    const a = { canaries: 30, max_similarity: 0.41, exact_hits: 0, positive_min: 0.83, baseline_max: 0.44 };
    expect(auditPasses(a)).toBe(true);
    expect(auditPasses({ ...a, max_similarity: 0.69 })).toBe(false);
    expect(auditPasses({ ...a, exact_hits: 1 })).toBe(false);
    expect(auditPasses({ ...a, positive_min: null })).toBe(false);
  });
});

describe("decisions", () => {
  test("computed numbers only: the graduated AUTO, the honest 'not graduated' row, empty cells without stats", () => {
    const s = liveDemo();
    const rows = decisionsModel(s, ID);
    expect(rows.map((r) => r.step)).toEqual(["notify_relative", "pharmacy_lookup", "pet_care", "overnight_bag", "tell_employer", "hotel_for_relative", "school_pickup"]);
    expect(rows[0]).toMatchObject({ decision: "auto", graduation: "graduated", n: { k: 68, n: 70 }, lb95: 0.902 });
    expect(rows[3]).toMatchObject({ decision: "ask", reason: "not_graduated", graduation: "not_graduated", n: { k: 12, n: 12 } });
    expect(rows[1]).toMatchObject({ graduation: null, n: null, lb95: null, p: null });
    expect(rows[4]!.label).toBe("remind you to tell the patient's employer");
    const text = mountAll(renderDecisions(rows)).textContent;
    expect(text).toContain("graduated: 68/70, LB 0.902");
    expect(text).toContain("not graduated: 12/12, LB 0.757 (needs n ≥ 30 and LB ≥ 0.90)");
    expect(text).toContain("unsure (0.3 to 0.7)");
  });

  test("an ASK shows who answered, from the timeline", () => {
    const s = liveDemo();
    applyEvent(s, ev({ type: "timeline", incident_id: ID, event: { n: 30, type: "ask_answered", at: "2026-11-29T08:09:00Z", role: "child_a", step: "pet_care", verdict: "yes" }, text: "02:09:00 · Ada answered yes." }));
    expect(decisionsModel(s, ID).find((r) => r.step === "pet_care")!.answer).toEqual({ role: "child_a", name: "child_a", verdict: "yes" });
    applyEvent(s, ev({ type: "phone", row: phone({ phone_id: "ph-ada001", role: "child_a", display_name: "Ada", state: "idle", rank: 2 }) }));
    expect(decisionsModel(s, ID).find((r) => r.step === "pet_care")!.answer).toMatchObject({ name: "Ada", verdict: "yes" });
    // A later line for the same step answers a page that came after the ASK (the first answer wins): the row keeps Ada's.
    applyEvent(s, ev({ type: "timeline", incident_id: ID, event: { n: 31, type: "ask_answered", at: "2026-11-29T08:09:30Z", role: "spouse", step: "pet_care", verdict: "no" }, text: "02:09:30 · Mom answered no." }));
    expect(decisionsModel(s, ID).find((r) => r.step === "pet_care")!.answer).toMatchObject({ role: "child_a", name: "Ada", verdict: "yes" });
    expect(decisionsModel(s, ID).find((r) => r.step === "overnight_bag")!.answer).toBeNull();
    const money = decisionsModel(s, ID).find((r) => r.step === "hotel_for_relative")!;
    expect(money).toMatchObject({ yes_no: false, answer: null });
    const text = mountAll(renderDecisions(decisionsModel(s, ID))).textContent;
    expect(text).toContain("answer: Ada: yes");
    expect(text.match(/answer: waiting/g)?.length).toBe(2);
  });
});

describe("airlock, proof, bill, logistics, ask", () => {
  const crossing = (seq: number, verdict: "pass" | "reject" = "pass"): AirlockCrossing => ({ at: "2026-11-29T08:07:20Z", incident_id: ID, from: "glass", to: "door", kind: "needs", seq, bytes: 400, fields: ["playbook_hint", "local_time", "weekday", "on_call", "notify", "place", "needs", "allow_auto"], sha256: "a".repeat(64), verdict, issues: verdict === "reject" ? ["$.body.x: not allowed"] : [] });

  test("airlock: totals over every crossing, newest rows first, a repeat counted once", () => {
    const s = createState();
    for (let i = 1; i <= 14; i++) applyEvent(s, ev({ type: "airlock", crossing: crossing(i, i === 14 ? "reject" : "pass") }));
    applyEvent(s, ev({ type: "airlock", crossing: crossing(14, "reject") }));
    const m = airlockModel(s, ID);
    expect(m).toMatchObject({ total: 14, bytes: 5600, rejected: 1 });
    expect(m.rows.map((c) => c.seq)).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    const text = mountAll(renderAirlock(m)).textContent;
    expect(text).toContain("14 crossings · 5.60 KB in all · 1 rejected");
    expect(text).toContain("8 fields: playbook_hint, local_time, weekday, on_call, notify, place +2 more");
  });

  test("proof: one button per PROOF_CHECKS entry; the fake Box's delete proof is labeled simulated", () => {
    const s = liveDemo();
    const r: ProofResult = { incident_id: ID, check: "box_delete_refused", ok: true, observed: '{"refused":true}', rc: 0, ms: 140, transcript: "", at: "2026-11-29T08:08:00Z" };
    applyEvent(s, ev({ type: "proof", result: r }));
    const m = proofModel(s, ID);
    expect(m.checks.map((c) => c.check)).toEqual([...PROOF_CHECKS]);
    const root = mountAll(renderProof(m, { enabled: true, box: "fake" }));
    expect(buttons(root).map((b) => b.getAttribute("data-check"))).toEqual([...PROOF_CHECKS]);
    expect(root.textContent).toContain("PASS · simulated (fake Box)");
    expect(root.textContent).toContain("glass · simulated");
    expect(mountAll(renderProof(m, { enabled: true, box: "gateway" })).textContent).not.toContain("simulated");
    expect(buttons(mountAll(renderProof(m, { enabled: false }))).every((b) => b.hasAttribute("disabled"))).toBe(true);
  });

  test("bill: the glass's bytes to model providers first, the Sprites cost as an estimate", () => {
    const bill: Bill = { since: "2026-11-29T00:00:00Z", providers: [{ provider: "sprites", calls: 40, cost_usd: 0, bytes_out: 8192 }], sprites: { source: "estimate", compute_usd: 0.0021, storage_usd: null, as_of: "2026-11-29T08:10:00Z" }, glass_to_providers_bytes: 0 };
    const s = createState();
    expect(applyEvent(s, ev({ type: "bill", bill }))).toEqual(["bill"]);
    const text = mountAll(renderBill(s.bill)).textContent;
    expect(text.startsWith("To model providers from the glass: 0 B")).toBe(true);
    expect(text).toContain("$0.0021 · estimate (cgroup cpu.stat)");
    expect(text).toContain("8.19 KB");
  });

  const answer = (query_id: string, patch: Partial<LogisticsAnswer> = {}): LogisticsAnswer => ({
    query_id,
    need: "pharmacy_24h",
    place: "hosp_02",
    kind: "places",
    source: "memory",
    latency_ms: 490,
    cost_usd: 0,
    answer: { name: HOSTILE, address: null, open_now: true, hours_today: "Open 24 hours", distance_km: 0.6, source_url: "https://example.org/synthetic", run_id: null, dataset_id: null, fetched_at: "2026-11-26T08:00:00Z", valid_to: null },
    actor: null,
    recipe: null,
    candidates: [],
    ...patch,
  });

  test("logistics: this incident's answers and the page's own incident-less ones; source/age and sommelier cards", () => {
    const s = createState();
    for (const q of [`l-${ID}-001`, "l-0000-001", "l-0000-002", "l-800999-001"]) applyEvent(s, ev({ type: "logistics", answer: answer(q) }));
    expect(logisticsModel(s, ID, ["l-0000-002"]).map((a) => a.query_id)).toEqual(["l-800123-001", "l-0000-002"]);
    expect(logisticsModel(s, null, []).map((a) => a.query_id)).toEqual([]);
    const live = answer(`l-${ID}-002`, { source: "live", latency_ms: 10_100, cost_usd: 0.004, actor: "scraperlink/google-maps-scraper", recipe: { successes: 3, tries: 3, usd_per_answer: 0.004 }, candidates: [{ actor: "compass/crawler-google-places", score: 0.88, feasible: false, note: "Minimum charge is above our cap" }] });
    const places = [{ id: "hosp_02", name: "Northwestern Memorial ER" }];
    const form = { need: "pharmacy_24h" as const, place: "hosp_02", live: false, pending: false };
    const root = mountAll(renderLogistics([live], { places, form, enabled: true, nowMs: Date.parse("2026-11-29T08:00:00Z") }));
    const text = root.textContent;
    expect(text).toContain("A 24-hour pharmacy near Northwestern Memorial ER");
    expect(text).toContain("from a live run · 10.10 s · $0.0040 · map places");
    expect(text).toContain("3 days ago (2026-11-26)");
    expect(text).toContain("3/3 answers · $0.0040 per answer");
    expect(text).toContain("over the cap");
    expect(allElements(root).filter((e) => e.localName === "option").length).toBe(31);
    expect(mountAll(renderLogistics([answer("l-0000-003")], { places, form, enabled: true, nowMs: t })).textContent).toContain("Answered from the desk's memory, so no Actor ran.");
    expect(allElements(root).some((e) => e.localName === "script" || e.localName === "img")).toBe(false);
  });

  test("ask: the fake Box keeps the answer in the glass; the gateway Box links app.box.com", () => {
    const s = createState();
    applyEvent(s, ev({ type: "glass_status", incident_id: ID, status: { phase: "steady", egress_ok: true, binder: { files: 12, bytes: 48213, skipped: 0 }, box: { reads: 13, writes: 4, bytes_out: 6144, er_sheet_file_id: null }, provider_bytes_out: 0, model: "ready", model_id: "qwen3:4b-instruct", timings_ms: { self_check: 180, mount: 1100, er_sheet: 3900, model_ready: 19400 }, error: null } }));
    applyEvent(s, ev({ type: "shelf", incident_id: ID, chunks_done: 149, chunks_total: 149, bytes: 2_580_000_000, model_id: "qwen3:4b-instruct" }));
    applyEvent(s, ev({ type: "answer", incident_id: ID, q_id: "q01", ok: true, ms: 3900, version: 1, box_file_id: null }));
    const m = askModel(s, ID);
    expect(m).toMatchObject({ model: "ready", model_id: "qwen3:4b-instruct", answers: [{ q_id: "q01" }] });
    const fake = mountAll(renderAsk(m, { enabled: true, box: "fake", pending: ["q02"] })).textContent;
    expect(fake).toContain("Local model qwen3:4b-instruct: ready on this glass");
    expect(fake).toContain("Shelf: 149 of 149 chunks (2.58 GB) over the Sprites API");
    expect(fake).toContain("The answer stays in the glass (fake Box)");
    expect(fake).toContain("q02 · the model is thinking…");
    applyEvent(s, ev({ type: "answer", incident_id: ID, q_id: "q02", ok: true, ms: 5000, version: 1, box_file_id: "1234567890" }));
    const links = allElements(mountAll(renderAsk(askModel(s, ID), { enabled: true, box: "gateway" }))).filter((e) => e.localName === "a");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://app.box.com/file/1234567890"]);
    applyEvent(s, ev({ type: "incident", incident: summary({ state: "resolving" }) }));
    applyEvent(s, ev({ type: "incident", incident: summary({ state: "resolved" }) }));
    expect(mountAll(renderAsk(askModel(s, ID), { enabled: false, box: "fake" })).textContent).toContain("Local model qwen3:4b-instruct: deleted with the glass");
  });

  test("hostile display text stays text in every M2 panel", () => {
    const s = liveDemo();
    applyEvent(s, ev({ type: "airlock", crossing: { ...crossing(1), kind: "needs", fields: [HOSTILE], issues: [HOSTILE], verdict: "reject" } }));
    applyEvent(s, ev({ type: "proof", result: { incident_id: ID, check: "env_keys", ok: false, observed: HOSTILE, rc: 1, ms: 9, transcript: HOSTILE, at: "2026-11-29T08:08:00Z" } }));
    applyEvent(s, ev({ type: "logistics", answer: answer(`l-${ID}-001`, { candidates: [{ actor: "a/b", score: 0.5, feasible: true, note: HOSTILE }] }) }));
    const root = fakeDocument.createElement("div");
    for (const p of ["decisions", "airlock", "proof", "logistics"] as const) {
      const part = fakeDocument.createElement("section");
      sync(part as unknown as Element, panelNodes(p, s, { focus: ID, now: t, live: true, token: TOKEN, places: [{ id: "hosp_02", name: "Northwestern Memorial ER" }] })!, doc);
      root.appendChild(part);
    }
    const tags = allElements(root).map((e) => e.localName);
    expect(tags).not.toContain("script");
    expect(tags).not.toContain("img");
    expect(root.textContent.split(HOSTILE).length - 1).toBeGreaterThanOrEqual(4);
  });
});

describe("charts", () => {
  const rec = (key: string, unit: MetricsReport["records"][number]["unit"], value: number, synthetic: boolean, p50: number | null = null, p95: number | null = null): MetricsReport["records"][number] => ({ id: key.startsWith("m8") ? "M8" : "M1", key, label: key, value, unit, n: 12, p50, p95, source: "test", measured_at: "2026-11-29T08:00:00Z", synthetic, note: null });

  test("timings and the Pinecone margin chart, each with its badge; no report says so", () => {
    const report: MetricsReport = { v: 1, generated_at: "2026-11-29T08:00:00Z", git_sha: "abcdef1234", records: [rec("m1.pin_to_er_sheet_s", "s", 6.2, false, 6.2, 9.8), rec("m8.margin.dense", "ratio", 0.967, true), rec("m8.margin.sparse", "ratio", 0.718, true), rec("m1.births", "count", 12, false)] };
    const root = mountAll(renderCharts(report));
    const figures = allElements(root).filter((e) => e.localName === "figure");
    expect(figures.map((f) => f.getAttribute("data-key"))).toEqual(["timings", "margin", "values"]);
    const badgeOf = (key: string) => allElements(figures.find((f) => f.getAttribute("data-key") === key)!).find((e) => (e.getAttribute("class") ?? "").startsWith("badge"))!.textContent;
    expect([badgeOf("timings"), badgeOf("margin"), badgeOf("values")]).toEqual(["measured", "synthetic", "measured"]);
    expect(root.textContent).toContain("2 of 4 records are synthetic");
    expect(root.textContent).toContain("p50 6.20 s · p95 9.80 s · n 12");
    const fills = allElements(figures[1]!).filter((e) => e.getAttribute("class") === "fill").map((e) => e.getAttribute("width"));
    expect(fills).toEqual(["96.70", "71.80"]);
    const mixed = mountAll(renderCharts({ ...report, records: [rec("m1.pin_to_er_sheet_s", "s", 6, false, 6, 10), rec("m1.delete_to_404_ms", "ms", 500, false, 500, 1000)] }));
    const widths = allElements(mixed).filter((e) => e.getAttribute("class") === "fill").map((e) => e.getAttribute("width"));
    expect(widths).toEqual(["60.00", "100.00", "5.00", "10.00"]);
    expect(mountAll(renderCharts(null)).textContent).toContain("No metrics report yet.");
  });
});

describe("view", () => {
  test("every drill panel renders from an empty state", () => {
    const s = createState();
    for (const p of PANELS.filter((x) => x !== "controls" && x !== "banner")) {
      const nodes = panelNodes(p, s, { focus: null, now: t, live: true, token: null });
      expect({ p, ok: Array.isArray(nodes) && nodes.length > 0 }).toEqual({ p, ok: true });
      mountAll(nodes!);
    }
  });

  test("a replay is read-only", () => {
    const s = liveDemo();
    const root = mountAll(panelNodes("phones", s, { focus: ID, now: t, live: false })!);
    expect(buttons(root)).toEqual([]);
    expect(renderPhones({ phones: phonesModel(s, ID, false), join: null }).length).toBe(1);
  });
});
