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
    expect(glass.map((r) => r.state)).toEqual(["born", "locked", "locked", "ready", "dying", "gone"]);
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
      const ask503 = await post(`${base}/ask`, { token: demo.token, question: "What does Dad take at night?" });
      expect(ask503.status).toBe(503);
      expect((await post(`${base}/resolve`, { token: demo.token })).status).toBe(202);
      await fake.settled();
      await Bun.sleep(30);
      const lines = ofType(pub, "timeline").map((e) => e.event);
      expect(lines.find((l) => l.type === "page_acked")).toMatchObject({ role: "child_b" });
      expect(lines.find((l) => l.type === "ask_answered")).toMatchObject({ role: "child_a", step: "pet_care", verdict: "yes" });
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
