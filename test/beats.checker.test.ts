/**
 * The beat checker (scripts/beats.ts) against a minimal fake door that lives in this file. The fake door is
 * contract-true: it serves only API_ROUTES routes, every event it sends passes validateUiEvent, and the checker
 * validates every event and response, so a fake that drifts from the contract fails the "contract" beat here. It
 * re-rings the way W6's pager does (the same page id delivered again while unacked, with a new sent_at), and it shows
 * the scripted edit's door → glass crossing the way the door's courier does. Its /health version starts with "fake",
 * so its timings are labeled synthetic. Options break one thing at a time.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKFILL_FENCE_MS,
  BEAT_IDS,
  PLAN_EDIT_BUDGET_MS,
  Recorder,
  checkOnce,
  classifySse,
  createSseParser,
  doorApi,
  eventsFromView,
  evaluateBeats,
  formatTable,
  incidentGlassOf,
  main,
  parseArgs,
  reRingOf,
  requiredBeats,
  setupIssue,
  timingsOf,
  tokenIncident,
  type BeatArgs,
  type BeatResult,
  type RunContext,
  type Seen,
  type SseMessage,
} from "../scripts/beats.ts";
import {
  DEV_PRESET,
  PROD_PRESET,
  validateUiEvent,
  type AccessRow,
  type AirlockCrossing,
  type Backends,
  type ComputerRow,
  type DecisionRecord,
  type GlassStatus,
  type IncidentState,
  type IncidentSummary,
  type IncidentView,
  type LessonsStored,
  type PageView,
  type PostmortemReady,
  type ProofResult,
  type RoleId,
  type TemplateId,
  type TimelineEvent,
  type UiEvent,
} from "../src/shared/contracts.ts";

const ID = "800001";
const OTHER = "800002";
const SIG = "A".repeat(43);
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (a: "incident" | "demo") => `${b64({ i: ID, a, r: null, p: null, d: null, q: null, k: null, h: null, e: 9_999_999_999 })}.${SIG}`;
const iso = (ms = Date.now()) => new Date(ms).toISOString();

// ---- a minimal fake door -------------------------------------------------------------------------

interface FakeOpts {
  backends?: Partial<Backends>;
  /** PIN → ER sheet as the door reports it. */
  erSheetMs?: number;
  /** "same": deliver child_a's unacked page again with a new sent_at, as W6's pager does (default). "new": a new page id. */
  reRing?: "same" | "new" | false;
  /** Setup A: the door's own probe is a Sprite's 403 (Setup B: the laptop's status 0). */
  doorIsSprite?: boolean;
  /** Emit one event that fails its schema. */
  badEvent?: boolean;
  /** Drill: nothing is driven by the checker; the test plays the people. */
  mode?: "demo" | "drill";
  /** Answer the scripted edit with 409 busy (or, with badErrorBody, with a body that is not an ApiError). */
  refuseEdit?: boolean;
  badErrorBody?: boolean;
  /** Page #3 only after the glass is born (an I-14 violation). */
  lateThirdPage?: boolean;
  /** Answer the first POST /api/demo with 429 rate_limited and this retry_after_s. */
  rateLimitS?: number;
  /** POST /api/demo answers 200 with a token that is not a token. */
  badDemoToken?: boolean;
  /** POST /api/logistics answers 202 with a query id that fails LogisticsResponse. */
  badLogisticsBody?: boolean;
  /** /health: a 404 ApiError, or a 200 that is not a Health. */
  health?: "404" | "bad";
  /** Where the logistics answer comes from. */
  logisticsSource?: "memory" | "live";
  /** The local-model answer has no Box file id, even on the gateway Box. */
  noBoxFileId?: boolean;
  /** PostmortemReady.box_writes_outside_window. */
  outsideWindow?: number;
  /** Show the postmortem only in IncidentView.postmortem, never as a UI event. */
  postmortemInViewOnly?: boolean;
  /** LessonsStored.kept and .superseded. */
  kept?: number;
  superseded?: number;
  /** LessonsStored.namespace (default: demo for a demo, the family's for a drill). */
  namespace?: string;
  /** Close every event stream this long after the scan (once), as a proxy might. */
  dropStreamAtMs?: number;
  /** The proof that comes back not ok. */
  failingProof?: string;
  /** Answer the scripted edit after answerMs; the edit reaches the glass at once and pages the new #1 after applyMs. */
  slowEdit?: { answerMs: number; applyMs: number };
  /**
   * At Resolve the glass reads gone only in GET /api/computers, never on the stream: the door's delete did not
   * confirm and the reaper finished it quietly (MEASURED live, incident 800925).
   */
  quietGone?: boolean;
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
    postmortem: null,
    lessons: null,
  };
  let n = 0;
  let p = 0;
  let glassRow: ComputerRow | null = null;
  let limited = false;
  /** What happened, in order: "req <path>" for each request, "page <template> <role>" for each page sent. */
  const log: string[] = [];
  const later = (ms: number, f: () => void) => setTimeout(f, ms);

  const send = (ev: UiEvent) => {
    if (!opts.badEvent) expect(validateUiEvent(ev).issues).toEqual([]);
    const frame = enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    for (const c of clients) c.enqueue(frame);
  };
  const summary = (): IncidentSummary => {
    const { pages, decisions, timeline, airlock, glass_status, proofs, access, answers, postmortem, lessons, ...s } = view;
    return s;
  };
  const state = (s: IncidentState) => {
    view.state = s;
    send({ type: "incident", t: Date.now(), incident: summary() });
  };
  const computer = (state: ComputerRow["state"], quiet = false) => {
    glassRow = {
      name: glass,
      role: "glass",
      host: "sprite",
      state,
      incident_id: ID,
      born_at: glassRow?.born_at ?? iso(),
      gone_at: state === "gone" ? iso() : null,
      lived_s: state === "gone" ? 41 : null,
      can_read: state === "gone" ? "nothing" : mode === "demo" ? "Demo Family" : "Family Binder",
      box_status: state === "ready" ? 200 : null,
      egress: "gateway_only",
      cost_usd: null,
    };
    if (!quiet) send({ type: "computer", t: Date.now(), row: glassRow });
  };
  const page = (role: RoleId, template_id: TemplateId, sent_at = iso()): PageView => {
    const pv: PageView = { page_id: `p-${ID}-${String(++p).padStart(3, "0")}`, incident_id: ID, role, template_id, text: `DRILL · ${template_id}. Ack: [link]`, backend: "webphones", priority: 0, drill: true, sent_at, acked_at: null, escalated: false };
    view.pages.push(pv);
    log.push(`page ${template_id} ${role}`);
    send({ type: "page", t: Date.now(), page: { ...pv } });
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
  const adaEdits = (newFirst: RoleId = "child_a") => {
    timeline("plan_changed", { role: "child_a" });
    page(newFirst, "on_call_changed");
  };
  /** The scripted edit: the courier writes fake_edit to the glass (an airlock crossing), and the glass pages later. */
  const scriptedEdit = (applyMs = 30, newFirst: RoleId = "child_a") => {
    const crossing: AirlockCrossing = { at: iso(), incident_id: ID, from: "door", to: "glass", kind: "fake_edit", seq: 7, bytes: 64, fields: ["edit_id"], sha256: "0".repeat(64), verdict: "pass", issues: [] };
    view.airlock.push(crossing);
    send({ type: "airlock", t: Date.now(), crossing });
    later(applyMs, () => adaEdits(newFirst));
  };
  const reRing = () => {
    const unacked = view.pages.find((x) => x.role === "child_a" && x.template_id === "incident_open" && x.acked_at === null);
    if (opts.reRing === "new") page("child_a", "incident_open", iso(Date.now() + 60_000));
    else if (unacked) {
      unacked.sent_at = iso();
      send({ type: "page", t: Date.now(), page: { ...unacked } });
    }
  };
  const ackPage = (pv: PageView, latency_s: number) => {
    pv.acked_at = iso();
    send({ type: "page", t: Date.now(), page: { ...pv } });
    send({ type: "ack", t: Date.now(), incident_id: ID, page_id: pv.page_id, role: pv.role, latency_s });
    timeline("page_acked", { role: pv.role, latency_s });
  };
  const dropStreams = () => {
    for (const c of clients) c.close();
    clients.clear();
  };

  /** The scan: pages first (never waiting on the birth), the before probes, then the birth and the ER sheet. */
  const open = () => {
    state("paging");
    for (const r of opts.lateThirdPage ? (["child_b", "child_a"] as const) : (["child_b", "child_a", "spouse"] as const)) {
      page(r, "incident_open");
      timeline("page_sent", { role: r });
    }
    probeBefore();
    if (opts.dropStreamAtMs !== undefined) later(opts.dropStreamAtMs, dropStreams);
    later(20, () => {
      view.glass = glass;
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
      else send({ type: "banner", t: Date.now(), text: `incident ${ID}: desk courier slow`, level: "warn" });
    });
    later(60, () => {
      view.decisions.push(ask);
      send({ type: "decision", t: Date.now(), incident_id: ID, decision: ask });
      page("child_b", "ask_yes_no");
      timeline("ask_sent", { role: "child_b", step: "pet_care" });
    });
    if (backends.shelf !== "off") later(80, () => status("steady", "ready"));
    if (opts.reRing !== false) later(120, reRing);
  };

  const resolve = () => {
    state("resolving");
    timeline("resolve_requested");
    later(20, () => {
      timeline("postmortem_written");
      const result: PostmortemReady = { ok: true, files: ["postmortem", "review"], box_writes_total: 14, box_writes_outside_window: opts.outsideWindow ?? 0, error: null };
      view.postmortem = result;
      if (!opts.postmortemInViewOnly) send({ type: "postmortem", t: Date.now(), incident_id: ID, result });
    });
    later(40, () => {
      const stored: LessonsStored = { kept: opts.kept ?? 4, superseded: opts.superseded ?? 0, rejected: 0, namespace: opts.namespace ?? (mode === "demo" ? "demo" : "fam-family01"), audit: { canaries: 30, max_similarity: 0.41, exact_hits: 0, positive_min: 0.83, baseline_max: 0.47 } };
      timeline("lessons_kept", { count: stored.kept });
      view.lessons = stored;
      send({ type: "lessons", t: Date.now(), incident_id: ID, stored });
    });
    later(60, () => {
      computer("dying");
      computer("gone", opts.quietGone);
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
      log.push(`req ${path}`);
      if (path === "/health") {
        if (opts.health === "404") return json({ error: "not_found" }, 404);
        if (opts.health === "bad") return json({ ok: true });
        return json({ ok: true, role: "door", mode: "dev", version: "fake-door (test)", uptime_s: 1, ledger_ok: true, backends });
      }
      if (path === "/events") {
        let me: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            me = c;
            clients.add(c);
            c.enqueue(enc.encode(`retry: 2000\nevent: hello\ndata: {"totals":{}}\n\n`));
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
        return json({ incident_id: ID, token: opts.badDemoToken ? "not-a-token" : tokenFor("demo"), queue_position: 0 });
      }
      if (path === "/api/computers") return json(glassRow ? [glassRow] : []);
      if (path === `/api/incidents/${ID}`) return json(view);
      if (path === `/api/incidents/${ID}/ack`) {
        const pv = view.pages.find((x) => x.page_id === body.page_id)!;
        later(5, () => ackPage(pv, 3));
        return json({ ok: true }, 202);
      }
      if (path === `/api/incidents/${ID}/verdict`) {
        later(5, () => {
          timeline("ask_answered", { role: "child_b", step: "pet_care", verdict: "yes" });
          if (backends.box === "gateway") later(30, () => adaEdits());
        });
        return json({ ok: true }, 202);
      }
      if (path === `/api/incidents/${ID}/edit`) {
        if (opts.refuseEdit) return opts.badErrorBody ? json({ error: "nope" }, 409) : json({ error: "busy" }, 409);
        scriptedEdit(opts.slowEdit?.applyMs);
        if (opts.slowEdit) await Bun.sleep(opts.slowEdit.answerMs);
        return json({ ok: true }, 202);
      }
      if (path === "/api/logistics") {
        if (opts.badLogisticsBody) return json({ query_id: "nope" }, 202);
        const query_id = `l-${ID}-001`;
        const live = opts.logisticsSource === "live";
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
              source: live ? "live" : "memory",
              latency_ms: live ? 10_100 : 490,
              cost_usd: live ? 0.004 : 0,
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
          const a = { q_id: "q01", ok: true, ms: 41_400, version: 1, box_file_id: backends.box === "gateway" && !opts.noBoxFileId ? "1234567891" : null };
          view.answers.push(a);
          send({ type: "answer", t: Date.now(), incident_id: ID, ...a });
        });
        return json({ q_id: "q01" }, 202);
      }
      if (path === `/api/incidents/${ID}/proof`) {
        const check = body.check as ProofResult["check"];
        later(10, () => {
          const result: ProofResult = { incident_id: ID, check, ok: check !== opts.failingProof, observed: check === opts.failingProof ? "resolved" : "REFUSED", rc: 0, ms: 120, transcript: "", at: iso() };
          view.proofs.push(result);
          send({ type: "proof", t: Date.now(), result });
        });
        return json({ ok: true }, 202);
      }
      if (path === `/api/incidents/${ID}/resolve`) {
        later(5, resolve);
        return json({ ok: true }, 202);
      }
      return json({ error: "not_found" }, 404);
    },
  });
  return {
    url: `http://localhost:${server.port}`,
    open,
    resolve,
    adaEdits,
    scriptedEdit,
    reRing,
    log,
    ackFirst: () => ackPage(view.pages[0]!, 9),
    stop: () => server.stop(true),
  };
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
const SETUP_A: Partial<Backends> = { box: "gateway", shelf: "push", transport: "token", desk: "bgx-desk" };
/** Short waits for a fake door; a 20 ms backfill fence, since the fake re-rings in milliseconds, not after 60 s. */
const fast = { capMs: 3000, retryMs: 50, fenceMs: 20 };

// ---- arguments, tokens, setups, SSE --------------------------------------------------------------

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
  test("--setup must match the door's backends: A is the token door with bgx-desk (or the relay), B the laptop door with hg-dev", () => {
    expect(setupIssue("B", { ...DEV_PRESET })).toBeNull();
    expect(setupIssue("A", { ...PROD_PRESET })).toBeNull();
    expect(setupIssue("A", { ...PROD_PRESET, desk: "local:/home/sprite/bg-door/desk" })).toBeNull();
    expect(setupIssue("A", { ...DEV_PRESET })).toContain("--setup A needs transport token and desk bgx-desk, but /health says transport cli and desk hg-dev");
    expect(setupIssue("B", { ...PROD_PRESET })).toContain("--setup B needs transport cli and desk hg-dev");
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
    const pm = { type: "postmortem", t: 1, incident_id: ID, result: { ok: true, files: ["postmortem"], box_writes_total: 3, box_writes_outside_window: 0, error: null } };
    expect(classifySse({ event: "postmortem", data: JSON.stringify(pm) }).kind).toBe("ui");
    expect(classifySse({ event: "postmortem", data: JSON.stringify({ ...pm, result: { ...pm.result, box_writes_outside_window: -1 } }) })).toMatchObject({ kind: "invalid" });
  });
  test("a stream event that repeats a backfilled one is dropped once, unless the door sent it after the backfill", () => {
    const rec = new Recorder();
    const at = 10_000;
    const pv = pageView("child_a", "incident_open", iso(1000), 2);
    rec.backfill([{ ev: { type: "page", t: at, page: pv }, rx: 1000 }], at);
    rec.add({ type: "page", t: at - 5, page: pv }, at + 1);
    expect(rec.events).toHaveLength(1);
    rec.backfill([{ ev: { type: "page", t: at, page: pv }, rx: 1000 }], at);
    expect(rec.events).toHaveLength(1);
    rec.add({ type: "page", t: at + BACKFILL_FENCE_MS + 60_000, page: pv }, at + 60_000);
    expect(rec.events.map((s) => s.backfilled ?? false)).toEqual([true, false]);
    expect(reRingOf(rec.events, ID)?.how).toContain("delivered again, still unacked");
  });
  test("a reload's copy of an unacked page is its latest state, not a second delivery", () => {
    const rec = new Recorder();
    const pv = pageView("spouse", "incident_open", iso(1000), 3);
    rec.add({ type: "page", t: 1000, page: pv }, 1000);
    rec.backfill([{ ev: { type: "page", t: 9000, page: { ...pv, text: "DRILL · stored copy" } }, rx: 1000 }], 9000);
    expect(rec.events).toHaveLength(2);
    expect(reRingOf(rec.events, ID)).toBeNull();
  });
});

// ---- pure beat rules -----------------------------------------------------------------------------

const pageView = (role: RoleId, template_id: TemplateId, sent_at: string, n: number, extra: Partial<PageView> = {}): PageView => ({
  page_id: `p-${ID}-${String(n).padStart(3, "0")}`, incident_id: ID, role, template_id, text: "DRILL · x", backend: "webphones", priority: 0, drill: true, sent_at, acked_at: null, escalated: false, ...extra,
});
const pageEv = (role: RoleId, template_id: TemplateId, sent_at: string, rx: number, extra: Partial<PageView> = {}, n = rx): Seen => ({
  ev: { type: "page", t: rx, page: pageView(role, template_id, sent_at, n, extra) },
  rx,
});
const ctxFor = (extra: Partial<RunContext> = {}): RunContext => ({
  setup: "B", mode: "demo", run: 1, backends: { ...DEV_PRESET }, incidentId: ID, token: null, startError: null, t0: 0, editAt: null, verdictAt: null, logisticsAt: null, logisticsQueryId: null, askAt: null, askQid: null, proofsAsked: [], resolveAt: null, refused: {}, ...extra,
});
const clean = { issues: [] as string[], counts: { events: 1, responses: 0, transport: 0 }, gaps: [] };
const glassRow = (state: ComputerRow["state"], born: number, gone: number | null, incident_id = ID): ComputerRow => ({
  name: `bgx-glass-d-${incident_id}`, role: "glass", host: "sprite", state, incident_id, born_at: iso(born), gone_at: gone === null ? null : iso(gone), lived_s: null, can_read: "Demo Family", box_status: null, egress: "gateway_only", cost_usd: null,
});
const accessEv = (caller: AccessRow["caller"], phase: AccessRow["phase"], status: number, at: number, incident_id = ID): Seen => ({
  ev: { type: "access", t: at, row: { incident_id, caller, sprite: caller === "door" ? null : "x", phase, status, body: "words", at: iso(at) } },
  rx: at,
});
const timelineEv = (type: TimelineEvent["type"], at: number, fields: Partial<TimelineEvent> = {}): Seen => ({
  ev: { type: "timeline", t: at, incident_id: ID, event: { n: 1, type, at: iso(at), ...fields }, text: "02:07:16 · x" },
  rx: at,
});
/** The courier's crossing of one door → glass file: the scripted edit (fake_edit) unless named otherwise. */
const fakeEditEv = (at: number, kind = "fake_edit"): Seen => ({
  ev: { type: "airlock", t: at, crossing: { at: iso(at), incident_id: ID, from: "door", to: "glass", kind, seq: 7, bytes: 64, fields: ["edit_id"], sha256: "0".repeat(64), verdict: "pass", issues: [] } },
  rx: at,
});

describe("beat rules", () => {
  test("a re-ring is the pager delivering an unacked page again, or a later page to the same role; an ack update is not", () => {
    const t = Date.parse("2026-11-29T02:07:16Z");
    const first = pageEv("child_a", "incident_open", iso(t), 1, {}, 2);
    const ackUpdate = pageEv("child_a", "incident_open", iso(t), 2, { acked_at: iso(t + 5000) }, 2);
    expect(reRingOf([first, ackUpdate], ID)).toBeNull();
    expect(reRingOf([first, pageEv("child_a", "ask_yes_no", iso(t + 60_000), 3)], ID)).toBeNull();
    // The door's pager (W6): the same page_id and sent_at, delivered again with acked_at null and escalated false.
    expect(reRingOf([first, ackUpdate, pageEv("spouse", "incident_open", iso(t), 3, {}, 3), pageEv("spouse", "incident_open", iso(t), 63, {}, 3)], ID)).toMatchObject({ rx: 63, how: expect.stringContaining("re-rang spouse: p-800001-003 (incident_open) delivered again") });
    expect(reRingOf([first, pageEv("child_a", "incident_open", iso(t + 60_000), 2, {}, 5)], ID)?.how).toContain("re-rang child_a (incident_open), sent 60.0 s after");
    expect(reRingOf([first, pageEv("spouse", "escalation", iso(t + 180_000), 3)], ID)?.how).toContain("escalation page to spouse");
  });
  test("what is required depends on the backends and the run", () => {
    expect(requiredBeats({ run: 1, backends: { ...DEV_PRESET } })).toMatchObject({ access_before: false, access_during: false, model_answer: false, lessons_superseded: false, er_sheet: true, outside_window: true, postmortem: true, lessons_kept: true });
    expect(requiredBeats({ run: 2, backends: { ...DEV_PRESET, box: "gateway", shelf: "push" } })).toMatchObject({ access_before: true, access_during: true, access_after: true, model_answer: true, lessons_superseded: true });
  });
  test("a plan edit that pages the new #1 too late, or the wrong role, fails", () => {
    const ctx = ctxFor({ editAt: 1000 });
    const at = (rx: number, role: RoleId) => byId(evaluateBeats([pageEv(role, "on_call_changed", iso(rx), rx)], ctx, clean)).plan_edit;
    expect(at(1000 + PLAN_EDIT_BUDGET_MS, "child_a").status).toBe("pass");
    expect(at(1001 + PLAN_EDIT_BUDGET_MS, "child_a").status).toBe("fail");
    expect(at(2000, "child_b")).toMatchObject({ status: "fail", detail: expect.stringContaining("expected child_a") });
  });
  test("the table shows at most five of the door's warnings, and no info banners", () => {
    const at = iso(Date.parse("2026-11-29T15:26:56Z"));
    const warns = Array.from({ length: 7 }, (_, i) => ({ at, level: "warn" as const, text: `warning ${i + 1}` }));
    const table = formatTable([], "header", [{ at, level: "info", text: "reaped 1 glass computer(s)" }, ...warns]).split("\n");
    expect(table.slice(2)).toEqual(["door warned at 15:26:56: warning 1", "door warned at 15:26:56: warning 2", "door warned at 15:26:56: warning 3", "door warned at 15:26:56: warning 4", "door warned at 15:26:56: warning 5", "and 2 more warning(s) in the timings JSON"]);
  });
  test("with no incident every beat fails with the reason", () => {
    const ctx = ctxFor({ backends: null, incidentId: null, startError: "POST /api/demo → 503 not_available" });
    const r = evaluateBeats([], ctx, { ...clean, counts: { events: 0, responses: 0, transport: 0 } });
    expect(r.filter((x) => x.required).every((x) => x.status === "fail" && x.detail.includes("503 not_available"))).toBe(true);
  });
  test("§6 order: an access probe outside its phase and a postmortem after the delete fail, even with the right statuses", () => {
    const T = Date.parse("2026-11-29T02:07:16Z");
    const ctx = ctxFor({ backends: { ...DEV_PRESET, box: "gateway" }, resolveAt: T + 40_000 });
    const born: Seen = { ev: { type: "computer", t: T + 10_000, row: glassRow("born", T + 10_000, null) }, rx: T + 10_000 };
    const gone: Seen = { ev: { type: "computer", t: T + 50_000, row: glassRow("gone", T + 10_000, T + 50_000) }, rx: T + 50_000 };
    const pm = (t: number): Seen => ({ ev: { type: "postmortem", t, incident_id: ID, result: { ok: true, files: ["postmortem"], box_writes_total: 9, box_writes_outside_window: 0, error: null } }, rx: t });
    const inOrder = [accessEv("desk", "before", 403, T), born, accessEv("glass", "during", 200, T + 20_000), pm(T + 45_000), gone, accessEv("desk", "after", 403, T + 51_000)];
    const ok = byId(evaluateBeats(inOrder, ctx, clean));
    for (const b of ["access_before", "access_during", "access_after", "postmortem", "outside_window"] as const) expect(ok[b].status).toBe("pass");
    const late = byId(evaluateBeats([accessEv("desk", "before", 403, T + 11_000), born, accessEv("glass", "during", 200, T + 55_000), pm(T + 60_000), gone, accessEv("desk", "after", 403, T + 5_000)], ctx, clean));
    expect(late.access_before).toMatchObject({ status: "fail", detail: expect.stringContaining("probed 1.0 s after the birth") });
    expect(late.access_during).toMatchObject({ status: "fail", detail: expect.stringContaining("probed 5.0 s after the delete") });
    expect(late.access_after).toMatchObject({ status: "fail", detail: expect.stringContaining("before the delete") });
    expect(late.postmortem).toMatchObject({ status: "fail", detail: "written 10.0 s after the glass was deleted" });
  });
  test("a birth retry: the -2 attempt is the incident's glass, and the destroyed first attempt neither ends the window nor orders the postmortem", () => {
    // MEASURED live (incident 800849, 14:09 UTC): egress_set timed out twice, the door destroyed bgx-glass-d-800849 (404) and
    // created bgx-glass-d-800849-2. The checker took the first attempt's gone row for the glass: postmortem "written 126.6 s
    // after the glass was deleted", glass gone "-121.9 s after Resolve, lived 8 s", and an 8 s access window.
    const T = Date.parse("2026-11-29T14:09:05Z");
    const ctx = ctxFor({ backends: { ...DEV_PRESET, box: "gateway" }, resolveAt: T + 135_000 });
    const attempt = (name: string, born: number, gone: number | null, lived: number): Seen => ({
      ev: { type: "computer", t: gone ?? born, row: { ...glassRow(gone === null ? "born" : "gone", born, gone), name, lived_s: gone === null ? null : lived } },
      rx: gone ?? born,
    });
    const first = `bgx-glass-d-${ID}`;
    const second = `bgx-glass-d-${ID}-2`;
    const summaryOf = (t: number, glass: string): Seen => ({ ev: { type: "incident", t, incident: { incident_id: ID, mode: "demo", situation: "er_visit", state: t < T + 12_000 ? "birthing" : "live", opened_at: iso(T), resolved_at: null, glass, t_er_sheet_ms: t < T + 12_000 ? null : 25_400 } }, rx: t });
    const pm: Seen = { ev: { type: "postmortem", t: T + 137_000, incident_id: ID, result: { ok: true, files: ["postmortem"], box_writes_total: 25, box_writes_outside_window: 0, error: null } }, rx: T + 137_000 };
    const isRow = (name: string, state: ComputerRow["state"]) => (s: Seen) => s.ev.type === "computer" && s.ev.row.name === name && s.ev.row.state === state;
    const run: Seen[] = [
      pageEv("child_b", "incident_open", iso(T), T, {}, 1),
      accessEv("desk", "before", 403, T + 1_000),
      attempt(first, T + 2_000, null, 8),
      // The door names each attempt in the summary as it is born, so the first attempt is named first.
      summaryOf(T + 2_000, first),
      attempt(first, T + 2_000, T + 10_000, 8),
      summaryOf(T + 12_000, second),
      attempt(second, T + 12_000, null, 129),
      accessEv("glass", "during", 200, T + 26_000),
      pm,
      attempt(second, T + 12_000, T + 141_000, 129),
      accessEv("desk", "after", 403, T + 142_000),
    ];
    expect(incidentGlassOf(run, ID)).toBe(second);
    expect(incidentGlassOf(run.filter((s) => s.ev.type !== "incident"), ID)).toBe(second);
    // With no summary, a row that was never born (an unknown stray of the incident) is not its glass either.
    const unborn: Seen = { ev: { type: "computer", t: T, row: { ...glassRow("unknown", T, null), name: `bgx-glass-d-${ID}-3`, born_at: null } }, rx: T };
    expect(incidentGlassOf([unborn, ...run.filter((s) => s.ev.type !== "incident")], ID)).toBe(second);
    const r = byId(evaluateBeats(run, ctx, clean));
    expect(r.postmortem).toMatchObject({ status: "pass", detail: expect.stringContaining("4.0 s before the delete") });
    expect(r.glass_gone).toMatchObject({ status: "pass", detail: `6.0 s after Resolve · ${second} lived 129 s · 1 earlier birth attempt also gone` });
    expect(r.pages_first).toMatchObject({ status: "pass", detail: expect.stringContaining("the last sent 2.0 s before the glass was born") });
    for (const b of ["access_before", "access_during", "access_after"] as const) expect(r[b].status).toBe("pass");
    // The timings JSON: the -2 glass, and the window from the first birth to the -2 glass's 404.
    const rec = new Recorder();
    for (const s of run) rec.add(s.ev, s.rx);
    const t = timingsOf(rec, ctx, evaluateBeats(run, ctx, clean), { door: "http://door.invalid", health: null, runs: 1, finishedAt: T + 150_000 });
    expect(t).toMatchObject({ glass: second, access_window: { from: iso(T + 2_000), to: iso(T + 141_000), seconds: 139 } });
    expect(t.ms.resolve_to_gone).toBe(6_000);
    // Until the -2 glass reads gone, no glass is gone: the driver keeps waiting for it.
    const open = byId(evaluateBeats(run.slice(0, run.findIndex(isRow(second, "gone"))), ctx, clean));
    expect(open.glass_gone).toMatchObject({ status: "fail", detail: `no glass row in state gone for ${second}` });
    expect(open.postmortem).toMatchObject({ status: "fail", detail: expect.stringContaining("never read gone") });
    // An attempt that was born and never read gone is a glass left behind.
    const leaked = byId(evaluateBeats(run.filter((s) => !isRow(first, "gone")(s)), ctx, clean));
    expect(leaked.glass_gone).toMatchObject({ status: "fail", detail: `${second} is gone, but the birth attempt ${first} never read gone` });
  });
  test("another incident's events on the same stream count for nothing", () => {
    const T = Date.parse("2026-11-29T02:07:16Z");
    const other: Seen[] = [
      { ev: { type: "ack", t: T, incident_id: OTHER, page_id: `p-${OTHER}-001`, role: "child_b", latency_s: 2 }, rx: T },
      { ev: { type: "postmortem", t: T, incident_id: OTHER, result: { ok: true, files: ["postmortem"], box_writes_total: 1, box_writes_outside_window: 0, error: null } }, rx: T },
      { ev: { type: "lessons", t: T, incident_id: OTHER, stored: { kept: 3, superseded: 1, rejected: 0, namespace: "demo", audit: null } }, rx: T },
      { ev: { type: "computer", t: T, row: glassRow("gone", T - 9000, T, OTHER) }, rx: T },
    ];
    const r = byId(evaluateBeats(other, ctxFor({ run: 2 }), clean));
    for (const b of ["ack", "postmortem", "lessons_kept", "lessons_superseded", "glass_gone", "outside_window"] as const) expect(r[b].status).toBe("fail");
  });
  test("a view backfills one event per item, each a valid UiEvent, including the postmortem and lessons", () => {
    const v: IncidentView = {
      incident_id: ID, mode: "drill", situation: "er_visit", state: "resolved", opened_at: iso(0), resolved_at: iso(9000), glass: `bgx-glass-r-${ID}`, t_er_sheet_ms: 6400,
      pages: [pageView("child_b", "incident_open", iso(1000), 1)],
      decisions: [], timeline: [{ event: { n: 1, type: "incident_opened", at: iso(0) }, text: "02:07:16 · Drill opened from the fridge card." }],
      airlock: [], glass_status: null, proofs: [], access: [{ incident_id: ID, caller: "desk", sprite: "hg-dev", phase: "before", status: 403, body: "denied", at: iso(500) }], answers: [],
      postmortem: { ok: true, files: ["postmortem", "review"], box_writes_total: 12, box_writes_outside_window: 0, error: null },
      lessons: { kept: 2, superseded: 1, rejected: 0, namespace: "fam-family01", audit: null },
    };
    const evs = eventsFromView(v, 5000);
    expect(evs.map((e) => e.ev.type)).toEqual(["timeline", "access", "page", "incident", "postmortem", "lessons"]);
    for (const e of evs) expect(validateUiEvent(e.ev).issues).toEqual([]);
    expect(eventsFromView({ ...v, postmortem: null, lessons: undefined }, 5000).map((e) => e.ev.type)).not.toContain("postmortem");
  });
});

describe("the plan edit when the checker only watches (--mode drill, the filmed take)", () => {
  const T = Date.parse("2026-11-29T18:30:00Z");
  const watch = (backends: Partial<Backends> = {}) => ctxFor({ mode: "drill", t0: T, backends: { ...DEV_PRESET, ...backends } });
  const planEdit = (events: Seen[], ctx = watch()) => byId(evaluateBeats(events, ctx, clean)).plan_edit;
  /** The scripted edit reaches the glass at T + 30 s; plan_changed and the on_call_changed page come at pageAt. */
  const edit = (pageAt: number, role: RoleId = "child_a"): Seen[] => [fakeEditEv(T + 30_000), timelineEv("plan_changed", pageAt, { role: "child_a" }), pageEv(role, "on_call_changed", iso(pageAt), pageAt, {}, 9)];

  test("fake Box: timed from the door's fake_edit crossing to the page's sent_at; a late page, the wrong role or no page fails", () => {
    expect(planEdit(edit(T + 30_000 + PLAN_EDIT_BUDGET_MS))).toMatchObject({ status: "pass", detail: expect.stringContaining("on_call_changed → child_a 7.0 s after the fake_edit reached the glass (door clock") });
    expect(planEdit(edit(T + 30_001 + PLAN_EDIT_BUDGET_MS))).toMatchObject({ status: "fail", detail: expect.stringContaining("7.0 s after the fake_edit") });
    // The verifier's case: Ada edits, and on_call_changed goes to child_b 60 s later.
    expect(planEdit(edit(T + 90_000, "child_b"))).toMatchObject({ status: "fail", detail: expect.stringContaining("on_call_changed → child_b (expected child_a)") });
    expect(planEdit(edit(T + 33_000).slice(0, 2))).toMatchObject({ status: "fail", detail: "plan_changed, but no on_call_changed page after it" });
    expect(planEdit(edit(T + 33_000).slice(1))).toMatchObject({ status: "fail", detail: expect.stringContaining("(fake Box, but no fake_edit crossing to time it from)") });
    expect(planEdit([])).toMatchObject({ status: "fail", detail: "no plan_changed event (a person edits plan.md in Box)" });
  });

  test("fake Box: the clock starts at the last scripted edit before the page, never at another file or a later edit", () => {
    const late = T + 30_001 + PLAN_EDIT_BUDGET_MS;
    // An earlier scripted edit (Mom's note at T + 10 s) does not stretch Ada's 3 s.
    expect(planEdit([fakeEditEv(T + 10_000), ...edit(T + 33_000)]).status).toBe("pass");
    // A timeline file the door writes to the glass just before the page does not shorten a late one.
    expect(planEdit([...edit(late), fakeEditEv(late - 1, "timeline")]).status).toBe("fail");
    // An edit that reached the glass after the page cannot have caused it.
    expect(planEdit([...edit(T + 33_000).slice(1), fakeEditEv(T + 34_000)])).toMatchObject({ status: "fail", detail: expect.stringContaining("no fake_edit crossing") });
  });

  test("real Box: the new #1 must be paged, but the beat is not timed, and says so", () => {
    const box = watch({ box: "gateway" });
    expect(planEdit(edit(T + 90_000).slice(1), box)).toMatchObject({ status: "pass", detail: "child_a edited plan.md; on_call_changed → child_a (not timed: a Box save is not on the door's clock)" });
    expect(planEdit(edit(T + 33_000, "child_b").slice(1), box)).toMatchObject({ status: "fail", detail: expect.stringContaining("(expected child_a)") });
    expect(planEdit(edit(T + 33_000).slice(1, 2), box).status).toBe("fail");
    // A page from before the edit (an earlier roster change) is not the edit's page.
    expect(planEdit([pageEv("child_a", "on_call_changed", iso(T + 5_000), T + 5_000, {}, 4), timelineEv("plan_changed", T + 33_000, { role: "child_a" })], box)).toMatchObject({ status: "fail", detail: "plan_changed, but no on_call_changed page after it" });
  });
});

describe("each required beat fails on its own evidence", () => {
  const T = Date.parse("2026-11-29T02:07:16Z");
  const born: Seen = { ev: { type: "computer", t: T + 10_000, row: glassRow("born", T + 10_000, null) }, rx: T + 10_000 };
  const gone: Seen = { ev: { type: "computer", t: T + 50_000, row: glassRow("gone", T + 10_000, T + 50_000) }, rx: T + 50_000 };
  const beats = (events: Seen[], extra: Partial<RunContext> = {}) => byId(evaluateBeats(events, ctxFor(extra), clean));

  test("an incident with no events passes no required beat but the contract", () => {
    const r = evaluateBeats([], ctxFor({ setup: "A", run: 2, backends: { ...PROD_PRESET } }), clean);
    expect(r.filter((b) => b.required && b.status === "pass").map((b) => b.id)).toEqual(["contract"]);
    expect(r.filter((b) => !b.required).map((b) => b.id)).toEqual(["proofs"]);
    expect(byId(r)).toMatchObject({
      er_sheet: { detail: "no er_sheet status, er_sheet_written event or t_er_sheet_ms" },
      pages_first: { detail: "no incident_open page" },
      model_answer: { detail: "no question asked (the model never reported ready)" },
    });
  });

  test("pages first: pages with no glass born_at fail", () => {
    expect(beats([pageEv("child_b", "incident_open", iso(T), T, {}, 1)]).pages_first).toMatchObject({ status: "fail", detail: "1 page(s), but no glass row with born_at" });
  });

  test("Setup A: the door's own probe must read 403 before and after; a 200 or no response fails", () => {
    const a = { setup: "A" as const, backends: { ...PROD_PRESET } };
    const window = (door: number) => [accessEv("desk", "before", 403, T), accessEv("door", "before", door, T), born, accessEv("glass", "during", 200, T + 20_000), gone, accessEv("desk", "after", 403, T + 51_000), accessEv("door", "after", door, T + 51_000)];
    expect(beats(window(403), a)).toMatchObject({ access_before: { status: "pass" }, access_during: { status: "pass" }, access_after: { status: "pass" } });
    for (const door of [200, 0]) {
      const r = beats(window(door), a);
      expect(r.access_before).toMatchObject({ status: "fail", detail: expect.stringContaining(`door ${door}`) });
      expect(r.access_after).toMatchObject({ status: "fail", detail: expect.stringContaining(`door ${door}`) });
    }
  });

  test("the local-model answer, with the shelf on: one that failed or has no version fails", () => {
    const answer = (ok: boolean, version: number | null): Seen => ({ ev: { type: "answer", t: T, incident_id: ID, q_id: "q01", ok, ms: 41_400, version, box_file_id: null }, rx: T });
    const shelf = { backends: { ...DEV_PRESET, shelf: "push" as const }, askQid: "q01" };
    expect(beats([answer(true, 1)], shelf).model_answer).toMatchObject({ required: true, status: "pass" });
    expect(beats([answer(false, 1)], shelf).model_answer).toMatchObject({ status: "fail", detail: expect.stringContaining("q01 failed") });
    expect(beats([answer(true, null)], shelf).model_answer).toMatchObject({ status: "fail", detail: expect.stringContaining("· v- ·") });
    // Another question's answer (someone typed into the Ask box too) is not the checker's.
    expect(beats([answer(true, 1)], { ...shelf, askQid: "q02" }).model_answer).toMatchObject({ status: "fail", detail: "no answer event for q02" });
  });

  test("ack: a page_acked timeline event counts when the ack event itself was missed (a checker that attached later)", () => {
    expect(beats([timelineEv("page_acked", T + 3_000, { role: "child_b", latency_s: 3 })]).ack).toMatchObject({ status: "pass", detail: "page_acked: child_b after 3 s" });
    expect(beats([timelineEv("page_sent", T + 3_000, { role: "child_b" })]).ack).toMatchObject({ status: "fail", detail: "no ack" });
  });

  test("the postmortem: a glass that reports a failure or no postmortem file, or never reads gone, fails", () => {
    const pm = (result: Partial<PostmortemReady>): Seen => ({ ev: { type: "postmortem", t: T + 45_000, incident_id: ID, result: { ok: true, files: ["postmortem"], box_writes_total: 9, box_writes_outside_window: 0, error: null, ...result } }, rx: T + 45_000 });
    expect(beats([born, pm({}), gone]).postmortem.status).toBe("pass");
    expect(beats([born, pm({ ok: false, error: "box_write_failed" }), gone]).postmortem).toMatchObject({ status: "fail", detail: expect.stringContaining("ok false") });
    expect(beats([born, pm({ files: [] }), gone]).postmortem).toMatchObject({ status: "fail", detail: expect.stringContaining("files []") });
    expect(beats([born, pm({})]).postmortem).toMatchObject({ status: "fail", detail: expect.stringContaining("never read gone") });
    // A door that shows only the timeline's postmortem_written still passes, ordered by the event's own time.
    const written = (at: number) => timelineEv("postmortem_written", at);
    expect(beats([born, written(T + 45_000), gone]).postmortem).toMatchObject({ status: "pass", detail: expect.stringContaining("timeline only (no postmortem UI event) · 5.0 s before the delete") });
    expect(beats([born, gone, written(T + 52_000)]).postmortem).toMatchObject({ status: "fail", detail: "written 2.0 s after the glass was deleted" });
  });

  test("glass gone: a row from the reload after the run fails; one recovered when the stream opened passes, with its own times", () => {
    const resolved = { resolveAt: T + 40_000 };
    expect(beats([born, gone], resolved).glass_gone).toMatchObject({ status: "pass", detail: "10.0 s after Resolve · bgx-glass-d-800001 lived 40 s" });
    expect(beats([born, { ...gone, backfilled: true }], resolved).glass_gone).toMatchObject({ status: "pass", detail: expect.stringMatching(/^recovered from GET \/api\/computers when the stream opened or reopened \(deleted at \d\d:\d\d:\d\d on the door's clock\) · bgx-glass-d-800001 lived 40 s$/) });
    expect(beats([born, { ...gone, backfilled: true, late: true }], resolved).glass_gone).toMatchObject({ status: "fail", detail: expect.stringContaining("read gone only in GET /api/computers after the run") });
  });

  test("lessons: a family drill's lessons kept in the demo namespace fail", () => {
    const drill: Seen = { ev: { type: "incident", t: T, incident: { incident_id: ID, mode: "drill", situation: "er_visit", state: "resolved", opened_at: iso(T), resolved_at: iso(T + 60_000), glass: `bgx-glass-r-${ID}`, t_er_sheet_ms: 6400 } }, rx: T };
    const lessons = (namespace: string): Seen => ({ ev: { type: "lessons", t: T + 60_000, incident_id: ID, stored: { kept: 3, superseded: 0, rejected: 0, namespace, audit: null } }, rx: T + 60_000 });
    expect(beats([drill, lessons("fam-family01")]).lessons_kept.status).toBe("pass");
    expect(beats([drill, lessons("demo")]).lessons_kept).toMatchObject({ status: "fail", detail: expect.stringContaining("(wrong namespace for a drill incident)") });
  });

  test("logistics: an answer to another query id does not count", () => {
    const answer = (query_id: string): Seen => ({
      ev: { type: "logistics", t: T, answer: { query_id, need: "pharmacy_24h", place: "hosp_02", kind: "places", candidates: [], source: "memory", latency_ms: 490, cost_usd: 0, answer: { name: "CVS Pharmacy", address: null, open_now: true, hours_today: "Open 24 hours", distance_km: 0.6, source_url: "https://example.org/cvs", run_id: null, dataset_id: null, fetched_at: iso(T), valid_to: null }, actor: null, recipe: null } },
      rx: T,
    });
    const mine = { logisticsQueryId: `l-${ID}-002` };
    expect(beats([answer(`l-${ID}-002`)], mine).logistics_memory.status).toBe("pass");
    expect(beats([answer(`l-${ID}-001`)], mine).logistics_memory).toMatchObject({ status: "fail", detail: `no logistics answer for l-${ID}-002` });
  });
});

// ---- end to end against the fake door ------------------------------------------------------------

describe("against a fake door", () => {
  test("Setup B (fake Box, shelf off): every required beat passes, from the postmortem and lessons events", async () => {
    const door = start();
    const out = await checkOnce(argsFor(door.url), 1, fast);
    const r = byId(out.results);
    expect(notPassing(out.results)).toEqual([]);
    expect(r.outside_window).toMatchObject({ status: "pass", detail: "0 of 14 agent writes under Incidents/800001/ outside the window (fake Box)" });
    const lessons = r.lessons_kept.detail;
    expect(r.lessons_kept.status).toBe("pass");
    expect(lessons).toContain("4 kept, 0 superseded, 0 rejected in demo");
    expect(lessons).toContain("audit: 30 canaries, max similarity 0.41, 0 exact hits");
    expect(r.postmortem.detail).toContain("files [postmortem, review]");
    expect(r.rering.detail).toContain("re-rang child_a: p-800001-002 (incident_open) delivered again, still unacked");
    expect(r.er_sheet.detail).toContain("6.4 s after the PIN (door");
    expect(r.access_during).toMatchObject({ required: false, status: "skip", detail: expect.stringContaining("glass 404") });
    expect(r.access_before.detail).toContain('door 0 "laptop: not a Sprite"');
    expect(r.model_answer).toMatchObject({ required: false, status: "skip" });
    expect(r.lessons_superseded).toMatchObject({ required: false, status: "skip" });
    expect(r.proofs).toMatchObject({ required: false, status: "pass", detail: 'dns_example ok ("REFUSED") · dns_registry ok ("REFUSED") · env_keys ok ("REFUSED") · gateway_list ok ("REFUSED")' });
    expect(out.timings).toMatchObject({ synthetic: true, incident_id: ID, glass: `bgx-glass-d-${ID}`, pass: true, setup: "B", mode: "demo", postmortem: { box_writes_total: 14, box_writes_outside_window: 0 }, lessons: { kept: 4, superseded: 0, namespace: "demo" }, stream_gaps: [] });
    expect(out.timings.banners).toEqual([{ at: expect.any(String), level: "warn", text: `incident ${ID}: desk courier slow` }]);
    expect(out.timings.ms.er_sheet_door).toBe(6400);
    for (const k of ["first_page", "first_ack", "edit_to_on_call_changed", "fake_edit_to_on_call_changed_door", "logistics_seen", "resolve_to_postmortem", "resolve_to_lessons", "resolve_to_gone"]) expect(out.timings.ms[k]).toBeGreaterThanOrEqual(0);
    expect(r.plan_edit.detail).toMatch(/^child_a edited plan\.md; on_call_changed → child_a \d+\.\d s after the edit \(the edit reached the glass \d+\.\d s after the POST\); budget 7\.0 s$/);
    expect(out.timings.access_window.seconds).not.toBeNull();
    expect(out.table).toContain("SYNTHETIC");
    expect(out.table).toContain("PASS: 12/12 required beats passed");
    // The door's warning banners follow the verdict, so a failed take says why without opening the JSON.
    expect(out.table.split("\n").at(-1)).toMatch(/^door warned at \d\d:\d\d:\d\d: incident 800001: desk courier slow$/);
  });

  test("Setup A (Box, shelf push): the door's own 403s, the 200 during, and the local-model answer in Box are required and pass", async () => {
    const door = start({ backends: SETUP_A, doorIsSprite: true });
    const out = await checkOnce(argsFor(door.url, ["--setup", "A"]), 1, fast);
    const r = byId(out.results);
    expect(notPassing(out.results)).toEqual([]);
    expect(r.access_before).toMatchObject({ required: true, status: "pass", detail: expect.stringContaining("door 403") });
    expect(r.access_during).toMatchObject({ required: true, status: "pass" });
    expect(r.access_after).toMatchObject({ required: true, status: "pass" });
    expect(r.model_answer).toMatchObject({ required: true, status: "pass", detail: expect.stringContaining("Box file 1234567891") });
    expect(r.plan_edit.detail).toBe("child_a edited plan.md; on_call_changed → child_a (not timed: a Box save is not on the door's clock)");
    expect(r.outside_window.detail).not.toContain("fake Box");
    expect(r.proofs.detail).toContain("box_delete_refused ok");
    expect(r.proofs.detail).toContain("ollama_ps ok");
  });

  test("a proof that comes back not ok is shown, but the proofs are never required", async () => {
    const out = await checkOnce(argsFor(start({ failingProof: "dns_registry" }).url), 1, fast);
    expect(byId(out.results).proofs).toMatchObject({ required: false, status: "skip", detail: expect.stringContaining('dns_registry NOT ok ("resolved")') });
    expect(out.timings.pass).toBe(true);
  });

  test("a second run requires lessons superseded, from the lessons event", async () => {
    const none = await checkOnce(argsFor(start().url, ["--runs", "2"]), 2, fast);
    expect(notPassing(none.results)).toEqual(["lessons_superseded"]);
    const two = await checkOnce(argsFor(start({ superseded: 2 }).url, ["--runs", "2"]), 2, fast);
    expect(byId(two.results).lessons_superseded).toMatchObject({ required: true, status: "pass", detail: expect.stringContaining("2 superseded") });
  });

  test("writes outside the window, no lessons kept, a live logistics answer and an answer with no Box file id each fail their beat", async () => {
    const b = byId((await checkOnce(argsFor(start({ outsideWindow: 1, kept: 0, logisticsSource: "live" }).url), 1, fast)).results);
    expect(b.outside_window).toMatchObject({ status: "fail", detail: expect.stringContaining("1 of 14") });
    expect(b.lessons_kept).toMatchObject({ status: "fail", detail: expect.stringContaining("0 kept") });
    expect(b.logistics_memory).toMatchObject({ status: "fail", detail: "answered from live, not memory" });
    const a = byId((await checkOnce(argsFor(start({ backends: SETUP_A, doorIsSprite: true, noBoxFileId: true }).url, ["--setup", "A"]), 1, fast)).results);
    expect(a.model_answer).toMatchObject({ status: "fail", detail: expect.stringContaining("no Box file id") });
  });

  test("lessons stored in a family namespace for a public demo fail: judges' taps never train the family's steps", async () => {
    const r = byId((await checkOnce(argsFor(start({ namespace: "fam-family01" }).url), 1, fast)).results);
    expect(r.lessons_kept).toMatchObject({ status: "fail", detail: expect.stringContaining("in fam-family01 (wrong namespace for a demo incident)") });
  });

  test("a 2xx DemoResponse that fails its schema ends the run before any request is built from it", async () => {
    const out = await checkOnce(argsFor(start({ badDemoToken: true }).url), 1, fast);
    expect(out.timings).toMatchObject({ incident_id: null, pass: false });
    // Only /health and /api/demo were called: no ack or view was built from the malformed token.
    expect(out.timings.issues.length).toBeGreaterThan(0);
    expect(out.timings.issues.every((i) => i.startsWith("POST /api/demo → 200: $.token"))).toBe(true);
    expect(byId(out.results).contract.detail).toContain("2 issue(s)");
  });

  test("a glass that reads gone only in the reload after the run fails: the page, which follows the stream, never struck it through", async () => {
    const out = await checkOnce(argsFor(start({ quietGone: true }).url), 1, { ...fast, capMs: 1000 });
    const r = byId(out.results);
    expect(r.glass_gone).toMatchObject({ status: "fail", detail: expect.stringMatching(/^bgx-glass-d-800001 read gone only in GET \/api\/computers after the run \(deleted at \d\d:\d\d:\d\d on the door's clock\): the stream never showed it/) });
    // Its gone_at still orders the postmortem and closes the window; only the shot is missing.
    expect(r.postmortem.status).toBe("pass");
    expect(out.timings.access_window.seconds).not.toBeNull();
    expect(out.timings.ms.resolve_to_gone).toBeNull();
    expect(out.timings.pass).toBe(false);
  });

  test("a postmortem shown only in the incident view still counts once the checker reloads it", async () => {
    const out = await checkOnce(argsFor(start({ postmortemInViewOnly: true }).url), 1, fast);
    const r = byId(out.results);
    expect(r.outside_window.status).toBe("pass");
    expect(r.postmortem).toMatchObject({ status: "pass", detail: expect.stringContaining("files [postmortem, review]") });
  });

  test("a slow ER sheet, a page after the birth, a missing re-ring and an invalid event each fail their beat", async () => {
    const door = start({ erSheetMs: 16_000, reRing: false, badEvent: true, lateThirdPage: true });
    const out = await checkOnce(argsFor(door.url), 1, { capMs: 800, retryMs: 50 });
    const r = byId(out.results);
    expect(r.er_sheet).toMatchObject({ status: "fail", detail: expect.stringContaining("16.0 s") });
    expect(r.pages_first).toMatchObject({ status: "fail", detail: "paged after the birth: spouse" });
    expect(r.rering).toMatchObject({ status: "fail", detail: "no re-ring or escalation seen" });
    expect(r.contract).toMatchObject({ status: "fail", detail: expect.stringContaining('event "banner"') });
  });

  test("the re-ring shape of a door that sends a new page later still counts", async () => {
    const out = await checkOnce(argsFor(start({ reRing: "new" }).url), 1, fast);
    expect(byId(out.results).rering).toMatchObject({ status: "pass", detail: expect.stringMatching(/sent 60\.\d s after its first page/) });
  });

  test("a 429 on POST /api/demo is waited out when its retry_after_s fits, and refused when it does not", async () => {
    const ok = await checkOnce(argsFor(start({ rateLimitS: 1 }).url), 1, fast);
    expect(byId(ok.results).er_sheet.status).toBe("pass");
    const late = await checkOnce(argsFor(start({ rateLimitS: 120 }).url, ["--timeout-s", "30"]), 1, fast);
    expect(byId(late.results).er_sheet).toMatchObject({ status: "fail", detail: "no incident: POST /api/demo → 429 rate_limited" });
  });

  test("a refused request is named in the beat it drives, and a valid error body is not a contract issue", async () => {
    const out = await checkOnce(argsFor(start({ refuseEdit: true }).url), 1, fast);
    const r = byId(out.results);
    expect(r.plan_edit).toMatchObject({ status: "fail", detail: expect.stringContaining("(the door did not accept edit: 409 busy)") });
    expect(r.contract.status).toBe("pass");
  });

  test("an edit the door does not answer in time is not a refusal: its page is awaited before the next step, and counted", async () => {
    const door = start({ slowEdit: { answerMs: 600, applyMs: 400 } });
    const out = await checkOnce(argsFor(door.url), 1, { ...fast, requestTimeoutMs: 200 });
    expect(byId(out.results).plan_edit).toMatchObject({ status: "pass", detail: expect.stringContaining("on_call_changed → child_a") });
    // The request gave up at 200 ms and the page came at 400 ms: the logistics request waited for the page.
    const paged = door.log.indexOf("page on_call_changed child_a");
    expect(paged).toBeGreaterThan(-1);
    expect(paged).toBeLessThan(door.log.indexOf("req /api/logistics"));
  });

  test("responses are validated: a 2xx that fails its route's schema and an error body that is not an ApiError fail the contract beat", async () => {
    const ok2xx = byId((await checkOnce(argsFor(start({ badLogisticsBody: true }).url), 1, fast)).results);
    expect(ok2xx.contract).toMatchObject({ status: "fail", detail: expect.stringContaining("POST /api/logistics → 202: $.query_id") });
    expect(ok2xx.logistics_memory.detail).toContain("(the door did not accept logistics: 202, but the body fails LogisticsResponse");
    const err = byId((await checkOnce(argsFor(start({ refuseEdit: true, badErrorBody: true }).url), 1, fast)).results);
    expect(err.contract).toMatchObject({ status: "fail", detail: expect.stringContaining("POST /api/incidents/:id/edit → 409: $.error") });
    expect(err.plan_edit.detail).toContain("409, and the body fails ApiError");
  });

  test("a /health that is not a Health, or backends that contradict --setup, fail every beat before anything is driven", async () => {
    const missing = await checkOnce(argsFor(start({ health: "404" }).url), 1, fast);
    expect(byId(missing.results).er_sheet.detail).toBe("no incident: GET /health → 404 not_found");
    expect(missing.results.filter((x) => x.id.startsWith("access_")).every((x) => x.required)).toBe(false);
    const bad = await checkOnce(argsFor(start({ health: "bad" }).url), 1, fast);
    expect(byId(bad.results).contract).toMatchObject({ status: "fail", detail: expect.stringContaining("GET /health → 200: $") });
    const wrong = await checkOnce(argsFor(start().url, ["--setup", "A"]), 1, fast);
    expect(byId(wrong.results).er_sheet.detail).toContain("no incident: --setup A needs transport token and desk bgx-desk");
    expect(wrong.timings.incident_id).toBeNull();
  });

  test("a stream that drops mid-run is reopened and backfilled; the gap is noted, not failed", async () => {
    const out = await checkOnce(argsFor(start({ dropStreamAtMs: 30 }).url), 1, fast);
    const r = byId(out.results);
    expect(notPassing(out.results)).toEqual([]);
    expect(r.contract.detail).toContain("the event stream dropped 1 time(s) and was reopened and backfilled");
    expect(out.timings.stream_gaps).toHaveLength(1);
    expect(out.timings.stream_gaps[0]!.to).not.toBeNull();
  });

  test("drill mode attaches mid-incident with the token, backfills what it missed (the glass row too), and waits for the people", async () => {
    // A family drill has real Box: the access window is required, and Ada's save in Box is not on the door's clock.
    const door = start({ mode: "drill", reRing: false, backends: { box: "gateway" } });
    door.open();
    await Bun.sleep(150);
    const run = checkOnce(argsFor(door.url, ["--mode", "drill", "--token", tokenFor("incident")]), 1, fast);
    await Bun.sleep(150);
    door.ackFirst();
    door.adaEdits();
    door.reRing();
    await Bun.sleep(50);
    door.resolve();
    const out = await run;
    const r = byId(out.results);
    for (const b of ["access_before", "pages_first", "er_sheet", "rering", "access_during", "postmortem", "lessons_kept", "access_after", "glass_gone", "outside_window", "contract"] as const) expect(r[b].status).toBe("pass");
    expect(r.ack.detail).toContain("child_b acked");
    expect(r.plan_edit).toMatchObject({ status: "pass", detail: expect.stringContaining("(not timed: a Box save is not on the door's clock)") });
    expect(r.lessons_kept.detail).toContain("in fam-family01");
    // Watching waits for the people's Resolve (resolve_requested), and times the end beats from it.
    expect(r.glass_gone.detail).toMatch(/^\d+\.\d s after Resolve · bgx-glass-r-800001 lived/);
    expect(out.timings.ms.resolve_to_gone).toBeGreaterThanOrEqual(0);
    expect(r.ask_answered.status).toBe("fail");
    expect(r.logistics_memory.status).toBe("fail");
  });

  test("watching a demo with the fake Box: the plan edit is timed from the door's fake_edit crossing, on the door's clock", async () => {
    const door = start({ reRing: false });
    door.open();
    await Bun.sleep(150);
    const run = checkOnce(argsFor(door.url, ["--mode", "drill", "--token", tokenFor("demo")]), 1, fast);
    await Bun.sleep(150);
    door.ackFirst();
    door.scriptedEdit();
    door.reRing();
    await Bun.sleep(100);
    door.resolve();
    const out = await run;
    expect(byId(out.results).plan_edit).toMatchObject({ status: "pass", detail: expect.stringContaining("after the fake_edit reached the glass (door clock; the press is not on the stream); budget 7.0 s") });
    expect(out.timings.ms.fake_edit_to_on_call_changed_door).toBeGreaterThanOrEqual(0);
    expect(out.timings.ms.edit_to_on_call_changed).toBeNull();
  });
});

describe("the command", () => {
  test("exit 0 when every required beat passes, and the timings JSON is written and labeled synthetic", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "beats-")), "t.json");
    expect(await main(["--door", start().url, "--out", out])).toBe(0);
    const t = JSON.parse(readFileSync(out, "utf8"));
    expect(t).toMatchObject({ v: 1, tool: "scripts/beats.ts", synthetic: true, incident_id: ID, pass: true });
    expect(t.beats).toHaveLength(BEAT_IDS.length);
  });
  test("a door that breaks the contract in its DemoResponse gets a table, a timings JSON and exit 1, not 'cannot reach the door'", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "beats-")), "t.json");
    expect(await main(["--door", start({ badDemoToken: true }).url, "--out", out])).toBe(1);
    const t = JSON.parse(readFileSync(out, "utf8"));
    const r = byId(t.beats);
    expect(r.er_sheet.detail).toContain("no incident: POST /api/demo → 200, but the body fails DemoResponse: $.token");
    expect(r.contract).toMatchObject({ status: "fail", detail: expect.stringContaining("POST /api/demo → 200: $.token") });
  });
  test("exit 2 on bad arguments or a door that answers nothing", async () => {
    expect(await main(["--door", "nope"])).toBe(2);
    expect(await main(["--door", "http://127.0.0.1:9", "--out", join(tmpdir(), "beats-unreachable.json")])).toBe(2);
  });
  test("a request the door never answers comes back as no response (status 0) after the timeout, not a hang", async () => {
    const hang = ((_: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timed out"))))) as unknown as typeof fetch;
    const r = await doorApi("http://door.invalid", new Recorder(), hang, 50).health();
    expect(r).toMatchObject({ status: 0, ok: false, body: null, problem: "no response (timed out)" });
  });
  test("a request body that fails its schema is a checker bug and throws before anything is sent", async () => {
    let sent = 0;
    const api = doorApi("http://door.invalid", new Recorder(), (async () => (sent++, new Response("{}"))) as unknown as typeof fetch);
    await expect(api.ack(ID, "not-a-token", `p-${ID}-001`)).rejects.toThrow("beat checker bug: the POST /api/incidents/:id/ack body fails AckRequest");
    expect(sent).toBe(0);
  });
});
