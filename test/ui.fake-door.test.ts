/**
 * src/ui/fake-door.ts: every event it streams passes validateUiEvent, every response passes validateApi, no page text
 * carries "://" (I-26), and a drill on audience incident:<id> never reaches the public stream or routes (I-27).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UI_EVENT_TYPES,
  decisionIssues,
  validateApi,
  validateReplay,
  validateUiEvent,
  type AccessRow,
  type ApiSchemaName,
  type ComputerRow,
  type DemoResponse,
  type IncidentSummary,
  type PageView,
  type ScanResponse,
  type TimelineEvent,
  type UiEvent,
} from "../src/shared/contracts.ts";
import { demoDecisions, startFakeDoor, syntheticMetrics, SYNTHETIC_BANNER, type FakeDoor } from "../src/ui/fake-door.ts";
import { openStream, waitFor, type Stream } from "./ui.helpers.test.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-ui-fake-"));

const uiEvents = (s: Stream): UiEvent[] => s.events.filter((e) => (UI_EVENT_TYPES as readonly string[]).includes(e.event)).map((e) => e.data as UiEvent);
const ofType = <K extends UiEvent["type"]>(s: Stream, type: K) => uiEvents(s).filter((e): e is Extract<UiEvent, { type: K }> => e.type === type);

async function getJson(url: string, schema: ApiSchemaName): Promise<unknown> {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  const body: unknown = await res.json();
  expect(validateApi(schema, body)).toEqual([]);
  return body;
}

async function post(url: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

describe("a scripted demo, Setup B", () => {
  let fake: FakeDoor;
  let pub: Stream;
  let demo: DemoResponse;

  beforeAll(async () => {
    fake = startFakeDoor({ port: 0, speed: 40, setup: "B" });
    pub = await openStream(`${fake.url}/events`);
    await waitFor(() => pub.events.some((e) => e.event === "hello"));
    const res = await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin });
    expect(res.status).toBe(200);
    expect(validateApi("DemoResponse", res.body)).toEqual([]);
    demo = res.body as DemoResponse;
    await fake.settled();
    await Bun.sleep(30);
  });
  afterAll(() => {
    pub.close();
    fake.stop();
  });

  test("every event passes validateUiEvent and nothing was dropped", () => {
    const events = uiEvents(pub);
    expect(events.length).toBeGreaterThan(80);
    for (const ev of events) expect(validateUiEvent(ev).issues).toEqual([]);
    expect(fake.failures).toEqual([]);
  });

  test("no page text, and nothing else on the stream, carries a link (I-26)", () => {
    const pages = ofType(pub, "page").map((e) => e.page as PageView);
    expect(pages.length).toBeGreaterThan(10);
    for (const p of pages) expect(p.text).not.toContain("://");
    const raw = pub.raw().replaceAll("https://example.org/synthetic/pharmacy", "");
    expect(raw).not.toContain("://");
  });

  test("the banner says the data is synthetic", () => {
    expect(ofType(pub, "banner").map((e) => e.text)).toContain(SYNTHETIC_BANNER);
  });

  test("access rows: desk 403 and the laptop door before, the glass 200 during, desk 403 after, then the glass is gone", () => {
    const rows = ofType(pub, "access").map((e) => e.row as AccessRow);
    const pick = (caller: AccessRow["caller"], phase: AccessRow["phase"]) => rows.find((r) => r.caller === caller && r.phase === phase);
    expect(pick("desk", "before")).toMatchObject({ status: 403, sprite: "hg-dev" });
    expect(pick("door", "before")).toMatchObject({ status: 0, sprite: null, body: "laptop: not a Sprite" });
    expect(pick("glass", "during")).toMatchObject({ status: 200, sprite: `bgx-glass-d-${demo.incident_id}` });
    expect(pick("desk", "after")).toMatchObject({ status: 403 });
    const glass = ofType(pub, "computer").map((e) => e.row as ComputerRow).filter((r) => r.role === "glass");
    // The "during" probe runs after the ER sheet (BUILD_SPEC §6 row 8a), so the glass is ready before it reads 200.
    expect(glass.map((r) => r.state)).toEqual(["born", "locked", "ready", "ready", "dying", "gone"]);
    const during = rows.findIndex((r) => r.phase === "during");
    const sheet = uiEvents(pub).findIndex((e) => e.type === "glass_status" && e.status.phase === "er_sheet");
    expect(uiEvents(pub).findIndex((e) => e.type === "access" && e.row.phase === "during")).toBeGreaterThan(sheet);
    expect(during).toBeGreaterThan(-1);
    expect(glass.at(-1)).toMatchObject({ can_read: "Demo Family", box_status: 200 });
  });

  test("the beats fire: ER sheet, an ack, an escalation, a re-ring, the Ada edit, an ASK answered, logistics, the postmortem", () => {
    const types = ofType(pub, "timeline").map((e) => (e.event as TimelineEvent).type);
    for (const t of ["er_sheet_written", "page_acked", "page_escalated", "plan_changed", "roster_updated", "ask_answered", "logistics_found", "postmortem_written", "lessons_kept"] as const) {
      expect(types).toContain(t);
    }
    const pages = ofType(pub, "page").map((e) => e.page as PageView);
    const onCallChanged = pages.find((p) => p.template_id === "on_call_changed");
    expect(onCallChanged?.role).toBe("child_a");
    expect(new Set(pages.filter((p) => p.role === "spouse" && p.template_id === "incident_open").map((p) => p.page_id)).size).toBe(2);
    const incidents = ofType(pub, "incident").map((e) => e.incident as IncidentSummary);
    expect(incidents.map((i) => i.state)).toEqual(["opening", "paging", "birthing", "live", "resolving", "resolved"]);
    expect(incidents.find((i) => i.state === "live")!.t_er_sheet_ms!).toBeLessThan(15_000);
  });

  test("every REST response passes validateApi, and the replay validates as a demo", async () => {
    await getJson(`${fake.url}/health`, "Health");
    await getJson(`${fake.url}/api/computers`, "ComputerRows");
    await getJson(`${fake.url}/api/phones`, "PhoneRows");
    await getJson(`${fake.url}/api/incidents`, "IncidentSummaries");
    await getJson(`${fake.url}/api/incidents/${demo.incident_id}`, "IncidentView");
    await getJson(`${fake.url}/api/bill`, "Bill");
    const replay = await getJson(`${fake.url}/api/incidents/${demo.incident_id}/replay`, "ReplayFile");
    expect(validateReplay(replay, (id) => id === demo.incident_id)).toEqual([]);
    const metrics = (await (await fetch(`${fake.url}/api/metrics`)).json()) as ReturnType<typeof syntheticMetrics>;
    expect(metrics.records.every((r) => r.synthetic)).toBe(true);
  });

  test("errors are ApiError: a wrong demo PIN, a forged token, an unknown incident", async () => {
    const pin = await post(`${fake.url}/api/demo`, { demo_pin: "0000" });
    expect(pin.status).toBe(401);
    expect(validateApi("ApiError", pin.body)).toEqual([]);
    const forged = await post(`${fake.url}/api/incidents/${demo.incident_id}/resolve`, { token: `${"a".repeat(20)}.${"b".repeat(43)}` });
    expect(forged.status).toBe(403);
    expect((await fetch(`${fake.url}/api/incidents/999999`)).status).toBe(404);
  });

  test("the scripted decisions pass decisionIssues", () => {
    for (const d of demoDecisions("800123")) expect(decisionIssues(d)).toEqual([]);
  });
});

describe("Setup A: bg-door, the shelf and Ask", () => {
  test("the shelf reaches ready, the door reads 403, and the model answers", async () => {
    const fake = startFakeDoor({ port: 0, speed: 40, setup: "A" });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      const demo = (await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin })).body as DemoResponse;
      await fake.settled();
      await Bun.sleep(30);
      for (const ev of uiEvents(pub)) expect(validateUiEvent(ev).issues).toEqual([]);
      expect(fake.failures).toEqual([]);
      expect(ofType(pub, "access").find((e) => e.row.caller === "door")?.row).toMatchObject({ status: 403, sprite: "bg-door" });
      expect(ofType(pub, "shelf").at(-1)).toMatchObject({ chunks_done: 149, chunks_total: 149 });
      expect(ofType(pub, "answer")).toHaveLength(1);
      expect(ofType(pub, "glass_status").some((e) => e.status.model === "ready")).toBe(true);
      expect(demo.incident_id).toMatch(/^8[0-9]{5}$/);
    } finally {
      pub.close();
      fake.stop();
    }
  });
});

describe("a drill stays on its own audience (I-27)", () => {
  let fake: FakeDoor;
  let pub: Stream;
  let fam: Stream;
  let scan: ScanResponse;

  beforeAll(async () => {
    fake = startFakeDoor({ port: 0, speed: 40, setup: "B" });
    pub = await openStream(`${fake.url}/events`);
    await waitFor(() => pub.events.some((e) => e.event === "hello"));
    const res = await post(`${fake.url}/api/scan`, { cap: fake.capability, pin: fake.pin, drill: true });
    expect(validateApi("ScanResponse", res.body)).toEqual([]);
    scan = res.body as ScanResponse;
    fam = await openStream(`${fake.url}/events?token=${scan.token}`);
    await waitFor(() => fam.events.some((e) => e.event === "hello"));
    await fake.settled();
    await Bun.sleep(30);
  });
  afterAll(() => {
    pub.close();
    fam.close();
    fake.stop();
  });

  test("the public stream never carries the drill", () => {
    expect(pub.raw()).not.toContain(scan.incident_id);
    expect(ofType(pub, "timeline")).toHaveLength(0);
    expect(fake.failures).toEqual([]);
  });

  test("the token holder sees it", () => {
    expect(fam.events.find((e) => e.event === "hello")?.data).toMatchObject({ incident_id: scan.incident_id });
    expect(ofType(fam, "incident").at(-1)?.incident).toMatchObject({ incident_id: scan.incident_id, mode: "drill", state: "resolved" });
    expect(ofType(fam, "computer").some((e) => e.row.name === `bgx-glass-r-${scan.incident_id}`)).toBe(true);
  });

  test("public routes leave it out; ?token= adds it; the ledger never shows its {family} rows", async () => {
    const pubList = (await getJson(`${fake.url}/api/incidents`, "IncidentSummaries")) as IncidentSummary[];
    expect(pubList.map((i) => i.incident_id)).not.toContain(scan.incident_id);
    expect((await fetch(`${fake.url}/api/incidents/${scan.incident_id}`)).status).toBe(404);
    const computers = (await getJson(`${fake.url}/api/computers`, "ComputerRows")) as ComputerRow[];
    expect(computers.map((c) => c.name)).not.toContain(`bgx-glass-r-${scan.incident_id}`);
    const withToken = (await getJson(`${fake.url}/api/incidents?token=${scan.token}`, "IncidentSummaries")) as IncidentSummary[];
    expect(withToken.map((i) => i.incident_id)).toContain(scan.incident_id);
    await getJson(`${fake.url}/api/incidents/${scan.incident_id}?token=${scan.token}`, "IncidentView");
    const ledgerText = await (await fetch(`${fake.url}/api/ledger`)).text();
    expect(ledgerText).not.toContain(scan.incident_id);
    expect(ledgerText).not.toContain('"mode":"drill"');
  });

  test("a second scan during a live drill returns that drill", async () => {
    const again = startFakeDoor({ port: 0, speed: 1, setup: "B", auto: false });
    try {
      const first = (await post(`${again.url}/api/scan`, { cap: again.capability, pin: again.pin, drill: true })).body as ScanResponse;
      const second = (await post(`${again.url}/api/scan`, { cap: again.capability, pin: again.pin, drill: true })).body as ScanResponse;
      expect(second.incident_id).toBe(first.incident_id);
      expect((await post(`${again.url}/api/scan`, { cap: again.capability, pin: "9999" })).status).toBe(401);
    } finally {
      again.stop();
    }
  });
});

describe("--auto off: people act through the API", () => {
  test("ack, the Ada edit, a verdict and resolve all work through the on-page phone routes", async () => {
    const fake = startFakeDoor({ port: 0, speed: 40, setup: "B", auto: false });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      const demo = (await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin })).body as DemoResponse;
      const base = `${fake.url}/api/incidents/${demo.incident_id}`;
      await waitFor(() => ofType(pub, "decision").length === 7, 3000, "the decisions");
      const benPage = ofType(pub, "page").find((e) => e.page.role === "child_b" && e.page.template_id === "incident_open")!.page;
      expect((await post(`${base}/ack`, { token: demo.token, page_id: benPage.page_id })).status).toBe(200);
      expect((await post(`${base}/edit`, { token: demo.token, edit_id: "ada_first_tonight" })).status).toBe(202);
      const ask = ofType(pub, "decision").find((e) => e.decision.step === "pet_care")!.decision;
      expect((await post(`${base}/verdict`, { token: demo.token, decision_id: ask.decision_id, verdict: "yes" })).status).toBe(200);
      expect((await post(`${base}/verdict`, { token: demo.token, decision_id: ask.decision_id, verdict: "no" })).status).toBe(409);
      await waitFor(() => ofType(pub, "page").some((e) => e.page.template_id === "pet_care"), 2000, "the pet_care follow-up");
      const followUp = ofType(pub, "page").find((e) => e.page.template_id === "pet_care")!.page;
      expect(followUp.decision_id).toMatch(/^d-[0-9]+-9[0-9]{2}$/);
      expect((await post(`${base}/verdict`, { token: demo.token, decision_id: followUp.decision_id, verdict: "no" })).status).toBe(200);
      const ask503 = await post(`${base}/ask`, { token: demo.token, question: "What does Dad take at night?" });
      expect(ask503.status).toBe(503);
      expect((await post(`${base}/resolve`, { token: demo.token })).status).toBe(202);
      await fake.settled();
      await Bun.sleep(30);
      const lines = ofType(pub, "timeline").map((e) => e.event);
      expect(lines.find((l) => l.type === "page_acked")).toMatchObject({ role: "child_b" });
      // The follow-up's "no" answers the pet_care page, not the ASK: the only ask_answered line is Ada's yes.
      expect(lines.filter((l) => l.type === "ask_answered")).toEqual([expect.objectContaining({ role: "child_a", step: "pet_care", verdict: "yes" })]);
      expect(ofType(pub, "page").some((e) => e.page.template_id === "pet_care" && e.page.role === "spouse")).toBe(true);
      expect(fake.failures).toEqual([]);
      const join = await post(`${fake.url}/api/phones/join`, { role: "aunt", incident_id: demo.incident_id });
      expect(validateApi("JoinPhoneResponse", join.body)).toEqual([]);
    } finally {
      pub.close();
      fake.stop();
    }
  });
});

describe("pass 2: preemption, late viewers, incident-less queries, postmortem and lessons, the link routes", () => {
  test("a drill scan preempts a running demo (BUILD_SPEC §2.4, I-20): the demo's glass is deleted and the drill opens", async () => {
    const fake = startFakeDoor({ port: 0, speed: 1, setup: "B", auto: false });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      const demo = (await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin })).body as DemoResponse;
      await waitFor(() => ofType(pub, "computer").some((e) => e.row.role === "glass"), 3000, "the demo glass");
      const scan = await post(`${fake.url}/api/scan`, { cap: fake.capability, pin: fake.pin, drill: true });
      expect(scan.status).toBe(200);
      expect(validateApi("ScanResponse", scan.body)).toEqual([]);
      const drill = scan.body as ScanResponse;
      expect(drill.incident_id).not.toBe(demo.incident_id);
      await waitFor(() => ofType(pub, "incident").some((e) => e.incident.incident_id === demo.incident_id && e.incident.state === "resolved"), 2000, "the demo resolved");
      const glass = ofType(pub, "computer").filter((e) => e.row.name === `bgx-glass-d-${demo.incident_id}`).map((e) => e.row.state);
      expect(glass.at(-1)).toBe("gone");
      expect(ofType(pub, "banner").map((e) => e.text)).toContain(`demo ${demo.incident_id} was stopped: a family emergency needs its glass`);
      expect(pub.raw()).not.toContain(drill.incident_id);
      expect(fake.failures).toEqual([]);
    } finally {
      pub.close();
      fake.stop();
    }
  });

  test("a stream opened mid-demo still gets the synthetic banner (D7)", async () => {
    const fake = startFakeDoor({ port: 0, speed: 1, setup: "B", auto: false, bannerEveryMs: 50 });
    try {
      await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin });
      await Bun.sleep(120);
      const late = await openStream(`${fake.url}/events`);
      await waitFor(() => ofType(late, "banner").some((e) => e.text === SYNTHETIC_BANNER), 2000, "the banner");
      late.close();
    } finally {
      fake.stop();
    }
  });

  test("an incident-less logistics query never names an incident on the public stream (D6)", async () => {
    const fake = startFakeDoor({ port: 0, speed: 40, setup: "B" });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      const drill = (await post(`${fake.url}/api/scan`, { cap: fake.capability, pin: fake.pin, drill: true })).body as ScanResponse;
      await fake.settled();
      const res = await post(`${fake.url}/api/logistics`, { token: null, need: "pharmacy_24h", place: "hosp_02", live: false });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ query_id: "l-0000-001" });
      await waitFor(() => ofType(pub, "logistics").length === 1, 2000, "the answer");
      expect(pub.raw()).not.toContain(drill.incident_id);
    } finally {
      pub.close();
      fake.stop();
    }
  });

  test("resolve sends postmortem and lessons events and fills the incident view; a second run supersedes", async () => {
    const fake = startFakeDoor({ port: 0, speed: 40, setup: "B" });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      const runs: string[] = [];
      for (let i = 0; i < 2; i++) {
        runs.push(((await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin })).body as DemoResponse).incident_id);
        await fake.settled();
      }
      await Bun.sleep(30);
      const pms = ofType(pub, "postmortem");
      expect(pms.map((e) => e.incident_id)).toEqual(runs);
      for (const e of pms) expect(e.result.box_writes_outside_window).toBe(0);
      const lessons = ofType(pub, "lessons").filter((e) => runs.includes(e.incident_id ?? ""));
      expect(lessons.map((e) => e.stored.namespace)).toEqual(["demo", "demo"]);
      expect(lessons[1]!.stored.superseded).toBeGreaterThan(0);
      const view = (await getJson(`${fake.url}/api/incidents/${runs[1]}`, "IncidentView")) as { postmortem: unknown; lessons: { superseded: number }; tz: string };
      expect(view.postmortem).toEqual(pms[1]!.result);
      expect(view.lessons.superseded).toBeGreaterThan(0);
      expect(view.tz).toBe("America/Chicago");
      const phones = ofType(pub, "phone").map((e) => e.row);
      expect(phones.every((p) => p.rank !== undefined)).toBe(true);
      const askPages = ofType(pub, "page").filter((e) => e.page.template_id === "ask_yes_no");
      expect(askPages.length).toBeGreaterThan(0);
      for (const e of askPages) expect(e.page.decision_id).toMatch(/^d-[0-9]+-00[0-9]$/);
      for (const e of uiEvents(pub)) expect(validateUiEvent(e).issues).toEqual([]);
      expect(fake.failures).toEqual([]);
    } finally {
      pub.close();
      fake.stop();
    }
  });

  test("the plan edit re-ranks the phones: Ada #1, Ben #2", async () => {
    const fake = startFakeDoor({ port: 0, speed: 40, setup: "B" });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin });
      await fake.settled();
      const ranks = new Map<string, number | null | undefined>();
      for (const e of ofType(pub, "phone")) if (e.row.state !== "idle" || ranks.has(e.row.role)) ranks.set(e.row.role, e.row.rank);
      expect(ranks.get("child_a")).toBe(1);
      expect(ranks.get("child_b")).toBe(2);
    } finally {
      pub.close();
      fake.stop();
    }
  });

  test("link routes: /a and /q change state only on POST; /api/info, /api/decks (blind) and /api/labels validate", async () => {
    const fake = startFakeDoor({ port: 0, speed: 10, setup: "B", auto: false });
    const pub = await openStream(`${fake.url}/events`);
    try {
      await waitFor(() => pub.events.some((e) => e.event === "hello"));
      const demo = (await post(`${fake.url}/api/demo`, { demo_pin: fake.demoPin })).body as DemoResponse;
      await waitFor(() => ofType(pub, "decision").length === 7, 3000, "the decisions");
      await waitFor(() => ofType(pub, "logistics").length === 1, 3000, "the first logistics answer");
      const links = (await (await fetch(`${fake.url}/dev/links?token=${demo.token}`)).json()) as { label: string; pages: Array<{ page_id: string; ack: string | null; yes: string | null }>; info: string[] };
      const ackLink = links.pages.find((p) => p.ack)!.ack!;
      const pagePath = new URL(ackLink).pathname;
      const html = await fetch(`${fake.url}${pagePath}`);
      expect(html.headers.get("content-type")).toContain("text/html");
      expect(await html.text()).toContain("confirm.js");
      await Bun.sleep(30);
      expect(ofType(pub, "ack")).toHaveLength(0);
      const acked = await fetch(`${fake.url}${pagePath}`, { method: "POST" });
      expect(acked.status).toBe(200);
      expect(validateApi("Accepted", await acked.json())).toEqual([]);
      await waitFor(() => ofType(pub, "ack").length === 1, 2000, "the ack event");
      const yes = links.pages.find((p) => p.yes)!.yes!;
      const q = new URL(yes);
      expect((await post(`${fake.url}${q.pathname}`, { v: "yes" })).status).toBe(200);
      expect((await post(`${fake.url}${q.pathname}`, { v: "no" })).status).toBe(409);
      expect((await post(`${fake.url}${q.pathname}`, { v: "maybe" })).status).toBe(400);
      const info = new URL(links.info[0]!).pathname.split("/").at(-1)!;
      await getJson(`${fake.url}/api/info/${info}`, "LogisticsAnswer");
      expect((await fetch(`${fake.url}/api/info/${demo.token}`)).status).toBe(403);
      const labelToken = new URL(links.label).pathname.split("/").at(-1)!;
      const deck = (await getJson(`${fake.url}/api/decks/deck-01?token=${labelToken}`, "DeckView")) as { items: Array<Record<string, unknown>> };
      for (const item of deck.items) expect(Object.keys(item).sort()).toEqual(["item_id", "state", "step"]);
      expect((await fetch(`${fake.url}/api/decks/deck-02?token=${labelToken}`)).status).toBe(404);
      const labels = deck.items.map((i, n) => ({ item_id: i.item_id as string, label: n % 2 ? "no" : "yes" }));
      const sent = await post(`${fake.url}/api/labels`, { token: labelToken, deck_id: "deck-01", labels });
      expect(sent.status).toBe(200);
      expect(fake.labelsReceived).toEqual([deck.items.length]);
      expect((await post(`${fake.url}/api/labels`, { token: demo.token, deck_id: "deck-01", labels })).status).toBe(403);
      expect(fake.failures).toEqual([]);
    } finally {
      pub.close();
      fake.stop();
    }
  });
});
