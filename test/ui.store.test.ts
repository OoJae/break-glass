/**
 * src/ui/public/js/store.js: rows move only along the contract's state machines, late events never move a row
 * backwards, and the access strip, phones and timeline models say what happened. The last test feeds a whole fake-door
 * run through the store, the way site/replay.html will.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccessRow, ComputerRow, DecisionRecord, DemoResponse, IncidentSummary, PageView, PhoneRow, ReplayFile, UiEvent } from "../src/shared/contracts.ts";
import { accessModel, applyEvent, asksAbout, computersModel, createState, familyOffset, focusIncident, loadSnapshot, phonesModel, timelineModel } from "../src/ui/public/js/store.js";
import { renderAccess, sync } from "../src/ui/public/js/render.js";
import { demoDecisions, startFakeDoor } from "../src/ui/fake-door.ts";
import { allElements, doc, fakeDocument } from "./ui.helpers.test.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-ui-store-"));

const ID = "800123";
const GLASS = `bgx-glass-d-${ID}`;
let t = Date.parse("2026-11-29T08:07:16Z");
type WithoutT<E> = E extends unknown ? Omit<E, "t"> : never;
const ev = (e: WithoutT<UiEvent>): UiEvent => ({ ...e, t: (t += 1000) }) as UiEvent;
const glass = (patch: Partial<ComputerRow>): ComputerRow => ({ name: GLASS, role: "glass", host: "sprite", state: "born", incident_id: ID, born_at: "2026-11-29T08:07:16Z", gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null, ...patch });
const phone = (patch: Partial<PhoneRow>): PhoneRow => ({ phone_id: "ph-ben001", role: "child_b", display_name: "Ben", state: "idle", page_id: null, rang_at: null, acked_at: null, joined: "drill_page", ...patch });
const page = (patch: Partial<PageView>): PageView => ({ page_id: `p-${ID}-001`, incident_id: ID, role: "child_b", template_id: "incident_open", text: "DRILL · Paged. Ack: [link]", backend: "webphones", priority: 0, drill: true, sent_at: "2026-11-29T08:07:16Z", acked_at: null, escalated: false, ...patch });
const access = (patch: Partial<AccessRow>): AccessRow => ({ incident_id: ID, caller: "desk", sprite: "hg-dev", phase: "before", status: 403, body: "sprite name must start with 'bgx-glass-'", at: "2026-11-29T08:07:16Z", ...patch });
const summary = (patch: Partial<IncidentSummary>): IncidentSummary => ({ incident_id: ID, mode: "demo", situation: "er_visit", state: "opening", opened_at: "2026-11-29T08:07:16Z", resolved_at: null, glass: null, t_er_sheet_ms: null, ...patch });

describe("state machines", () => {
  test("a glass moves born → locked → ready → gone, and never comes back from gone", () => {
    const s = createState();
    for (const state of ["born", "locked", "ready", "gone"] as const) expect(applyEvent(s, ev({ type: "computer", row: glass({ state }) }))).toContain("computers");
    expect(applyEvent(s, ev({ type: "computer", row: glass({ state: "ready" }) }))).toEqual([]);
    expect(s.computers.get(GLASS)!.state).toBe("gone");
    expect(s.refusals).toEqual([`computer ${GLASS}: gone → ready`]);
  });

  test("an incident cannot leave resolved", () => {
    const s = createState();
    applyEvent(s, ev({ type: "incident", incident: summary({ state: "resolved" }) }));
    expect(applyEvent(s, ev({ type: "incident", incident: summary({ state: "live" }) }))).toEqual([]);
    expect(s.incidents.get(ID)!.state).toBe("resolved");
  });

  test("phones: a late 'ringing' for an answered ring is stale; a new ring and idle are not", () => {
    const s = createState();
    applyEvent(s, ev({ type: "phone", row: phone({ state: "ringing", rang_at: "2026-11-29T08:07:16Z" }) }));
    applyEvent(s, ev({ type: "phone", row: phone({ state: "acked", rang_at: "2026-11-29T08:07:16Z", acked_at: "2026-11-29T08:07:20Z" }) }));
    expect(applyEvent(s, ev({ type: "phone", row: phone({ state: "ringing", rang_at: "2026-11-29T08:07:16Z" }) }))).toEqual([]);
    expect(applyEvent(s, ev({ type: "phone", row: phone({ state: "ringing", rang_at: "2026-11-29T08:08:16Z" }) }))).toEqual(["phones"]);
    expect(applyEvent(s, ev({ type: "phone", row: phone({ state: "idle", rang_at: "2026-11-29T08:08:16Z" }) }))).toEqual(["phones"]);
  });

  test("a page's acked_at never goes back to null", () => {
    const s = createState();
    applyEvent(s, ev({ type: "page", page: page({}) }));
    applyEvent(s, ev({ type: "ack", incident_id: ID, page_id: `p-${ID}-001`, role: "child_b", latency_s: 4 }));
    applyEvent(s, ev({ type: "page", page: page({ escalated: true }) }));
    expect(s.pages.get(`p-${ID}-001`)).toMatchObject({ escalated: true });
    expect(s.pages.get(`p-${ID}-001`)!.acked_at).not.toBeNull();
  });
});

describe("models", () => {
  test("access: the glass row appears with its first probe (here a 200) and is deleted once gone; the window is born → gone", () => {
    const s = createState();
    loadSnapshot(s, {
      computers: [
        { name: "laptop", role: "door", host: "laptop", state: "awake", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null },
        { name: "hg-dev", role: "desk", host: "sprite", state: "awake", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null },
      ],
    });
    applyEvent(s, ev({ type: "access", row: access({}) }));
    applyEvent(s, ev({ type: "access", row: access({ caller: "door", sprite: null, status: 0, body: "laptop: not a Sprite" }) }));
    applyEvent(s, ev({ type: "computer", row: glass({}) }));
    const now = Date.parse("2026-11-29T08:08:16Z");
    expect(accessModel(s, ID, now).rows.map((r) => [r.name, r.status])).toEqual([
      ["laptop", 0],
      ["hg-dev", 403],
    ]);
    expect(accessModel(s, ID, now).window).toEqual({ from: "2026-11-29T08:07:16Z", to: null, seconds: 60 });
    applyEvent(s, ev({ type: "access", row: access({ caller: "glass", sprite: GLASS, phase: "during", status: 200, body: "Break Glass (agent)" }) }));
    applyEvent(s, ev({ type: "computer", row: glass({ state: "gone", gone_at: "2026-11-29T08:11:40Z", lived_s: 264 }) }));
    const m = accessModel(s, ID, now);
    expect(m.rows.at(-1)).toMatchObject({ name: GLASS, status: 200, deleted: true });
    expect(m.window).toEqual({ from: "2026-11-29T08:07:16Z", to: "2026-11-29T08:11:40Z", seconds: 264 });
    expect(computersModel(s, ID).map((c) => c.name)).toEqual(["laptop", "hg-dev", GLASS]);
    const replayed = createState();
    applyEvent(replayed, ev({ type: "computer", row: { ...glass({}), name: "hg-dev", role: "desk", incident_id: null, born_at: null } }));
    applyEvent(replayed, ev({ type: "computer", row: { ...glass({}), name: "laptop", role: "door", host: "laptop", incident_id: null, born_at: null } }));
    applyEvent(replayed, ev({ type: "access", row: access({}) }));
    applyEvent(replayed, ev({ type: "access", row: access({ caller: "door", sprite: null, status: 0, body: "laptop: not a Sprite" }) }));
    expect(accessModel(replayed, ID, now).rows.map((r) => r.name)).toEqual(["laptop", "hg-dev"]);
    expect(computersModel(s, "800999").map((c) => c.name)).toEqual(["laptop", "hg-dev"]);
  });

  test("access: with the fake Box the glass row shows its 404 and the gateway's words, then 'deleted · 404' once the glass is gone", () => {
    const s = createState();
    const words = "no box connection configured for this organization";
    const now = Date.parse("2026-11-29T08:08:16Z");
    applyEvent(s, ev({ type: "computer", row: glass({}) }));
    expect(accessModel(s, ID, now).rows).toEqual([]);
    applyEvent(s, ev({ type: "access", row: access({ caller: "glass", sprite: GLASS, phase: "during", status: 404, body: words }) }));
    expect(accessModel(s, ID, now).rows).toEqual([expect.objectContaining({ name: GLASS, status: 404, body: words, phase: "during", deleted: false })]);
    const glassRow = () => {
      const root = fakeDocument.createElement("div");
      sync(root as unknown as Element, renderAccess(accessModel(s, ID, now), { tz: "UTC" }), doc);
      const li = allElements(root).find((e) => e.getAttribute("data-key") === GLASS)!;
      const part = (c: string) => allElements(li).find((e) => e.getAttribute("class") === c)!.textContent;
      return { class: li.getAttribute("class"), code: part("code"), words: part("words") };
    };
    expect(glassRow()).toEqual({ class: "access-row role-glass", code: "404", words });
    applyEvent(s, ev({ type: "computer", row: glass({ state: "gone", gone_at: "2026-11-29T08:11:40Z", lived_s: 264 }) }));
    expect(glassRow()).toEqual({ class: "access-row role-glass deleted", code: "deleted · 404", words: "the glass is gone" });
  });

  test("phones: actions only with a demo token; Ack on the newest ringing page; an ASK re-sent to the new #1 can be answered on both", () => {
    const s = createState();
    loadSnapshot(s, { phones: [phone({ state: "ringing" }), phone({ phone_id: "ph-ada001", role: "child_a", display_name: "Ada" })] });
    const petAsk = "DRILL · May I ask someone to look after the pets? Yes: [link] · No: [link]";
    applyEvent(s, ev({ type: "page", page: page({}) }));
    applyEvent(s, ev({ type: "page", page: page({ page_id: `p-${ID}-002`, sent_at: "2026-11-29T08:08:16Z" }) }));
    const ask = demoDecisions(ID).find((d) => d.step === "pet_care") as DecisionRecord;
    applyEvent(s, ev({ type: "decision", incident_id: ID, decision: ask }));
    applyEvent(s, ev({ type: "page", page: page({ page_id: `p-${ID}-003`, template_id: "ask_yes_no", text: petAsk, sent_at: "2026-11-29T08:08:30Z" }) }));
    const actions = (canAct: boolean) => phonesModel(s, ID, canAct).map((p) => p.messages.map((m) => [m.page_id, m.ack, m.ask?.decision_id ?? null]));
    expect(actions(false)).toEqual([
      [
        [`p-${ID}-003`, false, null],
        [`p-${ID}-002`, false, null],
      ],
      [],
    ]);
    expect(actions(true)[0]).toEqual([
      [`p-${ID}-003`, false, ask.decision_id],
      [`p-${ID}-002`, true, null],
      [`p-${ID}-001`, false, null],
    ]);
    applyEvent(s, ev({ type: "page", page: page({ page_id: `p-${ID}-009`, role: "child_a", template_id: "ask_yes_no", text: petAsk, sent_at: "2026-11-29T09:00:00Z" }) }));
    expect(actions(true)[1]).toEqual([[`p-${ID}-009`, false, ask.decision_id]]);
    applyEvent(s, ev({ type: "timeline", incident_id: ID, event: { n: 9, type: "ask_answered", at: "2026-11-29T09:00:05Z", role: "child_a", step: "pet_care", verdict: "yes" }, text: "answered" }));
    expect(phonesModel(s, ID, true).flatMap((p) => p.messages).every((m) => m.ask === null)).toBe(true);
  });

  test("a phone keeps every message waiting for an action and the two newest others", () => {
    const s = createState();
    loadSnapshot(s, { phones: [phone({})] });
    for (let i = 1; i <= 5; i++) applyEvent(s, ev({ type: "page", page: page({ page_id: `p-${ID}-00${i}`, template_id: "er_sheet_ready", text: `DRILL · page ${i}`, sent_at: `2026-11-29T08:0${i}:00Z` }) }));
    expect(phonesModel(s, ID, true)[0]!.messages.map((m) => m.page_id)).toEqual([`p-${ID}-005`, `p-${ID}-004`]);
  });

  test("asksAbout matches an ASK page to its step, {subject} included", () => {
    expect(asksAbout("DRILL · May I remind you to tell Dad's employer? Yes: [link] · No: [link]", "tell_employer")).toBe(true);
    expect(asksAbout("DRILL · May I remind you to tell Dad's employer? Yes: [link] · No: [link]", "tell_school")).toBe(false);
    expect(asksAbout("DRILL · May I ask someone to bring an overnight bag? Yes: [link] · No: [link]", "overnight_bag")).toBe(true);
  });

  test("the family's clock comes from the door's own timeline line", () => {
    const s = createState();
    expect(familyOffset(s, ID)).toBeNull();
    applyEvent(s, ev({ type: "timeline", incident_id: ID, event: { n: 1, type: "incident_opened", at: "2026-11-29T08:07:16Z" }, text: "02:07:16 · Demo drill opened from the fridge card." }));
    expect(familyOffset(s, ID)).toBe(-360);
    const lagos = createState();
    applyEvent(lagos, ev({ type: "timeline", incident_id: ID, event: { n: 1, type: "incident_opened", at: "2026-11-29T23:30:00Z" }, text: "00:30:00 · Drill opened from the fridge card." }));
    expect(familyOffset(lagos, ID)).toBe(60);
  });

  test("focus: the viewer's own demo while it is open; once it closed, a newer open demo; else the own one", () => {
    const s = createState();
    loadSnapshot(s, { incidents: [summary({ incident_id: "800100", state: "live", opened_at: "2026-11-29T07:00:00Z" })] });
    expect(focusIncident(s, "800100")).toBe("800100");
    loadSnapshot(s, { incidents: [summary({ incident_id: "800100", state: "resolved", opened_at: "2026-11-29T07:00:00Z" })] });
    expect(focusIncident(s, "800100")).toBe("800100");
    loadSnapshot(s, { incidents: [summary({ incident_id: "800200", state: "live", opened_at: "2026-11-29T08:00:00Z" })] });
    expect(focusIncident(s, "800100")).toBe("800200");
    expect(focusIncident(s)).toBe("800200");
    expect(focusIncident(createState())).toBeNull();
  });
});

describe("a whole fake-door run through the store", () => {
  test("the replay of a demo rebuilds the final picture: glass gone, window closed, every timeline line", async () => {
    const fake = startFakeDoor({ port: 0, speed: 40, setup: "B" });
    try {
      const res = await fetch(`${fake.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: fake.demoPin }) });
      const demo = (await res.json()) as DemoResponse;
      await fake.settled();
      const replay = (await (await fetch(`${fake.url}/api/incidents/${demo.incident_id}/replay`)).json()) as ReplayFile;
      const s = createState();
      for (const e of replay.events) applyEvent(s, e);
      expect(s.refusals).toEqual([]);
      const id = focusIncident(s)!;
      expect(id).toBe(demo.incident_id);
      const m = accessModel(s, id, Date.now());
      expect(m.rows.find((r) => r.role === "glass")).toMatchObject({ deleted: true, status: 200 });
      expect(m.window?.to).not.toBeNull();
      const lines = timelineModel(s, id);
      expect(lines.map((l) => l.n)).toEqual(lines.map((_, i) => i + 1));
      expect(lines.at(-1)!.type).toBe("lessons_kept");
    } finally {
      fake.stop();
    }
  });
});
