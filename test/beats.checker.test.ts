/**
 * The beat checker (scripts/beats.ts) against a minimal fake door that lives in this file until W4's fake door lands.
 * The fake door is contract-true: it serves only API_ROUTES routes, and the checker validates every event and response
 * it sends, so a fake that drifts from the contract fails the "contract" beat here. Its /health version starts with
 * "fake", so its timings are labeled synthetic.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BEAT_IDS,
  PLAN_EDIT_BUDGET_MS,
  Recorder,
  checkOnce,
  classifySse,
  createSseParser,
  eventsFromView,
  evaluateBeats,
  main,
  parseArgs,
  reRingOf,
  requiredBeats,
  tokenIncident,
  type BeatArgs,
  type BeatResult,
  type RunContext,
  type Seen,
  type SseMessage,
} from "../scripts/beats.ts";
import {
  DEV_PRESET,
  validateUiEvent,
  type AccessRow,
  type Backends,
  type ComputerRow,
  type DecisionRecord,
  type GlassStatus,
  type IncidentState,
  type IncidentSummary,
  type IncidentView,
  type PageView,
  type RoleId,
  type TemplateId,
  type TimelineEvent,
  type UiEvent,
} from "../src/shared/contracts.ts";

const ID = "800001";
const SIG = "A".repeat(43);
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (a: "incident" | "demo") => `${b64({ i: ID, a, r: null, p: null, d: null, q: null, k: null, h: null, e: 9_999_999_999 })}.${SIG}`;
const iso = (ms = Date.now()) => new Date(ms).toISOString();

// ---- a minimal fake door -------------------------------------------------------------------------

interface FakeOpts {
  backends?: Partial<Backends>;
  /** PIN → ER sheet as the door reports it. */
  erSheetMs?: number;
  /** Re-send the #2 page (compressed from the real 60 s), as the pager does for an unacked drill page. */
  reRing?: boolean;
  /** Setup A: the door's own probe is a Sprite's 403 (Setup B: the laptop's status 0). */
  doorIsSprite?: boolean;
  /** Emit one event that fails its schema. */
  badEvent?: boolean;
  /** Drill: nothing is driven by the checker; the test plays the people. */
  mode?: "demo" | "drill";
  /** Answer the scripted edit with 409 busy. */
  refuseEdit?: boolean;
  /** Page #3 only after the glass is born (an I-14 violation). */
  lateThirdPage?: boolean;
  /** Answer the first POST /api/demo with 429 rate_limited and this retry_after_s. */
  rateLimitS?: number;
}

function fakeDoor(opts: FakeOpts = {}) {
  const backends: Backends = { ...DEV_PRESET, ...opts.backends };
  const mode = opts.mode ?? "demo";
  const glass = `bgx-glass-${mode === "demo" ? "d" : "r"}-${ID}`;
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const enc = new TextEncoder();
  const view: IncidentView = {
    incident_id: ID,
    mode,
    situation: "er_visit",
    state: "opening",
    opened_at: iso(),
    resolved_at: null,
    glass: null,
    t_er_sheet_ms: null,
    pages: [],
    decisions: [],
    timeline: [],
    airlock: [],
    glass_status: null,
    proofs: [],
    access: [],
    answers: [],
  };
  let n = 0;
  let p = 0;
  let bornAt: string | null = null;
  let limited = false;
  const later = (ms: number, f: () => void) => setTimeout(f, ms);

  const send = (ev: UiEvent) => {
    if (!opts.badEvent) expect(validateUiEvent(ev).issues).toEqual([]);
    const frame = enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    for (const c of clients) c.enqueue(frame);
  };
  const summary = (): IncidentSummary => {
    const { pages, decisions, timeline, airlock, glass_status, proofs, access, answers, ...s } = view;
    return s;
  };
  const state = (s: IncidentState) => {
    view.state = s;
    send({ type: "incident", t: Date.now(), incident: summary() });
  };
  const computer = (state: ComputerRow["state"]) =>
    send({
      type: "computer",
      t: Date.now(),
      row: {
        name: glass,
        role: "glass",
        host: "sprite",
        state,
        incident_id: ID,
        born_at: bornAt,
        gone_at: state === "gone" ? iso() : null,
        lived_s: state === "gone" ? 41 : null,
        can_read: state === "gone" ? "nothing" : mode === "demo" ? "Demo Family" : "Family Binder",
        box_status: state === "ready" ? 200 : null,
        egress: "gateway_only",
        cost_usd: null,
      },
    });
  const page = (role: RoleId, template_id: TemplateId, sent_at = iso()): PageView => {
    const pv: PageView = { page_id: `p-${ID}-${String(++p).padStart(3, "0")}`, incident_id: ID, role, template_id, text: `DRILL · ${template_id}. Ack: [link]`, backend: "webphones", priority: 0, drill: true, sent_at, acked_at: null, escalated: false };
    view.pages.push(pv);
    send({ type: "page", t: Date.now(), page: pv });
    return pv;
  };
  const timeline = (type: TimelineEvent["type"], fields: Partial<TimelineEvent> = {}) => {
    const event: TimelineEvent = { n: ++n, type, at: iso(), ...fields };
    view.timeline.push({ event, text: `02:07:16 · ${type}` });
    send({ type: "timeline", t: Date.now(), incident_id: ID, event, text: `02:07:16 · ${type}` });
  };
  const access = (caller: AccessRow["caller"], phase: AccessRow["phase"], status: number, body: string) => {
    const row: AccessRow = { incident_id: ID, caller, sprite: caller === "glass" ? glass : caller === "desk" ? "hg-dev" : null, phase, status, body, at: iso() };
    view.access.push(row);
    send({ type: "access", t: Date.now(), row });
  };
  const status = (phase: GlassStatus["phase"], model: GlassStatus["model"]) => {
    const s: GlassStatus = {
      phase,
      egress_ok: true,
      binder: { files: 9, bytes: 20_480, skipped: 0 },
      box: { reads: 9, writes: 2, bytes_out: 4096, er_sheet_file_id: backends.box === "gateway" ? "1234567890" : null },
      provider_bytes_out: 0,
      model,
      model_id: model === "off" ? null : "qwen3:4b-instruct",
      timings_ms: { self_check: 300, mount: 100, er_sheet: 200, model_ready: model === "ready" ? 90_000 : null },
      error: null,
    };
    view.glass_status = s;
    send({ type: "glass_status", t: Date.now(), incident_id: ID, status: s });
  };
  const probeBefore = () => {
    access("desk", "before", 403, "connection denies all sprites by default");
    if (opts.doorIsSprite) access("door", "before", 403, "connection denies all sprites by default");
    else access("door", "before", 0, "laptop: not a Sprite");
  };
  const ask: DecisionRecord = {
    decision_id: `d-${ID}-001`,
    step: "pet_care",
    tier: "T2",
    p: 0.55,
    decision: "ask",
    reason: "unsure_band",
    template_id: "ask_yes_no",
    slots: { step: "pet_care" },
    to: ["child_b"],
    on_yes: { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_b"] },
    stats: null,
    judgment: null,
    query_id: null,
    lesson_ids: [],
  };
  const adaEdits = () => {
    timeline("plan_changed", { role: "child_a" });
    page("child_a", "on_call_changed");
  };

  /** The scan: pages first (never waiting on the birth), the before probes, then the birth and the ER sheet. */
  const open = () => {
    state("paging");
    for (const r of opts.lateThirdPage ? (["child_b", "child_a"] as const) : (["child_b", "child_a", "spouse"] as const)) {
      page(r, "incident_open");
      timeline("page_sent", { role: r });
    }
    probeBefore();
    later(20, () => {
      view.glass = glass;
      bornAt = iso();
      state("birthing");
      computer("born");
      computer("locked");
      if (opts.lateThirdPage) later(5, () => page("spouse", "incident_open"));
    });
    later(40, () => {
      status("er_sheet", backends.shelf === "off" ? "off" : "loading");
      timeline("er_sheet_written", { latency_s: Math.round((opts.erSheetMs ?? 6400) / 1000) });
      view.t_er_sheet_ms = opts.erSheetMs ?? 6400;
      state("live");
      computer("ready");
      access("glass", "during", backends.box === "gateway" ? 200 : 404, backends.box === "gateway" ? "Break Glass (binder)" : "no box connection configured for this organization");
      if (opts.badEvent) send({ type: "banner", t: Date.now(), text: "<script>", level: "info" } as UiEvent);
    });
    later(60, () => {
      view.decisions.push(ask);
      send({ type: "decision", t: Date.now(), incident_id: ID, decision: ask });
      page("child_b", "ask_yes_no");
      timeline("ask_sent", { role: "child_b", step: "pet_care" });
    });
    if (backends.shelf !== "off") later(80, () => status("steady", "ready"));
    if (opts.reRing !== false) later(120, () => page("child_a", "incident_open", iso(Date.now() + 60_000)));
  };

  const resolve = () => {
    state("resolving");
    timeline("resolve_requested");
    later(20, () => timeline("postmortem_written"));
    later(40, () => timeline("lessons_kept", { count: 4 }));
    later(60, () => {
      computer("dying");
      computer("gone");
      access("desk", "after", 403, "connection denies all sprites by default");
      if (opts.doorIsSprite) access("door", "after", 403, "connection denies all sprites by default");
      view.resolved_at = iso();
      state("resolved");
    });
  };

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? ((await req.json()) as Record<string, string>) : {};
      const path = url.pathname;
      if (path === "/health") return json({ ok: true, role: "door", mode: "dev", version: "fake-door (test)", uptime_s: 1, ledger_ok: true, backends });
      if (path === "/events") {
        let me: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            me = c;
            clients.add(c);
            c.enqueue(enc.encode(`event: hello\ndata: {"totals":{}}\n\n`));
          },
          cancel() {
            clients.delete(me);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/api/demo") {
        if (opts.rateLimitS !== undefined && !limited) {
          limited = true;
          return json({ error: "rate_limited", retry_after_s: opts.rateLimitS }, 429);
        }
        later(5, open);
        return json({ incident_id: ID, token: tokenFor("demo"), queue_position: 0 });
      }
      if (path === `/api/incidents/${ID}`) return json(view);
      if (path === `/api/incidents/${ID}/ack`) {
        const pv = view.pages.find((x) => x.page_id === body.page_id)!;
        later(5, () => {
          send({ type: "ack", t: Date.now(), incident_id: ID, page_id: pv.page_id, role: pv.role, latency_s: 3 });
          timeline("page_acked", { role: pv.role, latency_s: 3 });
        });
        return json({ ok: true }, 202);
      }
      if (path === `/api/incidents/${ID}/verdict`) {
        later(5, () => {
          timeline("ask_answered", { role: "child_b", step: "pet_care", verdict: "yes" });
          if (backends.box === "gateway") later(30, adaEdits);
        });
        return json({ ok: true }, 202);
      }
      if (path === `/api/incidents/${ID}/edit`) {
        if (opts.refuseEdit) return json({ error: "busy" }, 409);
        later(30, adaEdits);
        return json({ ok: true }, 202);
      }
      if (path === "/api/logistics") {
        const query_id = `l-${ID}-001`;
        later(10, () =>
          send({
            type: "logistics",
            t: Date.now(),
            answer: {
              query_id,
              need: "pharmacy_24h",
              place: "hosp_02",
              kind: "places",
              candidates: [],
              source: "memory",
              latency_ms: 490,
              cost_usd: 0,
              answer: { name: "CVS Pharmacy", address: null, open_now: true, hours_today: "Open 24 hours", distance_km: 0.6, source_url: "https://example.org/cvs", run_id: null, dataset_id: null, fetched_at: iso(), valid_to: null },
              actor: null,
              recipe: null,
            },
          }),
        );
        return json({ query_id }, 202);
      }
      if (path === `/api/incidents/${ID}/ask`) {
        later(10, () => {
          const a = { q_id: "q01", ok: true, ms: 41_400, version: 1, box_file_id: backends.box === "gateway" ? "1234567891" : null };
          view.answers.push(a);
          send({ type: "answer", t: Date.now(), incident_id: ID, ...a });
        });
        return json({ q_id: "q01" }, 202);
      }
      if (path === `/api/incidents/${ID}/resolve`) {
        later(5, resolve);
        return json({ ok: true }, 202);
      }
      return json({ error: "not_found" }, 404);
    },
  });
  return { url: `http://localhost:${server.port}`, open, resolve, adaEdits, ackFirst: () => send({ type: "ack", t: Date.now(), incident_id: ID, page_id: view.pages[0]!.page_id, role: "child_b", latency_s: 9 }), stop: () => server.stop(true) };
}

const doors: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const d of doors.splice(0)) d.stop();
});
const start = (opts?: FakeOpts) => {
  const d = fakeDoor(opts);
  doors.push(d);
  return d;
};
const argsFor = (door: string, extra: string[] = []): BeatArgs => {
  const r = parseArgs(["--door", door, ...extra]);
  if (!r.ok) throw new Error(r.error);
  return r.args;
};
const byId = (results: readonly BeatResult[]) => Object.fromEntries(results.map((r) => [r.id, r])) as Record<(typeof BEAT_IDS)[number], BeatResult>;
const notPassing = (results: readonly BeatResult[]) => results.filter((r) => r.required && r.status !== "pass").map((r) => r.id);

// ---- arguments, tokens, SSE ----------------------------------------------------------------------

describe("arguments", () => {
  test("defaults: a demo on Setup B, one run", () => {
    expect(argsFor("http://localhost:8090/")).toMatchObject({ door: "http://localhost:8090", mode: "demo", setup: "B", runs: 1, token: null, demoPin: "4242", need: "pharmacy_24h", place: "hosp_02" });
  });
  test("bad combinations are refused before anything is called", () => {
    const err = (a: string[]) => {
      const r = parseArgs(a);
      return r.ok ? null : r.error;
    };
    expect(err([])).toContain("--door");
    expect(err(["--door", "localhost:8090"])).toContain("--door");
    expect(err(["--door", "http://x", "--mode", "drill"])).toContain("--token");
    expect(err(["--door", "http://x", "--token", tokenFor("incident")])).toContain("--mode drill");
    expect(err(["--door", "http://x", "--mode", "drill", "--token", "nope"])).toContain("not a door token");
    expect(err(["--door", "http://x", "--mode", "drill", "--token", tokenFor("incident"), "--runs", "2"])).toContain("one incident");
    expect(err(["--door", "http://x", "--setup", "C"])).toContain("--setup");
    expect(err(["--door", "http://x", "--need", "pizza"])).toContain("--need");
    expect(err(["--door", "http://x", "--place", "St. Mary's"])).toContain("--place");
    expect(err(["--door", "http://x", "--verbose", "1"])).toContain("unknown flag");
    expect(err(["--door"])).toContain("pairs");
  });
  test("an incident or demo token names its incident; other tokens and garbage do not", () => {
    expect(tokenIncident(tokenFor("incident"))).toBe(ID);
    expect(tokenIncident(tokenFor("demo"))).toBe(ID);
    expect(tokenIncident(`${b64({ i: null, a: "label", r: "child_a", p: null, d: null, q: null, k: "deck-01", h: null, e: 9_999_999_999 })}.${SIG}`)).toBeNull();
    expect(tokenIncident(`${b64({ i: ID })}.${SIG}`)).toBeNull();
    expect(tokenIncident("!!!.???")).toBeNull();
  });
});

describe("SSE", () => {
  test("the parser joins chunks, handles CRLF, comments and multi-line data, and defaults the event name", () => {
    const got: SseMessage[] = [];
    const feed = createSseParser((m) => got.push(m));
    feed("event: page\r\ndata: {\"a\":");
    feed("1}\r\n\r\n: keep-alive\n\ndata: x\ndata: y\n");
    expect(got).toEqual([{ event: "page", data: '{"a":1}' }]);
    feed("\n");
    expect(got[1]).toEqual({ event: "message", data: "x\ny" });
  });
  test("events are sorted into UiEvents, transport events and contract violations", () => {
    const banner = { type: "banner", t: 1, text: "Demo queue: 1", level: "info" };
    expect(classifySse({ event: "ping", data: "{}" }).kind).toBe("transport");
    expect(classifySse({ event: "row", data: "{}" }).kind).toBe("transport");
    expect(classifySse({ event: "banner", data: JSON.stringify(banner) }).kind).toBe("ui");
    expect(classifySse({ event: "message", data: JSON.stringify(banner) }).kind).toBe("ui");
    expect(classifySse({ event: "page", data: JSON.stringify(banner) })).toMatchObject({ kind: "invalid" });
    expect(classifySse({ event: "banner", data: "{" })).toMatchObject({ kind: "invalid" });
    expect(classifySse({ event: "banner", data: JSON.stringify({ ...banner, text: "<b>" }) })).toMatchObject({ kind: "invalid" });
    expect(classifySse({ event: "dump_binder", data: JSON.stringify({ type: "dump_binder", t: 1 }) })).toMatchObject({ kind: "invalid" });
  });
  test("a backfilled event that the stream repeats is kept once", () => {
    const rec = new Recorder();
    const ev: UiEvent = { type: "banner", t: 1, text: "x", level: "info" };
    rec.add(ev, 1, true);
    rec.add({ ...ev, t: 2 }, 2);
    rec.add({ ...ev, t: 3 }, 3);
    expect(rec.events.map((s) => s.rx)).toEqual([1, 3]);
  });
});

// ---- pure beat rules -----------------------------------------------------------------------------

const pageView = (role: RoleId, template_id: TemplateId, sent_at: string, n: number, extra: Partial<PageView> = {}): PageView => ({
  page_id: `p-${ID}-${String(n).padStart(3, "0")}`, incident_id: ID, role, template_id, text: "DRILL · x", backend: "webphones", priority: 0, drill: true, sent_at, acked_at: null, escalated: false, ...extra,
});
const pageEv = (role: RoleId, template_id: TemplateId, sent_at: string, rx: number, extra: Partial<PageView> = {}): Seen => ({
  ev: { type: "page", t: rx, page: pageView(role, template_id, sent_at, rx, extra) },
  rx,
});

describe("beat rules", () => {
  test("a re-ring is the same role and ack template sent again later; an ack update is not", () => {
    const t = Date.parse("2026-11-29T02:07:16Z");
    const first = pageEv("child_a", "incident_open", iso(t), 1);
    expect(reRingOf([first, pageEv("child_a", "incident_open", iso(t), 2, { acked_at: iso(t + 5000) })], ID)).toBeNull();
    expect(reRingOf([first, pageEv("child_a", "ask_yes_no", iso(t + 60_000), 2)], ID)).toBeNull();
    expect(reRingOf([first, pageEv("child_a", "incident_open", iso(t + 60_000), 2)], ID)?.how).toContain("re-rang child_a");
    expect(reRingOf([first, pageEv("spouse", "escalation", iso(t + 180_000), 3)], ID)?.how).toContain("escalation page to spouse");
  });
  test("what is required depends on the backends and the run", () => {
    expect(requiredBeats({ run: 1, backends: { ...DEV_PRESET } })).toMatchObject({ access_before: false, access_during: false, model_answer: false, lessons_superseded: false, er_sheet: true, outside_window: true });
    expect(requiredBeats({ run: 2, backends: { ...DEV_PRESET, box: "gateway", shelf: "push" } })).toMatchObject({ access_before: true, access_during: true, access_after: true, model_answer: true, lessons_superseded: true });
  });
  test("a plan edit that pages the new #1 too late, or the wrong role, fails", () => {
    const ctx: RunContext = { setup: "B", mode: "demo", run: 1, backends: { ...DEV_PRESET }, incidentId: ID, startError: null, t0: 0, editAt: 1000, verdictAt: null, logisticsAt: null, logisticsQueryId: null, askAt: null, askQid: null, resolveAt: null, refused: {} };
    const at = (rx: number, role: RoleId) => byId(evaluateBeats([pageEv(role, "on_call_changed", iso(rx), rx)], ctx, [], { events: 1, responses: 0, transport: 0 })).plan_edit;
    expect(at(1000 + PLAN_EDIT_BUDGET_MS, "child_a").status).toBe("pass");
    expect(at(1001 + PLAN_EDIT_BUDGET_MS, "child_a").status).toBe("fail");
    expect(at(2000, "child_b")).toMatchObject({ status: "fail", detail: expect.stringContaining("expected child_a") });
  });
  test("with no incident every beat fails with the reason", () => {
    const ctx: RunContext = { setup: "B", mode: "demo", run: 1, backends: null, incidentId: null, startError: "POST /api/demo → 503 not_available", t0: 0, editAt: null, verdictAt: null, logisticsAt: null, logisticsQueryId: null, askAt: null, askQid: null, resolveAt: null, refused: {} };
    const r = evaluateBeats([], ctx, [], { events: 0, responses: 0, transport: 0 });
    expect(r.filter((x) => x.required).every((x) => x.status === "fail" && x.detail.includes("503 not_available"))).toBe(true);
  });
  test("a view backfills one event per item, each a valid UiEvent", () => {
    const v: IncidentView = {
      incident_id: ID, mode: "drill", situation: "er_visit", state: "live", opened_at: iso(0), resolved_at: null, glass: `bgx-glass-r-${ID}`, t_er_sheet_ms: 6400,
      pages: [pageView("child_b", "incident_open", iso(1000), 1)],
      decisions: [], timeline: [{ event: { n: 1, type: "incident_opened", at: iso(0) }, text: "02:07:16 · Drill opened from the fridge card." }],
      airlock: [], glass_status: null, proofs: [], access: [{ incident_id: ID, caller: "desk", sprite: "hg-dev", phase: "before", status: 403, body: "denied", at: iso(500) }], answers: [],
    };
    const evs = eventsFromView(v, 5000);
    expect(evs.map((e) => e.ev.type)).toEqual(["timeline", "access", "page", "incident"]);
    for (const e of evs) expect(validateUiEvent(e.ev).issues).toEqual([]);
  });
});

// ---- end to end against the fake door ------------------------------------------------------------

describe("against a fake door", () => {
  test("Setup B (fake Box, shelf off): every required beat fires except the two the contract cannot show yet", async () => {
    const door = start();
    const out = await checkOnce(argsFor(door.url), 1, { capMs: 3000 });
    const r = byId(out.results);
    expect(notPassing(out.results)).toEqual(["outside_window"]);
    expect(r.outside_window.status).toBe("blocked");
    for (const id of ["pages_first", "er_sheet", "ack", "rering", "ask_answered", "plan_edit", "logistics_memory", "postmortem", "lessons_kept", "glass_gone", "contract"] as const) expect(r[id].status).toBe("pass");
    expect(r.er_sheet.detail).toContain("6.4 s after the PIN (door");
    expect(r.access_during).toMatchObject({ required: false, status: "skip", detail: expect.stringContaining("glass 404") });
    expect(r.access_before.detail).toContain('door 0 "laptop: not a Sprite"');
    expect(r.model_answer).toMatchObject({ required: false, status: "skip" });
    expect(r.lessons_superseded).toMatchObject({ required: false, status: "skip" });
    expect(out.timings).toMatchObject({ synthetic: true, incident_id: ID, glass: `bgx-glass-d-${ID}`, pass: false, setup: "B", mode: "demo" });
    expect(out.timings.ms.er_sheet_door).toBe(6400);
    for (const k of ["first_page", "first_ack", "edit_to_on_call_changed", "logistics_seen", "resolve_to_postmortem", "resolve_to_gone"]) expect(out.timings.ms[k]).toBeGreaterThanOrEqual(0);
    expect(out.timings.access_window.seconds).not.toBeNull();
    expect(out.table).toContain("SYNTHETIC");
    expect(out.table).toContain("FAIL: 11/12 required beats passed");
  });

  test("Setup A (Box, shelf push): the door's own 403s, the 200 during, and the local-model answer in Box are required and pass", async () => {
    const door = start({ backends: { box: "gateway", shelf: "push", transport: "token", desk: "bgx-desk" }, doorIsSprite: true });
    const out = await checkOnce(argsFor(door.url, ["--setup", "A"]), 1, { capMs: 3000 });
    const r = byId(out.results);
    expect(notPassing(out.results)).toEqual(["outside_window"]);
    expect(r.access_before).toMatchObject({ required: true, status: "pass", detail: expect.stringContaining("door 403") });
    expect(r.access_during).toMatchObject({ required: true, status: "pass" });
    expect(r.access_after).toMatchObject({ required: true, status: "pass" });
    expect(r.model_answer).toMatchObject({ required: true, status: "pass", detail: expect.stringContaining("Box file 1234567891") });
    expect(r.plan_edit.detail).toContain("child_a edited plan.md");
  });

  test("a second run requires lessons superseded, which no UI event carries yet", async () => {
    const door = start();
    const out = await checkOnce(argsFor(door.url, ["--runs", "2"]), 2, { capMs: 3000 });
    expect(notPassing(out.results)).toEqual(["lessons_superseded", "outside_window"]);
  });

  test("a slow ER sheet, a page after the birth, a missing re-ring and an invalid event each fail their beat", async () => {
    const door = start({ erSheetMs: 16_000, reRing: false, badEvent: true, lateThirdPage: true });
    const out = await checkOnce(argsFor(door.url), 1, { capMs: 800 });
    const r = byId(out.results);
    expect(r.er_sheet).toMatchObject({ status: "fail", detail: expect.stringContaining("16.0 s") });
    expect(r.pages_first).toMatchObject({ status: "fail", detail: "paged after the birth: spouse" });
    expect(r.rering).toMatchObject({ status: "fail", detail: "no re-ring or escalation seen" });
    expect(r.contract).toMatchObject({ status: "fail", detail: expect.stringContaining('event "banner"') });
  });

  test("a 429 on POST /api/demo is waited out when its retry_after_s fits, and refused when it does not", async () => {
    const ok = await checkOnce(argsFor(start({ rateLimitS: 1 }).url), 1, { capMs: 3000 });
    expect(byId(ok.results).er_sheet.status).toBe("pass");
    const late = await checkOnce(argsFor(start({ rateLimitS: 120 }).url, ["--timeout-s", "30"]), 1, { capMs: 3000 });
    expect(byId(late.results).er_sheet).toMatchObject({ status: "fail", detail: "no incident: POST /api/demo → 429 rate_limited" });
  });

  test("a refused request is named in the beat it drives, and a valid error body is not a contract issue", async () => {
    const door = start({ refuseEdit: true });
    const out = await checkOnce(argsFor(door.url), 1, { capMs: 3000 });
    const r = byId(out.results);
    expect(r.plan_edit).toMatchObject({ status: "fail", detail: expect.stringContaining("(the door refused edit: 409 busy)") });
    expect(r.contract.status).toBe("pass");
  });

  test("drill mode attaches mid-incident with the token, backfills what it missed, and waits for the people", async () => {
    const door = start({ mode: "drill" });
    door.open();
    await Bun.sleep(150);
    const run = checkOnce(argsFor(door.url, ["--mode", "drill", "--token", tokenFor("incident")]), 1, { capMs: 3000 });
    await Bun.sleep(150);
    door.ackFirst();
    door.adaEdits();
    await Bun.sleep(50);
    door.resolve();
    const out = await run;
    const r = byId(out.results);
    expect(r.er_sheet.status).toBe("pass");
    expect(r.ack.detail).toContain("child_b acked");
    expect(r.rering.status).toBe("pass");
    expect(r.plan_edit).toMatchObject({ status: "pass", detail: expect.stringContaining("save time unknown") });
    expect(r.postmortem.status).toBe("pass");
    expect(r.glass_gone.status).toBe("pass");
    expect(r.contract.status).toBe("pass");
    expect(r.ask_answered.status).toBe("fail");
    expect(r.logistics_memory.status).toBe("fail");
  });
});

describe("the command", () => {
  test("exit 1 while a required beat is blocked, and the timings JSON is written and labeled synthetic", async () => {
    const door = start();
    const out = join(mkdtempSync(join(tmpdir(), "beats-")), "t.json");
    expect(await main(["--door", door.url, "--out", out])).toBe(1);
    const t = JSON.parse(readFileSync(out, "utf8"));
    expect(t).toMatchObject({ v: 1, tool: "scripts/beats.ts", synthetic: true, incident_id: ID, pass: false });
    expect(t.beats).toHaveLength(BEAT_IDS.length);
  });
  test("exit 2 on bad arguments or an unreachable door", async () => {
    expect(await main(["--door", "nope"])).toBe(2);
    expect(await main(["--door", "http://127.0.0.1:9", "--out", join(tmpdir(), "beats-unreachable.json")])).toBe(2);
  });
});
