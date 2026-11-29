/**
 * Fake door (W4): serves the real UI and plays a scripted Demo Family incident as valid UiEvents and valid API
 * responses, so the pages and W7's beat checker can be built without the door. SYNTHETIC: every row, page, probe and
 * number here is scripted, nothing is measured, and a banner says so on every run.
 *
 *   bun run src/ui/fake-door.ts [--port 8090] [--speed 1] [--setup B|A] [--auto on|off]
 *   bun run src/ui/fake-door.ts --record site/replays/synthetic.json   # one demo (about 35 s), saved as a ReplayFile
 *
 *   --speed N   play the script N times faster
 *   --setup B   (default) the laptop door ("laptop: not a Sprite"), the desk on hg-dev, the model shelf off
 *   --setup A   bg-door (403 from the gateway), bgx-desk, the shelf pushed (Ask works)
 *   --auto off  play only the door's own steps; acks, verdicts, the Ada edit and resolve wait for the API
 *
 * POST /api/demo (demo PIN 4242) starts a public demo. POST /api/scan with the capability and PIN printed at start opens
 * a drill on audience incident:<id>, visible only with its token (/drill#t=<token>), as I-27 requires; it preempts a
 * running demo, as the door does. One incident runs at a time.
 *
 * GET /dev/links?token=<session token> (fake door only) lists the signed links a phone would get for that incident's
 * pages (/a, /q, /i) and a label link (/label), so the confirm, info and label pages can be tried by hand.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../core/ledger.ts";
import { validate } from "../core/schema.ts";
import {
  DIAL,
  LINK_TTL_S,
  METRICS_REPORT_SCHEMA,
  PAGE_TEMPLATES,
  PHONE_TRANSITIONS,
  PROOFS,
  audienceFor,
  canTransition,
  glassName,
  ledgerData,
  ledgerScopeFor,
  localTime,
  nextIncidentId,
  renderEventText,
  renderPageCopy,
  sanitizeIssues,
  validateApi,
  wilsonLowerBound,
  type AccessRow,
  type AirlockCrossing,
  type ApiErrorCode,
  type ApiSchemaName,
  type Bill,
  type ComputerRow,
  type DecisionRecord,
  type EventType,
  type FakeEditId,
  type GlassStatus,
  type IncidentMode,
  type IncidentState,
  type IncidentSummary,
  type IncidentView,
  type DeckView,
  type JevState,
  type LessonsStored,
  type LinkAction,
  type LogisticsAnswer,
  type MetricsReport,
  type NeedKind,
  type PageSlots,
  type PageView,
  type PhoneRow,
  type PhoneState,
  type PostmortemReady,
  type ProofCheck,
  type ProofResult,
  type RenderContext,
  type ReplayFile,
  type RoleId,
  type SignedLinkPayload,
  type TemplateId,
  type TimelineEvent,
  type UiAudience,
  type UiEvent,
  type UiEventPayloads,
  type UiEventType,
  type UiViewer,
} from "../shared/contracts.ts";
import { emit, startServer } from "./server.ts";

export const SYNTHETIC_BANNER = "Fake door: a scripted demo with synthetic data. Nothing on this page is measured.";
const DEMO_PIN = "4242";
const TZ = "America/Chicago";
const SUBJECT = "Dad";
const HOSPITAL = "hosp_02";
const AGENT_NAME = "Break Glass (agent)";
const GATEWAY_403 = "sprite name must start with 'bgx-glass-'";
const SHELF_CHUNKS = 149;
/** The fake family's desk namespace (drills), and the demo's. */
const FAMILY_NAMESPACE = "fam-fake01";
/** How often the synthetic banner is repeated on the public stream, so a viewer who arrives late still sees it. */
const BANNER_EVERY_MS = 5000;

type Setup = "A" | "B";
export interface FakeDoorOptions {
  port?: number;
  speed?: number;
  setup?: Setup;
  auto?: boolean;
  /** Repeat the synthetic banner this often (ms). */
  bannerEveryMs?: number;
}
export interface FakeDoor {
  url: string;
  /** The fake family's fridge-card capability and PIN, for POST /api/scan (a drill). */
  capability: string;
  pin: string;
  demoPin: string;
  /** Scripted events or responses that failed validation (expected: none). */
  failures: string[];
  /** Resolves when no incident script is running. */
  settled(): Promise<void>;
  /** How many labels each accepted POST /api/labels carried. */
  labelsReceived: readonly number[];
  stop(): void;
}

interface Member {
  role: RoleId;
  name: string;
  rank: number | null;
  phone_id: string;
}
/** A door-made Yes/No (an action page such as pet_care): d-<id>-9NN, answered by the role it went to. */
interface DoorAsk {
  role: RoleId;
  step: DecisionRecord["step"];
}
/** SYNTHETIC: the Demo Family (fictional people). */
const MEMBERS: readonly Member[] = [
  { role: "child_b", name: "Ben", rank: 1, phone_id: "ph-ben001" },
  { role: "child_a", name: "Ada", rank: 2, phone_id: "ph-ada001" },
  { role: "spouse", name: "Mom", rank: 3, phone_id: "ph-mom001" },
  { role: "aunt", name: "Aunt Rosa", rank: null, phone_id: "ph-aunt01" },
];
const ROLES = new Map(MEMBERS.map((m) => [m.role, m.name]));
const PLACES = new Map([
  ["home", "Home"],
  [HOSPITAL, "Northwestern Memorial ER"],
]);

interface Incident {
  summary: IncidentSummary;
  audience: UiAudience;
  token: string;
  glass: ComputerRow | null;
  glassStatus: GlassStatus | null;
  phones: Map<string, PhoneRow>;
  pages: PageView[];
  decisions: DecisionRecord[];
  timeline: IncidentView["timeline"];
  airlock: AirlockCrossing[];
  access: AccessRow[];
  proofs: ProofResult[];
  answers: IncidentView["answers"];
  logistics: Map<string, LogisticsAnswer>;
  replay: UiEvent[];
  onCall: RoleId[];
  answered: Set<string>;
  doorAsks: Map<string, DoorAsk>;
  postmortem: PostmortemReady | null;
  lessons: LessonsStored | null;
  timers: Array<ReturnType<typeof setTimeout>>;
  n: { page: number; event: number; query: number; q: number; seq: number; door: number };
  openedMs: number;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const round3 = (x: number) => Math.round(x * 1000) / 1000;
const pad = (n: number, w = 3) => String(n).padStart(w, "0");

/** The demo's seven decisions: one graduated AUTO, one plan fact, the unsure band, the honest "not graduated", T3, money, a skip. */
export function demoDecisions(id: string): DecisionRecord[] {
  const d = (n: number) => `d-${id}-${pad(n)}`;
  const judgment = (step: string) => ({ state_hash: sha(`state:${id}`), spec_hash: sha(`spec:${step}`), model: "fixtures" });
  const stats = (n: number, k: number, drill_n = 0, drill_k = 0) => ({ n, k, lb95: round3(wilsonLowerBound(k, n)), tau: DIAL.tau, drill_n, drill_k });
  const base = { on_yes: null, stats: null, judgment: null, query_id: null, lesson_ids: [] };
  return [
    { ...base, decision_id: d(1), step: "notify_relative", tier: "T1", p: 0.93, decision: "auto", reason: "graduated", template_id: "notify_relative", slots: { place: HOSPITAL, with_role: "child_a" }, to: ["aunt"], stats: stats(70, 68), judgment: judgment("notify_relative") },
    { ...base, decision_id: d(2), step: "pharmacy_lookup", tier: "T1", p: null, decision: "auto", reason: "plan_fact", template_id: "logistics_ready", slots: { need: "pharmacy_24h", place: HOSPITAL }, to: ["child_a"], query_id: `l-${id}-001` },
    { ...base, decision_id: d(3), step: "pet_care", tier: "T2", p: 0.55, decision: "ask", reason: "unsure_band", template_id: "ask_yes_no", slots: { step: "pet_care" }, to: ["child_b"], on_yes: { template_id: "pet_care", slots: { time: "07:30" }, to: ["spouse"] }, stats: stats(4, 3, 1, 1), judgment: judgment("pet_care") },
    { ...base, decision_id: d(4), step: "overnight_bag", tier: "T2", p: 0.91, decision: "ask", reason: "not_graduated", template_id: "ask_yes_no", slots: { step: "overnight_bag" }, to: ["child_b"], on_yes: { template_id: "overnight_bag", slots: { place: HOSPITAL }, to: ["spouse"] }, stats: stats(12, 12), judgment: judgment("overnight_bag") },
    { ...base, decision_id: d(5), step: "tell_employer", tier: "T3", p: null, decision: "ask", reason: "always_ask", template_id: "ask_yes_no", slots: { step: "tell_employer" }, to: ["child_b"], on_yes: { template_id: "reminder", slots: { step: "tell_employer" }, to: ["child_b"] } },
    { ...base, decision_id: d(6), step: "hotel_for_relative", tier: "TM", p: 0.62, decision: "ask", reason: "money", template_id: "money_ask", slots: { role: "aunt", amount_usd: 180 }, to: ["child_b"], judgment: judgment("hotel_for_relative") },
    { ...base, decision_id: d(7), step: "school_pickup", tier: "T2", p: null, decision: "skip", reason: "not_needed", template_id: null, slots: {}, to: [] },
  ];
}

function pharmacyAnswer(queryId: string, need: NeedKind, place: string, source: "memory" | "live", latencyMs: number): LogisticsAnswer {
  const fetched = Date.now() - 3 * 86_400_000;
  return {
    query_id: queryId,
    need,
    place,
    kind: "places",
    source,
    latency_ms: latencyMs,
    cost_usd: source === "live" ? 0.004 : 0,
    answer: {
      name: "Lakeshore 24-hour pharmacy (synthetic)",
      address: "100 Example Ave, Chicago (synthetic)",
      open_now: true,
      hours_today: "Open 24 hours",
      distance_km: 0.6,
      source_url: "https://example.org/synthetic/pharmacy",
      run_id: source === "live" ? "SYNTHrun0001" : null,
      dataset_id: source === "live" ? "SYNTHdata001" : null,
      fetched_at: iso(fetched),
      valid_to: iso(fetched + 30 * 86_400_000),
    },
    actor: "scraperlink/google-maps-scraper",
    recipe: { successes: 3, tries: 3, usd_per_answer: 0.004 },
    candidates: [
      { actor: "scraperlink/google-maps-scraper", score: 0.91, feasible: true, note: "Maps places with hours; fits the $0.10 cap" },
      { actor: "compass/crawler-google-places", score: 0.88, feasible: false, note: "Minimum charge is above our cap" },
    ],
  };
}

/** A synthetic metrics report (every record synthetic: true), so the charts have something to draw. */
export function syntheticMetrics(): MetricsReport {
  const at = iso();
  const rec = (id: MetricsReport["records"][number]["id"], key: string, label: string, value: number, unit: MetricsReport["records"][number]["unit"], n: number | null, p50: number | null, p95: number | null) => ({
    id,
    key,
    label,
    value,
    unit,
    n,
    p50,
    p95,
    source: "fake door (scripted)",
    measured_at: at,
    synthetic: true,
    note: "synthetic: fake door",
  });
  return {
    v: 1,
    generated_at: at,
    git_sha: null,
    records: [
      rec("M1", "m1.pin_to_first_page_s", "PIN → first page accepted", 0.4, "s", 12, 0.4, 0.7),
      rec("M1", "m1.pin_to_er_sheet_s", "PIN → ER sheet written", 6.2, "s", 12, 6.2, 9.8),
      rec("M1", "m1.delete_to_404_ms", "Resolve: DELETE → GET 404", 500, "ms", 12, 500, 710),
      rec("M8", "m8.margin.dense", "Dense index (bg-city-dense)", 0.967, "ratio", 20, null, null),
      rec("M8", "m8.margin.sparse", "Sparse index (bg-city-sparse)", 0.718, "ratio", 20, null, null),
      rec("M9", "m9.glass_out_bytes", "Bytes that crossed the airlock out of the glass", 2140, "bytes", 12, null, null),
      rec("M9", "m9.provider_bytes_out", "Bytes from the glass to model providers", 0, "bytes", 12, null, null),
    ],
  };
}

/** SYNTHETIC: a five-item label deck for the blind label page (no p is ever served). */
export function syntheticDeck(): DeckView {
  const state = (local_time: string, weekday: JevState["weekday"], overnight: boolean): JevState => ({
    situation: "er_visit",
    local_time,
    weekday,
    on_call: ["child_b", "child_a", "spouse"],
    notify: ["aunt"],
    place: HOSPITAL,
    needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: overnight, pharmacy_tonight: true, parking: false, hotel_for: null },
  });
  const items: DeckView["items"] = [
    { item_id: "i-01-001", step: "notify_relative", state: state("02:07", "Sun", false) },
    { item_id: "i-01-002", step: "notify_relative", state: state("19:30", "Tue", true) },
    { item_id: "i-01-003", step: "notify_relative", state: state("23:55", "Fri", false) },
    { item_id: "i-01-004", step: "notify_relative", state: state("06:10", "Mon", true) },
    { item_id: "i-01-005", step: "notify_relative", state: state("14:20", "Sat", false) },
  ];
  return { deck_id: "deck-01", purpose: "graduation", items };
}

/** The scan page may live on another origin (GitHub Pages): like a dev door, the fake door allows any (BUILD_SPEC §3.7). */
const SCAN_CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" };
function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(SCAN_CORS)) res.headers.set(k, v);
  return res;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
/** Shared by every fake door in the process, so two of them (tests) never reuse an incident id. */
let lastIncidentId: string | null = null;
/** Resolved runs in this process: the second one supersedes the first one's lessons, as re-upserting does on the desk. */
let resolvedRuns = 0;

export function startFakeDoor({ port = 8090, speed = 1, setup = "B", auto = true, bannerEveryMs = BANNER_EVERY_MS }: FakeDoorOptions = {}): FakeDoor {
  process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-fake-door-"));
  const key = randomBytes(32);
  const capability = b64u(randomBytes(16)).slice(0, 22);
  const pin = "2580";
  const failures: string[] = [];
  const incidents = new Map<string, Incident>();
  let live: Incident | null = null;
  const joined = new Map<string, { row: PhoneRow; incident_id: string }>();
  const at = (ms: number) => Math.max(0, Math.round(ms / speed));
  /** Incident-less logistics answers (query ids l-0000-NNN, the door's scope for queries with no incident). */
  const looseAnswers = new Map<string, LogisticsAnswer>();
  let looseQueries = 0;
  const deck = syntheticDeck();
  const labelsReceived: number[] = [];

  const door: ComputerRow =
    setup === "A"
      ? { name: "bg-door", role: "door", host: "sprite", state: "asleep", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "gateway_only", cost_usd: null }
      : { name: "laptop", role: "door", host: "laptop", state: "awake", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null };
  const desk: ComputerRow =
    setup === "A"
      ? { name: "bgx-desk", role: "desk", host: "sprite", state: "asleep", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "gateway_and_apify", cost_usd: null }
      : { name: "hg-dev", role: "desk", host: "sprite", state: "awake", incident_id: null, born_at: null, gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null };
  const fixed = { door, desk };

  // ---- tokens (same format as the door's: base64url(JSON).base64url(HMAC-SHA256)) ----
  function mint(a: LinkAction, ids: Partial<Omit<SignedLinkPayload, "a" | "e">>): string {
    const p: SignedLinkPayload = { i: null, r: null, p: null, d: null, q: null, k: null, h: null, ...ids, a, e: Math.floor(Date.now() / 1000) + LINK_TTL_S[a] };
    const body = b64u(JSON.stringify(p));
    return `${body}.${b64u(createHmac("sha256", key).update(body).digest())}`;
  }
  function verify(token: string | null, actions: readonly LinkAction[]): SignedLinkPayload | null {
    const [body, mac, extra] = (token ?? "").split(".");
    if (!body || !mac || extra !== undefined) return null;
    const want = createHmac("sha256", key).update(body).digest();
    const got = Buffer.from(mac, "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as SignedLinkPayload;
    return actions.includes(p.a) && p.e * 1000 > Date.now() ? p : null;
  }

  // ---- emitting ----
  function say<K extends UiEventType>(inc: Incident | null, type: K, payload: UiEventPayloads[K], audience: UiAudience = inc?.audience ?? "public") {
    if (!emit(type, payload as unknown as Record<string, unknown>, audience)) {
      failures.push(`${type} event`);
      return;
    }
    if (inc && inc.summary.mode === "demo" && audience === "public") inc.replay.push({ type, t: Date.now(), ...payload } as UiEvent);
  }
  const ctx = (inc: Incident): RenderContext => ({ mode: inc.summary.mode, tz: TZ, subject_label: SUBJECT, incident_id: inc.summary.incident_id, roles: ROLES, places: PLACES });

  function setIncident(inc: Incident, state: IncidentState, extra: Partial<IncidentSummary> = {}) {
    inc.summary = { ...inc.summary, ...extra, state };
    say(inc, "incident", { incident: inc.summary });
  }
  function setComputer(inc: Incident | null, row: ComputerRow, audience: UiAudience = "public") {
    say(inc, "computer", { row }, audience);
  }
  function setGlass(inc: Incident, patch: Partial<ComputerRow>) {
    if (!inc.glass) return;
    inc.glass = { ...inc.glass, ...patch };
    setComputer(inc, inc.glass, inc.audience);
  }
  function setPhone(inc: Incident, role: RoleId, state: PhoneState, patch: Partial<PhoneRow> = {}) {
    const m = MEMBERS.find((x) => x.role === role)!;
    const cur = inc.phones.get(m.phone_id)!;
    if (!canTransition(PHONE_TRANSITIONS, cur.state, state)) return;
    const row = { ...cur, ...patch, state };
    inc.phones.set(m.phone_id, row);
    say(inc, "phone", { row });
  }
  function line(inc: Incident, type: EventType, fields: Omit<TimelineEvent, "n" | "type" | "at"> = {}) {
    const event: TimelineEvent = { n: ++inc.n.event, type, at: iso(), ...fields };
    const text = renderEventText(event, ctx(inc));
    inc.timeline.push({ event, text });
    say(inc, "timeline", { incident_id: inc.summary.incident_id, event, text });
  }
  /** Send one page. A template with Yes/No links needs the decision they answer (as the door's page sender does). */
  function page(inc: Incident, role: RoleId, template_id: TemplateId, slots: PageSlots, decision_id: string | null = null): PageView {
    const yesNo = PAGE_TEMPLATES[template_id].text.includes("{yes_url}");
    if (yesNo !== (decision_id !== null)) throw new Error(`fake door: ${template_id} ${yesNo ? "needs" : "takes no"} decision id`);
    const p: PageView = {
      page_id: `p-${inc.summary.incident_id}-${pad(++inc.n.page)}`,
      incident_id: inc.summary.incident_id,
      role,
      template_id,
      text: renderPageCopy(template_id, slots, ctx(inc)),
      backend: "webphones",
      priority: 0,
      drill: inc.summary.mode !== "real",
      sent_at: iso(),
      acked_at: null,
      escalated: false,
      decision_id,
    };
    inc.pages.push(p);
    say(inc, "page", { page: p });
    for (const j of joined.values()) if (j.row.role === role && j.incident_id === inc.summary.incident_id) say(null, "page", { page: p }, `phone:${j.row.phone_id}`);
    if (PAGE_TEMPLATES[template_id].ack) setPhone(inc, role, "ringing", { page_id: p.page_id, rang_at: p.sent_at, acked_at: null });
    return p;
  }
  function probe(inc: Incident, caller: AccessRow["caller"], phase: AccessRow["phase"]) {
    const row: AccessRow =
      caller === "glass"
        ? { incident_id: inc.summary.incident_id, caller, sprite: inc.glass!.name, phase, status: 200, body: AGENT_NAME, at: iso() }
        : caller === "desk"
          ? { incident_id: inc.summary.incident_id, caller, sprite: desk.name, phase, status: 403, body: GATEWAY_403, at: iso() }
          : setup === "A"
            ? { incident_id: inc.summary.incident_id, caller, sprite: door.name, phase, status: 403, body: GATEWAY_403, at: iso() }
            : { incident_id: inc.summary.incident_id, caller, sprite: null, phase, status: 0, body: "laptop: not a Sprite", at: iso() };
    inc.access.push(row);
    say(inc, "access", { row });
    if (caller === "door" || caller === "desk") {
      const fixedRow = caller === "door" ? fixed.door : fixed.desk;
      Object.assign(fixedRow, { box_status: row.status, can_read: "nothing" });
      setComputer(inc, { ...fixedRow });
    } else setGlass(inc, { box_status: 200, can_read: BINDER_ROOT(inc) });
  }
  const BINDER_ROOT = (inc: Incident) => (inc.summary.mode === "demo" ? "Demo Family" : "Family Binder");

  function glassStatus(inc: Incident, patch: Partial<GlassStatus>) {
    inc.glassStatus = { ...inc.glassStatus!, ...patch };
    say(inc, "glass_status", { incident_id: inc.summary.incident_id, status: inc.glassStatus });
  }
  function crossing(inc: Incident, from: AirlockCrossing["from"], to: AirlockCrossing["to"], kind: string, fields: string[]) {
    const bytes = JSON.stringify({ kind, fields, n: inc.n.seq });
    const c: AirlockCrossing = { at: iso(), incident_id: inc.summary.incident_id, from, to, kind, seq: ++inc.n.seq, bytes: bytes.length * 3, fields, sha256: sha(bytes), verdict: "pass", issues: [] };
    inc.airlock.push(c);
    say(inc, "airlock", { crossing: c });
  }
  function bill(inc: Incident) {
    const b: Bill = {
      since: iso(inc.openedMs),
      providers: [{ provider: "sprites", calls: inc.n.seq * 4 + 6, cost_usd: 0, bytes_out: inc.n.seq * 2048 }],
      sprites: { source: "estimate", compute_usd: round3(((Date.now() - inc.openedMs) / 3_600_000) * 0.0385 * 2), storage_usd: null, as_of: iso() },
      glass_to_providers_bytes: 0,
    };
    say(inc, "bill", { bill: b });
  }

  // ---- what people do (the API, or the script when --auto on) ----
  const ringing = (inc: Incident, role: RoleId) => inc.pages.filter((x) => x.role === role && PAGE_TEMPLATES[x.template_id].ack && !x.acked_at);
  /** One tap acks the page and every earlier page still ringing that person: one ack event, one timeline line. */
  function ack(inc: Incident, pageId: string): ApiErrorCode | null {
    const p = inc.pages.find((x) => x.page_id === pageId);
    if (!p) return "not_found";
    if (!PAGE_TEMPLATES[p.template_id].ack) return "bad_request";
    if (p.acked_at) return null;
    const at = iso();
    for (const x of ringing(inc, p.role).filter((x) => x.sent_at <= p.sent_at)) {
      x.acked_at = at;
      say(inc, "page", { page: { ...x } });
    }
    const latency_s = Math.round((Date.parse(at) - Date.parse(p.sent_at)) / 1000);
    say(inc, "ack", { incident_id: inc.summary.incident_id, page_id: p.page_id, role: p.role, latency_s });
    if (!ringing(inc, p.role).length) setPhone(inc, p.role, "acked", { acked_at: at });
    line(inc, "page_acked", { role: p.role, latency_s });
    return null;
  }
  function ackRole(inc: Incident, role: RoleId) {
    const newest = ringing(inc, role).at(-1);
    if (newest) ack(inc, newest.page_id);
  }
  /** An answer to a desk ASK, or to a door-made Yes/No action page. The first answer wins. */
  function verdict(inc: Incident, decisionId: string, v: "yes" | "no", by: RoleId): ApiErrorCode | null {
    const d = inc.decisions.find((x) => x.decision_id === decisionId);
    const door = inc.doorAsks.get(decisionId);
    if (!d && !door) return "not_found";
    if (d && (d.decision !== "ask" || d.template_id !== "ask_yes_no")) return "bad_request";
    if (inc.answered.has(decisionId)) return "busy";
    inc.answered.add(decisionId);
    if (door) {
      line(inc, "ask_answered", { role: door.role, step: door.step, verdict: v });
      return null;
    }
    line(inc, "ask_answered", { role: by, step: d!.step, verdict: v });
    if (v === "yes" && d!.on_yes) {
      const y = d!.on_yes;
      const yesNo = PAGE_TEMPLATES[y.template_id].text.includes("{yes_url}");
      for (const r of y.to) {
        const id = yesNo ? `d-${inc.summary.incident_id}-${900 + ++inc.n.door}` : null;
        if (id) inc.doorAsks.set(id, { role: r, step: d!.step });
        page(inc, r, y.template_id, y.slots, id);
      }
    }
    return null;
  }
  function edit(inc: Incident, editId: FakeEditId) {
    if (editId !== "ada_first_tonight") {
      say(inc, "banner", { text: `Fake Box edit applied: ${editId} (simulated).`, level: "info" });
      return;
    }
    if (inc.onCall[0] === "child_a") return;
    line(inc, "plan_changed", { role: "child_a" });
    inc.onCall = ["child_a", "child_b", "spouse"];
    line(inc, "roster_updated");
    const order = inc.onCall.map((r) => MEMBERS.find((m) => m.role === r)!.phone_id);
    inc.phones = new Map([...order, "ph-aunt01"].map((id) => [id, inc.phones.get(id)!]));
    inc.onCall.forEach((role, i) => setPhone(inc, role, inc.phones.get(MEMBERS.find((m) => m.role === role)!.phone_id)!.state, { rank: i + 1 }));
    page(inc, "child_a", "on_call_changed", { rank: 1, place: HOSPITAL });
    for (const d of inc.decisions) if (d.template_id === "ask_yes_no" && !inc.answered.has(d.decision_id)) page(inc, "child_a", "ask_yes_no", { step: d.step }, d.decision_id);
  }
  function escalate(inc: Incident, role: RoleId) {
    const p = inc.pages.find((x) => x.role === role && x.template_id === "incident_open" && !x.acked_at);
    if (!p) return;
    p.escalated = true;
    say(inc, "page", { page: { ...p } });
    setPhone(inc, role, "escalated");
    line(inc, "page_escalated", { role });
    const next = inc.onCall[inc.onCall.indexOf(role) + 1];
    if (next) page(inc, next, "escalation", { role, minutes: 3 });
  }
  function rering(inc: Incident, role: RoleId) {
    if (inc.pages.some((x) => x.role === role && PAGE_TEMPLATES[x.template_id].ack && !x.acked_at)) {
      page(inc, role, "incident_open", { rank: inc.onCall.indexOf(role) + 1, place: HOSPITAL, local_time: localTime(iso(inc.openedMs), TZ) });
    }
  }
  function answerQuestion(inc: Incident): string {
    const q_id = `q${pad(++inc.n.q, 2)}`;
    line(inc, "question_asked");
    later(inc, 4000, () => {
      const a = { q_id, ok: true, ms: 3900, version: 1, box_file_id: null };
      inc.answers.push(a);
      say(inc, "answer", { incident_id: inc.summary.incident_id, ...a });
      line(inc, "question_answered");
    });
    return q_id;
  }
  function runProof(inc: Incident, check: ProofCheck) {
    later(inc, 300, () => {
      const simulated = check === "box_delete_refused" || check === "glass_box_access";
      const r: ProofResult = {
        incident_id: inc.summary.incident_id,
        check,
        ok: true,
        observed: simulated ? `simulated (fake Box): ${PROOFS[check].expect}` : `scripted: ${PROOFS[check].expect}`,
        rc: 0,
        ms: 140,
        transcript: "synthetic: the fake door runs no commands",
        at: iso(),
      };
      inc.proofs.push(r);
      say(inc, "proof", { result: r });
    });
  }
  /** A logistics query: an incident's own (l-<id>-NNN), or one with no incident (l-0000-NNN, never another incident's id). */
  function logistics(owner: Incident | null, need: NeedKind, place: string, live: boolean): string {
    const query_id = owner ? `l-${owner.summary.incident_id}-${pad(++owner.n.query)}` : `l-0000-${pad(++looseQueries)}`;
    const delay = live ? 10_100 : 490;
    const send = () => {
      const a = pharmacyAnswer(query_id, need, place, live ? "live" : "memory", delay);
      if (owner) owner.logistics.set(query_id, a);
      else looseAnswers.set(query_id, a);
      say(owner, "logistics", { answer: a }, owner?.audience ?? "public");
      if (owner) line(owner, "logistics_found", { need, place });
    };
    if (owner) later(owner, delay, send);
    else setTimeout(send, at(delay));
    return query_id;
  }

  function resolve(inc: Incident) {
    if (inc.summary.state === "resolving" || inc.summary.state === "resolved") return;
    for (const t of inc.timers) clearTimeout(t);
    inc.timers = [];
    setIncident(inc, "resolving");
    line(inc, "resolve_requested");
    glassStatus(inc, { phase: "resolving" });
    later(inc, 1500, () => {
      crossing(inc, "glass", "door", "postmortem_ready", ["ok", "files", "box_writes_total", "box_writes_outside_window", "error"]);
      glassStatus(inc, { phase: "resolved" });
      inc.postmortem = { ok: true, files: inc.summary.mode === "real" ? ["postmortem"] : ["postmortem", "review"], box_writes_total: 4 + inc.n.event, box_writes_outside_window: 0, error: null };
      say(inc, "postmortem", { incident_id: inc.summary.incident_id, result: inc.postmortem });
      line(inc, "postmortem_written");
    });
    later(inc, 1800, () => {
      const run = ++resolvedRuns;
      inc.lessons = {
        kept: 4,
        superseded: run > 1 ? 2 : 0,
        rejected: 0,
        namespace: inc.summary.mode === "demo" ? "demo" : FAMILY_NAMESPACE,
        audit: { canaries: 30, max_similarity: 0.41, exact_hits: 0, positive_min: 0.83, baseline_max: 0.44 },
      };
      crossing(inc, "desk", "door", "lessons_stored", ["kept", "superseded", "rejected", "namespace", "audit"]);
      say(inc, "lessons", { incident_id: inc.summary.incident_id, stored: inc.lessons });
      line(inc, "lessons_kept", { count: inc.lessons.kept });
    });
    later(inc, 2000, () => setGlass(inc, { state: "dying" }));
    later(inc, 2600, () => {
      const gone = Date.now();
      setGlass(inc, { state: "gone", gone_at: iso(gone), lived_s: Math.round((gone - Date.parse(inc.glass!.born_at!)) / 1000), cost_usd: 0.0021 });
      probe(inc, "desk", "after");
      probe(inc, "door", "after");
    });
    later(inc, 3000, () => {
      const minutes = Math.max(1, Math.round((Date.now() - inc.openedMs) / 60_000));
      for (const r of inc.onCall) page(inc, r, "resolved", { minutes });
      for (const m of MEMBERS) setPhone(inc, m.role, "idle");
      bill(inc);
      ledger().record({ kind: "incident", actor: "fake-door", summary: `synthetic (fake door): ${inc.summary.mode} resolved`, data: ledgerData(ledgerScopeFor(inc.summary.mode), { incident_id: inc.summary.incident_id, mode: inc.summary.mode, event: "resolved", situation: inc.summary.situation, t_ms: Date.now() - inc.openedMs }) });
      setIncident(inc, "resolved", { resolved_at: iso() });
      if (live === inc) live = null;
      for (const w of waiters.splice(0)) w();
      if (setup === "A") for (const row of [fixed.door, fixed.desk]) setComputer(null, Object.assign(row, { state: "asleep" }));
    });
  }
  const waiters: Array<() => void> = [];
  function later(inc: Incident, ms: number, fn: () => void) {
    inc.timers.push(setTimeout(fn, at(ms)));
  }

  // ---- the script ----
  const idlePhone = (m: Member): PhoneRow => ({ phone_id: m.phone_id, role: m.role, display_name: m.name, state: "idle", page_id: null, rang_at: null, acked_at: null, joined: "drill_page", rank: m.rank });

  /** A real or drill scan stops a running demo, as the door does: its glass is deleted and the demo resolves. */
  function preempt(demo: Incident) {
    for (const t of demo.timers) clearTimeout(t);
    demo.timers = [];
    say(null, "banner", { text: `demo ${demo.summary.incident_id} was stopped: a family emergency needs its glass`, level: "info" });
    if (demo.summary.state !== "resolving") setIncident(demo, "resolving");
    if (demo.glass && demo.glass.state !== "gone") {
      if (demo.glass.state !== "dying") setGlass(demo, { state: "dying" });
      const gone = Date.now();
      setGlass(demo, { state: "gone", gone_at: iso(gone), lived_s: Math.round((gone - Date.parse(demo.glass.born_at!)) / 1000), cost_usd: 0.0008 });
    }
    for (const m of MEMBERS) setPhone(demo, m.role, "idle");
    ledger().record({ kind: "incident", actor: "fake-door", summary: "synthetic (fake door): demo preempted", data: ledgerData("public", { incident_id: demo.summary.incident_id, mode: "demo", event: "preempted", situation: demo.summary.situation, t_ms: Date.now() - demo.openedMs }) });
    setIncident(demo, "resolved", { resolved_at: iso() });
    if (live === demo) live = null;
  }

  function open(mode: IncidentMode): Incident {
    const id = nextIncidentId(lastIncidentId, new Date(), "dev");
    lastIncidentId = id;
    const audience = audienceFor(mode, id);
    const inc: Incident = {
      summary: { incident_id: id, mode, situation: "er_visit", state: "opening", opened_at: iso(), resolved_at: null, glass: null, t_er_sheet_ms: null, tz: TZ },
      audience,
      token: mint(mode === "demo" ? "demo" : "incident", { i: id }),
      glass: null,
      glassStatus: null,
      phones: new Map(MEMBERS.map((m) => [m.phone_id, idlePhone(m)])),
      pages: [],
      decisions: [],
      timeline: [],
      airlock: [],
      access: [],
      proofs: [],
      answers: [],
      logistics: new Map(),
      replay: [],
      onCall: MEMBERS.filter((m) => m.rank !== null).map((m) => m.role),
      answered: new Set(),
      doorAsks: new Map(),
      postmortem: null,
      lessons: null,
      timers: [],
      n: { page: 0, event: 0, query: 0, q: 0, seq: 0, door: 0 },
      openedMs: Date.now(),
    };
    incidents.set(id, inc);
    live = inc;
    play(inc);
    return inc;
  }

  function play(inc: Incident) {
    const id = inc.summary.incident_id;
    const step = (ms: number, fn: () => void) => later(inc, ms, fn);
    const act = (ms: number, fn: () => void) => auto && later(inc, ms, fn);
    say(inc, "banner", { text: SYNTHETIC_BANNER, level: "info" });
    say(inc, "incident", { incident: inc.summary });
    ledger().record({ kind: "incident", actor: "fake-door", summary: `synthetic (fake door): ${inc.summary.mode} opened`, data: ledgerData(ledgerScopeFor(inc.summary.mode), { incident_id: id, mode: inc.summary.mode, event: "opened", situation: "er_visit", t_ms: 0 }) });
    line(inc, "incident_opened");
    step(100, () => {
      setIncident(inc, "paging");
      const local_time = localTime(iso(inc.openedMs), TZ);
      inc.onCall.forEach((r, i) => {
        page(inc, r, "incident_open", { rank: i + 1, place: HOSPITAL, local_time });
        line(inc, "page_sent", { role: r });
      });
      if (door.state === "asleep") setComputer(inc, Object.assign(fixed.door, { state: "awake" }));
      probe(inc, "desk", "before");
      probe(inc, "door", "before");
    });
    step(600, () => {
      const name = glassName(inc.summary.mode, id);
      inc.glass = { name, role: "glass", host: "sprite", state: "born", incident_id: id, born_at: iso(), gone_at: null, lived_s: null, can_read: "nothing", box_status: null, egress: "unrestricted", cost_usd: null };
      setIncident(inc, "birthing", { glass: name });
      setComputer(inc, inc.glass, inc.audience);
      line(inc, "glass_born");
      inc.glassStatus = { phase: "booting", egress_ok: null, binder: { files: 0, bytes: 0, skipped: 0 }, box: { reads: 0, writes: 0, bytes_out: 0, er_sheet_file_id: null }, provider_bytes_out: 0, model: setup === "A" ? "waiting" : "off", model_id: setup === "A" ? "qwen3:4b-instruct" : null, timings_ms: { self_check: null, mount: null, er_sheet: null, model_ready: null }, error: null };
    });
    step(1400, () => {
      setGlass(inc, { state: "locked", egress: "gateway_only" });
      line(inc, "egress_locked");
      glassStatus(inc, { phase: "self_check" });
    });
    step(2000, () => glassStatus(inc, { phase: "locked", egress_ok: true, timings_ms: { ...inc.glassStatus!.timings_ms, self_check: 180 } }));
    act(2600, () => ackRole(inc, "child_a"));
    step(3000, () => glassStatus(inc, { phase: "mounted", binder: { files: 12, bytes: 48_213, skipped: 0 }, box: { ...inc.glassStatus!.box, reads: 13 }, timings_ms: { ...inc.glassStatus!.timings_ms, mount: 1100 } }));
    step(5800, () => {
      const ms = Date.now() - inc.openedMs;
      glassStatus(inc, { phase: "er_sheet", box: { ...inc.glassStatus!.box, writes: 4, bytes_out: 6_144 }, timings_ms: { ...inc.glassStatus!.timings_ms, er_sheet: 3900 } });
      setGlass(inc, { state: "ready" });
      setIncident(inc, "live", { t_er_sheet_ms: ms });
      line(inc, "er_sheet_written", { latency_s: Math.round(ms / 1000) });
      for (const r of inc.onCall) page(inc, r, "er_sheet_ready", {});
      probe(inc, "glass", "during");
    });
    step(6500, () => {
      crossing(inc, "glass", "door", "needs", ["playbook_hint", "local_time", "weekday", "on_call", "notify", "place", "needs", "allow_auto", "plan_version"]);
      crossing(inc, "glass", "door", "roster", ["on_call", "plan_version", "changed_by", "source", "edited_by"]);
      crossing(inc, "door", "desk", "needs", ["playbook_hint", "local_time", "weekday", "on_call", "notify", "place", "needs", "allow_auto", "plan_version"]);
      glassStatus(inc, { phase: "steady" });
      if (desk.state === "asleep") setComputer(inc, Object.assign(fixed.desk, { state: "awake" }));
    });
    step(8000, () => {
      crossing(inc, "desk", "door", "decisions", ["decisions"]);
      inc.decisions = demoDecisions(id);
      for (const d of inc.decisions) {
        say(inc, "decision", { incident_id: id, decision: d });
        if (d.template_id) for (const r of d.to) page(inc, r, d.template_id, d.slots, d.template_id === "ask_yes_no" ? d.decision_id : null);
        if (d.decision === "auto") line(inc, "decision_auto", { step: d.step });
        if (d.template_id === "ask_yes_no") line(inc, "ask_sent", { role: d.to[0]!, step: d.step });
      }
      logistics(inc, "pharmacy_24h", HOSPITAL, false);
    });
    step(9000, () => bill(inc));
    step(11_000, () => rering(inc, "spouse"));
    act(14_000, () => escalate(inc, "child_b"));
    act(16_000, () => ackRole(inc, "spouse"));
    act(18_000, () => edit(inc, "ada_first_tonight"));
    act(20_000, () => ackRole(inc, "child_a"));
    act(22_000, () => verdict(inc, `d-${id}-003`, "yes", "child_a"));
    act(24_000, () => ackRole(inc, "child_b"));
    if (setup === "A") {
      for (let i = 1; i <= 10; i++) {
        step(6000 + i * 1200, () => say(inc, "shelf", { incident_id: id, chunks_done: Math.round((SHELF_CHUNKS * i) / 10), chunks_total: SHELF_CHUNKS, bytes: Math.round((2_580_000_000 * i) / 10), model_id: "qwen3:4b-instruct" }));
      }
      step(6200, () => glassStatus(inc, { model: "receiving" }));
      step(18_500, () => glassStatus(inc, { model: "verifying" }));
      step(19_200, () => glassStatus(inc, { model: "loading" }));
      step(20_000, () => {
        glassStatus(inc, { model: "ready", timings_ms: { ...inc.glassStatus!.timings_ms, model_ready: 19_400 } });
        line(inc, "model_ready");
      });
      act(25_000, () => answerQuestion(inc));
    }
    act(setup === "A" ? 34_000 : 30_000, () => resolve(inc));
  }

  // ---- routes ----
  const reply = (name: ApiSchemaName, value: unknown, status = 200): Response => {
    const issues = validateApi(name, value);
    if (issues.length) {
      failures.push(`${name} response: ${issues[0]}`);
      return Response.json({ error: "internal" }, { status: 500 });
    }
    return Response.json(value, { status });
  };
  const fail = (status: number, error: ApiErrorCode, extra: Record<string, unknown> = {}) => reply("ApiError", { error, ...extra }, status);
  const accepted = (status = 202) => reply("Accepted", { ok: true }, status);
  async function body<T>(req: Request, name: ApiSchemaName): Promise<{ ok: true; value: T } | { ok: false; res: Response }> {
    const raw: unknown = await req.json().catch(() => null);
    const issues = validateApi(name, raw);
    return issues.length ? { ok: false, res: fail(400, "bad_request", { issues: sanitizeIssues(issues) }) } : { ok: true, value: raw as T };
  }
  /** The incident a ?token= (or body token) opens, if it verifies. */
  function byToken(token: string | null): Incident | null {
    const p = verify(token, ["demo", "incident"]);
    return p?.i ? (incidents.get(p.i) ?? null) : null;
  }
  const visible = (inc: Incident, token: string | null) => inc.summary.mode === "demo" || byToken(token) === inc;
  const latestDemo = () => [...incidents.values()].filter((i) => i.summary.mode === "demo").pop() ?? null;

  function view(inc: Incident): IncidentView {
    return { ...inc.summary, pages: inc.pages, decisions: inc.decisions, timeline: inc.timeline, airlock: inc.airlock, glass_status: inc.glassStatus, proofs: inc.proofs, access: inc.access, answers: inc.answers, postmortem: inc.postmortem, lessons: inc.lessons };
  }

  /** POST /api/scan: capability, PIN, then a live real incident is returned as is; a demo is preempted. */
  async function scan(req: Request): Promise<Response> {
    const b = await body<{ cap: string; pin: string; drill?: boolean }>(req, "ScanRequest");
    if (!b.ok) return b.res;
    if (b.value.cap !== capability) return fail(401, "bad_capability");
    if (b.value.pin !== pin) return fail(401, "bad_pin", { tries_left: 4 });
    if (live && live.summary.mode !== "demo") return reply("ScanResponse", { incident_id: live.summary.incident_id, state: live.summary.state, token: live.token });
    if (live) preempt(live);
    const inc = open(b.value.drill ? "drill" : "real");
    return reply("ScanResponse", { incident_id: inc.summary.incident_id, state: inc.summary.state, token: inc.token });
  }

  async function route(req: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    const token = url.searchParams.get("token");
    const get = req.method === "GET";
    if (get && path === "/health") {
      return reply("Health", { ok: true, role: "door", mode: "dev", version: "fake-door", uptime_s: Math.round(process.uptime()), ledger_ok: true, backends: { transport: setup === "A" ? "token" : "cli", pager: "webphones", box: "fake", jev: "fixtures", shelf: setup === "A" ? "push" : "off", desk: desk.name, link: "off" } });
    }
    if (get && path === "/api/computers") {
      const glasses = [...incidents.values()].filter((i) => i.glass && visible(i, token)).map((i) => i.glass!);
      return reply("ComputerRows", [fixed.door, fixed.desk, ...glasses]);
    }
    if (get && path === "/api/phones") {
      const inc = byToken(token) ?? latestDemo();
      const phones = inc ? [...inc.phones.values()] : MEMBERS.map(idlePhone);
      return reply("PhoneRows", [...phones, ...[...joined.values()].filter((j) => !inc || j.incident_id === inc.summary.incident_id).map((j) => j.row)]);
    }
    if (get && path === "/api/incidents") return reply("IncidentSummaries", [...incidents.values()].filter((i) => visible(i, token)).map((i) => i.summary));
    if (get && path === "/api/bill") {
      const inc = byToken(token) ?? latestDemo();
      return reply("Bill", { since: iso(inc?.openedMs), providers: [], sprites: { source: "estimate", compute_usd: 0, storage_usd: null, as_of: iso() }, glass_to_providers_bytes: 0 });
    }
    if (get && path === "/api/metrics") {
      const report = syntheticMetrics();
      const issues = validate(METRICS_REPORT_SCHEMA, report);
      if (issues.length) failures.push(`metrics: ${issues[0]}`);
      return issues.length ? fail(500, "internal") : Response.json(report);
    }
    const inc1 = /^\/api\/incidents\/([0-9]{4,6})(\/replay)?$/.exec(path);
    if (get && inc1) {
      const inc = incidents.get(inc1[1]!);
      if (!inc || !visible(inc, token)) return fail(404, "not_found");
      if (!inc1[2]) return reply("IncidentView", view(inc));
      if (inc.summary.mode !== "demo") return fail(404, "not_found");
      const file: ReplayFile = { v: 1, incident_id: inc.summary.incident_id, recorded_at: iso(), label: `Demo ${inc.summary.incident_id} (fake door, synthetic)`, events: inc.replay };
      return reply("ReplayFile", file);
    }
    if (req.method === "POST" && path === "/api/demo") {
      const b = await body<{ demo_pin: string }>(req, "DemoRequest");
      if (!b.ok) return b.res;
      if (b.value.demo_pin !== DEMO_PIN) return fail(401, "bad_pin", { tries_left: 4 });
      if (live) return fail(429, "queue_full", { retry_after_s: 30 });
      const inc = open("demo");
      return reply("DemoResponse", { incident_id: inc.summary.incident_id, token: inc.token, queue_position: 0 });
    }
    if (req.method === "OPTIONS" && path === "/api/scan") return new Response(null, { status: 204, headers: SCAN_CORS });
    if (req.method === "POST" && path === "/api/scan") return withCors(await scan(req));
    const act = /^\/api\/incidents\/([0-9]{4,6})\/(resolve|ask|edit|proof|ack|verdict)$/.exec(path);
    if (req.method === "POST" && act) {
      const inc = incidents.get(act[1]!);
      const names = { resolve: "TokenRequest", ask: "AskRequest", edit: "EditRequest", proof: "ProofRequest", ack: "AckRequest", verdict: "VerdictRequest" } as const;
      const b = await body<Record<string, string>>(req, names[act[2] as keyof typeof names]);
      if (!b.ok) return b.res;
      const p = verify(b.value.token ?? null, ["demo", "incident"]);
      if (!inc || !p || p.i !== inc.summary.incident_id) return fail(403, "forbidden");
      if (inc.summary.state === "resolved") return fail(409, "busy");
      switch (act[2]) {
        case "resolve":
          resolve(inc);
          return accepted();
        case "ask":
          if (setup !== "A" || inc.glassStatus?.model !== "ready") return fail(503, "not_available");
          return reply("AskResponse", { q_id: answerQuestion(inc) });
        case "edit":
          if (inc.summary.mode !== "demo") return fail(403, "forbidden");
          edit(inc, b.value.edit_id as FakeEditId);
          return accepted();
        case "proof":
          runProof(inc, b.value.check as ProofCheck);
          return accepted();
        case "ack": {
          if (p.a !== "demo") return fail(403, "forbidden");
          const err = ack(inc, b.value.page_id!);
          return err ? fail(err === "not_found" ? 404 : 400, err) : accepted(200);
        }
        default: {
          if (p.a !== "demo") return fail(403, "forbidden");
          const err = verdict(inc, b.value.decision_id!, b.value.verdict as "yes" | "no", inc.onCall[0]!);
          return err ? fail(err === "not_found" ? 404 : err === "busy" ? 409 : 400, err) : accepted(200);
        }
      }
    }
    if (req.method === "POST" && path === "/api/phones/join") {
      const b = await body<{ role: RoleId; incident_id: string | null }>(req, "JoinPhoneRequest");
      if (!b.ok) return b.res;
      const inc = b.value.incident_id ? incidents.get(b.value.incident_id) : (live ?? latestDemo());
      if (!inc || inc.summary.mode !== "demo" || !ROLES.has(b.value.role)) return fail(403, "forbidden");
      const phone_id = `ph-${b64u(randomBytes(6)).toLowerCase().replace(/[^0-9a-z]/g, "0").slice(0, 8)}`;
      const rank = MEMBERS.find((m) => m.role === b.value.role)?.rank ?? null;
      const row: PhoneRow = { phone_id, role: b.value.role, display_name: `${ROLES.get(b.value.role)} (own phone)`, state: "idle", page_id: null, rang_at: null, acked_at: null, joined: "own_phone", rank };
      joined.set(phone_id, { row, incident_id: inc.summary.incident_id });
      say(inc, "phone", { row });
      const t = mint("phone", { i: inc.summary.incident_id, h: phone_id, r: b.value.role });
      return reply("JoinPhoneResponse", { phone_id, token: t, url: `${url.origin}/phone/${t}` });
    }
    if (req.method === "POST" && path === "/api/logistics") {
      const b = await body<{ token: string | null; need: NeedKind; place: string; live: boolean }>(req, "LogisticsRequest");
      if (!b.ok) return b.res;
      if (!PLACES.has(b.value.place)) return fail(400, "bad_request", { issues: [`unknown place ${b.value.place}`] });
      return reply("LogisticsResponse", { query_id: logistics(byToken(b.value.token), b.value.need, b.value.place, b.value.live) }, 202);
    }
    const phoneAck = /^\/phone\/([^/]+)\/ack$/.exec(path);
    if (req.method === "POST" && phoneAck) {
      const p = verify(phoneAck[1]!, ["phone"]);
      const inc = p?.i ? incidents.get(p.i) : undefined;
      const b = await body<{ page_id: string }>(req, "PhoneAckRequest");
      if (!b.ok) return b.res;
      if (!p || !inc) return fail(403, "forbidden");
      const pg = inc.pages.find((x) => x.page_id === b.value.page_id);
      if (!pg || pg.role !== p.r) return fail(403, "forbidden");
      const err = ack(inc, pg.page_id);
      return err ? fail(400, err) : accepted(200);
    }
    return linkRoute(req, url);
  }

  /** The routes behind the links a phone gets (I-33: only a POST changes state) and the blind label deck. */
  async function linkRoute(req: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    const post = req.method === "POST";
    const ackLink = /^\/a\/([^/]+)$/.exec(path);
    if (post && ackLink) {
      const p = verify(ackLink[1]!, ["ack"]);
      const inc = p?.i ? incidents.get(p.i) : undefined;
      if (!p || !inc || !p.p) return fail(403, "forbidden");
      if (inc.summary.state === "resolved") return fail(409, "busy");
      const err = ack(inc, p.p);
      return err ? fail(err === "not_found" ? 404 : 400, err) : accepted(200);
    }
    const verdictLink = /^\/q\/([^/]+)$/.exec(path);
    if (post && verdictLink) {
      const p = verify(verdictLink[1]!, ["verdict"]);
      const b = await body<{ v: "yes" | "no" }>(req, "LinkVerdictRequest");
      if (!b.ok) return b.res;
      const inc = p?.i ? incidents.get(p.i) : undefined;
      if (!p || !inc || !p.d || !p.r) return fail(403, "forbidden");
      if (inc.summary.state === "resolved") return fail(409, "busy");
      const err = verdict(inc, p.d, b.value.v, p.r);
      return err ? fail(err === "not_found" ? 404 : err === "busy" ? 409 : 400, err) : accepted(200);
    }
    const info = /^\/api\/info\/([^/]+)$/.exec(path);
    if (req.method === "GET" && info) {
      const p = verify(info[1]!, ["info"]);
      if (!p?.q) return fail(403, "forbidden");
      const answer = (p.i ? incidents.get(p.i)?.logistics.get(p.q) : undefined) ?? looseAnswers.get(p.q);
      return answer ? reply("LogisticsAnswer", answer) : fail(404, "not_found");
    }
    const deckRoute = /^\/api\/decks\/(deck-[0-9]{2})$/.exec(path);
    if (req.method === "GET" && deckRoute) {
      const p = verify(url.searchParams.get("token"), ["label"]);
      if (!p) return fail(403, "forbidden");
      return p.k === deckRoute[1] && deck.deck_id === p.k ? reply("DeckView", deck) : fail(404, "not_found");
    }
    if (post && path === "/api/labels") {
      const b = await body<{ token: string; deck_id: string; labels: Array<{ item_id: string; label: string }> }>(req, "LabelsRequest");
      if (!b.ok) return b.res;
      const p = verify(b.value.token, ["label"]);
      if (!p) return fail(403, "forbidden");
      if (p.k !== b.value.deck_id || deck.deck_id !== p.k) return fail(404, "not_found");
      if (b.value.labels.some((l) => !deck.items.some((i) => i.item_id === l.item_id))) return fail(400, "bad_request", { issues: ["a label names an item that is not in the deck"] });
      labelsReceived.push(b.value.labels.length);
      return accepted(200);
    }
    if (req.method === "GET" && path === "/dev/links") return devLinks(url);
    return undefined;
  }

  /**
   * Fake door only: the links a phone would get for an incident's pages, so /a, /q, /i and /label can be opened by hand.
   * Needs that incident's session token; the label link needs none (a label token names no incident).
   */
  function devLinks(url: URL): Response {
    const inc = byToken(url.searchParams.get("token"));
    const label = `${url.origin}/label/${mint("label", { k: deck.deck_id, r: "child_a" })}`;
    if (!inc) return Response.json({ label, pages: [] });
    const i = inc.summary.incident_id;
    const pages = inc.pages.map((p) => ({
      page_id: p.page_id,
      role: p.role,
      template_id: p.template_id,
      ack: PAGE_TEMPLATES[p.template_id].ack ? `${url.origin}/a/${mint("ack", { i, p: p.page_id, r: p.role })}` : null,
      yes: p.decision_id ? `${url.origin}/q/${mint("verdict", { i, d: p.decision_id, r: p.role })}?v=yes` : null,
    }));
    const info = [...inc.logistics.keys()].map((q) => `${url.origin}/i/${mint("info", { i, q })}`);
    return Response.json({ label, pages, info });
  }

  function viewer(_req: Request, url: URL): UiViewer | null {
    const ph = /^\/phone\/([^/]+)\/events$/.exec(url.pathname);
    if (ph) {
      const p = verify(ph[1]!, ["phone"]);
      return p?.h ? { phone_id: p.h } : null;
    }
    const p = verify(url.searchParams.get("token"), ["demo", "incident"]);
    return p?.i ? { incident_id: p.i } : null;
  }

  const server = startServer({ port, extraRoutes: [route], viewer });
  const banner = setInterval(() => say(null, "banner", { text: SYNTHETIC_BANNER, level: "info" }), bannerEveryMs);
  return {
    url: `http://localhost:${server.port}`,
    capability,
    pin,
    demoPin: DEMO_PIN,
    failures,
    settled: () => (live ? new Promise<void>((r) => waiters.push(r)) : Promise.resolve()),
    labelsReceived,
    stop: () => {
      clearInterval(banner);
      for (const inc of incidents.values()) for (const t of inc.timers) clearTimeout(t);
      server.stop(true);
    },
  };
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * Play one scripted demo and return its ReplayFile (what GET /api/incidents/:id/replay serves), for
 * site/replays/synthetic.json. At speed 1 the events keep the script's pace. Its label and its banner say it is synthetic.
 */
export async function recordDemo(setup: Setup = "B", speed = 1): Promise<ReplayFile> {
  const fake = startFakeDoor({ port: 0, speed, setup });
  try {
    const res = await fetch(`${fake.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: fake.demoPin }) });
    const demo = (await res.json()) as { incident_id: string };
    await fake.settled();
    return (await (await fetch(`${fake.url}/api/incidents/${demo.incident_id}/replay`)).json()) as ReplayFile;
  } finally {
    fake.stop();
  }
}

function positive(name: string, raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n) || n <= 0) throw new RangeError(`--${name} ${raw}: expected a positive number`);
  return n;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const setup = (flag(argv, "setup") ?? "B").toUpperCase();
  if (setup !== "A" && setup !== "B") throw new RangeError(`--setup ${setup}: expected A or B`);
  const record = flag(argv, "record");
  if (record) {
    await Bun.write(record, `${JSON.stringify(await recordDemo(setup), null, 1)}\n`);
    console.log(`wrote a synthetic replay to ${record}`);
    process.exit(0);
  }
  const fake = startFakeDoor({ port: positive("port", flag(argv, "port"), 8090), speed: positive("speed", flag(argv, "speed"), 1), setup, auto: flag(argv, "auto") !== "off" });
  console.log(`fake door (synthetic) on ${fake.url}/drill  ·  setup ${setup}  ·  demo PIN ${fake.demoPin}`);
  console.log(`drill scan: POST /api/scan {"cap":"${fake.capability}","pin":"${fake.pin}","drill":true}`);
  console.log(`page links (/a, /q, /i, /label): GET ${fake.url}/dev/links?token=<demo token from #t=>`);
}
