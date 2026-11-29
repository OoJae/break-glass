/**
 * Beat checker (BUILD_SPEC §5 W7). It drives one incident through the door's public API and SSE stream, and fails
 * unless every beat the video needs fires in that one run. Every SSE event is checked with validateUiEvent() and every
 * response with validateApi(), using the schema API_ROUTES names for the route. It prints a pass/fail table and
 * writes a timings JSON.
 *
 *   bun run scripts/beats.ts --door <url> [--mode demo|drill --token <incident or demo token>] [--setup A|B] [--runs 1|2]
 *        [--out <timings.json>] [--demo-pin <pin>] [--need <need>] [--place <place id>] [--question <text>] [--timeout-s <s>]
 *
 * demo   The checker plays every part. It starts a demo (POST /api/demo) and acks one page from an on-page phone,
 *        leaving the others unacked so the door re-rings them. It answers one ASK, makes the Ada edit (fake Box; with
 *        real Box a person makes it in Box), asks the desk's memory, asks the binder when the shelf is on, and resolves.
 * drill  The checker attaches with a token and only watches while people ack, answer, edit plan.md and resolve on their
 *        phones (docs/submission/runbook.md): a family drill with its incident token, or a filmed demo with its demo token.
 *
 * Required beats: the access window (403 before, 200 during, 403 after) needs the Box connector, so it is required
 * when /health says box=gateway; Setup A also requires the door's own 403. The local-model answer is required when
 * the shelf is not off. "Lessons superseded" is required on the second run (--runs 2). Everything else is required
 * in every run. Exit code: 0 when every required beat passed, 1 when one failed or is blocked, 2 on bad arguments or
 * an unreachable door. A door whose /health version starts with "fake" makes the timings JSON synthetic: true.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stableStringify } from "../src/core/schema.ts";
import {
  API_ROUTES,
  BOXMOUNT_POLL_MS,
  NEED_KINDS,
  PAGE_TEMPLATES,
  PATTERNS,
  TEMPLATE_IDS,
  TEXT_PATTERNS,
  UI_EVENT_TYPES,
  V,
  displayText,
  validateApi,
  validateUiEvent,
  type AccessRow,
  type ApiError,
  type Backends,
  type DecisionRecord,
  type DemoResponse,
  type EventType,
  type Health,
  type IncidentView,
  type NeedKind,
  type RoleId,
  type Side,
  type TemplateId,
  type UiEvent,
  type UiEventType,
} from "../src/shared/contracts.ts";

// ---- constants ---------------------------------------------------------------------------------

/** BUILD_SPEC §6: PIN → ER sheet in Box, budget p50 ≤ 15 s. */
export const ER_SHEET_BUDGET_MS = 15_000;
/** The plan edit must page the new #1 within one binder poll plus 2 s (§5 W7). */
export const PLAN_EDIT_BUDGET_MS = BOXMOUNT_POLL_MS + 2_000;
/** The scripted Ada edit (FAKE_EDIT_IDS) and the role it makes #1. */
export const ADA_EDIT = { edit_id: "ada_first_tonight", new_first: "child_a" } as const satisfies { edit_id: string; new_first: RoleId };
/** SSE events of the server itself, not UiEvents: the ledger row stream, the greeting and keep-alives. */
const TRANSPORT_EVENTS: ReadonlySet<string> = new Set(["hello", "ping", "row"]);
/** Templates that carry an ack link: the pager re-rings these until they are acked. */
const ACK_TEMPLATES: ReadonlySet<TemplateId> = new Set(TEMPLATE_IDS.filter((t) => PAGE_TEMPLATES[t].ack));
/** No UI event or API response carries these numbers yet (contract request in the W7 report). */
const NO_UI_PATH = {
  outside_window: "blocked: PostmortemReady.box_writes_outside_window reaches the door, but no UI event or API response carries it",
  superseded: "blocked: LessonsStored.superseded reaches the door, but no UI event or API response carries it",
} as const;

// ---- arguments ---------------------------------------------------------------------------------

export type Setup = "A" | "B";
export type CheckMode = "demo" | "drill";
export interface BeatArgs {
  door: string;
  mode: CheckMode;
  token: string | null;
  setup: Setup;
  runs: 1 | 2;
  out: string | null;
  demoPin: string;
  need: NeedKind;
  place: string;
  question: string;
  timeoutS: number;
}

export const USAGE = `usage: bun run scripts/beats.ts --door <url> [--mode demo|drill --token <incident or demo token>] [--setup A|B] [--runs 1|2]
       [--out <timings.json>] [--demo-pin 4242] [--need pharmacy_24h] [--place hosp_02] [--question <text>] [--timeout-s <s>]`;
const FLAGS = ["door", "mode", "token", "setup", "runs", "out", "demo-pin", "need", "place", "question", "timeout-s"] as const;

export function parseArgs(argv: readonly string[]): { ok: true; args: BeatArgs } | { ok: false; error: string } {
  const f = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]!;
    const v = argv[i + 1];
    if (!k.startsWith("--") || v === undefined || v.startsWith("--")) return { ok: false, error: `expected "--flag value" pairs, got ${JSON.stringify(k)}` };
    if (!(FLAGS as readonly string[]).includes(k.slice(2))) return { ok: false, error: `unknown flag ${k}` };
    f.set(k.slice(2), v);
  }
  const door = f.get("door");
  if (!door || !/^https?:\/\/[^\s/]+/.test(door)) return { ok: false, error: "--door must be an http(s) URL" };
  const mode = f.get("mode") ?? "demo";
  if (mode !== "demo" && mode !== "drill") return { ok: false, error: "--mode must be demo or drill" };
  const token = f.get("token") ?? null;
  if (mode === "drill" && token === null) return { ok: false, error: "--mode drill needs --token <incident or demo token>" };
  if (mode === "demo" && token !== null) return { ok: false, error: "--token is for --mode drill (a demo makes its own token)" };
  if (token !== null && !new RegExp(TEXT_PATTERNS.token).test(token)) return { ok: false, error: "--token is not a door token" };
  const setup = f.get("setup") ?? "B";
  if (setup !== "A" && setup !== "B") return { ok: false, error: "--setup must be A or B" };
  const runs = f.get("runs") ?? "1";
  if (runs !== "1" && runs !== "2") return { ok: false, error: "--runs must be 1 or 2" };
  if (mode === "drill" && runs === "2") return { ok: false, error: "a drill is one incident: --runs 2 is for demos" };
  const need = f.get("need") ?? "pharmacy_24h";
  if (!(NEED_KINDS as readonly string[]).includes(need)) return { ok: false, error: `--need must be one of NEED_KINDS` };
  const place = f.get("place") ?? "hosp_02";
  if (!new RegExp(PATTERNS.placeId).test(place)) return { ok: false, error: "--place must be a place id such as hosp_02" };
  const demoPin = f.get("demo-pin") ?? "4242";
  if (!new RegExp(TEXT_PATTERNS.pin).test(demoPin)) return { ok: false, error: "--demo-pin must be 4-8 digits" };
  const timeoutS = Number(f.get("timeout-s") ?? (mode === "demo" ? 600 : 3600));
  if (!Number.isInteger(timeoutS) || timeoutS < 30 || timeoutS > 7200) return { ok: false, error: "--timeout-s must be an integer in 30..7200" };
  return {
    ok: true,
    args: {
      door: door.replace(/\/+$/, ""),
      mode,
      token,
      setup,
      runs: runs === "2" ? 2 : 1,
      out: f.get("out") ?? null,
      demoPin,
      need: need as NeedKind,
      place,
      question: f.get("question") ?? "Who is Dad's cardiologist?",
      timeoutS,
    },
  };
}

/** The incident id inside an incident or demo token's payload (the HMAC is the door's to check, not ours). */
export function tokenIncident(token: string): string | null {
  try {
    const payload = V.signedLink.check(JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")));
    return payload.ok && (payload.value.a === "incident" || payload.value.a === "demo") ? payload.value.i : null;
  } catch {
    return null;
  }
}

// ---- SSE ---------------------------------------------------------------------------------------

export interface SseMessage {
  event: string;
  data: string;
}

/** An incremental text/event-stream parser: feed it decoded chunks, it calls `onMessage` once per complete event. */
export function createSseParser(onMessage: (m: SseMessage) => void): (chunk: string) => void {
  let buf = "";
  let event = "";
  let data: string[] = [];
  const line = (l: string) => {
    if (l === "") {
      if (data.length) onMessage({ event: event || "message", data: data.join("\n") });
      event = "";
      data = [];
      return;
    }
    if (l.startsWith(":")) return;
    const i = l.indexOf(":");
    const field = i < 0 ? l : l.slice(0, i);
    const value = i < 0 ? "" : l.slice(i + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };
  return (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r\n|\r|\n/);
    buf = lines.pop()!;
    for (const l of lines) line(l);
  };
}

export type Classified = { kind: "ui"; ev: UiEvent } | { kind: "transport" } | { kind: "invalid"; issue: string };

/** Sort one SSE message: a valid UiEvent, a transport event, or a contract violation (with the reason). */
export function classifySse(m: SseMessage): Classified {
  if (TRANSPORT_EVENTS.has(m.event)) return { kind: "transport" };
  let raw: unknown;
  try {
    raw = JSON.parse(m.data);
  } catch {
    return { kind: "invalid", issue: `event "${m.event}": data is not JSON` };
  }
  const type = (raw as { type?: unknown } | null)?.type;
  if (m.event !== "message" && type !== m.event) return { kind: "invalid", issue: `event "${m.event}": data.type is ${JSON.stringify(type)}` };
  const checked = validateUiEvent(raw);
  return checked.ok ? { kind: "ui", ev: checked.value } : { kind: "invalid", issue: `event "${String(type)}": ${checked.issues.slice(0, 3).join("; ")}` };
}

/** Open the door's event stream. `ready` resolves once the stream is open; `onEnd` reports a stream that ended by itself. */
export function openStream(url: string, onMessage: (m: SseMessage) => void, onEnd: (why: string) => void, fetchImpl: typeof fetch = fetch) {
  const ac = new AbortController();
  let opened!: () => void;
  let failed!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    opened = res;
    failed = rej;
  });
  const done = (async () => {
    try {
      const r = await fetchImpl(url, { signal: ac.signal, headers: { accept: "text/event-stream" } });
      if (r.status !== 200 || !r.body) throw new Error(`GET ${new URL(url).pathname} → ${r.status}`);
      opened();
      const feed = createSseParser(onMessage);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        feed(dec.decode(value, { stream: true }));
      }
      if (!ac.signal.aborted) onEnd("the event stream ended before the run did");
    } catch (e) {
      if (ac.signal.aborted) return;
      failed(e as Error);
      onEnd(`the event stream failed: ${(e as Error).message}`);
    }
  })();
  return { ready, done, close: () => ac.abort() };
}

// ---- the record of one run ---------------------------------------------------------------------

export type Ev<K extends UiEventType> = Extract<UiEvent, { type: K }>;
/** One valid UiEvent and when the checker received it (epoch ms). */
export interface Seen {
  ev: UiEvent;
  rx: number;
}
/** A Seen narrowed to one event type. */
export interface Hit<K extends UiEventType> {
  ev: Ev<K>;
  rx: number;
}

/** The incident a UiEvent is about, or null for door-wide rows (phones, bills, banners). */
export function incidentOf(ev: UiEvent): string | null {
  switch (ev.type) {
    case "incident":
      return ev.incident.incident_id;
    case "computer":
    case "access":
      return ev.row.incident_id;
    case "page":
      return ev.page.incident_id;
    case "airlock":
      return ev.crossing.incident_id;
    case "proof":
      return ev.result.incident_id;
    case "logistics":
      return /^l-([0-9]{4,6})-/.exec(ev.answer.query_id)?.[1] ?? null;
    case "phone":
    case "bill":
    case "banner":
      return null;
    default:
      return ev.incident_id;
  }
}

const withoutT = (ev: UiEvent) => stableStringify({ ...ev, t: 0 });

/** Every valid event of one run, every contract issue, and waiters for the driver. */
export class Recorder {
  readonly events: Seen[] = [];
  readonly issues: string[] = [];
  readonly counts = { events: 0, responses: 0, transport: 0 };
  private readonly backfilled = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  onSse(m: SseMessage, rx = Date.now()): void {
    const c = classifySse(m);
    if (c.kind === "transport") {
      this.counts.transport++;
      return;
    }
    this.counts.events++;
    if (c.kind === "invalid") this.issues.push(`SSE ${c.issue}`);
    else this.add(c.ev, rx);
  }

  /** Add an event. Backfilled events (from GET /api/incidents/:id) are dropped once when the stream repeats them. */
  add(ev: UiEvent, rx: number, backfill = false): void {
    const key = withoutT(ev);
    if (backfill) this.backfilled.set(key, (this.backfilled.get(key) ?? 0) + 1);
    else {
      const n = this.backfilled.get(key) ?? 0;
      if (n > 0) {
        this.backfilled.set(key, n - 1);
        return;
      }
    }
    this.events.push({ ev, rx });
    for (const l of [...this.listeners]) l();
  }

  response(route: string, issues: readonly string[]): void {
    this.counts.responses++;
    for (const i of issues) this.issues.push(`${route}: ${i}`);
  }

  /** Resolve with the probe's first non-null answer, or null after `timeoutMs`. */
  until<T>(probe: (events: readonly Seen[]) => T | null, timeoutMs: number): Promise<T | null> {
    const now = probe(this.events);
    if (now !== null) return Promise.resolve(now);
    return new Promise((resolve) => {
      const finish = (v: T | null) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve(v);
      };
      const check = () => {
        const v = probe(this.events);
        if (v !== null) finish(v);
      };
      const timer = setTimeout(() => finish(null), Math.min(Math.max(0, timeoutMs), 2_147_483_647));
      this.listeners.add(check);
    });
  }
}

// ---- probes (pure; shared by the driver and the beats) -----------------------------------------

export function ofType<K extends UiEventType>(events: readonly Seen[], type: K, incidentId: string): Array<Hit<K>> {
  return events.filter((s): s is Hit<K> => s.ev.type === type && incidentOf(s.ev) === incidentId);
}
export const timelineOf = (events: readonly Seen[], id: string, type: EventType): Hit<"timeline"> | null =>
  ofType(events, "timeline", id).find((s) => s.ev.event.type === type) ?? null;
export const pageOf = (events: readonly Seen[], id: string, template: TemplateId, after = -Infinity): Hit<"page"> | null =>
  ofType(events, "page", id).find((s) => s.ev.page.template_id === template && s.rx >= after) ?? null;
export const accessOf = (events: readonly Seen[], id: string, caller: Side, phase: AccessRow["phase"]): Hit<"access"> | null =>
  ofType(events, "access", id).find((s) => s.ev.row.caller === caller && s.ev.row.phase === phase) ?? null;
export const askDecisionOf = (events: readonly Seen[], id: string): DecisionRecord | null =>
  ofType(events, "decision", id).find((s) => s.ev.decision.decision === "ask" && s.ev.decision.template_id === "ask_yes_no")?.ev.decision ?? null;
export const glassGoneOf = (events: readonly Seen[], id: string): Hit<"computer"> | null =>
  ofType(events, "computer", id).find((s) => s.ev.row.role === "glass" && s.ev.row.state === "gone") ?? null;
export const modelReadyOf = (events: readonly Seen[], id: string): number | null =>
  ofType(events, "glass_status", id).find((s) => s.ev.status.model === "ready")?.rx ?? timelineOf(events, id, "model_ready")?.rx ?? null;

/** When the ER sheet was first seen: glass status er_sheet, the er_sheet_written event, or a t_er_sheet_ms. */
export function erSheetSeenOf(events: readonly Seen[], id: string): number | null {
  const rx = [
    ofType(events, "glass_status", id).find((s) => s.ev.status.phase === "er_sheet")?.rx,
    timelineOf(events, id, "er_sheet_written")?.rx,
    ofType(events, "incident", id).find((s) => s.ev.incident.t_er_sheet_ms !== null)?.rx,
  ].filter((x): x is number => x !== undefined);
  return rx.length ? Math.min(...rx) : null;
}

/**
 * The first escalation or re-ring: a page_escalated event, an escalation page, a page marked escalated, an escalated
 * phone, or an ack-tracked page sent again to the same role with a later sent_at (an ack update keeps its sent_at).
 */
export function reRingOf(events: readonly Seen[], id: string): { rx: number; how: string } | null {
  const found: Array<{ rx: number; how: string }> = [];
  const esc = timelineOf(events, id, "page_escalated");
  if (esc) found.push({ rx: esc.rx, how: `page_escalated (${esc.ev.event.role ?? "?"})` });
  const firstSent = new Map<string, number>();
  for (const s of ofType(events, "page", id)) {
    const p = s.ev.page;
    if (p.template_id === "escalation") found.push({ rx: s.rx, how: `escalation page to ${p.role}` });
    else if (p.escalated) found.push({ rx: s.rx, how: `page ${p.page_id} marked escalated` });
    if (!ACK_TEMPLATES.has(p.template_id)) continue;
    const key = `${p.role}|${p.template_id}`;
    const sent = Date.parse(p.sent_at);
    const first = firstSent.get(key);
    if (first === undefined) firstSent.set(key, sent);
    else if (sent > first) found.push({ rx: s.rx, how: `re-rang ${p.role} (${p.template_id}), sent ${secs(sent - first)} after its first page` });
  }
  const phone = events.find((s) => s.ev.type === "phone" && s.ev.row.state === "escalated");
  if (phone && phone.ev.type === "phone") found.push({ rx: phone.rx, how: `phone ${phone.ev.row.role} escalated` });
  return found.sort((a, b) => a.rx - b.rx)[0] ?? null;
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const quote = (s: string) => JSON.stringify(displayText(s, 48));

// ---- beats -------------------------------------------------------------------------------------

export const BEAT_IDS = [
  "access_before",
  "pages_first",
  "er_sheet",
  "ack",
  "rering",
  "access_during",
  "ask_answered",
  "plan_edit",
  "logistics_memory",
  "model_answer",
  "postmortem",
  "lessons_kept",
  "lessons_superseded",
  "access_after",
  "glass_gone",
  "outside_window",
  "contract",
] as const;
export type BeatId = (typeof BEAT_IDS)[number];

export const BEAT_LABELS: Readonly<Record<BeatId, string>> = {
  access_before: "access before: 403",
  pages_first: "pages sent before the glass is born",
  er_sheet: "ER sheet ≤ 15 s after the PIN",
  ack: "one ack",
  rering: "one escalation or re-ring",
  access_during: "access during: glass 200",
  ask_answered: "an ASK answered",
  plan_edit: "plan edit pages the new #1 ≤ poll + 2 s",
  logistics_memory: "logistics answer from memory",
  model_answer: "local-model answer in Box",
  postmortem: "postmortem written",
  lessons_kept: "lessons kept",
  lessons_superseded: "lessons superseded (second run)",
  access_after: "access after: 403",
  glass_gone: "glass deleted (404)",
  outside_window: "box_writes_outside_window = 0",
  contract: "every event and response valid",
};

export type BeatStatus = "pass" | "fail" | "skip" | "blocked";
export interface BeatResult {
  id: BeatId;
  label: string;
  required: boolean;
  status: BeatStatus;
  detail: string;
}

/** The checker's own requests. A refused one is named in the detail of the beat it drives. */
export type Action = "ack" | "verdict" | "edit" | "logistics" | "ask" | "resolve";
const ACTION_FOR: Partial<Record<BeatId, Action>> = {
  ack: "ack",
  ask_answered: "verdict",
  plan_edit: "edit",
  logistics_memory: "logistics",
  model_answer: "ask",
  postmortem: "resolve",
  lessons_kept: "resolve",
  glass_gone: "resolve",
};

/** What the checker did in one run, in epoch ms (null: not done). */
export interface RunContext {
  setup: Setup;
  mode: CheckMode;
  run: number;
  backends: Backends | null;
  incidentId: string | null;
  /** Why there is no incident (the demo POST failed, a bad token…), else null. */
  startError: string | null;
  /** The PIN: just before POST /api/demo, or the drill's opened_at. */
  t0: number;
  editAt: number | null;
  verdictAt: number | null;
  logisticsAt: number | null;
  logisticsQueryId: string | null;
  askAt: number | null;
  askQid: string | null;
  resolveAt: number | null;
  /** Requests the door refused, e.g. {edit: "409 busy"}. */
  refused: Partial<Record<Action, string>>;
}

export function requiredBeats(ctx: Pick<RunContext, "run" | "backends">): Readonly<Record<BeatId, boolean>> {
  const boxLive = ctx.backends?.box === "gateway";
  const all = Object.fromEntries(BEAT_IDS.map((id) => [id, true])) as Record<BeatId, boolean>;
  return {
    ...all,
    access_before: boxLive,
    access_during: boxLive,
    access_after: boxLive,
    model_answer: ctx.backends !== null && ctx.backends.shelf !== "off",
    lessons_superseded: ctx.run >= 2,
  };
}

type Check = { ok: boolean; detail: string } | { blocked: string };

function accessCheck(events: readonly Seen[], ctx: RunContext, id: string, phase: AccessRow["phase"]): Check {
  const want: Array<[Side, number]> = phase === "during" ? [["glass", 200]] : ctx.setup === "A" ? [["desk", 403], ["door", 403]] : [["desk", 403]];
  const shown = phase !== "during" && ctx.setup === "B" ? [...want, ["door", 0] as [Side, number]] : want;
  let ok = true;
  const parts = shown.map(([caller, status]) => {
    const row = accessOf(events, id, caller, phase)?.ev.row;
    if (want.some(([c]) => c === caller)) ok &&= row?.status === status;
    return row ? `${caller} ${row.status} ${quote(row.body)}` : `${caller}: no probe`;
  });
  return { ok, detail: parts.join(" · ") };
}

/** I-14: a correct PIN pages everyone before any birth. Each role's first incident_open page against the glass's born_at. */
function pagesFirstCheck(events: readonly Seen[], id: string): Check {
  const firsts = new Map<RoleId, number>();
  for (const s of ofType(events, "page", id)) {
    if (s.ev.page.template_id === "incident_open" && !firsts.has(s.ev.page.role)) firsts.set(s.ev.page.role, Date.parse(s.ev.page.sent_at));
  }
  const bornAt = ofType(events, "computer", id).find((s) => s.ev.row.role === "glass" && s.ev.row.born_at !== null)?.ev.row.born_at ?? null;
  if (!firsts.size) return { ok: false, detail: "no incident_open page" };
  if (bornAt === null) return { ok: false, detail: `${firsts.size} page(s), but no glass row with born_at` };
  const born = Date.parse(bornAt);
  const late = [...firsts].filter(([, sent]) => sent > born).map(([role]) => role);
  const lead = born - Math.max(...firsts.values());
  return late.length
    ? { ok: false, detail: `paged after the birth: ${late.join(", ")}` }
    : { ok: true, detail: `${firsts.size} on-call page(s), the last sent ${secs(lead)} before the glass was born` };
}

function erSheetCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const door = ofType(events, "incident", id).find((s) => s.ev.incident.t_er_sheet_ms !== null)?.ev.incident.t_er_sheet_ms ?? null;
  const tl = timelineOf(events, id, "er_sheet_written")?.ev.event.latency_s;
  const seen = erSheetSeenOf(events, id);
  const [ms, src] = door !== null ? [door, "door"] : tl !== undefined ? [tl * 1000, "timeline"] : seen !== null ? [seen - ctx.t0, "observed"] : [null, ""];
  if (ms === null) return { ok: false, detail: "no er_sheet status, er_sheet_written event or t_er_sheet_ms" };
  const also = seen !== null && src !== "observed" ? `; seen at ${secs(seen - ctx.t0)}` : "";
  return { ok: ms <= ER_SHEET_BUDGET_MS, detail: `${secs(ms)} after the PIN (${src}${also}); budget ${secs(ER_SHEET_BUDGET_MS)}` };
}

function planEditCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  if (ctx.editAt !== null) {
    const page = pageOf(events, id, "on_call_changed", ctx.editAt);
    if (!page) return { ok: false, detail: `no on_call_changed page after the ${ADA_EDIT.edit_id} edit` };
    const ms = page.rx - ctx.editAt;
    const okRole = page.ev.page.role === ADA_EDIT.new_first;
    return { ok: okRole && ms <= PLAN_EDIT_BUDGET_MS, detail: `on_call_changed → ${page.ev.page.role}${okRole ? "" : ` (expected ${ADA_EDIT.new_first})`} ${secs(ms)} after the edit; budget ${secs(PLAN_EDIT_BUDGET_MS)}` };
  }
  const changed = timelineOf(events, id, "plan_changed");
  const page = changed ? pageOf(events, id, "on_call_changed", changed.rx) : null;
  if (!changed || !page) return { ok: false, detail: changed ? "plan_changed, but no on_call_changed page after it" : "no plan_changed event (a person edits plan.md in Box)" };
  return { ok: true, detail: `${changed.ev.event.role} edited plan.md; on_call_changed → ${page.ev.page.role} ${secs(page.rx - changed.rx)} after plan_changed (save time unknown)` };
}

function logisticsCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const mine = ofType(events, "logistics", id).filter((s) => ctx.logisticsQueryId === null || s.ev.answer.query_id === ctx.logisticsQueryId);
  const hit = mine.find((s) => s.ev.answer.source === "memory" && s.ev.answer.answer !== null);
  if (!hit) return { ok: false, detail: mine.length ? `answered from ${mine[0]!.ev.answer.source}, not memory` : `no logistics answer${ctx.logisticsQueryId ? ` for ${ctx.logisticsQueryId}` : ""}` };
  const a = hit.ev.answer;
  const seen = ctx.logisticsAt === null ? "" : ` · seen ${secs(hit.rx - ctx.logisticsAt)} after the request`;
  return { ok: true, detail: `${quote(a.answer!.name)} · ${a.latency_ms} ms from memory (desk)${seen}` };
}

function modelAnswerCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  if (ctx.backends?.shelf === "off") return { ok: false, detail: "shelf off: Ask answers 503" };
  const a = ofType(events, "answer", id).find((s) => ctx.askQid === null || s.ev.q_id === ctx.askQid)?.ev;
  if (!a) return { ok: false, detail: ctx.askQid ? `no answer event for ${ctx.askQid}` : "no question asked (the model never reported ready)" };
  const gateway = ctx.backends?.box === "gateway";
  const ok = a.ok && a.version !== null && (!gateway || a.box_file_id !== null);
  const where = a.box_file_id ? `Box file ${a.box_file_id}` : gateway ? "no Box file id" : "fake Box: the answer stays in the glass";
  return { ok, detail: `${a.q_id} ${a.ok ? "ok" : "failed"} in ${secs(a.ms)} · v${a.version ?? "-"} · ${where}` };
}

function afterResolve(seen: Seen | null, ctx: RunContext, what: string, extra = ""): Check {
  if (!seen) return { ok: false, detail: `no ${what}${ctx.resolveAt === null ? " (Resolve was not sent)" : ""}` };
  return { ok: true, detail: `${ctx.resolveAt === null ? "seen" : `${secs(seen.rx - ctx.resolveAt)} after Resolve`}${extra}` };
}

function checksFor(events: readonly Seen[], ctx: RunContext, id: string, issues: readonly string[], counts: Recorder["counts"]): Record<BeatId, Check> {
  const ack = ofType(events, "ack", id)[0];
  const ackTl = timelineOf(events, id, "page_acked");
  const rering = reRingOf(events, id);
  const answered = timelineOf(events, id, "ask_answered");
  const lessons = timelineOf(events, id, "lessons_kept");
  const gone = glassGoneOf(events, id);
  const firstPage = ofType(events, "page", id)[0];
  return {
    access_before: accessCheck(events, ctx, id, "before"),
    pages_first: pagesFirstCheck(events, id),
    er_sheet: erSheetCheck(events, ctx, id),
    ack: ack
      ? { ok: true, detail: `${ack.ev.role} acked ${ack.ev.page_id} after ${ack.ev.latency_s} s` }
      : ackTl
        ? { ok: true, detail: `page_acked: ${ackTl.ev.event.role} after ${ackTl.ev.event.latency_s} s` }
        : { ok: false, detail: "no ack" },
    rering: rering ? { ok: true, detail: `${rering.how}; seen ${secs(rering.rx - (firstPage?.rx ?? ctx.t0))} after the first page` } : { ok: false, detail: "no re-ring or escalation seen" },
    access_during: accessCheck(events, ctx, id, "during"),
    ask_answered: answered
      ? { ok: true, detail: `${answered.ev.event.role} answered ${answered.ev.event.verdict}: ${answered.ev.event.step}${ctx.verdictAt === null ? "" : `, ${secs(answered.rx - ctx.verdictAt)} after the tap`}` }
      : { ok: false, detail: askDecisionOf(events, id) ? "an ASK was sent but no ask_answered event" : "no ASK decision from the desk" },
    plan_edit: planEditCheck(events, ctx, id),
    logistics_memory: logisticsCheck(events, ctx, id),
    model_answer: modelAnswerCheck(events, ctx, id),
    postmortem: afterResolve(timelineOf(events, id, "postmortem_written"), ctx, "postmortem_written event"),
    lessons_kept:
      lessons && (lessons.ev.event.count ?? 0) < 1
        ? { ok: false, detail: "lessons_kept with count 0" }
        : afterResolve(lessons, ctx, "lessons_kept event", lessons ? ` · ${lessons.ev.event.count} kept` : ""),
    lessons_superseded: { blocked: NO_UI_PATH.superseded },
    access_after: accessCheck(events, ctx, id, "after"),
    glass_gone: afterResolve(gone, ctx, "glass row in state gone", gone ? ` · ${gone.ev.row.name} lived ${gone.ev.row.lived_s ?? "?"} s` : ""),
    outside_window: { blocked: NO_UI_PATH.outside_window },
    contract: issues.length
      ? { ok: false, detail: `${issues.length} issue(s); first: ${issues[0]}` }
      : { ok: true, detail: `${counts.events} events and ${counts.responses} responses valid` },
  };
}

/** Every beat of one run, in film order, with whether it is required and why it passed or not. */
export function evaluateBeats(events: readonly Seen[], ctx: RunContext, issues: readonly string[], counts: Recorder["counts"]): BeatResult[] {
  const required = requiredBeats(ctx);
  const id = ctx.incidentId;
  const checks = id === null ? null : checksFor(events, ctx, id, issues, counts);
  return BEAT_IDS.map((b) => {
    const c: Check = checks?.[b] ?? { ok: false, detail: `no incident: ${ctx.startError ?? "not started"}` };
    const status: BeatStatus = "blocked" in c ? (required[b] ? "blocked" : "skip") : c.ok ? "pass" : required[b] ? "fail" : "skip";
    const action = ACTION_FOR[b];
    const refused = action && !("blocked" in c) && !c.ok ? ctx.refused[action] : undefined;
    const detail = "blocked" in c ? (required[b] ? c.blocked : `not required in run ${ctx.run}`) : refused ? `${c.detail} (the door refused ${action}: ${refused})` : c.detail;
    return { id: b, label: BEAT_LABELS[b], required: required[b], status, detail };
  });
}

export const runPassed = (results: readonly BeatResult[]) => results.every((r) => !r.required || r.status === "pass");

// ---- timings -----------------------------------------------------------------------------------

export interface Timings {
  v: 1;
  tool: "scripts/beats.ts";
  /** true when /health's version starts with "fake": the numbers come from a scripted door, not a measurement. */
  synthetic: boolean;
  door: string;
  door_version: string | null;
  mode: CheckMode;
  setup: Setup;
  run: number;
  runs: number;
  incident_id: string | null;
  glass: string | null;
  started_at: string;
  finished_at: string;
  backends: Backends | null;
  pass: boolean;
  /** Milliseconds, as the checker saw them, from the PIN (demo: the POST /api/demo request; drill: opened_at) unless named otherwise. */
  ms: Record<string, number | null>;
  /** From the glass's birth to its confirmed 404, as the door reported them. */
  access_window: { from: string | null; to: string | null; seconds: number | null };
  beats: BeatResult[];
  event_counts: Partial<Record<UiEventType, number>>;
  issues: string[];
}

export function timingsOf(rec: Recorder, ctx: RunContext, results: BeatResult[], meta: { door: string; health: Health | null; runs: number; finishedAt: number }): Timings {
  const id = ctx.incidentId ?? "";
  const ev = rec.events;
  const since = (rx: number | null | undefined, from: number | null) => (rx === null || rx === undefined || from === null ? null : rx - from);
  const firstPage = ofType(ev, "page", id)[0]?.rx ?? null;
  const glassRows = ofType(ev, "computer", id).filter((s) => s.ev.row.role === "glass");
  const from = glassRows.find((s) => s.ev.row.born_at !== null)?.ev.row.born_at ?? null;
  const to = glassGoneOf(ev, id)?.ev.row.gone_at ?? null;
  const logistics = ofType(ev, "logistics", id).find((s) => s.ev.answer.query_id === ctx.logisticsQueryId);
  const answer = ofType(ev, "answer", id).find((s) => s.ev.q_id === ctx.askQid);
  const counts: Partial<Record<UiEventType, number>> = {};
  for (const s of ev) counts[s.ev.type] = (counts[s.ev.type] ?? 0) + 1;
  return {
    v: 1,
    tool: "scripts/beats.ts",
    synthetic: /^fake/i.test(meta.health?.version ?? ""),
    door: meta.door,
    door_version: meta.health?.version ?? null,
    mode: ctx.mode,
    setup: ctx.setup,
    run: ctx.run,
    runs: meta.runs,
    incident_id: ctx.incidentId,
    glass: ofType(ev, "incident", id).reverse().find((s) => s.ev.incident.glass !== null)?.ev.incident.glass ?? glassRows[0]?.ev.row.name ?? null,
    started_at: new Date(ctx.t0).toISOString(),
    finished_at: new Date(meta.finishedAt).toISOString(),
    backends: ctx.backends,
    pass: runPassed(results),
    ms: {
      first_page: since(firstPage, ctx.t0),
      er_sheet_door: ofType(ev, "incident", id).find((s) => s.ev.incident.t_er_sheet_ms !== null)?.ev.incident.t_er_sheet_ms ?? null,
      er_sheet_seen: since(erSheetSeenOf(ev, id), ctx.t0),
      first_ack: since(ofType(ev, "ack", id)[0]?.rx, ctx.t0),
      first_decision: since(ofType(ev, "decision", id)[0]?.rx, ctx.t0),
      rering_after_first_page: since(reRingOf(ev, id)?.rx, firstPage),
      verdict_to_answered: since(timelineOf(ev, id, "ask_answered")?.rx, ctx.verdictAt),
      edit_to_on_call_changed: since(ctx.editAt === null ? null : pageOf(ev, id, "on_call_changed", ctx.editAt)?.rx, ctx.editAt),
      logistics_seen: since(logistics?.rx, ctx.logisticsAt),
      logistics_desk: logistics?.ev.answer.latency_ms ?? null,
      model_ready: since(modelReadyOf(ev, id), ctx.t0),
      answer_seen: since(answer?.rx, ctx.askAt),
      answer_glass: answer?.ev.ms ?? null,
      resolve_to_postmortem: since(timelineOf(ev, id, "postmortem_written")?.rx, ctx.resolveAt),
      resolve_to_lessons: since(timelineOf(ev, id, "lessons_kept")?.rx, ctx.resolveAt),
      resolve_to_gone: since(glassGoneOf(ev, id)?.rx, ctx.resolveAt),
    },
    access_window: { from, to, seconds: from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 1000) : null },
    beats: results,
    event_counts: counts,
    issues: rec.issues.slice(0, 50),
  };
}

export function formatTable(results: readonly BeatResult[], header: string): string {
  const mark: Record<BeatStatus, string> = { pass: "PASS", fail: "FAIL", skip: "skip", blocked: "BLOCKED" };
  const w = Math.max(...results.map((r) => r.label.length));
  const lines = results.map((r) => `${mark[r.status].padEnd(7)}  ${(r.required ? "" : "(opt) ") + r.label}`.padEnd(w + 17) + r.detail);
  const req = results.filter((r) => r.required);
  const passed = req.filter((r) => r.status === "pass").length;
  const verdict = `${runPassed(results) ? "PASS" : "FAIL"}: ${passed}/${req.length} required beats passed`;
  return [header, ...lines, verdict].join("\n");
}

// ---- the door's API ----------------------------------------------------------------------------

export interface Reply<T> {
  status: number;
  ok: boolean;
  body: T | ApiError | null;
}

/** Calls one API_ROUTES route: the request body is checked against its `req` schema, the response against `res` (or ApiError). */
export function doorApi(base: string, rec: Recorder, fetchImpl: typeof fetch = fetch) {
  async function call<T>(method: "GET" | "POST", path: string, params: Record<string, string> = {}, body?: unknown, query = ""): Promise<Reply<T>> {
    const route = API_ROUTES.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`beat checker bug: ${method} ${path} is not in API_ROUTES`);
    if (route.req) {
      const bad = validateApi(route.req, body);
      if (bad.length) throw new Error(`beat checker bug: the ${method} ${path} body fails ${route.req}: ${bad.join("; ")}`);
    }
    const url = base + path.replace(/:(\w+)/g, (_, k: string) => encodeURIComponent(params[k] ?? "")) + query;
    const r = await fetchImpl(url, { method, headers: route.req ? { "content-type": "application/json" } : {}, body: route.req ? JSON.stringify(body) : undefined });
    const text = await r.text();
    const ok = r.status >= 200 && r.status < 300;
    const label = `${method} ${path} → ${r.status}`;
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      rec.response(label, ["$: not JSON"]);
      return { status: r.status, ok: false, body: null };
    }
    const schema = ok ? route.res : "ApiError";
    rec.response(label, schema === "html" || schema === "sse" || schema === "json" ? [] : validateApi(schema, parsed));
    return { status: r.status, ok, body: parsed as T | ApiError };
  }
  const q = (token: string) => `?token=${encodeURIComponent(token)}`;
  return {
    health: () => call<Health>("GET", "/health"),
    demo: (pin: string) => call<DemoResponse>("POST", "/api/demo", {}, { demo_pin: pin }),
    view: (id: string, token: string) => call<IncidentView>("GET", "/api/incidents/:id", { id }, undefined, q(token)),
    ack: (id: string, token: string, page_id: string) => call<{ ok: true }>("POST", "/api/incidents/:id/ack", { id }, { token, page_id }),
    verdict: (id: string, token: string, decision_id: string) => call<{ ok: true }>("POST", "/api/incidents/:id/verdict", { id }, { token, decision_id, verdict: "yes" }),
    edit: (id: string, token: string) => call<{ ok: true }>("POST", "/api/incidents/:id/edit", { id }, { token, edit_id: ADA_EDIT.edit_id }),
    logistics: (token: string, need: NeedKind, place: string) => call<{ query_id: string }>("POST", "/api/logistics", {}, { token, need, place, live: false }),
    ask: (id: string, token: string, question: string) => call<{ q_id: string }>("POST", "/api/incidents/:id/ask", { id }, { token, question }),
    resolve: (id: string, token: string) => call<{ ok: true }>("POST", "/api/incidents/:id/resolve", { id }, { token }),
  };
}
export type DoorApi = ReturnType<typeof doorApi>;

const failure = (r: Reply<unknown>) => `${r.status} ${(r.body as ApiError | null)?.error ?? "no body"}`;
/** Note a refused request on the context; true when the door accepted it. */
function refuse(ctx: RunContext, action: Action, r: Reply<unknown>): boolean {
  if (!r.ok) ctx.refused[action] = failure(r);
  return r.ok;
}

// ---- driving one run ---------------------------------------------------------------------------

/** Step timeouts (ms). Setup B's PIN → first desk page is about 15-18 s (§6); the model may take minutes. */
export const WAIT_MS = {
  firstPage: 20_000,
  erSheet: 60_000,
  ask: 90_000,
  answered: 20_000,
  edit: 30_000,
  logistics: 30_000,
  modelReady: 240_000,
  answer: 150_000,
  reRingAfterFirstPage: 90_000,
  postmortem: 90_000,
  lessons: 45_000,
  gone: 60_000,
  accessAfter: 30_000,
} as const;

function newContext(args: BeatArgs, run: number, backends: Backends | null): RunContext {
  return {
    setup: args.setup,
    mode: args.mode,
    run,
    backends,
    incidentId: null,
    startError: null,
    t0: Date.now(),
    editAt: null,
    verdictAt: null,
    logisticsAt: null,
    logisticsQueryId: null,
    askAt: null,
    askQid: null,
    resolveAt: null,
    refused: {},
  };
}

/**
 * POST /api/demo, waiting out a 429 (one demo per IP per 5 min, §3.7) when its retry_after_s fits the deadline.
 * ctx.t0 is the moment of the request that started the demo.
 */
async function startDemo(api: DoorApi, args: BeatArgs, ctx: RunContext, wait: (ms: number) => number): Promise<Reply<DemoResponse>> {
  for (;;) {
    ctx.t0 = Date.now();
    const r = await api.demo(args.demoPin);
    const retryMs = r.status === 429 ? ((r.body as ApiError | null)?.retry_after_s ?? -1) * 1000 : -1;
    if (retryMs < 0 || wait(retryMs) < retryMs) return r;
    console.error(`POST /api/demo → 429: retrying in ${retryMs / 1000} s`);
    await Bun.sleep(retryMs);
  }
}

/** Demo mode: start a demo and play every part, in film order. Returns the run's context. */
export async function driveDemo(api: DoorApi, rec: Recorder, args: BeatArgs, ctx: RunContext, wait: (ms: number) => number): Promise<RunContext> {
  const started = await startDemo(api, args, ctx, wait);
  if (!started.ok) return { ...ctx, startError: `POST /api/demo → ${failure(started)}` };
  const { incident_id: id, token, queue_position } = started.body as DemoResponse;
  ctx.incidentId = id;
  const first = await rec.until((e) => pageOf(e, id, "incident_open"), wait(queue_position > 0 ? Infinity : WAIT_MS.firstPage));
  if (first) refuse(ctx, "ack", await api.ack(id, token, first.ev.page.page_id));
  await rec.until((e) => erSheetSeenOf(e, id), wait(WAIT_MS.erSheet));

  const ask = await rec.until((e) => askDecisionOf(e, id), wait(WAIT_MS.ask));
  if (ask) {
    ctx.verdictAt = Date.now();
    refuse(ctx, "verdict", await api.verdict(id, token, ask.decision_id));
    await rec.until((e) => timelineOf(e, id, "ask_answered"), wait(WAIT_MS.answered));
  }

  if (ctx.backends?.box === "fake") {
    ctx.editAt = Date.now();
    if (refuse(ctx, "edit", await api.edit(id, token))) await rec.until((e) => pageOf(e, id, "on_call_changed", ctx.editAt!), wait(WAIT_MS.edit));
  } else await rec.until((e) => pageOf(e, id, "on_call_changed"), wait(WAIT_MS.edit * 4));

  ctx.logisticsAt = Date.now();
  const query = await api.logistics(token, args.need, args.place);
  if (refuse(ctx, "logistics", query)) {
    const qid = (query.body as { query_id: string }).query_id;
    ctx.logisticsQueryId = qid;
    await rec.until((e) => ofType(e, "logistics", id).find((s) => s.ev.answer.query_id === qid) ?? null, wait(WAIT_MS.logistics));
  }

  if (ctx.backends !== null && ctx.backends.shelf !== "off" && (await rec.until((e) => modelReadyOf(e, id), wait(WAIT_MS.modelReady))) !== null) {
    ctx.askAt = Date.now();
    const asked = await api.ask(id, token, args.question);
    if (refuse(ctx, "ask", asked)) {
      const qid = (asked.body as { q_id: string }).q_id;
      ctx.askQid = qid;
      await rec.until((e) => ofType(e, "answer", id).find((s) => s.ev.q_id === qid) ?? null, wait(WAIT_MS.answer));
    }
  }

  const reRingBy = (first?.rx ?? ctx.t0) + WAIT_MS.reRingAfterFirstPage - Date.now();
  await rec.until((e) => reRingOf(e, id), wait(Math.max(0, reRingBy)));

  ctx.resolveAt = Date.now();
  // A refusal may only mean the door already resolved (a fake door with --auto on), so the events are still awaited.
  refuse(ctx, "resolve", await api.resolve(id, token));
  await afterResolution(rec, ctx, id, wait);
  await api.view(id, token);
  return ctx;
}

async function afterResolution(rec: Recorder, ctx: RunContext, id: string, wait: (ms: number) => number): Promise<void> {
  await rec.until((e) => timelineOf(e, id, "postmortem_written"), wait(WAIT_MS.postmortem));
  await rec.until((e) => timelineOf(e, id, "lessons_kept"), wait(WAIT_MS.lessons));
  await rec.until((e) => glassGoneOf(e, id), wait(WAIT_MS.gone));
  const callers: Side[] = ctx.setup === "A" ? ["desk", "door"] : ["desk"];
  await rec.until((e) => (callers.every((c) => accessOf(e, id, c, "after")) ? true : null), wait(WAIT_MS.accessAfter));
}

/** The events an IncidentView already holds, so a checker that attaches mid-drill sees the beats it missed. */
export function eventsFromView(v: IncidentView, t: number): Array<{ ev: UiEvent; rx: number }> {
  const id = v.incident_id;
  const { pages, decisions, timeline, airlock, glass_status, proofs, access, answers, ...summary } = v;
  const out: Array<{ ev: UiEvent; rx: number }> = [{ ev: { type: "incident", t, incident: summary }, rx: t }];
  for (const page of pages) out.push({ ev: { type: "page", t, page }, rx: Date.parse(page.sent_at) });
  for (const decision of decisions) out.push({ ev: { type: "decision", t, incident_id: id, decision }, rx: t });
  for (const { event, text } of timeline) out.push({ ev: { type: "timeline", t, incident_id: id, event, text }, rx: Date.parse(event.at) });
  for (const crossing of airlock) out.push({ ev: { type: "airlock", t, crossing }, rx: Date.parse(crossing.at) });
  if (glass_status) out.push({ ev: { type: "glass_status", t, incident_id: id, status: glass_status }, rx: t });
  for (const result of proofs) out.push({ ev: { type: "proof", t, result }, rx: Date.parse(result.at) });
  for (const row of access) out.push({ ev: { type: "access", t, row }, rx: Date.parse(row.at) });
  for (const a of answers) out.push({ ev: { type: "answer", t, incident_id: id, ...a }, rx: t });
  return out.sort((a, b) => a.rx - b.rx);
}

/** Drill mode: attach with the incident token, backfill from the incident view, and watch until the glass is gone. */
export async function watchDrill(api: DoorApi, rec: Recorder, args: BeatArgs, ctx: RunContext, wait: (ms: number) => number): Promise<RunContext> {
  const id = tokenIncident(args.token ?? "");
  if (id === null) return { ...ctx, startError: "the token is not an incident or demo token" };
  const view = await api.view(id, args.token!);
  if (!view.ok) return { ...ctx, startError: `GET /api/incidents/:id → ${failure(view)}` };
  const v = view.body as IncidentView;
  ctx.incidentId = id;
  ctx.t0 = Date.parse(v.opened_at);
  for (const { ev, rx } of eventsFromView(v, Date.now())) rec.add(ev, rx, true);
  const resolve = await rec.until((e) => timelineOf(e, id, "resolve_requested"), wait(Infinity));
  ctx.resolveAt = resolve?.rx ?? null;
  await afterResolution(rec, ctx, id, wait);
  return ctx;
}

// ---- main --------------------------------------------------------------------------------------

export interface RunOutcome {
  results: BeatResult[];
  timings: Timings;
  table: string;
}

/** Injected for tests: the fetch to use, and a cap on every single wait (ms). */
export interface CheckDeps {
  fetch?: typeof fetch;
  capMs?: number;
}

/** One run against a live door: health, stream, drive or watch, evaluate. Throws if the door cannot be reached. */
export async function checkOnce(args: BeatArgs, run: number, deps: CheckDeps = {}): Promise<RunOutcome> {
  const fetchImpl = deps.fetch ?? fetch;
  const rec = new Recorder();
  const api = doorApi(args.door, rec, fetchImpl);
  const health = await api.health();
  const h = health.ok ? (health.body as Health) : null;
  const ctx = newContext(args, run, h?.backends ?? null);
  const deadline = Date.now() + args.timeoutS * 1000;
  const wait = (ms: number) => Math.min(ms, deps.capMs ?? Infinity, Math.max(0, deadline - Date.now()));
  const stream = openStream(
    `${args.door}/events${args.token ? `?token=${encodeURIComponent(args.token)}` : ""}`,
    (m) => rec.onSse(m),
    (why) => rec.issues.push(why),
    fetchImpl,
  );
  await stream.ready;
  const done = args.mode === "demo" ? await driveDemo(api, rec, args, ctx, wait) : await watchDrill(api, rec, args, ctx, wait);
  stream.close();
  const results = evaluateBeats(rec.events, done, rec.issues, rec.counts);
  const timings = timingsOf(rec, done, results, { door: args.door, health: h, runs: args.runs, finishedAt: Date.now() });
  const header = `Beat checker · ${args.mode} · Setup ${args.setup} · run ${run}/${args.runs} · incident ${done.incidentId ?? "-"} · ${args.door}${timings.synthetic ? " · SYNTHETIC (fake door)" : ""}`;
  return { results, timings, table: formatTable(results, header) };
}

function defaultOut(t: Timings): string {
  const stamp = t.started_at.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `scratch/beats/${t.incident_id ?? "none"}-run${t.run}-${stamp}.json`;
}

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const { args } = parsed;
  let pass = true;
  for (let run = 1; run <= args.runs; run++) {
    let outcome: RunOutcome;
    try {
      outcome = await checkOnce(args, run);
    } catch (e) {
      console.error(`cannot reach the door at ${args.door}: ${(e as Error).message}`);
      return 2;
    }
    const out = args.out === null ? defaultOut(outcome.timings) : args.runs === 1 ? args.out : args.out.replace(/(\.json)?$/, `-run${run}.json`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(outcome.timings, null, 2)}\n`);
    console.log(`${outcome.table}\ntimings: ${out}\n`);
    pass &&= outcome.timings.pass;
  }
  return pass ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
