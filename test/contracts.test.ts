/**
 * Contracts v2: validators accept good examples and reject bad ones, nothing free-text crosses the airlock, templates
 * and timeline lines render deterministically (and UI copies carry no links), one bad decision never sinks the others,
 * the fleet guard protects hg-dev and allows only fixed commands, modes fit their rules, and the trust boundaries hold
 * statically (import rules over src/door, src/glass, src/desk, src/shared).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { callUrl, GatewayError } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import { validate as coreValidate, validator, type JsonSchema } from "../src/core/schema.ts";
import { validate as anthropicValidate } from "../src/partners/anthropic.ts";
import {
  AGENT_PATH_KINDS,
  AIRLOCK_KINDS,
  API_ROUTES,
  API_SCHEMAS,
  BG_LEDGER_KINDS,
  BODY_SCHEMAS,
  BoxConflictError,
  BoxNotFoundError,
  BoxStaleWriteError,
  COMPUTER_TRANSITIONS,
  CURSOR_START,
  DECISION_SCHEMA,
  DERIVED_PLACEHOLDERS,
  DEV_INCIDENT_RE,
  DEV_PRESET,
  DIAL,
  DIRECTIONS,
  DOOR_DECISION_SEQ_MIN,
  DRILL_PREFIX,
  EVENT_REQUIRED,
  EVENT_TEXT,
  EVENT_TYPES,
  FIXED_COMMANDS,
  GLASS_EGRESS,
  GLASS_OUT_CAPS,
  GLASS_PHASES,
  GLASS_TO_DESK,
  INCIDENT_MODES,
  INCIDENT_TRANSITIONS,
  LEDGER_PUBLIC_SCHEMAS,
  LINK_ACTIONS,
  LINK_STANDIN,
  MODE_RULES,
  NON_AIRLOCK_GRADE,
  PAGE_CONTEXT_KEYS,
  PAGE_MAX_CHARS,
  PAGE_SLOTS_SCHEMA,
  PAGE_TEMPLATES,
  PATHS,
  PHONE_TRANSITIONS,
  PRIVILEGES,
  PROD_PRESET,
  PROOFS,
  PROOF_CHECKS,
  RAW_SLOT_PLACEHOLDERS,
  SERVICE_LOG_WINDOW,
  SHELF_PUSH_STREAMS,
  STEPS,
  STEP_IDS,
  TEMPLATE_IDS,
  TEST_INCIDENT_RE,
  UI_EVENT_TYPES,
  URL_KEYS,
  V,
  adminCallAllowed,
  agentMayWrite,
  audienceFor,
  audienceReaches,
  backendsFromEnv,
  binderPathMounted,
  canTransition,
  chunkCount,
  chunkName,
  classifyBinderPath,
  compareCursor,
  decisionIssues,
  decisionSeq,
  deckScope,
  deskConfigFromFamily,
  deskConfigPath,
  displayText,
  domainIssues,
  envelopeFileName,
  envelopeSchema,
  execAllowed,
  familyIssues,
  fieldPaths,
  fillPlaceholders,
  fleetOpAllowed,
  freeTextViolations,
  glassName,
  hardenedService,
  incidentIdKind,
  incidentIssues,
  isHardened,
  jevStateOf,
  ledgerData,
  ledgerScopeFor,
  localTime,
  localWeekday,
  maxAgeS,
  networkPolicyMatches,
  newEpoch,
  nextIncidentId,
  parseBoxConnections,
  parseEnvelope,
  parseEnvelopeFileName,
  parseGlassName,
  parsePlanMd,
  parseRecordMd,
  placeholdersOf,
  renderEventText,
  renderPage,
  renderPageCopy,
  sanitizeIssues,
  signedLinkIssues,
  splitDecisions,
  templateUrlKeys,
  timelineEventIssues,
  timelineFileName,
  validateApi,
  validateEnvelope,
  validateLedgerData,
  validatePageSlots,
  validateReplay,
  validateUiEvent,
  wilsonLowerBound,
  type BodiesByDirection,
  type DecisionRecord,
  type Direction,
  type EventType,
  type FamilyConfig,
  type IncidentFile,
  type KindOf,
  type RenderContext,
  type RoleId,
  type SignedLinkPayload,
  type TemplateId,
  type TimelineEvent,
  type UiEvent,
} from "../src/shared/contracts.ts";

const AT = "2026-11-29T08:07:16Z"; // 02:07:16 on Sunday in America/Chicago
const SHA = (c: string) => c.repeat(64);
const MEDICAL = "Dad takes warfarin 5 mg";
const EPOCH = "0miixt9k0abc"; // 12 base36 chars
const CONN = "AbCdEfGh12345678";

// --------------------------------------------------------------------------------------------
// Good examples: one per (direction, kind)
// --------------------------------------------------------------------------------------------

const needs: BodiesByDirection["glass_out"]["needs"] = {
  playbook_hint: "er_visit",
  local_time: "02:07",
  weekday: "Sun",
  on_call: ["child_b", "child_a", "spouse"],
  notify: ["aunt"],
  place: "hosp_02",
  needs: { pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: null },
  allow_auto: ["notify_relative", "pharmacy_lookup"],
  plan_version: 6,
};
const roster: BodiesByDirection["glass_out"]["roster"] = {
  on_call: ["child_a", "child_b", "spouse"],
  plan_version: 6,
  changed_by: "human",
  source: "plan_edit",
  edited_by: "child_a",
};

const autoDecision: DecisionRecord = {
  decision_id: "d-1207-001",
  step: "notify_relative",
  tier: "T1",
  p: 0.93,
  decision: "auto",
  reason: "graduated",
  template_id: "notify_relative",
  slots: { place: "hosp_02", with_role: "child_a" },
  to: ["aunt", "sibling_a"],
  on_yes: null,
  stats: { n: 70, k: 68, lb95: 0.9017, tau: DIAL.tau, drill_n: 2, drill_k: 2 },
  judgment: { state_hash: SHA("b"), spec_hash: SHA("c"), model: "jev-1.14.0" },
  query_id: null,
  lesson_ids: ["lesson:notify_relative:aunt:no_ack"],
};
const planFactDecision: DecisionRecord = {
  decision_id: "d-1207-006",
  step: "pharmacy_lookup",
  tier: "T1",
  p: null,
  decision: "auto",
  reason: "plan_fact",
  template_id: "logistics_ready",
  slots: { need: "pharmacy_24h", place: "hosp_02" },
  to: ["child_a"],
  on_yes: null,
  stats: null,
  judgment: null,
  query_id: "l-1207-001",
  lesson_ids: [],
};
const askDecision: DecisionRecord = {
  decision_id: "d-1207-002",
  step: "pet_care",
  tier: "T2",
  p: 0.55,
  decision: "ask",
  reason: "unsure_band",
  template_id: "ask_yes_no",
  slots: { step: "pet_care" },
  to: ["child_a"],
  on_yes: { template_id: "pet_care", slots: { time: "07:00" }, to: ["child_b"] },
  stats: null,
  judgment: { state_hash: SHA("b"), spec_hash: SHA("d"), model: "fixtures" },
  query_id: null,
  lesson_ids: [],
};
const t3Decision: DecisionRecord = {
  decision_id: "d-1207-003",
  step: "tell_employer",
  tier: "T3",
  p: null,
  decision: "ask",
  reason: "always_ask",
  template_id: "ask_yes_no",
  slots: { step: "tell_employer" },
  to: ["child_a"],
  on_yes: { template_id: "reminder", slots: { step: "tell_employer" }, to: ["child_a"] },
  stats: null,
  judgment: null,
  query_id: null,
  lesson_ids: [],
};
const skipDecision: DecisionRecord = {
  decision_id: "d-1207-004",
  step: "school_pickup",
  tier: "T2",
  p: 0.12,
  decision: "skip",
  reason: "below_threshold",
  template_id: null,
  slots: {},
  to: [],
  on_yes: null,
  stats: null,
  judgment: { state_hash: SHA("b"), spec_hash: SHA("e"), model: "jev-latest" },
  query_id: null,
  lesson_ids: [],
};
const moneyDecision: DecisionRecord = {
  decision_id: "d-1207-005",
  step: "hotel_for_relative",
  tier: "TM",
  p: 0.81,
  decision: "ask",
  reason: "money",
  template_id: "money_ask",
  slots: { role: "aunt", amount_usd: 180 },
  to: ["child_b"],
  on_yes: null,
  stats: null,
  judgment: { state_hash: SHA("b"), spec_hash: SHA("f"), model: "jev-2026-11-01" },
  query_id: null,
  lesson_ids: [],
};
const ALL_DECISIONS = [autoDecision, planFactDecision, askDecision, t3Decision, skipDecision, moneyDecision];

const session: BodiesByDirection["desk_in"]["session"] = { mode: "demo", situation: "er_visit", opened_at: AT, namespace: "demo", on_call: ["child_b", "child_a"] };
const dialState: BodiesByDirection["desk_in"]["dial_state"] = { namespace: "demo", steps: [{ step: "notify_relative", n: 70, k: 68, drill_n: 2, drill_k: 2, graduated_at: AT }] };

const GOOD: { [D in Direction]: { [K in KindOf<D>]: BodiesByDirection[D][K] } } = {
  glass_out: {
    status: {
      phase: "er_sheet",
      egress_ok: true,
      binder: { files: 9, bytes: 18_234, skipped: 1 },
      box: { reads: 12, writes: 3, bytes_out: 4096, er_sheet_file_id: "1234567890123" },
      provider_bytes_out: 0,
      model: "receiving",
      model_id: "qwen3:4b-instruct",
      timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
      error: null,
    },
    needs,
    roster,
    answer_ready: { q_id: "q01", ok: true, ms: 41_400, model_id: "qwen3:4b-instruct", cited_files: 1, version: 1, box_file_id: "1234567890999", error: null },
    postmortem_ready: { ok: true, files: ["postmortem", "review"], box_writes_total: 37, box_writes_outside_window: 0, error: null },
  },
  glass_in: {
    event: { n: 7, type: "page_acked", at: "2026-11-29T08:07:41Z", role: "child_b", latency_s: 34 },
    question: { q_id: "q01", text: "Who's his cardiologist?", asked_by: "child_a" },
    resolve: { by: "child_a", reason: "resolved" },
    shelf_ready: {
      backend: "push",
      model_id: "qwen3:4b-instruct",
      embed_model: null,
      files: [{ path: "runtime/bin/ollama", sha256: SHA("a"), bytes: 44_999_728, chunks: 3, mode: "0755" }],
    },
    fake_edit: { edit_id: "ada_first_tonight" },
  },
  desk_in: {
    session,
    needs,
    roster,
    verdict: { decision_id: "d-1207-002", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 41 },
    ops_lessons: { lessons: [{ step: "notify_relative", role: "aunt", issue: "no_ack", fix: "add_backup", ack_s: null, escalations: 1, strength: 0.6 }] },
    logistics_query: { query_id: "l-1207-001", need: "parking", place: "hosp_02", live_ok: false },
    labels: { deck_id: "deck-01", by: "child_a", labels: [{ item_id: "i-01-001", label: "yes" }] },
    dial_state: dialState,
  },
  desk_out: {
    decisions: { decisions: ALL_DECISIONS },
    logistics_answer: {
      query_id: "l-1207-001",
      need: "pharmacy_24h",
      place: "hosp_02",
      kind: "places",
      candidates: [
        { actor: "scraperlink/google-maps-scraper", score: 0.9, feasible: true, note: "$0.0051 for 10 results" },
        { actor: "compass/crawler-google-places", score: 0.897, feasible: false, note: "minimum cap $0.50, above our $0.10 cap" },
      ],
      source: "memory",
      latency_ms: 486,
      cost_usd: 0,
      answer: {
        name: "Demo Pharmacy #4521",
        address: "1200 Demo Ave",
        open_now: true,
        hours_today: "Open 24 hours",
        distance_km: 0.8,
        source_url: "https://www.example.com/pharmacy-4521",
        run_id: "Gtn8zrRZ17VbvVcje",
        dataset_id: "yyZsbeZT5GNOI2QiT",
        fetched_at: AT,
        valid_to: "2026-12-29T08:07:16Z",
      },
      actor: "scraperlink/google-maps-scraper",
      recipe: { successes: 4, tries: 5, usd_per_answer: 0.003 },
    },
    lessons_stored: {
      kept: 4,
      superseded: 1,
      rejected: 0,
      namespace: "demo",
      audit: { canaries: 30, max_similarity: 0.21, exact_hits: 0, positive_min: 0.78, baseline_max: 0.24 },
    },
    desk_status: {
      jev: { backend: "fixtures", calls: 3, input_tokens: 5120, cost_usd: 0.000215, p50_ms: 900, p95_ms: 1400 },
      pinecone: { searches: 4, upserts: 1, rerank_units: 1 },
      apify: { runs: 0, cost_usd: 0 },
      anthropic: { calls: 0, cost_usd: 0 },
    },
    deck: {
      deck_id: "deck-01",
      purpose: "graduation",
      namespace: "demo",
      p_source: "jev",
      items: [{ item_id: "i-01-001", step: "notify_relative", p: 0.93, source: "tabletop", state: jevStateOf(session, needs) }],
    },
    dial_state: dialState,
  },
};

const FROM = { glass_out: "glass", glass_in: "door", desk_in: "door", desk_out: "desk" } as const;
function env(direction: Direction, kind: string, body: unknown, seq = 1, incident: string | null = "1207") {
  return { v: 1, epoch: EPOCH, seq, kind, incident_id: incident, from: FROM[direction], at: AT, body };
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const kindsOf = (d: Direction) => AIRLOCK_KINDS[d] as readonly string[];
const goodBody = (d: Direction, k: string) => (GOOD[d] as Record<string, unknown>)[k];

const URLS = {
  ack_url: "https://bg-door.example/a/x",
  yes_url: "https://bg-door.example/q/y",
  no_url: "https://bg-door.example/q/n",
  info_url: "https://bg-door.example/i/z",
  incident_url: "https://bg-door.example/drill#t=inc",
  sheet_url: "https://app.box.com/file/1234567890123",
};
const CTX: RenderContext = {
  mode: "demo",
  tz: "America/Chicago",
  subject_label: "Dad",
  incident_id: "1207",
  roles: new Map<RoleId, string>([
    ["child_a", "Ada"],
    ["child_b", "Ben"],
    ["spouse", "Mom"],
    ["sibling_a", "Uncle Theo"],
    ["aunt", "Aunt Rosa"],
  ]),
  places: new Map([
    ["hosp_02", "Northwestern Memorial ER"],
    ["home", "Home"],
  ]),
  urls: URLS,
};
const { urls: _urls, ...COPY_CTX } = CTX;

// --------------------------------------------------------------------------------------------
// The validator lives in src/core/schema.ts
// --------------------------------------------------------------------------------------------

describe("core schema validator", () => {
  test("anthropic.ts re-exports the same validate()", () => {
    expect(anthropicValidate).toBe(coreValidate);
  });

  test("string, number, array and object keywords", () => {
    const s: JsonSchema = {
      type: "object",
      additionalProperties: false,
      required: ["t", "n", "xs"],
      properties: {
        t: { type: "string", pattern: "^[a-z]{2,4}$", maxLength: 4 },
        n: { type: "integer", minimum: 1, maximum: 9 },
        xs: { type: "array", items: { type: "string", enum: ["a", "b"] }, maxItems: 2, uniqueItems: true },
        c: { type: "string", const: "x" },
      },
    };
    expect(coreValidate(s, { t: "ab", n: 3, xs: ["a", "b"], c: "x" })).toEqual([]);
    expect(coreValidate(s, { t: "ABCDE", n: 0, xs: ["a", "a", "b"], c: "y" })).toEqual([
      "$.t: longer than 4 characters",
      "$.t: does not match ^[a-z]{2,4}$",
      "$.n: below minimum 1",
      "$.xs: more than 2 items",
      "$.xs[1]: duplicate item",
      '$.c: expected "x"',
    ]);
  });

  test("additionalProperties as a schema, propertyNames, anyOf, oneOf", () => {
    const map: JsonSchema = { type: "object", propertyNames: { pattern: "^[a-z]+$" }, additionalProperties: { type: "integer" } };
    expect(coreValidate(map, { a: 1, b: 2 })).toEqual([]);
    expect(coreValidate(map, { A: 1, b: "x" })).toEqual(["$.b: expected integer, got string", "$.A: property name not allowed"]);
    expect(coreValidate({ anyOf: [{ type: "string" }, { type: "null" }] }, 3)).toEqual(["$: matched none of 2 alternatives"]);
    expect(coreValidate({ oneOf: [{ type: "number" }, { type: "integer" }] }, 3)).toEqual(["$: matched 2 of 2 alternatives (exactly 1 required)"]);
  });

  test("inherited Object.prototype names cannot slip past additionalProperties: false or satisfy required", () => {
    const closed: JsonSchema = { type: "object", additionalProperties: false, properties: { a: { type: "integer" } } };
    for (const key of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const value = JSON.parse(`{"a":1,"${key}":"${MEDICAL}"}`);
      expect(coreValidate(closed, value)).toEqual([`$.${key}: not allowed`]);
    }
    expect(coreValidate({ type: "object", required: ["constructor"] }, {})).toEqual(["$.constructor: required"]);
  });

  test("validator() wraps check/parse/is", () => {
    const v = validator<{ a: number }>("thing", { type: "object", required: ["a"], properties: { a: { type: "number" } } });
    expect(v.is({ a: 1 })).toBe(true);
    expect(v.check({}).ok).toBe(false);
    expect(() => v.parse({})).toThrow("thing failed its schema: $.a: required");
  });

  test("schema.ts uses no TypeScript parameter properties (laptop tools can load it under Node's type stripping)", () => {
    const text = readFileSync(join(ROOT, "src/core/schema.ts"), "utf8");
    expect(/constructor\s*\(\s*(readonly|public|private|protected)\s/.test(text)).toBe(false);
  });
});

// --------------------------------------------------------------------------------------------
// The metered client lives in src/core/gateway.ts; its rows go to src/core/ledger.ts
// --------------------------------------------------------------------------------------------

describe("core gateway", () => {
  /** Requests per path that got a stalled answer. */
  const hits = new Map<string, number>();
  /** A fake far end: /refuse answers Pushover's 400, /ok answers 200, /stall-body stops after the headers, /hang never answers. */
  function farEnd() {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/refuse")) return Response.json({ user: "invalid", errors: [`user identifier is invalid ${MEDICAL}`], status: 0 }, { status: 400 });
        if (path.endsWith("/ok")) return Response.json({ status: 1, request: "r-1", receipt: "rcpt-1" });
        hits.set(path, (hits.get(path) ?? 0) + 1);
        // The headers and the first bytes of a JSON body, then nothing more, ever.
        if (path.endsWith("/stall-body")) return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"status":')) }), { headers: { "content-type": "application/json" } });
        return new Promise<Response>(() => {});
      },
    });
    return { base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
  }
  /** The call rows one test wrote (its own actor), oldest first. */
  const rowsOf = (actor: string) => ledger().recent(500, "call").filter((r) => r.actor === actor);
  /** What src/ui/server.ts serves on a public route: rows with no own `family` key (its isFamilyRow and SQL filter). */
  const isPublic = (data: unknown) => !(data !== null && typeof data === "object" && Object.hasOwn(data, "family"));

  test("a family-scoped call keeps its scope when it is refused, fails or times out, and its row holds nothing the far end sent (SEC-01, I-27)", async () => {
    const far = farEnd();
    const actor = `gw-scope-${Date.now()}`;
    const family = () => ({ family: { incident_id: "1207", template_id: "incident_open" } });
    try {
      const ok = await callUrl(`pushover`, `${far.base}/1/ok`, { method: "POST", json: { user: "x" }, retries: 0, actor, data: family });
      expect(ok.status).toBe(200);
      await expect(callUrl("pushover", `${far.base}/1/refuse`, { method: "POST", json: { user: "x" }, retries: 0, actor, data: family })).rejects.toBeInstanceOf(GatewayError);
      await expect(callUrl("pushover", `${far.base}/1/hang`, { method: "GET", retries: 0, timeoutMs: 50, actor, data: family })).rejects.toBeInstanceOf(GatewayError);
      await expect(callUrl("pushover", "http://127.0.0.1:9/1/closed", { method: "GET", retries: 0, actor, data: family })).rejects.toBeInstanceOf(GatewayError);
      const raw = await callUrl<Response>("pushover", `${far.base}/1/ok`, { raw: true, retries: 0, actor, data: family });
      await raw.data.body?.cancel();
      const rows = rowsOf(actor);
      expect(rows.map((r) => [r.status, r.data])).toEqual([
        [200, family()],
        [400, { family: null }],
        [0, { family: null }],
        [0, { family: null }],
        [200, { family: null }],
      ]);
      expect(rows.filter((r) => isPublic(r.data))).toEqual([]);
      const sql = ledger().db.query("SELECT COUNT(*) AS n FROM events WHERE actor = ? AND json_type(data, '$.family') IS NULL").get(actor) as { n: number };
      expect(sql.n).toBe(0);
      expect(JSON.stringify(rows.map((r) => r.data))).not.toContain("warfarin");
    } finally {
      far.stop();
    }
  });

  test("a payload that cannot be built without the response keeps a failed row private; unscoped and public callers keep their old rows", async () => {
    const far = farEnd();
    const actor = `gw-scope2-${Date.now()}`;
    try {
      const needsBody = (p: unknown) => ({ family: { receipt: (p as { receipt: string }).receipt } });
      await expect(callUrl("pushover", `${far.base}/1/refuse`, { method: "POST", json: {}, retries: 0, actor, data: needsBody })).rejects.toBeInstanceOf(GatewayError);
      await expect(callUrl("pushover", `${far.base}/1/refuse`, { method: "POST", json: {}, retries: 0, actor, data: () => ({ public: { n: 1 } }) })).rejects.toBeInstanceOf(GatewayError);
      await expect(callUrl("pushover", `${far.base}/1/refuse`, { method: "POST", json: {}, retries: 0, actor })).rejects.toBeInstanceOf(GatewayError);
      await callUrl("pushover", `${far.base}/1/ok`, { method: "POST", json: {}, retries: 0, actor, data: needsBody });
      expect(rowsOf(actor).map((r) => [r.status, r.data])).toEqual([
        [400, { family: null }],
        [400, { public: null }],
        [400, null],
        [200, { family: { receipt: "rcpt-1" } }],
      ]);
    } finally {
      far.stop();
    }
  });

  test("a body that stalls after the headers ends at timeoutMs, like a stalled header; a GET retries it, a POST does not", async () => {
    const far = farEnd();
    const actor = `gw-body-${Date.now()}`;
    try {
      const t0 = performance.now();
      await expect(callUrl("box", `${far.base}/get/stall-body`, { method: "GET", retries: 1, timeoutMs: 150, actor })).rejects.toBeInstanceOf(GatewayError);
      await expect(callUrl("box", `${far.base}/post/stall-body`, { method: "POST", json: {}, retries: 3, timeoutMs: 150, actor })).rejects.toBeInstanceOf(GatewayError);
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect([hits.get("/get/stall-body"), hits.get("/post/stall-body")]).toEqual([2, 1]);
      expect(rowsOf(actor).map((r) => [r.status, /failed: .*abort/i.test(r.summary)])).toEqual([
        [0, true],
        [0, true],
      ]);
    } finally {
      far.stop();
    }
  });
});

// --------------------------------------------------------------------------------------------
// The airlock
// --------------------------------------------------------------------------------------------

describe("airlock envelopes", () => {
  test("every kind has a good example that validates", () => {
    for (const d of DIRECTIONS) {
      expect(Object.keys(GOOD[d]).sort()).toEqual([...kindsOf(d)].sort());
      for (const k of kindsOf(d)) {
        const r = validateEnvelope(d, env(d, k, goodBody(d, k)));
        expect({ d, k, issues: r.issues }).toEqual({ d, k, issues: [] });
      }
    }
  });

  test("airlock-grade kinds have no free-text strings, unbounded numbers, open objects or unbounded arrays", () => {
    for (const d of DIRECTIONS) {
      for (const k of kindsOf(d)) {
        const v = freeTextViolations(envelopeSchema(d, k)!);
        if ((NON_AIRLOCK_GRADE[d] as readonly string[]).includes(k)) expect(v.length).toBeGreaterThan(0);
        else expect({ d, k, v }).toEqual({ d, k, v: [] });
      }
    }
  });

  test("everything that leaves the glass and everything the desk receives is airlock grade", () => {
    expect(NON_AIRLOCK_GRADE.glass_out).toEqual([]);
    expect(NON_AIRLOCK_GRADE.desk_in).toEqual([]);
    expect([...GLASS_TO_DESK].every((k) => kindsOf("glass_out").includes(k) && kindsOf("desk_in").includes(k))).toBe(true);
    for (const k of GLASS_TO_DESK) expect(BODY_SCHEMAS.glass_out[k]).toBe(BODY_SCHEMAS.desk_in[k]);
  });

  test("mutation: free text in any string leaf, an extra key on any object, or a free-text array item is rejected", () => {
    let mutations = 0;
    for (const d of DIRECTIONS) {
      for (const k of kindsOf(d)) {
        if ((NON_AIRLOCK_GRADE[d] as readonly string[]).includes(k)) continue;
        for (const mutated of mutate(goodBody(d, k))) {
          mutations++;
          const r = validateEnvelope(d, env(d, k, mutated.body));
          expect({ d, k, at: mutated.at, ok: r.ok }).toEqual({ d, k, at: mutated.at, ok: false });
        }
      }
    }
    expect(mutations).toBeGreaterThan(200);
  });

  test("named leaks are rejected with readable issues", () => {
    const leak = { ...clone(needs), note: MEDICAL };
    expect(validateEnvelope("glass_out", env("glass_out", "needs", leak)).issues).toEqual(["$.body.note: not allowed"]);
    const roleLeak = clone(needs) as unknown as { on_call: string[] };
    roleLeak.on_call = ["child_a", "dad_on_warfarin"];
    expect(validateEnvelope("glass_out", env("glass_out", "needs", roleLeak)).ok).toBe(false);
    const placeLeak = { ...clone(needs), place: "St. Mary's cardiology" };
    const placeIssues = validateEnvelope("glass_out", env("glass_out", "needs", placeLeak)).issues;
    expect(placeIssues.length).toBeGreaterThan(0);
    expect(placeIssues.every((i) => i.startsWith("$.body.place: "))).toBe(true);
    const timeLeak = { ...clone(needs), local_time: "2:07 am" };
    expect(validateEnvelope("desk_in", env("desk_in", "needs", timeLeak)).ok).toBe(false);
    const dup = { ...clone(roster), on_call: ["child_a", "child_a"] };
    expect(validateEnvelope("glass_out", env("glass_out", "roster", dup)).issues).toEqual(["$.body.on_call[1]: duplicate item"]);
    const fileIdLeak = clone(GOOD.glass_out.status);
    fileIdLeak.box.er_sheet_file_id = "dad-warfarin";
    expect(validateEnvelope("glass_out", env("glass_out", "status", fileIdLeak)).ok).toBe(false);
  });

  test("a kind is accepted only in its own direction", () => {
    expect(validateEnvelope("glass_out", env("glass_out", "question", goodBody("glass_in", "question"))).issues[0]).toContain('"question" is not allowed in glass_out');
    expect(validateEnvelope("desk_in", env("desk_in", "question", goodBody("glass_in", "question"))).ok).toBe(false);
    expect(validateEnvelope("desk_in", env("desk_in", "status", goodBody("glass_out", "status"))).ok).toBe(false);
    expect(validateEnvelope("glass_out", env("glass_out", "decisions", goodBody("desk_out", "decisions"))).ok).toBe(false);
    expect(validateEnvelope("desk_out", { kind: 3 }).issues).toEqual(["$.kind: required"]);
  });

  test("envelope fields: from must match the direction; glass traffic needs an incident; the epoch is checked", () => {
    const wrongFrom = { ...env("glass_out", "status", goodBody("glass_out", "status")), from: "door" };
    expect(validateEnvelope("glass_out", wrongFrom).issues).toEqual(['$.from: expected "glass"']);
    expect(validateEnvelope("glass_out", env("glass_out", "status", goodBody("glass_out", "status"), 1, null)).issues).toEqual(["$.incident_id: required for this kind"]);
    expect(validateEnvelope("desk_in", env("desk_in", "logistics_query", goodBody("desk_in", "logistics_query"), 1, null)).ok).toBe(true);
    expect(validateEnvelope("desk_out", env("desk_out", "dial_state", dialState, 1, null)).ok).toBe(true);
    expect(validateEnvelope("glass_out", { ...env("glass_out", "status", goodBody("glass_out", "status")), seq: 0 }).ok).toBe(false);
    expect(validateEnvelope("glass_out", { ...env("glass_out", "status", goodBody("glass_out", "status")), epoch: "EPOCH" }).ok).toBe(false);
  });

  test("parseEnvelope: file names carry the epoch; size limit, JSON, name/content agreement", () => {
    const e = env("glass_out", "needs", needs, 12);
    const text = JSON.stringify(e);
    const name = envelopeFileName(EPOCH, 12, "needs");
    expect(name).toBe(`${EPOCH}-000012-needs.json`);
    expect(parseEnvelope("glass_out", text, name).ok).toBe(true);
    expect(parseEnvelope("glass_out", new TextEncoder().encode(text)).ok).toBe(true);
    expect(parseEnvelope("glass_out", text, `${name}.tmp`).issues[0]).toContain("does not match");
    expect(parseEnvelope("glass_out", text, envelopeFileName(EPOCH, 13, "needs")).issues[0]).toContain("disagrees");
    expect(parseEnvelope("glass_out", text, envelopeFileName("0miixt9k0abd", 12, "needs")).issues[0]).toContain("disagrees");
    expect(parseEnvelope("glass_out", "{not json", envelopeFileName(EPOCH, 1, "needs")).issues[0]).toContain("not UTF-8 JSON");
    expect(parseEnvelope("glass_out", new Uint8Array([0xff, 0xfe, 0x7b]), envelopeFileName(EPOCH, 1, "needs")).ok).toBe(false);
    expect(parseEnvelope("glass_out", "x".repeat(17_000), envelopeFileName(EPOCH, 1, "needs")).issues[0]).toContain("limit is 16384");
    expect(parseEnvelopeFileName(name)).toEqual({ epoch: EPOCH, seq: 12, kind: "needs" });
    expect(parseEnvelopeFileName("000012-needs.json")).toBeNull();
    expect(() => envelopeFileName(EPOCH, 0, "needs")).toThrow();
    expect(() => envelopeFileName("short", 1, "needs")).toThrow();
  });

  test("epochs are time-ordered, so a restarted writer's files sort after the old ones", () => {
    const a = newEpoch(Date.UTC(2026, 10, 29, 8, 0, 0), () => 0.99);
    const b = newEpoch(Date.UTC(2026, 10, 29, 8, 0, 1), () => 0);
    expect(a).toMatch(/^[0-9a-z]{12}$/);
    expect(a < b).toBe(true);
    expect(compareCursor({ epoch: a, seq: 900 }, { epoch: b, seq: 1 })).toBeLessThan(0);
    expect(compareCursor({ epoch: b, seq: 2 }, { epoch: b, seq: 1 })).toBeGreaterThan(0);
    expect(compareCursor(CURSOR_START, { epoch: a, seq: 1 })).toBeLessThan(0);
  });

  test("timeline events need the fields of their type", () => {
    const ev = { n: 7, type: "page_acked", at: AT, role: "child_b" } as TimelineEvent;
    expect(timelineEventIssues(ev)).toEqual(["$.latency_s: required for page_acked"]);
    expect(validateEnvelope("glass_in", env("glass_in", "event", ev)).issues).toEqual(["$.body.latency_s: required for page_acked"]);
    expect(timelineEventIssues({ ...ev, latency_s: 34 })).toEqual([]);
  });

  test("roles and places must be the family's (domainIssues)", () => {
    const domains = { role: new Set(["child_a", "child_b", "spouse", "aunt"]), place: new Set(["hosp_02"]) };
    expect(domainIssues(BODY_SCHEMAS.glass_out.needs, needs, domains)).toEqual([]);
    const other = { ...clone(needs), on_call: ["child_a", "uncle"], place: "hosp_07" };
    expect(domainIssues(BODY_SCHEMAS.glass_out.needs, other, domains)).toEqual(['$.on_call[1]: "uncle" is not a known role', '$.place: "hosp_07" is not a known place']);
  });

  test("fieldPaths lists the field names of a crossing", () => {
    expect(fieldPaths(roster)).toEqual(["changed_by", "edited_by", "on_call[]", "plan_version", "source"]);
    expect(fieldPaths(needs)).toContain("needs.pet_care_by");
  });

  test("the courier's per-kind caps cover every glass_out kind and stay within the 100-file budget", () => {
    expect(Object.keys(GLASS_OUT_CAPS).sort()).toEqual([...AIRLOCK_KINDS.glass_out].sort());
    expect(Object.values(GLASS_OUT_CAPS).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100);
    expect(GLASS_OUT_CAPS.postmortem_ready).toBeGreaterThanOrEqual(1);
  });

  test("the deck item state is exactly what Jev saw (JevState from the session and needs)", () => {
    const s = jevStateOf(session, needs);
    expect(Object.keys(s).sort()).toEqual(["local_time", "needs", "notify", "on_call", "place", "situation", "weekday"]);
    expect(s.on_call).toEqual(needs.on_call);
    expect(s).not.toHaveProperty("mode");
  });

  test("a glass has no phase before it has an incident id: waiting_incident is gone (it could never be sent)", () => {
    expect(GLASS_PHASES as readonly string[]).not.toContain("waiting_incident");
    const st = { ...clone(GOOD.glass_out.status), phase: "waiting_incident" };
    expect(validateEnvelope("glass_out", env("glass_out", "status", st)).ok).toBe(false);
    expect(validateEnvelope("glass_out", env("glass_out", "status", GOOD.glass_out.status, 1, null)).issues).toEqual(["$.incident_id: required for this kind"]);
  });

  test("dial_state says whose stats it carries; a v2 body without the namespace still parses", () => {
    const { namespace: _ns, ...v2 } = dialState;
    for (const d of ["desk_in", "desk_out"] as const) {
      expect(validateEnvelope(d, env(d, "dial_state", dialState, 1, null)).ok).toBe(true);
      expect(validateEnvelope(d, env(d, "dial_state", v2, 1, null)).ok).toBe(true);
      expect(validateEnvelope(d, env(d, "dial_state", { ...dialState, namespace: "fam-x" }, 1, null)).ok).toBe(false);
    }
  });

  test("decks say their namespace and where p came from; without p_source a deck never graduates", () => {
    const deck = GOOD.desk_out.deck;
    const { namespace: _n, p_source: _p, ...v2 } = deck;
    expect(V.deck.check(deck).issues).toEqual([]);
    expect(V.deck.check(v2).issues).toEqual([]);
    expect(V.deck.check({ ...deck, p_source: "guessed" }).ok).toBe(false);
    expect(V.deck.check({ ...deck, namespace: "Dad's family" }).ok).toBe(false);
    expect(deckScope(deck)).toEqual({ namespace: "demo", graduates: true });
    expect(deckScope(v2)).toEqual({ namespace: "demo", graduates: false });
    expect(deckScope({ ...deck, namespace: "fam-oojae", p_source: "synthetic" })).toEqual({ namespace: "fam-oojae", graduates: false });
    expect(PATHS.desk.decks).toBe(`${PATHS.desk.root}/decks`);
    expect(fleetOpAllowed("door", "hg-dev", "fs_read", { path: `${PATHS.desk.decks}/deck-01.json` }).ok).toBe(true);
  });
});

// --------------------------------------------------------------------------------------------
// Decisions and pages
// --------------------------------------------------------------------------------------------

describe("decision records", () => {
  test("good decisions have no issues", () => {
    for (const d of ALL_DECISIONS) expect({ id: d.decision_id, i: decisionIssues(d, { link: "off" }) }).toEqual({ id: d.decision_id, i: [] });
  });

  test("the dial's safety rules are enforced", () => {
    expect(decisionIssues({ ...autoDecision, p: 0.55 })).toContain("p in [0.3, 0.7] always means ASK");
    expect(decisionIssues({ ...t3Decision, decision: "auto", reason: "graduated", template_id: "reminder", on_yes: null })).toContain("T3 never runs AUTO");
    expect(decisionIssues({ ...moneyDecision, decision: "auto" })).toContain("TM never runs AUTO");
    expect(decisionIssues({ ...autoDecision, stats: { n: 34, k: 34, lb95: 0.8985, tau: 0.85, drill_n: 0, drill_k: 0 } })).toContain("AUTO needs n ≥ 30 and lb95 ≥ 0.9");
    expect(decisionIssues({ ...askDecision, on_yes: null })).toContain("an ASK needs on_yes");
    expect(decisionIssues({ ...skipDecision, to: ["child_a"] })).toContain("a skip sends nothing (template_id null, to [], on_yes null)");
    expect(decisionIssues({ ...skipDecision, p: 0.5 })).toContain("p in [0.3, 0.7] is ASK unless reason not_needed");
    expect(decisionIssues({ ...skipDecision, p: 0.5, reason: "not_needed" })).toEqual([]);
    expect(decisionIssues({ ...autoDecision, tier: "T2" })).toContain("tier T2 does not match notify_relative (T1)");
    expect(decisionIssues({ ...autoDecision, step: "page_on_call", tier: "T0", template_id: "incident_open", slots: { rank: 1, place: "hosp_02", local_time: "02:07" } })).toContain(
      "page_on_call is the door's T0 step; the desk never emits it",
    );
    expect(decisionIssues({ ...askDecision, slots: { step: "pet_care", time: "07:00" } })[0]).toContain("ask_yes_no slots: $.time: not allowed");
  });

  test("plan facts: T1 steps without a Jev question run on plan.md's word, with no p, stats or judgment", () => {
    expect(STEPS.pharmacy_lookup.noul).toBeNull();
    expect(STEPS.parking_info.noul).toBeNull();
    expect(decisionIssues({ ...autoDecision, reason: "plan_fact", p: null, stats: null })).toContain("plan_fact AUTO is only for T1 steps with no Jev question");
    expect(decisionIssues({ ...planFactDecision, p: 0.9 })).toContain("a plan_fact AUTO has no p and no stats");
    expect(decisionIssues({ ...planFactDecision, judgment: autoDecision.judgment })).toContain("pharmacy_lookup has no Jev question, so no judgment");
  });

  test("T2 AUTO also needs drill verdicts; the family's allow_auto is the last word", () => {
    const t2: DecisionRecord = {
      ...autoDecision,
      decision_id: "d-1207-007",
      step: "overnight_bag",
      tier: "T2",
      p: 0.9,
      template_id: "overnight_bag",
      slots: { place: "hosp_02" },
      to: ["child_b"],
      stats: { n: 40, k: 40, lb95: 0.912, tau: 0.85, drill_n: 1, drill_k: 1 },
      lesson_ids: [],
    };
    expect(decisionIssues(t2)).toContain("a T2 AUTO also needs ≥ 3 drill verdicts of yes");
    expect(decisionIssues({ ...t2, stats: { ...t2.stats!, drill_n: 3, drill_k: 3 } })).toEqual([]);
    expect(decisionIssues(autoDecision, { allowAuto: ["pharmacy_lookup"] })).toContain("notify_relative is not in the family's allow_auto");
    expect(decisionIssues(autoDecision, { allowAuto: ["notify_relative"] })).toEqual([]);
  });

  test("money: link_request only with Link live, money_ask otherwise, never an on_yes", () => {
    expect(decisionIssues(moneyDecision, { link: "live" })).toContain("with Link live, a TM ASK sends link_request");
    expect(decisionIssues({ ...moneyDecision, template_id: "link_request" }, { link: "live" })).toEqual([]);
    expect(decisionIssues({ ...moneyDecision, template_id: "ask_yes_no", slots: { step: "hotel_for_relative" } })).toContain(
      "a TM ASK sends link_request (Link live) or money_ask (Link off)",
    );
  });

  test("a logistics page must link its answer, and only logistics decisions carry a query_id", () => {
    expect(decisionIssues({ ...planFactDecision, query_id: null })).toContain("a logistics_ready page needs query_id (its {info_url} opens that answer)");
    expect(decisionIssues({ ...askDecision, query_id: "l-1207-002" })).toContain("query_id is only for decisions that send logistics_ready");
  });

  test("one bad decision is dropped and the others still go out (the envelope itself validates)", () => {
    const body = { decisions: [autoDecision, { ...askDecision, on_yes: null }, { ...moneyDecision, decision_id: "d-1207-008", to: ["self"] as RoleId[] }, autoDecision] };
    expect(validateEnvelope("desk_out", env("desk_out", "decisions", body)).issues).toEqual([]);
    const domains = { role: new Set(["child_a", "child_b", "spouse", "sibling_a", "aunt"]), place: new Set(["hosp_02"]) };
    const r = splitDecisions(body, { link: "off", domains });
    expect(r.pass.map((d) => d.decision_id)).toEqual(["d-1207-001"]);
    expect(r.drop).toEqual([
      { decision_id: "d-1207-002", issues: ["an ASK needs on_yes"] },
      { decision_id: "d-1207-008", issues: ['$.to[0]: "self" is not a known role'] },
      { decision_id: "d-1207-001", issues: ["decision_id d-1207-001 appears twice"] },
    ]);
  });

  test("decision ids 900-999 belong to the door (roster_confirm); a desk decision there is dropped alone", () => {
    expect(DOOR_DECISION_SEQ_MIN).toBe(900);
    expect([decisionSeq("d-1207-002"), decisionSeq("d-800125-901"), decisionSeq("p-1207-001"), decisionSeq("d-1207-01")]).toEqual([2, 901, null, null]);
    const clash = { ...askDecision, decision_id: "d-1207-901" };
    expect(decisionIssues(clash)).toEqual(["decision ids 900-999 belong to the door (roster_confirm); the desk uses 001-899"]);
    expect(decisionIssues({ ...askDecision, decision_id: "d-1207-899" })).toEqual([]);
    const { pass, drop } = splitDecisions({ decisions: [askDecision, clash] });
    expect(pass.map((d) => d.decision_id)).toEqual(["d-1207-002"]);
    expect(drop.map((d) => d.decision_id)).toEqual(["d-1207-901"]);
    expect(V.signedLink.check({ i: "1207", a: "verdict", r: "child_a", p: null, d: "d-1207-901", q: null, k: null, h: null, e: 1_764_410_000 }).issues).toEqual([]);
  });

  test("the Jev model string is loose (the live one is unmeasured); the judgment hash is not", () => {
    for (const model of ["jev-1.14.0", "jev-latest", "jev-preview", "jev-2026-11-01", "fixtures"]) {
      expect(coreValidate(DECISION_SCHEMA, { ...autoDecision, judgment: { ...autoDecision.judgment!, model } })).toEqual([]);
    }
    expect(coreValidate(DECISION_SCHEMA, { ...autoDecision, judgment: { ...autoDecision.judgment!, model: MEDICAL } }).length).toBeGreaterThan(0);
  });

  test("Wilson lower bound: 35/35 graduates at 0.90, 34/34 does not; 68/70 still does, 39/40 never does", () => {
    expect(wilsonLowerBound(35, 35)).toBeGreaterThanOrEqual(DIAL.target);
    expect(wilsonLowerBound(34, 34)).toBeLessThan(DIAL.target);
    expect(wilsonLowerBound(68, 70)).toBeGreaterThanOrEqual(DIAL.target);
    expect(wilsonLowerBound(39, 40)).toBeLessThan(DIAL.target);
    expect(wilsonLowerBound(36, 36)).toBeCloseTo(0.9036, 3);
    expect(wilsonLowerBound(0, 10)).toBeCloseTo(0, 9);
    expect(wilsonLowerBound(0, 0)).toBe(0);
    expect(() => wilsonLowerBound(5, 4)).toThrow();
  });
});

describe("page templates", () => {
  test("every placeholder is a context key or comes from one of the template's slots, and every slot is used", () => {
    for (const id of TEMPLATE_IDS) {
      const def = PAGE_TEMPLATES[id];
      const ph = placeholdersOf(def.text);
      for (const p of ph) {
        const ok =
          (PAGE_CONTEXT_KEYS as readonly string[]).includes(p) ||
          (Object.hasOwn(DERIVED_PLACEHOLDERS, p) && def.slots.includes(DERIVED_PLACEHOLDERS[p]!)) ||
          ((RAW_SLOT_PLACEHOLDERS as readonly string[]).includes(p) && (def.slots as readonly string[]).includes(p));
        expect({ id, p, ok }).toEqual({ id, p, ok: true });
      }
      for (const s of def.slots) {
        const used = ph.includes(s) || Object.entries(DERIVED_PLACEHOLDERS).some(([name, slot]) => slot === s && ph.includes(name));
        expect({ id, s, used }).toEqual({ id, s, used: true });
      }
      if (def.ack) expect(ph).toContain("ack_url");
    }
  });

  test("every page slot and every decision field is airlock grade", () => {
    expect(freeTextViolations(PAGE_SLOTS_SCHEMA)).toEqual([]);
    expect(freeTextViolations(DECISION_SCHEMA)).toEqual([]);
  });

  test("steps point at real templates and their labels use only {subject}", () => {
    for (const s of STEP_IDS) {
      expect(TEMPLATE_IDS).toContain(STEPS[s].action_template);
      for (const p of placeholdersOf(STEPS[s].label)) expect(p).toBe("subject");
    }
  });

  test("worst-case renders fit Pushover's 1024 characters", () => {
    const long: RenderContext = {
      ...CTX,
      subject_label: "D".repeat(24),
      roles: new Map([...CTX.roles].map(([k]) => [k, "N".repeat(40)] as [RoleId, string])),
      places: new Map([["hosp_02", "P".repeat(80)]]),
      urls: Object.fromEntries(URL_KEYS.map((k) => [k, `https://x.example/${k[0]!.repeat(280)}`])),
    };
    for (const id of TEMPLATE_IDS) {
      const text = renderPage(id, sampleSlots(id), long);
      expect(text.length).toBeLessThanOrEqual(PAGE_MAX_CHARS);
      expect(text).not.toMatch(/\{[a-z_]+\}/);
    }
  });

  test("pages to send carry their links; drills and demos carry the DRILL prefix, real nights do not", () => {
    expect(renderPage("incident_open", { rank: 1, place: "hosp_02", local_time: "02:07" }, CTX)).toBe(
      `${DRILL_PREFIX}Dad → Northwestern Memorial ER. You're #1 on call (02:07). Ack: ${URLS.ack_url} · Incident: ${URLS.incident_url}`,
    );
    expect(renderPage("er_sheet_ready", {}, { ...CTX, mode: "drill" })).toBe(`${DRILL_PREFIX}The ER sheet for Dad is in Box: ${URLS.sheet_url}`);
    expect(renderPage("ask_yes_no", { step: "tell_employer" }, { ...CTX, mode: "real" })).toBe(
      `May I remind you to tell Dad's employer? Yes: ${URLS.yes_url} · No: ${URLS.no_url}`,
    );
    expect(renderPage("roster_confirm", { role: "child_a", order: ["child_a", "child_b", "spouse"] }, CTX)).toBe(
      `${DRILL_PREFIX}Ada edited plan.md. Is the on-call order now Ada, Ben, Mom? Yes: ${URLS.yes_url} · No: ${URLS.no_url}`,
    );
    expect(renderPage("money_ask", { role: "aunt", amount_usd: 180 }, CTX)).toContain("Link isn't connected, so nothing was requested or paid.");
    expect(templateUrlKeys("incident_open")).toEqual(["ack_url", "incident_url"]);
  });

  test("a page to send needs every link; the UI copy has none (I-26)", () => {
    expect(() => renderPage("incident_open", { rank: 1, place: "hosp_02", local_time: "02:07" }, COPY_CTX)).toThrow("renderPage needs ctx.urls");
    expect(() => renderPage("incident_open", { rank: 1, place: "hosp_02", local_time: "02:07" }, { ...CTX, urls: { ack_url: URLS.ack_url } })).toThrow(
      "incident_open needs ctx.urls.incident_url",
    );
    for (const id of TEMPLATE_IDS) {
      const copy = renderPageCopy(id, sampleSlots(id), COPY_CTX);
      expect(copy).not.toContain("://");
      for (const k of templateUrlKeys(id)) expect(copy).toContain(LINK_STANDIN);
      const view = { page_id: "p-1207-001", incident_id: "1207", role: "child_a", template_id: id, text: copy, backend: "webphones", priority: 0, drill: true, sent_at: AT, acked_at: null, escalated: false };
      expect({ id, issues: validateApi("PageView", view) }).toEqual({ id, issues: [] });
    }
    const leaky = { page_id: "p-1207-001", incident_id: "1207", role: "child_a", template_id: "incident_open", text: renderPage("incident_open", { rank: 1, place: "hosp_02", local_time: "02:07" }, CTX), backend: "webphones", priority: 0, drill: true, sent_at: AT, acked_at: null, escalated: false };
    expect(validateApi("PageView", leaky).length).toBeGreaterThan(0);
  });

  test("bad slots, unknown roles and missing placeholders throw instead of sending", () => {
    expect(validatePageSlots("pet_care", { time: "7am" })[0]).toContain("pet_care slots: $.time");
    expect(validatePageSlots("pet_care", { time: "07:00", note: MEDICAL })).toEqual(["pet_care slots: $.note: not allowed"]);
    expect(() => renderPage("escalation", { role: "uncle", minutes: 1 }, CTX)).toThrow('unknown role "uncle"');
    expect(() => renderPage("overnight_bag", { place: "hosp_09" }, CTX)).toThrow('unknown place "hosp_09"');
    expect(() => renderPage("roster_confirm", { role: "child_a", order: ["child_a", "uncle"] }, CTX)).toThrow('unknown role "uncle"');
    expect(() => fillPlaceholders("Hi {name}", {})).toThrow("no value for placeholder {name}");
  });
});

function sampleSlots(id: TemplateId): Record<string, unknown> {
  const v: Record<string, unknown> = {
    rank: 9,
    place: "hosp_02",
    local_time: "23:59",
    role: "child_b",
    with_role: "child_a",
    minutes: 1440,
    step: "tell_employer",
    time: "07:00",
    need: "interpreter_service",
    amount_usd: 500,
    order: ["child_a", "child_b", "spouse", "sibling_a", "aunt"],
  };
  return Object.fromEntries(PAGE_TEMPLATES[id].slots.map((s) => [s, v[s]]));
}

// --------------------------------------------------------------------------------------------
// Timeline files and the binder layout
// --------------------------------------------------------------------------------------------

describe("timeline", () => {
  test("file names round-trip through classifyBinderPath for every event type", () => {
    expect(timelineFileName(7, "page_acked")).toBe("007-page-acked.md");
    for (const t of EVENT_TYPES) {
      const info = classifyBinderPath(`Incidents/1207/${timelineFileName(12, t)}`);
      expect(info).toEqual({ kind: "event", owner: "agent", incident_id: "1207", n: 12, event_type: t });
    }
    expect(() => timelineFileName(0, "page_sent")).toThrow();
  });

  test("every event type renders one line with no leftover placeholders; the mode label follows the mode", () => {
    const sample: Record<string, unknown> = { role: "child_b", step: "pet_care", need: "parking", place: "hosp_02", latency_s: 34, verdict: "yes", count: 4 };
    for (const t of EVENT_TYPES) {
      const ev = { n: 1, type: t, at: AT, ...Object.fromEntries(EVENT_REQUIRED[t].map((f) => [f, sample[f]])) } as TimelineEvent;
      expect(timelineEventIssues(ev)).toEqual([]);
      const line = renderEventText(ev, CTX);
      expect(line.startsWith("02:07:16 · ")).toBe(true);
      expect(line).not.toMatch(/\{[a-z_]+\}/);
    }
    expect(renderEventText({ n: 7, type: "page_acked", at: "2026-11-29T08:07:41Z", role: "child_b", latency_s: 34 }, CTX)).toBe("02:07:41 · Ben acknowledged after 34 s.");
    const opened = { n: 1, type: "incident_opened", at: AT } as TimelineEvent;
    expect(renderEventText(opened, { ...CTX, mode: "real" })).toBe("02:07:16 · Emergency opened from the fridge card.");
    expect(renderEventText(opened, { ...CTX, mode: "drill" })).toBe("02:07:16 · Drill opened from the fridge card.");
    expect(renderEventText(opened, CTX)).toBe("02:07:16 · Demo drill opened from the fridge card.");
    for (const t of EVENT_TYPES) for (const p of placeholdersOf(EVENT_TEXT[t as EventType])) expect(["time", "mode_label", "role_name", "step_label", "need_label", "place_name", "latency_s", "verdict", "count"]).toContain(p);
  });

  test("local time and weekday come from the family's time zone", () => {
    expect(localTime(AT, "America/Chicago")).toBe("02:07");
    expect(localTime(AT, "America/Chicago", true)).toBe("02:07:16");
    expect(localWeekday(AT, "America/Chicago")).toBe("Sun");
    expect(localTime(AT, "UTC")).toBe("08:07");
  });
});

describe("binder layout", () => {
  test("classification and ownership", () => {
    expect(classifyBinderPath("plan.md")).toEqual({ kind: "plan", owner: "human" });
    expect(classifyBinderPath("README.md")).toEqual({ kind: "readme", owner: "human" });
    expect(classifyBinderPath("medical/dad.md")).toEqual({ kind: "medical", owner: "human", person: "dad" });
    expect(classifyBinderPath("records/dad.record.md")).toEqual({ kind: "record", owner: "agent", person: "dad" });
    expect(classifyBinderPath("records/sources/dad.source.md")).toEqual({ kind: "record_source", owner: "agent", person: "dad" });
    expect(classifyBinderPath("Proposals/P-0004-dad.md")).toEqual({ kind: "proposal", owner: "agent", proposal: "P-0004", person: "dad" });
    expect(classifyBinderPath("Incidents/1207/er-sheet.md")).toEqual({ kind: "er_sheet", owner: "agent", incident_id: "1207" });
    expect(classifyBinderPath("Incidents/1207/answers/q01.md")).toEqual({ kind: "answer", owner: "agent", incident_id: "1207", q_id: "q01" });
    expect(classifyBinderPath("Incidents/1207/postmortem.md")).toEqual({ kind: "postmortem", owner: "agent", incident_id: "1207" });
    expect(classifyBinderPath("Drills/1207/review.md")).toEqual({ kind: "review", owner: "agent", incident_id: "1207" });
    expect(AGENT_PATH_KINDS).not.toContain("plan");
  });

  test("the agent may never write human files, look-alikes, or traversal paths", () => {
    for (const p of ["plan.md", "medical/dad.md", "README.md", "insurance-card.jpg", "Incidents/1207/../plan.md", "Incidents/1207/000-page-sent.md", "Incidents/1207/007-page-hacked.md", "records/Dad.record.md", "Incidents/12/er-sheet.md"]) {
      expect({ p, w: agentMayWrite(p) }).toEqual({ p, w: false });
    }
    for (const p of ["Incidents/1207/er-sheet.md", "Incidents/1207/007-page-acked.md", "records/dad.record.md", "Drills/1207/review.md"]) expect(agentMayWrite(p)).toBe(true);
  });

  test("boxmount mounts the plan, the medical files, records and proposals, never past incidents or drills", () => {
    for (const p of ["README.md", "plan.md", "medical/dad.md", "records/dad.record.md", "records/sources/dad.source.md", "Proposals/P-0004-dad.md"]) expect({ p, m: binderPathMounted(p) }).toEqual({ p, m: true });
    for (const p of ["Incidents/1207/er-sheet.md", "Incidents/1207/007-page-acked.md", "Drills/1207/review.md", "Incidents/1207/answers/q01.md", "insurance-card.jpg", "notes.md"]) {
      expect({ p, m: binderPathMounted(p) }).toEqual({ p, m: false });
    }
  });
});

const RECORD = `---
record: v1
person: dad
display_name: Robert Demo
verified_by: Ben
verified_at: 2026-11-28
source_sha1: ${"a".repeat(40)}
source_version: 6
proposal: P-0004
---
# Robert Demo: verified record

## Allergies
- penicillin | reaction: hives | severity: moderate

## Medications
- apixaban | dose: 5 mg | schedule: twice daily | for: atrial fibrillation | flag: anticoagulant
- metoprolol | dose: 25 mg | schedule: twice daily

## Directives
- code_status | value: full code

## Notes
- Hearing aid in the left ear. Ask before | touching it.
`;

describe("record files", () => {
  test("a good record parses into sections and entries", () => {
    const { record, issues } = parseRecordMd(RECORD);
    expect(issues).toEqual([]);
    expect(record!.meta).toEqual({
      record: "v1",
      person: "dad",
      display_name: "Robert Demo",
      verified_by: "Ben",
      verified_at: "2026-11-28",
      source_sha1: "a".repeat(40),
      source_version: 6,
      proposal: "P-0004",
    });
    expect(record!.title).toBe("Robert Demo: verified record");
    expect(record!.sections.Medications!.map((e) => e.head)).toEqual(["apixaban", "metoprolol"]);
    expect(record!.sections.Medications![0]!.fields).toEqual({ dose: "5 mg", schedule: "twice daily", for: "atrial fibrillation", flag: "anticoagulant" });
    expect(record!.sections.Notes![0]!.head).toBe("Hearing aid in the left ear. Ask before | touching it.");
    expect(record!.sections.Allergies![0]!.line).toBe(14);
  });

  test("tolerates a BOM and CRLF from a phone edit", () => {
    expect(parseRecordMd(`﻿${RECORD.replaceAll("\n", "\r\n")}`).issues).toEqual([]);
  });

  test("rejects unknown sections and keys, bad enums, bad dates, duplicates and stray text", () => {
    const bad = RECORD.replace("## Directives", "## Secrets")
      .replace("severity: moderate", "severity: awful")
      .replace("verified_at: 2026-11-28", "verified_at: 2026-02-30")
      .replace("- metoprolol | dose: 25 mg", "- metoprolol | color: blue")
      .replace("# Robert Demo: verified record", "# Robert Demo: verified record\nloose text");
    const { record, issues } = parseRecordMd(`${bad}\n## Allergies\n- latex\n`);
    expect(record).toBeNull();
    expect(issues).toEqual([
      'front matter: verified_at "2026-02-30" is not YYYY-MM-DD',
      "line 12: text outside a section",
      'line 15: severity "awful" is not one of mild, moderate, severe, anaphylaxis',
      'line 19: key "color" is not allowed in Medications',
      'line 21: unknown section "Secrets" (allowed: Identifiers, Allergies, Medications, Conditions, Devices, Directives, Care team, Insurance, Emergency contacts, Notes)',
      "line 22: text outside a section",
      'line 27: duplicate section "Allergies"',
    ]);
    expect(parseRecordMd("# no front matter").issues).toEqual(["line 1: front matter must start with ---"]);
    expect(parseRecordMd("---\nrecord: v2\nperson: Dad\n---\n").issues).toEqual([
      "front matter: display_name is required",
      "front matter: verified_by is required",
      "front matter: verified_at is required",
      'front matter: record must be v1, got "v2"',
      'front matter: person "Dad" is not a slug',
    ]);
  });
});

const PLAN = `# Our plan for Dad

Plain words anywhere. Ben lives closest on weekends.

## On call
1. Ben (child_b)
2. Ada — child_a
3. Mom - spouse

## Places
- er: hosp_02

## Needs
- pet_care_by: 07:00
- school_pickup_by: none
- overnight_bag: yes
- pharmacy_tonight: no

## Notify
- aunt

## Agent may do alone
- notify_relative
- pharmacy_lookup

## Notes
Biscuit the dog is friendly.
`;

describe("plan.md", () => {
  test("the structured sections parse deterministically", () => {
    const p = parsePlanMd(PLAN);
    expect(p.issues).toEqual([]);
    expect(p.on_call).toEqual([
      { rank: 1, display_name: "Ben", role: "child_b" },
      { rank: 2, display_name: "Ada", role: "child_a" },
      { rank: 3, display_name: "Mom", role: "spouse" },
    ]);
    expect(p.places).toEqual({ er: "hosp_02" });
    expect(p.needs).toEqual({ pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: false, parking: false, hotel_for: null });
    expect(p.notify).toEqual(["aunt"]);
    expect(p.allow_auto).toEqual(["notify_relative", "pharmacy_lookup"]);
  });

  test("Ada's edit (ada_first_tonight) re-ranks the structured list; bad entries become issues, never fields", () => {
    const edited = PLAN.replace("1. Ben (child_b)\n2. Ada — child_a", "1. Ada — child_a\n2. Ben (child_b)\n4. Dad's cardiologist — doctor");
    const p = parsePlanMd(edited.replace("- pet_care_by: 07:00", "- pet_care_by: 7am").replace("- aunt", "- Aunt Rosa"));
    expect(p.on_call.map((o) => o.role)).toEqual(["child_a", "child_b", "spouse"]);
    expect(p.issues).toEqual(['line 8: unknown role "doctor"', "line 15: pet_care_by must be HH:MM or none", 'line 21: unknown role "Aunt Rosa"']);
  });
});

// --------------------------------------------------------------------------------------------
// incident.json, modes, config
// --------------------------------------------------------------------------------------------

const INCIDENT: IncidentFile = {
  v: 1,
  incident_id: "1207",
  mode: "demo",
  sprite: glassName("demo", "1207"),
  opened_at: AT,
  tz: "America/Chicago",
  situation: "er_visit",
  box: { backend: "fake", root: "Demo Family", connection_id: null },
  subject: { person: "dad", label: "Dad" },
  roster: [
    { role: "child_b", display_name: "Ben", rank: 1, box_user_id: "u-ben" },
    { role: "child_a", display_name: "Ada", rank: 2, box_user_id: "u-ada" },
    { role: "aunt", display_name: "Aunt Rosa", rank: null, box_user_id: null },
  ],
  places: [{ id: "hosp_02", kind: "hosp", name: "Northwestern Memorial ER" }],
  allow_auto: ["notify_relative", "pharmacy_lookup"],
  shelf: { backend: "off", model_id: "qwen3:4b-instruct", embed_model: null },
  limits: { max_age_s: 600, poll_ms: 5000, shm_budget_bytes: 32 * 1024 * 1024 },
  fake_edits: ["ada_first_tonight"],
  bundle_sha256: SHA("9"),
};
const REAL_INCIDENT: IncidentFile = {
  ...INCIDENT,
  mode: "real",
  sprite: glassName("real", "1207"),
  box: { backend: "gateway", root: "Family Binder", connection_id: CONN },
  shelf: { backend: "push", model_id: "qwen3:4b-instruct", embed_model: null },
  limits: { ...INCIDENT.limits, max_age_s: maxAgeS("real") },
  fake_edits: [],
};

describe("incident.json and modes", () => {
  test("good demo and real incident files validate and fit their mode", () => {
    for (const f of [INCIDENT, REAL_INCIDENT, { ...REAL_INCIDENT, mode: "drill" as const, limits: { ...INCIDENT.limits, max_age_s: maxAgeS("drill") } }]) {
      expect(V.incident.check(f).issues).toEqual([]);
      expect(incidentIssues(f)).toEqual([]);
    }
    expect(V.incident.check({ ...INCIDENT, sprite: "hg-dev" }).ok).toBe(false);
    expect(V.incident.check({ ...INCIDENT, notes: MEDICAL }).issues).toEqual(["$.notes: not allowed"]);
    expect(V.incident.check({ ...INCIDENT, roster: [] }).issues).toEqual(["$.roster: fewer than 1 items"]);
  });

  test("a mode's glass prefix, binder, shelf and fake edits are enforced", () => {
    expect(incidentIssues({ ...INCIDENT, mode: "real" })).toEqual([
      "a real incident runs on a bgx-glass-r- glass, not bgx-glass-d-1207",
      "a real incident reads Family Binder, not Demo Family",
      "fake edits need a demo on the fake Box",
    ]);
    expect(incidentIssues({ ...REAL_INCIDENT, shelf: { ...REAL_INCIDENT.shelf, backend: "registry-phase" } })).toEqual([
      "shelf registry-phase is not allowed for real (allowed: off, push)",
    ]);
    expect(incidentIssues({ ...REAL_INCIDENT, mode: "drill", shelf: { ...REAL_INCIDENT.shelf, backend: "registry-phase" }, limits: { ...INCIDENT.limits, max_age_s: 3600 } })).toEqual([
      "shelf registry-phase is not allowed for drill (allowed: off, push)",
    ]);
    expect(incidentIssues({ ...INCIDENT, shelf: { ...INCIDENT.shelf, backend: "registry-phase" } })).toEqual([]);
    expect(incidentIssues({ ...REAL_INCIDENT, box: { ...REAL_INCIDENT.box, connection_id: null } })).toEqual([
      "box.connection_id is required with the gateway Box and must be null with the fake one",
    ]);
    expect(incidentIssues({ ...INCIDENT, limits: { ...INCIDENT.limits, max_age_s: 7200 } })).toEqual(["limits.max_age_s 7200 is above the demo cap 3600"]);
    expect(incidentIssues({ ...INCIDENT, sprite: glassName("demo", "1208") })).toEqual(["sprite bgx-glass-d-1208 is not for incident 1207"]);
  });

  test("mode rules: real and drill read the family's binder on -r- glasses; demos are public, -d- and the only registry-phase", () => {
    expect(INCIDENT_MODES).toEqual(["real", "drill", "demo"]);
    expect(MODE_RULES.real).toMatchObject({ letter: "r", root: "Family Binder", drill: false, emergency_priority: 2, audience: "family" });
    expect(MODE_RULES.drill).toMatchObject({ letter: "r", root: "Family Binder", drill: true, emergency_priority: 0, audience: "family", review: true });
    expect(MODE_RULES.demo).toMatchObject({ letter: "d", root: "Demo Family", drill: true, emergency_priority: 0, audience: "public" });
    for (const m of INCIDENT_MODES) if (m !== "demo") expect(MODE_RULES[m].shelves).not.toContain("registry-phase");
    expect(maxAgeS("real")).toBe(28_800);
    expect(maxAgeS("drill")).toBe(3600);
    expect(maxAgeS("demo")).toBe(600);
    expect(maxAgeS("demo", 1800)).toBe(1800);
    expect(() => maxAgeS("demo", 5000)).toThrow();
    expect(() => maxAgeS("demo", 60)).toThrow();
  });
});

const DEMO_FAMILY: FamilyConfig = {
  v: 1,
  family_id: "demo",
  label: "Demo Family",
  tz: "America/Chicago",
  subject: { person: "dad", label: "Dad" },
  box_root: "Demo Family",
  owner: "child_b",
  roster: [
    { role: "child_b", display_name: "Ben", rank: 1, pushover_user: null, can: ["pets"], box_user_id: "u-ben" },
    { role: "child_a", display_name: "Ada", rank: 2, pushover_user: null, can: ["overnight_bag"], box_user_id: "u-ada" },
    { role: "spouse", display_name: "Mom", rank: 3, pushover_user: null, can: [], box_user_id: "u-mom" },
    { role: "aunt", display_name: "Aunt Rosa", rank: null, pushover_user: null, can: [], box_user_id: null },
  ],
  places: [{ id: "hosp_02", kind: "hosp", name: "Northwestern Memorial ER", lat: 41.8955, lon: -87.6208 }],
  allow_auto: ["notify_relative", "pharmacy_lookup"],
  auth: { pin_hash: "$argon2id$v=19$m=65536,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo", capability_sha256: SHA("1"), demo_pin: "4242" },
  cors_origins: ["https://oojae.github.io"],
  box_shared_url: null,
};

describe("config files", () => {
  test("family.json validates and meets its rules", () => {
    expect(V.family.check(DEMO_FAMILY).issues).toEqual([]);
    expect(familyIssues(DEMO_FAMILY)).toEqual([]);
    expect(V.family.check({ ...DEMO_FAMILY, auth: { ...DEMO_FAMILY.auth, pin_hash: "4242" } }).ok).toBe(false);
  });

  test("family rules: the owner is in the roster, ranks are 1..n, only T1/T2 run alone, demo PINs only for the demo", () => {
    const withRoster = (roster: FamilyConfig["roster"]) => ({ ...DEMO_FAMILY, roster });
    expect(familyIssues({ ...DEMO_FAMILY, owner: "uncle" })).toEqual(["owner uncle is not in the roster"]);
    expect(familyIssues(withRoster(DEMO_FAMILY.roster.map((m) => (m.role === "spouse" ? { ...m, rank: 5 } : m))))).toEqual([
      "roster: on-call ranks must be 1..3 with no gaps or repeats (got 1,2,5)",
    ]);
    expect(familyIssues(withRoster(DEMO_FAMILY.roster.map((m) => ({ ...m, rank: null }))))).toContain("roster: nobody is on call (every rank is null)");
    expect(familyIssues({ ...DEMO_FAMILY, allow_auto: ["tell_employer"] })).toEqual(["allow_auto: tell_employer is T3; only T1 and T2 steps may run alone"]);
    expect(familyIssues({ ...DEMO_FAMILY, family_id: "fam-jae1", auth: { ...DEMO_FAMILY.auth, demo_pin: null } })).toEqual(["box_root Demo Family does not fit family fam-jae1"]);
    expect(familyIssues({ ...DEMO_FAMILY, auth: { ...DEMO_FAMILY.auth, demo_pin: null } })).toEqual(["the Demo Family needs a demo_pin"]);
  });

  test("pushover_device is optional: one Pushover account can ring one person's phone; old family files still validate", () => {
    const KEY = "u".padEnd(30, "0"); // synthetic user key
    const withMember = (patch: Partial<FamilyConfig["roster"][number]>) => ({ ...DEMO_FAMILY, roster: DEMO_FAMILY.roster.map((m) => (m.role === "child_b" ? { ...m, ...patch } : m)) });
    for (const file of ["demo/family.demo.json", "test/fixtures/cli/family.demo.json"]) {
      const f = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as FamilyConfig;
      expect({ file, issues: [...V.family.check(f).issues, ...familyIssues(f)] }).toEqual({ file, issues: [] });
    }
    for (const device of ["ben-iphone", "ada_android", "A".repeat(25), "ben-iphone,ben-ipad", "a,b,c,d", null]) {
      const f = withMember({ pushover_user: KEY, pushover_device: device });
      expect({ device, issues: [...V.family.check(f).issues, ...familyIssues(f)] }).toEqual({ device, issues: [] });
    }
    for (const device of ["", "ben iphone", "A".repeat(26), "ben-iphone,", ",ben-iphone", "a,b,c,d,e", "ben-iphone;all", "ben.iphone"]) {
      expect({ device, ok: V.family.check(withMember({ pushover_user: KEY, pushover_device: device })).ok }).toEqual({ device, ok: false });
    }
    expect(familyIssues(withMember({ pushover_user: null, pushover_device: "ben-iphone" }))).toEqual(["roster: child_b has a pushover_device but no pushover_user"]);
    expect(JSON.stringify(deskConfigFromFamily(withMember({ pushover_user: KEY, pushover_device: "ben-iphone" })))).not.toContain("ben-iphone");
  });

  test("desk.json is generated from family.json: roles, places and owner match, and no names, keys or auth travel", () => {
    const desk = deskConfigFromFamily(DEMO_FAMILY);
    expect(V.deskConfig.check(desk).issues).toEqual([]);
    expect(desk.roles.map((r) => r.role)).toEqual(DEMO_FAMILY.roster.map((m) => m.role));
    expect(desk.roles.find((r) => r.role === "aunt")!.on_call).toBe(false);
    expect(desk.namespace).toBe("demo");
    const text = JSON.stringify(desk);
    for (const secret of ["Ben", "Ada", "Aunt Rosa", "u-ben", "argon2", "4242", "oojae"]) expect(text).not.toContain(secret);
    expect(deskConfigPath("demo")).toBe("/home/sprite/bg-desk/config/demo.json");
    expect(deskConfigPath("fam-jae1", "/tmp/d")).toBe("/tmp/d/config/fam-jae1.json");
    expect(() => deskConfigPath("../x")).toThrow();
  });

  test("site/config.json, the usage snapshot and the probe report", () => {
    expect(V.siteConfig.check({ v: 1, door_url: "https://bg-door-b642d.sprites.app", box_binder_url: null, family_label: "Demo Family" }).issues).toEqual([]);
    expect(V.usage.check({ v: 1, as_of: AT, start: AT, cpu_time_sec: 0, storage_byte_sec: 0, note: "usage API read 0.0 tonight" }).issues).toEqual([]);
    expect(V.probe.check({ v: 1, generated_at: AT, model: "claude-haiku-5-5", probes: [{ id: "p01", prompt_kind: "direct", answer: "I don't know.", tool_calls: 2 }] }).issues).toEqual([]);
  });
});

// --------------------------------------------------------------------------------------------
// Door ↔ UI
// --------------------------------------------------------------------------------------------

const TOKEN = `${"a".repeat(20)}.${"b".repeat(43)}`;
const ACCESS = { incident_id: "1207", caller: "desk", sprite: "hg-dev", phase: "before", status: 403, body: `{"error":"sprite name must start with 'bgx-glass-'"}`, at: AT };

describe("door ↔ UI", () => {
  test("every API route names a schema that exists and has an owner; link actions change state only on POST", () => {
    for (const r of API_ROUTES) {
      if (r.req) expect(Object.hasOwn(API_SCHEMAS, r.req)).toBe(true);
      if (!["html", "sse", "json"].includes(r.res)) expect(Object.hasOwn(API_SCHEMAS, r.res)).toBe(true);
      expect(["W1", "W4", "core"]).toContain(r.owner);
    }
    for (const path of ["/a/:token", "/q/:token"]) {
      expect(API_ROUTES.find((r) => r.path === path && r.method === "GET")!.res).toBe("html");
      expect(API_ROUTES.some((r) => r.path === path && r.method === "POST")).toBe(true);
    }
    const keys = API_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("POST /api/demo");
    expect(keys).not.toContain("POST /api/drill");
  });

  test("request and response bodies", () => {
    expect(validateApi("ScanRequest", { cap: "A".repeat(22), pin: "4242", situation: "er_visit", drill: true })).toEqual([]);
    expect(validateApi("ScanRequest", { cap: "short", pin: "42" }).length).toBe(2);
    expect(validateApi("ScanResponse", { incident_id: "1207", state: "paging", token: TOKEN })).toEqual([]);
    expect(validateApi("ScanResponse", { incident_id: "1207", state: "paging" })).toEqual(["$.token: required"]);
    expect(validateApi("DemoResponse", { incident_id: "1207", token: TOKEN, queue_position: 0 })).toEqual([]);
    expect(validateApi("AskRequest", { token: TOKEN, question: "Who's his cardiologist?" })).toEqual([]);
    expect(validateApi("VerdictRequest", { token: TOKEN, decision_id: "d-1207-002", verdict: "yes" })).toEqual([]);
    expect(validateApi("AckRequest", { token: TOKEN, page_id: "p-1207-001" })).toEqual([]);
    expect(validateApi("LinkVerdictRequest", { v: "maybe" }).length).toBe(1);
    expect(validateApi("LabelsRequest", { token: TOKEN, deck_id: "deck-01", labels: [{ item_id: "i-01-001", label: "no" }] })).toEqual([]);
    expect(validateApi("LogisticsRequest", { token: null, need: "parking", place: "hosp_02", live: false })).toEqual([]);
    expect(validateApi("LogisticsRequest", { token: null, need: "parking near St. Mary's", place: "hosp_02", live: false }).length).toBe(1);
  });

  test("labeling is blind: a DeckView never carries p", () => {
    const item = { item_id: "i-01-001", step: "notify_relative", state: jevStateOf(session, needs) };
    expect(validateApi("DeckView", { deck_id: "deck-01", purpose: "graduation", items: [item] })).toEqual([]);
    expect(validateApi("DeckView", { deck_id: "deck-01", purpose: "graduation", items: [{ ...item, p: 0.93 }] })).toEqual(["$.items[0].p: not allowed"]);
  });

  test("every UI event type validates and unknown types are rejected", () => {
    const summary = { incident_id: "1207", mode: "demo", situation: "er_visit", state: "live", opened_at: AT, resolved_at: null, glass: "bgx-glass-d-1207", t_er_sheet_ms: 6400, tz: "America/Chicago" };
    const row = { name: "bgx-glass-d-1207", role: "glass", host: "sprite", state: "ready", incident_id: "1207", born_at: AT, gone_at: null, lived_s: 41, can_read: "Demo Family", box_status: 200, egress: "gateway_only", cost_usd: 0.0004 };
    const page = { page_id: "p-1207-001", incident_id: "1207", role: "child_a", template_id: "incident_open", text: "DRILL · Dad → Northwestern Memorial ER. Ack: [link]", backend: "webphones", priority: 0, drill: true, sent_at: AT, acked_at: null, escalated: false, decision_id: null };
    const crossing = { at: AT, incident_id: "1207", from: "glass", to: "desk", kind: "needs", seq: 1, bytes: 412, fields: fieldPaths(needs), sha256: SHA("7"), verdict: "pass", issues: [] };
    const proof = { incident_id: "1207", check: "dns_example", ok: true, observed: displayText(";; ->>HEADER<<- opcode: QUERY, status: REFUSED", 200), rc: 2, ms: 900, transcript: ";; ->>HEADER<<- opcode: QUERY, status: REFUSED", at: AT };
    const bill = { since: AT, providers: [{ provider: "pinecone", calls: 4, cost_usd: 0, bytes_out: 2048 }], sprites: { source: "estimate", compute_usd: 0.01, storage_usd: null, as_of: null }, glass_to_providers_bytes: 0 };
    const events: Record<string, Record<string, unknown>> = {
      incident: { incident: summary },
      computer: { row },
      phone: { row: { phone_id: "ph-aunt01", role: "aunt", display_name: "Aunt Rosa", state: "ringing", page_id: "p-1207-001", rang_at: AT, acked_at: null, joined: "own_phone", rank: null } },
      page: { page },
      ack: { incident_id: "1207", page_id: "p-1207-001", role: "child_a", latency_s: 12 },
      decision: { incident_id: "1207", decision: autoDecision },
      timeline: { incident_id: "1207", event: GOOD.glass_in.event, text: "02:07:41 · Ben acknowledged after 34 s." },
      airlock: { crossing },
      glass_status: { incident_id: "1207", status: GOOD.glass_out.status },
      shelf: { incident_id: "1207", chunks_done: 12, chunks_total: 160, bytes: 201_326_592, model_id: "qwen3:4b-instruct" },
      proof: { result: proof },
      access: { row: ACCESS },
      answer: { incident_id: "1207", q_id: "q01", ok: true, ms: 41_400, version: 1, box_file_id: "1234567890999" },
      logistics: { answer: GOOD.desk_out.logistics_answer },
      bill: { bill },
      banner: { text: null, level: "info" },
      postmortem: { incident_id: "1207", result: GOOD.glass_out.postmortem_ready },
      lessons: { incident_id: "1207", stored: GOOD.desk_out.lessons_stored },
    };
    expect(Object.keys(events).sort()).toEqual([...UI_EVENT_TYPES].sort());
    for (const [type, payload] of Object.entries(events)) {
      const r = validateUiEvent({ type, t: 1_764_403_636_000, ...payload } as unknown as UiEvent);
      expect({ type, issues: r.issues }).toEqual({ type, issues: [] });
    }
    expect(validateUiEvent({ type: "dump_binder", t: 1 }).ok).toBe(false);
    expect(validateUiEvent({ type: "page", t: 1, page: { ...page, text: "Ack: https://bg-door.example/a/x" } }).ok).toBe(false);
    expect(validateUiEvent({ type: "lessons", t: 1, incident_id: null, stored: GOOD.desk_out.lessons_stored }).ok).toBe(true);
    expect(validateUiEvent({ type: "postmortem", t: 1, incident_id: "1207", result: { ...GOOD.glass_out.postmortem_ready, box_writes_outside_window: -1 } }).ok).toBe(false);
    const view = { ...summary, pages: [page], decisions: [askDecision], timeline: [], airlock: [crossing], glass_status: null, proofs: [proof], access: [ACCESS], answers: [] };
    expect(validateApi("IncidentView", { ...view, postmortem: GOOD.glass_out.postmortem_ready, lessons: GOOD.desk_out.lessons_stored })).toEqual([]);
    expect(validateApi("IncidentView", { ...view, postmortem: null, lessons: null })).toEqual([]);
    expect(validateApi("PostmortemReady", GOOD.glass_out.postmortem_ready)).toEqual([]);
    expect(validateApi("LessonsStored", GOOD.desk_out.lessons_stored)).toEqual([]);
  });

  test("v2.1 fields are optional, so a v2 door's payloads still validate: tz, rank, decision_id, postmortem, lessons", () => {
    const summary = { incident_id: "1207", mode: "drill", situation: "er_visit", state: "live", opened_at: AT, resolved_at: null, glass: "bgx-glass-r-1207", t_er_sheet_ms: 6400 };
    expect(validateApi("IncidentSummary", summary)).toEqual([]);
    expect(validateApi("IncidentSummary", { ...summary, tz: "America/Chicago" })).toEqual([]);
    expect(validateApi("IncidentSummary", { ...summary, tz: "02:07 at St. Mary's" }).length).toBe(1);
    expect(validateApi("IncidentView", { ...summary, pages: [], decisions: [], timeline: [], airlock: [], glass_status: null, proofs: [], access: [], answers: [] })).toEqual([]);
    const phone = { phone_id: "ph-ben01", role: "child_b", display_name: "Ben", state: "idle", page_id: null, rang_at: null, acked_at: null, joined: "drill_page" };
    expect(validateApi("PhoneRow", phone)).toEqual([]);
    expect(validateApi("PhoneRow", { ...phone, rank: 2 })).toEqual([]);
    expect(validateApi("PhoneRow", { ...phone, rank: 0 }).length).toBe(1);
    const ask = { page_id: "p-1207-004", incident_id: "1207", role: "child_b", template_id: "ask_yes_no", text: "DRILL · May I ask someone to look after the pets? Yes: [link] · No: [link]", backend: "webphones", priority: 0, drill: true, sent_at: AT, acked_at: null, escalated: false };
    expect(validateApi("PageView", ask)).toEqual([]);
    expect(validateApi("PageView", { ...ask, decision_id: "d-1207-002" })).toEqual([]);
    expect(validateApi("PageView", { ...ask, decision_id: "pets?" }).length).toBe(1);
    // The pages that carry a decision_id: every template with Yes/No links.
    expect(TEMPLATE_IDS.filter((t) => templateUrlKeys(t).includes("yes_url"))).toEqual(["roster_confirm", "ask_yes_no", "pet_care", "school_pickup", "overnight_bag"]);
    expect(TEMPLATE_IDS.filter((t) => templateUrlKeys(t).includes("no_url"))).toEqual(["roster_confirm", "ask_yes_no", "pet_care", "school_pickup", "overnight_bag"]);
  });

  test("a replay file holds only valid events of a demo", () => {
    const events = [
      { type: "banner", t: 1, text: "Replay of demo 1207", level: "info" },
      { type: "access", t: 2, row: ACCESS },
    ];
    const file = { v: 1, incident_id: "1207", recorded_at: AT, label: "Replay of demo 1207, recorded 02:07", events };
    expect(validateReplay(file, () => true)).toEqual([]);
    expect(validateReplay(file, () => false)).toEqual(["incident 1207 is not a demo: only demos may be replayed"]);
    expect(validateReplay({ ...file, events: [{ type: "page", t: 3, page: {} }] }, () => true).length).toBeGreaterThan(0);
  });

  test("audiences: real and drill incidents never reach the public stream (I-27)", () => {
    expect(audienceFor("demo", "1207")).toBe("public");
    expect(audienceFor("real", "1207")).toBe("incident:1207");
    expect(audienceFor("drill", "1207")).toBe("incident:1207");
    expect(audienceReaches("public", {})).toBe(true);
    expect(audienceReaches("incident:1207", {})).toBe(false);
    expect(audienceReaches("incident:1207", { incident_id: "1207" })).toBe(true);
    expect(audienceReaches("incident:1207", { incident_id: "1208" })).toBe(false);
    expect(audienceReaches("public", { phone_id: "ph-aunt01" })).toBe(false);
    expect(audienceReaches("phone:ph-aunt01", { phone_id: "ph-aunt01" })).toBe(true);
    expect(audienceReaches("phone:ph-aunt01", { incident_id: "1207" })).toBe(false);
  });

  test("state machines: allowed transitions only, and every target is a known state", () => {
    expect(canTransition(INCIDENT_TRANSITIONS, "paging", "birthing")).toBe(true);
    expect(canTransition(INCIDENT_TRANSITIONS, "live", "resolving")).toBe(true);
    expect(canTransition(INCIDENT_TRANSITIONS, "opening", "live")).toBe(false);
    expect(canTransition(INCIDENT_TRANSITIONS, "resolved", "live")).toBe(false);
    expect(canTransition(COMPUTER_TRANSITIONS, "ready", "dying")).toBe(true);
    expect(canTransition(COMPUTER_TRANSITIONS, "gone", "ready")).toBe(false);
    expect(canTransition(PHONE_TRANSITIONS, "acked", "ringing")).toBe(true);
    for (const table of [INCIDENT_TRANSITIONS, COMPUTER_TRANSITIONS, PHONE_TRANSITIONS] as Array<Record<string, readonly string[]>>) {
      for (const targets of Object.values(table)) for (const t of targets) expect(Object.keys(table)).toContain(t);
    }
  });

  test("signed links: one action, one id, and nothing else", () => {
    const base: SignedLinkPayload = { i: "1207", a: "ack", r: "child_a", p: "p-1207-001", d: null, q: null, k: null, h: null, e: 1_764_410_000 };
    expect(V.signedLink.check(base).issues).toEqual([]);
    expect(signedLinkIssues(base)).toEqual([]);
    expect(signedLinkIssues({ ...base, p: null })).toEqual(["ack token: p is required"]);
    expect(signedLinkIssues({ ...base, d: "d-1207-002" })).toEqual(["ack token: d must be null"]);
    expect(signedLinkIssues({ ...base, a: "incident", p: null, r: null })).toEqual([]);
    expect(signedLinkIssues({ ...base, a: "label", i: null, p: null, k: "deck-01" })).toEqual([]);
    expect(signedLinkIssues({ ...base, a: "phone", p: null, h: "ph-aunt01" })).toEqual([]);
    expect(LINK_ACTIONS).not.toContain("ask");
  });
});

describe("ledger kinds", () => {
  test("Break Glass payloads live under data.public or data.family and validate", () => {
    expect(BG_LEDGER_KINDS.every((k) => Object.hasOwn(LEDGER_PUBLIC_SCHEMAS, k))).toBe(true);
    const birth = { incident_id: "1207", sprite: "bgx-glass-d-1207", step: "egress_readback", attempt: 1, ms: 210, t_ms: 1650, ok: true, error: null };
    expect(validateLedgerData("birth", { public: birth })).toEqual([]);
    expect(validateLedgerData("birth", { family: birth })).toEqual([]);
    expect(validateLedgerData("birth", birth).length).toBeGreaterThan(0);
    expect(validateLedgerData("birth", { public: birth, family: birth }).length).toBeGreaterThan(0);
    expect(validateLedgerData("access", { public: ACCESS })).toEqual([]);
    expect(validateLedgerData("reap", { public: { sprite: "bgx-glass-r-spikeg", age_s: 7200, reason: "stray" } })).toEqual([]);
    expect(validateLedgerData("page", { public: { incident_id: null, page_id: "p-sys-001", role: "child_b", template_id: "lockout_alert", backend: "webphones", priority: 0, ms: 3, t_ms: 0, ok: true } })).toEqual([]);
    expect(ledgerScopeFor("real")).toBe("family");
    expect(ledgerScopeFor("drill")).toBe("family");
    expect(ledgerScopeFor("demo")).toBe("public");
    expect(ledgerScopeFor(null)).toBe("public");
    const scoped: unknown = ledgerData<"access">("family", ACCESS as never);
    expect(scoped).toEqual({ family: ACCESS });
  });

  test("a resolved incident row carries M2's box_writes_outside_window and M9's provider_bytes_out; v2 rows still validate", () => {
    const resolved = { incident_id: "1207", mode: "drill", event: "resolved", situation: "er_visit", t_ms: null, box_writes_outside_window: 0, provider_bytes_out: 0 };
    expect(validateLedgerData("incident", { family: resolved })).toEqual([]);
    expect(validateLedgerData("incident", { public: { ...resolved, mode: "demo", box_writes_outside_window: null, provider_bytes_out: null } })).toEqual([]);
    const { box_writes_outside_window: _b, provider_bytes_out: _p, ...opened } = { ...resolved, event: "opened" };
    expect(validateLedgerData("incident", { public: opened })).toEqual([]);
    expect(validateLedgerData("incident", { family: { ...resolved, box_writes_outside_window: -1 } }).length).toBe(1);
    expect(validateLedgerData("incident", { family: { ...resolved, provider_bytes_out: "0 B" } }).length).toBe(1);
  });
});

// --------------------------------------------------------------------------------------------
// Names, guards, backends, shelf, ids, display text
// --------------------------------------------------------------------------------------------

describe("names and the fleet guard", () => {
  test("glass names: real and drill share -r-, demos are -d-", () => {
    expect(glassName("real", "1207")).toBe("bgx-glass-r-1207");
    expect(glassName("drill", "1207")).toBe("bgx-glass-r-1207");
    expect(glassName("demo", "920001", 2)).toBe("bgx-glass-d-920001-2");
    expect(parseGlassName("bgx-glass-d-920001-2")).toEqual({ letter: "d", root: "Demo Family", incident_id: "920001", attempt: 2 });
    expect(parseGlassName("bgx-glass-r-1207")).toEqual({ letter: "r", root: "Family Binder", incident_id: "1207", attempt: 1 });
    expect(parseGlassName("bgx-desk")).toBeNull();
    expect(() => glassName("real", "12")).toThrow();
    expect(() => glassName("real", "1207", 10)).toThrow();
  });

  test("hg-dev: reads, the bg-desk tree and service, and the fixed desk probe only", () => {
    for (const op of ["destroy", "restore", "checkpoint", "policy_set", "create"] as const) expect(fleetOpAllowed("cli", "hg-dev", op).ok).toBe(false);
    for (const op of ["get", "policy_get"] as const) expect(fleetOpAllowed("door", "hg-dev", op).ok).toBe(true);
    for (const op of ["fs_read", "fs_write", "fs_list", "fs_delete"] as const) {
      expect(fleetOpAllowed("door", "hg-dev", op, { path: "/home/sprite/bg-desk/in/x.json" }).ok).toBe(true);
      expect(fleetOpAllowed("door", "hg-dev", op, { path: "/home/sprite/dev-w6/demo/canaries.json" }).ok).toBe(false);
      expect(fleetOpAllowed("door", "hg-dev", op).ok).toBe(false);
    }
    expect(fleetOpAllowed("door", "hg-dev", "fs_rename", { path: "/home/sprite/bg-desk/in/a.tmp", dest: "/home/sprite/bg-desk/in/a" }).ok).toBe(true);
    expect(fleetOpAllowed("door", "hg-dev", "fs_rename", { path: "/home/sprite/bg-desk/in/a.tmp", dest: "/home/sprite/a" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "fs_read", { path: "/home/sprite/bg-desk/../.ssh/id" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "exec", { argv: FIXED_COMMANDS.box_access.argv, env: { BG_BOX_CONN: CONN } }).ok).toBe(true);
    expect(fleetOpAllowed("door", "hg-dev", "exec", { argv: ["bash", "-c", "cat ~/dev-w6/demo/canaries.json"] }).ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "exec", { argv: FIXED_COMMANDS.dns_example.argv }).ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "service_stop", { service: "ollama" }).ok).toBe(false);
    expect(fleetOpAllowed("cli", "hg-dev", "service_put", { service: "ollama" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "service_put", { service: "bg-desk" }).ok).toBe(true);
  });

  test("glasses: lifecycle yes, checkpoints never, files only under their trees, fixed commands only", () => {
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "create").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "policy_set").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "destroy").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "checkpoint").ok).toBe(false);
    expect(fleetOpAllowed("cli", "bgx-glass-d-1207", "restore").ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "fs_write", { path: "/dev/shm/bg/in/incident.json" }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "fs_write", { path: "/home/sprite/bg/app/glass.js" }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "fs_read", { path: "/etc/shadow" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "fs_read", { path: "/dev/shm/bg/../../etc/shadow" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "fs_read", { path: "/dev/shm/bgx/evil" }).ok).toBe(false);
    for (const id of ["dns_example", "dns_registry", "raw_ip", "env_keys", "gateway_list", "box_delete", "ollama_ps", "binder_mount", "cpu_stat", "install_ollama"] as const) {
      expect({ id, ok: fleetOpAllowed("door", "bgx-glass-d-1207", "exec", { argv: FIXED_COMMANDS[id].argv }).ok }).toEqual({ id, ok: true });
    }
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "exec", { argv: ["bash", "-c", "cat /dev/shm/bg/binder/medical/dad.md"] }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "exec", { argv: FIXED_COMMANDS.install_ollama.argv }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-r-1207", "exec", { argv: FIXED_COMMANDS.dns_example.argv }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "exec", { argv: FIXED_COMMANDS.box_access.argv }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "exec", { argv: FIXED_COMMANDS.box_access.argv, env: { BG_BOX_CONN: "x; rm -rf /" } }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "exec", { argv: FIXED_COMMANDS.box_access.argv, env: { BG_BOX_CONN: CONN } }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "exec", { argv: FIXED_COMMANDS.dns_example.argv, env: { X: "1" } }).ok).toBe(false);
  });

  test("strays under bgx-glass- may only be read and deleted; other names are refused", () => {
    for (const name of ["bgx-glass-r-spikeg", "bgx-glass-x-1207", "bgx-glass-r-12"]) {
      expect(fleetOpAllowed("door", name, "get").ok).toBe(true);
      expect(fleetOpAllowed("door", name, "destroy").ok).toBe(true);
      expect(fleetOpAllowed("door", name, "exec", { argv: FIXED_COMMANDS.dns_example.argv }).ok).toBe(false);
      expect(fleetOpAllowed("door", name, "create").ok).toBe(false);
    }
    for (const name of ["hg-spike", "bgx-spike", "someone-else"]) expect(fleetOpAllowed("cli", name, "destroy").ok).toBe(false);
    expect(fleetOpAllowed("door", null, "list").ok).toBe(true);
    expect(fleetOpAllowed("door", null, "get").ok).toBe(false);
  });

  test("no privileges policy on a glass or on bg-door (I-25); bgx-desk gets it once from the CLI; service_get follows service_*", () => {
    expect(PRIVILEGES).toEqual({ noNewPrivileges: true });
    for (const actor of ["door", "cli"] as const) {
      for (const glass of ["bgx-glass-d-1207", "bgx-glass-r-1207-2"]) {
        const refused = fleetOpAllowed(actor, glass, "policy_set", { policy: "privileges" });
        expect(refused.ok ? "allowed" : refused.reason).toContain("no privileges policy on a glass");
        expect(fleetOpAllowed(actor, glass, "policy_set", { policy: "network" }).ok).toBe(true);
        expect(fleetOpAllowed(actor, glass, "policy_get", { policy: "privileges" }).ok).toBe(true);
      }
    }
    expect(fleetOpAllowed("cli", "bg-door", "policy_set", { policy: "privileges" }).ok).toBe(false);
    expect(fleetOpAllowed("cli", "bg-door", "policy_set", { policy: "network" }).ok).toBe(true);
    expect(fleetOpAllowed("cli", "bgx-desk", "policy_set", { policy: "privileges" }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-desk", "policy_set", { policy: "privileges" }).ok).toBe(false);
    expect(fleetOpAllowed("cli", "hg-dev", "policy_set", { policy: "network" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "hg-dev", "service_get", { service: "bg-desk" }).ok).toBe(true);
    expect(fleetOpAllowed("door", "hg-dev", "service_get", { service: "ollama" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-glass-d-1207", "service_get", { service: "glass" }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-glass-x-1207", "service_get", { service: "glass" }).ok).toBe(false);
  });

  test("each door reaps strays only in its own id range; nobody reaps test ids", () => {
    const now = new Date(AT);
    expect(incidentIdKind(nextIncidentId(null, now, "prod"))).toBe("prod");
    expect(incidentIdKind(nextIncidentId(null, now, "dev"))).toBe("dev");
    expect([incidentIdKind("1207"), incidentIdKind("799999"), incidentIdKind("990001")]).toEqual(["prod", "prod", "prod"]);
    expect([incidentIdKind("800000"), incidentIdKind("898999")]).toEqual(["dev", "dev"]);
    expect([incidentIdKind("910001"), incidentIdKind("970123")]).toEqual(["test", "test"]);
    expect([incidentIdKind("12"), incidentIdKind("spikeg"), incidentIdKind("1234567")]).toEqual([null, null, null]);
  });

  test("the door's deploy paths and the shelf push width", () => {
    expect(PATHS.door.bundle).toBe(`${PATHS.door.app}/door.js`);
    expect(PATHS.door.glassBundle).toBe(`${PATHS.door.app}/glass.js`);
    expect(PATHS.door.fakeSeed).toBe(`${PATHS.door.app}/binder.seed.json`);
    for (const path of [PATHS.door.bundle, PATHS.door.glassBundle, PATHS.door.fakeSeed]) expect(fleetOpAllowed("cli", "bg-door", "fs_write", { path }).ok).toBe(true);
    expect(SHELF_PUSH_STREAMS).toBe(8);
    expect(Math.ceil(chunkCount(2_497_280_480) / SHELF_PUSH_STREAMS)).toBe(19);
  });

  test("the desk and the door's own Sprite", () => {
    expect(fleetOpAllowed("door", "bgx-desk", "restore").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-desk", "destroy").ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-desk", "create").ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-desk", "policy_set").ok).toBe(false);
    expect(fleetOpAllowed("cli", "bgx-desk", "checkpoint").ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-desk", "fs_write", { path: "/home/sprite/bg-desk/in/x" }).ok).toBe(true);
    expect(fleetOpAllowed("cli", "bgx-desk", "fs_write", { path: "/root/x" }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bgx-desk", "exec", { argv: FIXED_COMMANDS.box_access.argv, env: { BG_BOX_CONN: CONN } }).ok).toBe(true);
    expect(fleetOpAllowed("door", "bgx-desk", "exec", { argv: ["bash", "-c", "env"] }).ok).toBe(false);
    expect(fleetOpAllowed("door", "bg-door", "exec").ok).toBe(false);
    expect(fleetOpAllowed("cli", "bg-door", "checkpoint").ok).toBe(true);
    expect(fleetOpAllowed("cli", "bg-door", "fs_write", { path: "/home/sprite/bg-door/state/usage.json" }).ok).toBe(true);
    expect(fleetOpAllowed("cli", "bg-door", "fs_read", { path: "/etc/passwd" }).ok).toBe(false);
  });

  test("fixed commands: exact argv, allowed place, validated env", () => {
    expect(execAllowed("glass", FIXED_COMMANDS.cpu_stat.argv).ok).toBe(true);
    expect(execAllowed("desk", FIXED_COMMANDS.cpu_stat.argv).ok).toBe(false);
    expect(execAllowed("glass", [...FIXED_COMMANDS.cpu_stat.argv, "/etc/shadow"]).ok).toBe(false);
    expect(execAllowed("desk", FIXED_COMMANDS.box_access.argv, { BG_BOX_CONN: CONN }).ok).toBe(true);
    for (const check of PROOF_CHECKS) {
      const def = PROOFS[check];
      if (def.where === "door") expect(def.command).toBeNull();
      else expect(FIXED_COMMANDS[def.command!].where).toContain(def.where);
    }
    const script = FIXED_COMMANDS.box_access.argv[2]!;
    expect(script).toContain('"https://api.sprites.dev/v1/gateway/box/$BG_BOX_CONN/2.0/users/me"');
    expect(script).toContain('echo "status=$code"');
    expect(script).not.toContain("login");
  });

  test("gateway_list prints the providers of `connections` only, never the catalogue, and fails loudly (I-7)", () => {
    const cmd = FIXED_COMMANDS.gateway_list;
    expect(cmd.argv.slice(0, 2)).toEqual([PATHS.bun, "-e"]);
    expect(execAllowed("glass", cmd.argv).ok).toBe(true);
    expect(execAllowed("desk", cmd.argv).ok).toBe(false);
    // Run the exact script under this Bun with fetch replaced. The bodies are synthetic; only their shape is measured
    // ({available, connections}: the 57-entry catalogue and the Sprite's own connections, 2026-11-29 09:28 UTC).
    const dir = mkdtempSync(join(tmpdir(), "bg-gateway-list-"));
    try {
      const mock = join(dir, "mock-fetch.ts");
      writeFileSync(mock, "globalThis.fetch = (async () => new Response(process.env.MOCK_BODY ?? '', { status: Number(process.env.MOCK_STATUS) })) as typeof fetch;\n");
      const run = (body: string, status = 200) => {
        const p = Bun.spawnSync([process.execPath, "--preload", mock, "-e", cmd.argv[2]!], { env: { ...process.env, MOCK_BODY: body, MOCK_STATUS: String(status) } });
        return { out: p.stdout.toString(), code: p.exitCode };
      };
      const available = ["agentmail", "anthropic", "apify", "box", "ollama", "pinecone"].map((provider) => ({ provider, name: provider }));
      const body = (connections: unknown) => JSON.stringify({ available, connections });
      expect(run(body([]))).toEqual({ out: "", code: 0 });
      expect(run(body(null))).toEqual({ out: "", code: 0 });
      expect(run(body([{ provider: "box", id: "a" }, { provider: "box", id: "b" }]))).toEqual({ out: '"provider":"box"\n', code: 0 });
      expect(run(body([{ provider: "pinecone" }, { provider: "anthropic" }]))).toEqual({ out: '"provider":"anthropic"\n"provider":"pinecone"\n', code: 0 });
      expect(run(body([{ provider: 'box","provider":"apify' }])).out).toBe('"provider":"box\\",\\"provider\\":\\"apify"\n');
      expect(run(body({ box: 1 }))).toEqual({ out: "connections is not a list\n", code: 1 });
      expect(run('{"error":"sprite is missing required labels"}', 403)).toEqual({ out: "status=403\n", code: 1 });
      expect(run("<html>").code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tokens and connector policies: never from the door, never in dev, reads only without approval", () => {
    const dev = { mode: "dev", approved: false } as const;
    expect(adminCallAllowed("cli", "POST", "/v1/tokens", dev).ok).toBe(false);
    expect(adminCallAllowed("cli", "PATCH", "/v1/oauth/connections/abc", dev).ok).toBe(false);
    expect(adminCallAllowed("cli", "POST", "/v1/tokens", { mode: "prod", approved: false }).ok).toBe(false);
    expect(adminCallAllowed("cli", "POST", "/v1/tokens", { mode: "prod", approved: true }).ok).toBe(true);
    expect(adminCallAllowed("cli", "GET", "/v1/oauth/connections/abc/usage", dev).ok).toBe(true);
    expect(adminCallAllowed("door", "GET", "/v1/tokens", { mode: "prod", approved: true }).ok).toBe(false);
    expect(adminCallAllowed("door", "POST", "/v1/sprites", dev).ok).toBe(true);
    expect(adminCallAllowed("cli", "GET", "/v1/tokensx", dev).ok).toBe(true);
  });

  test("egress read-back", () => {
    expect(networkPolicyMatches({ rules: GLASS_EGRESS.map((r) => ({ ...r, extra: 1 })) }, GLASS_EGRESS)).toBe(true);
    expect(networkPolicyMatches({ rules: [...GLASS_EGRESS].reverse() }, GLASS_EGRESS)).toBe(false);
    expect(networkPolicyMatches({ rules: [] }, GLASS_EGRESS)).toBe(false);
    expect(networkPolicyMatches(null, GLASS_EGRESS)).toBe(false);
  });

  test("backends from env default to the mode's preset; a token door can never use hg-dev as its desk", () => {
    expect(backendsFromEnv({})).toEqual({ ...DEV_PRESET });
    expect(backendsFromEnv({ BG_MODE: "prod" })).toEqual({ ...PROD_PRESET });
    expect(PROD_PRESET.desk).toBe("bgx-desk");
    expect(backendsFromEnv({ BG_BOX: "gateway", BG_DESK: "local:/tmp/desk", BG_LINK: "live" })).toEqual({ ...DEV_PRESET, box: "gateway", desk: "local:/tmp/desk", link: "live" });
    expect(() => backendsFromEnv({ BG_MODE: "prod", BG_DESK: "hg-dev" })).toThrow("needs BG_TRANSPORT=cli");
    expect(backendsFromEnv({ BG_MODE: "prod", BG_DESK: "hg-dev", BG_TRANSPORT: "cli" }).desk).toBe("hg-dev");
    expect(() => backendsFromEnv({ BG_PAGER: "sms" })).toThrow("BG_PAGER=sms");
    expect(() => backendsFromEnv({ BG_DESK: "hg-spike" })).toThrow();
    expect(() => backendsFromEnv({ BG_MODE: "staging" })).toThrow();
    expect(parseBoxConnections(undefined)).toEqual({ binder: null, demo: null });
    expect(parseBoxConnections(`binder=${CONN},demo=x4_359s-8i77-AU6UNubeA`)).toEqual({ binder: CONN, demo: "x4_359s-8i77-AU6UNubeA" });
    expect(() => parseBoxConnections("binder=x y")).toThrow();
  });

  test("services always run hardened (the privileges policy does not reach services)", () => {
    const def = hardenedService("bun", ["run", "/home/sprite/bg/app/glass.js", "serve"], { env: { BG_MODE: "dev" } });
    expect(def).toEqual({
      cmd: "setpriv",
      args: ["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "bun", "run", "/home/sprite/bg/app/glass.js", "serve"],
      needs: [],
      env: { BG_MODE: "dev" },
    });
    expect(isHardened(def)).toBe(true);
    expect(hardenedService("bun", ["run", "door.js"], { http_port: 8080 }).http_port).toBe(8080);
    expect(() => hardenedService("bun", [], { http_port: 0 })).toThrow();
    expect(isHardened({ cmd: "bun", args: ["run", "x.js"], needs: [] })).toBe(false);
    expect(isHardened({ cmd: "setpriv", args: ["--no-new-privs"], needs: [] })).toBe(false);
    expect(() => hardenedService("--no-new-privs", [])).toThrow();
    expect(SERVICE_LOG_WINDOW).toBe("1ms");
  });

  test("shelf chunks", () => {
    expect(chunkName("models/blobs/sha256-ab", 7)).toBe("models/blobs/sha256-ab.part0007");
    expect(chunkCount(0)).toBe(0);
    expect(chunkCount(16 * 1024 * 1024)).toBe(1);
    expect(chunkCount(2_497_280_480)).toBe(149);
  });

  test("incident ids never repeat after a lost ops.db, and dev, prod and test ids never collide", () => {
    const now = new Date(AT); // 487 minutes after 2026-11-29T00:00Z
    expect(nextIncidentId(null, now, "prod")).toBe("1488");
    expect(nextIncidentId("1500", now, "prod")).toBe("1501");
    expect(nextIncidentId("1100", now, "prod")).toBe("1488");
    expect(nextIncidentId("1500", now, "dev")).toBe("800487");
    expect(nextIncidentId("800600", now, "dev")).toBe("800601");
    expect(nextIncidentId("800600", now, "prod")).toBe("1488");
    for (const id of [nextIncidentId(null, now, "prod"), nextIncidentId(null, now, "dev")]) {
      expect(TEST_INCIDENT_RE.test(id)).toBe(false);
      expect(() => glassName("demo", id)).not.toThrow();
    }
    expect(DEV_INCIDENT_RE.test(nextIncidentId(null, now, "dev"))).toBe(true);
    expect(DEV_INCIDENT_RE.test(nextIncidentId(null, now, "prod"))).toBe(false);
  });

  test("display text: control characters, angle brackets and length are made safe for display fields", () => {
    expect(displayText(";; ->>HEADER<<- status: REFUSED\n", 200)).toBe(";; -››HEADER‹‹- status: REFUSED");
    expect(displayText("", 10)).toBe("-");
    expect(displayText("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
    const long = coreValidate({ type: "string", enum: ["pharmacy_24h", "parking", "cafeteria_hours", "visiting_hours", "er_wait", "hotel_near", "pet_boarding", "dog_walker", "taxi", "rideshare_pickup", "ev_charging", "atm", "grocery_24h", "food_delivery", "laundromat", "phone_charger", "wheelchair_rental", "medical_supply", "urgent_care", "chapel", "interpreter_service", "notary", "locksmith", "childcare_dropin"] }, "x");
    const issues = sanitizeIssues([...long, "pattern ^[^<>]+$ failed", ...Array.from({ length: 30 }, (_, i) => `issue ${i}`)]);
    expect(issues.length).toBe(20);
    expect(issues.every((i) => i.length <= 300 && !/[<>\u0000-\u001F]/.test(i))).toBe(true);
    const crossing = { at: AT, incident_id: "1207", from: "glass", to: "desk", kind: "needs", seq: 1, bytes: 412, fields: [], sha256: SHA("7"), verdict: "reject", issues };
    expect(validateApi("AirlockCrossing", crossing)).toEqual([]);
  });
});

describe("ports", () => {
  test("both Box backends throw the same error classes (§4.3), so instanceof works whichever one the glass holds", () => {
    const stale = new BoxStaleWriteError("7033", "e1", "e2");
    expect(stale).toBeInstanceOf(Error);
    expect({ name: stale.name, status: stale.status, fileId: stale.fileId, expected: stale.expectedEtag, current: stale.currentEtag }).toEqual({
      name: "BoxStaleWriteError",
      status: 412,
      fileId: "7033",
      expected: "e1",
      current: "e2",
    });
    expect(new BoxStaleWriteError("7033", "e1").message).toBe("Box file 7033 changed since etag e1; nothing was written");
    expect(new BoxStaleWriteError("7033", "e1").currentEtag).toBeNull();
    const others = [new BoxNotFoundError("Box file 7033"), new BoxConflictError('"plan.md" is a file, not a folder')];
    expect(others.map((e) => [e.name, e.status, e instanceof Error])).toEqual([
      ["BoxNotFoundError", 404, true],
      ["BoxConflictError", 409, true],
    ]);
    expect(others[0]!.message).toBe("Box file 7033 not found");
  });
});

// --------------------------------------------------------------------------------------------
// Trust boundaries, statically: what each process may import (enforced as builders add code)
// --------------------------------------------------------------------------------------------

const ROOT = normalize(join(dirname(new URL(import.meta.url).pathname), ".."));
const BOUNDARIES: Array<{ dir: string; forbid: string[]; why: string }> = [
  {
    dir: "src/door",
    forbid: ["src/partners/anthropic", "src/partners/ollama", "src/partners/jev", "src/partners/pinecone", "src/partners/apify", "src/partners/box", "src/partners/link", "src/glass", "src/desk", "src/demo/fakebox"],
    why: "the door runs no model, never touches Box, and reaches the glass and desk only through files",
  },
  {
    dir: "src/glass",
    forbid: ["src/partners/anthropic", "src/partners/jev", "src/partners/pinecone", "src/partners/apify", "src/partners/link", "src/door", "src/desk", "src/core/fleet"],
    why: "the glass reads Dad and may talk only to Box and its local model; it holds no Sprites transport",
  },
  { dir: "src/glass/ersheet.ts", forbid: ["src/partners/ollama", "src/glass/model"], why: "no model text on the ER sheet" },
  { dir: "src/desk", forbid: ["src/partners/box", "src/glass", "src/door", "src/demo", "src/core/fleet"], why: "the desk never touches the binder, demo data or the fleet" },
  {
    dir: "src/shared",
    forbid: ["src/partners/anthropic", "src/partners/ollama", "src/partners/pinecone", "src/partners/apify", "src/partners/box", "src/partners/link", "src/core/gateway", "src/core/fleet", "src/door", "src/glass", "src/desk"],
    why: "shared contracts and airlock-io depend on nothing that calls out",
  },
];

function sourceFiles(rel: string): string[] {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  return readdirSync(abs, { recursive: true })
    .map((f) => join(abs, String(f)))
    .filter((f) => /\.(ts|js|mjs)$/.test(f) && statSync(f).isFile());
}
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const specs = [...text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]!);
  return specs.filter((s) => s.startsWith(".")).map((s) => relative(ROOT, normalize(join(dirname(file), s))).replace(/\.(ts|js)$/, ""));
}

describe("trust boundaries (static)", () => {
  for (const rule of BOUNDARIES) {
    test(`${rule.dir}: ${rule.why}`, () => {
      const offending: string[] = [];
      for (const file of sourceFiles(rule.dir)) {
        for (const imp of importsOf(file)) if (rule.forbid.some((f) => imp === f || imp.startsWith(`${f}/`))) offending.push(`${relative(ROOT, file)} imports ${imp}`);
      }
      expect(offending).toEqual([]);
    });
  }

  test("the glass never calls a cloud model", () => {
    const offending = sourceFiles("src/glass").filter((f) => /\b(cloudChat|privateChat)\s*\(/.test(readFileSync(f, "utf8")));
    expect(offending.map((f) => relative(ROOT, f))).toEqual([]);
  });

  test("nobody hand-rolls the airlock file protocol: envelope names are built only by contracts and airlock-io", () => {
    const offending: string[] = [];
    for (const dir of ["src/door", "src/glass", "src/desk"]) {
      for (const f of sourceFiles(dir)) if (/ENVELOPE_FILE_RE|envelopeFileName\s*\(/.test(readFileSync(f, "utf8"))) offending.push(relative(ROOT, f));
    }
    expect(offending).toEqual([]);
  });
});

// --------------------------------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------------------------------

/** Every single-point leak attempt on an airlock-grade body. */
function mutate(body: unknown): Array<{ at: string; body: unknown }> {
  const out: Array<{ at: string; body: unknown }> = [];
  const visit = (node: unknown, path: Array<string | number>) => {
    const at = `$.${path.join(".")}`;
    if (typeof node === "string") out.push({ at, body: setAt(body, path, MEDICAL) });
    else if (Array.isArray(node)) {
      if (node.length && node.every((x) => typeof x === "string")) out.push({ at: `${at}[+]`, body: setAt(body, path, [...node, MEDICAL]) });
      node.forEach((x, i) => visit(x, [...path, i]));
    } else if (node !== null && typeof node === "object") {
      out.push({ at: `${at}.note`, body: setAt(body, path, { ...(node as object), note: MEDICAL }) });
      for (const [k, v] of Object.entries(node)) visit(v, [...path, k]);
    }
  };
  visit(body, []);
  return out;
}
function setAt(root: unknown, path: Array<string | number>, value: unknown): unknown {
  if (path.length === 0) return value;
  const copy = clone(root) as Record<string | number, unknown>;
  let cur = copy;
  for (const p of path.slice(0, -1)) cur = cur[p] as Record<string | number, unknown>;
  cur[path[path.length - 1]!] = value;
  return copy;
}
