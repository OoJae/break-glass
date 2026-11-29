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
 * the shelf is not off. "Lessons superseded" is required on the second run (--runs 2). The proof buttons of the
 * 68-76 s shot are shown but never required. Everything else is required in every run. The plan edit must page
 * child_a, timed from the checker's own edit (demo, fake Box) or from the door's fake_edit crossing (watching, fake
 * Box); with real Box it is not timed, and the detail says so. The postmortem and
 * box_writes_outside_window come from the `postmortem` UI event (or IncidentView.postmortem after a reload), kept and
 * superseded from the `lessons` UI event.
 *
 * A /health that fails its schema, or backends that contradict --setup, fail the run before anything is driven. A
 * dropped event stream is reopened with the same token and backfilled from GET /api/incidents/:id; the gap is noted.
 * The glass's deletion must reach the stream (or a reload the page makes too): a gone row that only the checker's
 * reload after the run finds fails, since the page never struck the glass through.
 * Exit code: 0 when every required beat passed, 1 when one failed, 2 on bad arguments, a door that does not answer
 * at all, or a bug in the checker. A door whose /health version starts with "fake" makes the timings synthetic: true.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stableStringify } from "../src/core/schema.ts";
import {
  API_ROUTES,
  BOXMOUNT_POLL_MS,
  DESK_SPRITE,
  DEV_DESK_SPRITE,
  NEED_KINDS,
  PAGE_TEMPLATES,
  PATTERNS,
  TEMPLATE_IDS,
  TEXT_PATTERNS,
  V,
  displayText,
  validateApi,
  validateUiEvent,
  type AccessRow,
  type ApiError,
  type Backends,
  type ComputerRow,
  type DecisionRecord,
  type DemoResponse,
  type EventType,
  type Health,
  type IncidentView,
  type NeedKind,
  type ProofCheck,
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
/** The door's SSE `retry:` (ms): how long the checker waits before reopening a dropped stream. */
export const SSE_RETRY_MS = 2_000;
/**
 * A stream event identical to a backfilled one is the same emission (dropped once) when its `t` is at most this long
 * after the backfill. Later, it is a new emission, such as a re-ring, which the pager never sends sooner than 60 s.
 */
export const BACKFILL_FENCE_MS = 2_000;
/** A request the door has not answered by then is reported as no response (status 0), so a hung door cannot hang a take. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** The event stream must open by then, or the door counts as unreachable. */
export const STREAM_OPEN_TIMEOUT_MS = 15_000;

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

/**
 * Why the door's backends are not the setup the run claims, or null. Setup A is a Sprite door with the capped token
 * and the bgx-desk desk (or the no-card relay's local mailbox); Setup B is the laptop door over `sprite api` with the
 * desk on hg-dev. A wrong --setup would change which beats are required, so it fails the run.
 */
export function setupIssue(setup: Setup, b: Backends): string | null {
  const fits = setup === "A" ? b.transport === "token" && (b.desk === DESK_SPRITE || b.desk.startsWith("local:")) : b.transport === "cli" && b.desk === DEV_DESK_SPRITE;
  if (fits) return null;
  const want = setup === "A" ? `transport token and desk ${DESK_SPRITE}` : `transport cli and desk ${DEV_DESK_SPRITE}`;
  return `--setup ${setup} needs ${want}, but /health says transport ${b.transport} and desk ${displayText(b.desk, 40)}`;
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

export interface StreamHooks {
  /** The stream ended or failed after it had opened; the checker reopens it after SSE_RETRY_MS. */
  onDrop(why: string): void;
  /** The stream is open again after a drop. */
  onReopen(): void;
}

/**
 * Open the door's event stream and keep it open: a stream that ends or fails is reopened with the same URL (and so the
 * same ?token=) after `retryMs`, as the door's `retry:` asks. `ready` resolves once the first connection is open and
 * rejects if it cannot be opened at all.
 */
export function openStream(url: string, onMessage: (m: SseMessage) => void, hooks: StreamHooks, fetchImpl: typeof fetch = fetch, retryMs = SSE_RETRY_MS) {
  const ac = new AbortController();
  let opened = false;
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  const pause = (ms: number) =>
    new Promise<void>((res) => {
      const timer = setTimeout(res, ms);
      ac.signal.addEventListener("abort", () => (clearTimeout(timer), res()), { once: true });
    });
  const connect = async (): Promise<void> => {
    const r = await fetchImpl(url, { signal: ac.signal, headers: { accept: "text/event-stream" } });
    if (r.status !== 200 || !r.body) throw new Error(`GET ${new URL(url).pathname} → ${r.status}`);
    if (opened) hooks.onReopen();
    else {
      opened = true;
      resolveReady();
    }
    const feed = createSseParser(onMessage);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      feed(dec.decode(value, { stream: true }));
    }
  };
  const done = (async () => {
    while (!ac.signal.aborted) {
      let why = "the event stream ended";
      try {
        await connect();
      } catch (e) {
        if (ac.signal.aborted) return;
        if (!opened) return rejectReady(e as Error);
        why = `the event stream failed: ${(e as Error).message}`;
      }
      if (ac.signal.aborted) return;
      hooks.onDrop(why);
      await pause(retryMs);
    }
  })();
  return { ready, done, close: () => ac.abort() };
}

// ---- the record of one run ---------------------------------------------------------------------

export type Ev<K extends UiEventType> = Extract<UiEvent, { type: K }>;
/**
 * One valid UiEvent and when the checker received it (epoch ms). A backfilled one came from GET /api/incidents/:id or
 * /api/computers: at the start of a watch, after a reconnect (the page reloads then too), or, `late`, in the reload
 * after the run, which the page never makes, so the page did not show it.
 */
export interface Seen {
  ev: UiEvent;
  rx: number;
  backfilled?: boolean;
  late?: boolean;
}
/** A Seen narrowed to one event type. */
export interface Hit<K extends UiEventType> {
  ev: Ev<K>;
  rx: number;
  backfilled?: boolean;
  late?: boolean;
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

/** A stretch of the run with no event stream: from the drop to the reopen (null while it is still down). */
export interface StreamGap {
  from: number;
  to: number | null;
  why: string;
}

/** Every valid event of one run, every contract issue, the stream's gaps, and waiters for the driver. */
export class Recorder {
  readonly events: Seen[] = [];
  readonly issues: string[] = [];
  readonly gaps: StreamGap[] = [];
  readonly counts = { events: 0, responses: 0, transport: 0 };
  /** Backfilled events not yet repeated by the stream: how many, and until when (`t`) a repeat is the same emission. */
  private readonly backfilled = new Map<string, { n: number; fence: number }>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly fenceMs = BACKFILL_FENCE_MS) {}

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

  /** A stream event. One that repeats a backfilled event (same content, `t` no later than the fence) is dropped once. */
  add(ev: UiEvent, rx: number): void {
    const key = withoutT(ev);
    const b = this.backfilled.get(key);
    if (b && b.n > 0 && ev.t <= b.fence) {
      b.n--;
      return;
    }
    this.push({ ev, rx });
  }

  /**
   * Events from GET /api/incidents/:id, taken at `at` (epoch ms). An event already recorded is skipped, so a backfill
   * after a reconnect adds only what the gap missed; the stream's own copy of a new one is then dropped once. `late`
   * marks the reload after the run, which the page never makes.
   */
  backfill(items: ReadonlyArray<{ ev: UiEvent; rx: number }>, at: number, late = false): void {
    const have = new Set(this.events.map((s) => withoutT(s.ev)));
    for (const { ev, rx } of items) {
      const key = withoutT(ev);
      if (have.has(key)) continue;
      const b = this.backfilled.get(key);
      this.backfilled.set(key, { n: (b?.n ?? 0) + 1, fence: at + this.fenceMs });
      this.push(late ? { ev, rx, backfilled: true, late: true } : { ev, rx, backfilled: true });
    }
  }

  response(route: string, issues: readonly string[]): void {
    this.counts.responses++;
    for (const i of issues) this.issues.push(`${route}: ${i}`);
  }

  /** The stream dropped. Further drops before a reopen belong to the same gap. */
  drop(why: string, at = Date.now()): void {
    if (this.gaps.at(-1)?.to !== null) this.gaps.push({ from: at, to: null, why });
  }

  reopen(at = Date.now()): void {
    const open = this.gaps.at(-1);
    if (open && open.to === null) open.to = at;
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

  private push(seen: Seen): void {
    this.events.push(seen);
    for (const l of [...this.listeners]) l();
  }
}

/** The stream's gaps in one line, or null when it never dropped. */
export function gapsNote(gaps: readonly StreamGap[]): string | null {
  if (!gaps.length) return null;
  const open = gaps.find((g) => g.to === null);
  const longest = Math.max(...gaps.filter((g) => g.to !== null).map((g) => g.to! - g.from), 0);
  return open
    ? `the event stream dropped ${gaps.length} time(s) and was still down at the end (${open.why})`
    : `the event stream dropped ${gaps.length} time(s) and was reopened and backfilled (longest gap ${secs(longest)})`;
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
const glassRowsOf = (events: readonly Seen[], id: string): Array<Hit<"computer">> => ofType(events, "computer", id).filter((s) => s.ev.row.role === "glass");
/**
 * The incident's glass: the name its incident summary carries last, else the glass row born last. After a birth retry
 * (§6: a stall or a read-back mismatch destroys the attempt and creates `-2`), the destroyed attempt is not it.
 */
export function incidentGlassOf(events: readonly Seen[], id: string): string | null {
  const named = ofType(events, "incident", id).filter((s) => s.ev.incident.glass !== null).at(-1)?.ev.incident.glass;
  if (named) return named;
  const born = glassRowsOf(events, id).filter((s) => s.ev.row.born_at !== null);
  return born.reduce<Hit<"computer"> | null>((last, s) => (last === null || Date.parse(s.ev.row.born_at!) >= Date.parse(last.ev.row.born_at!) ? s : last), null)?.ev.row.name ?? null;
}
/** The incident's glass (incidentGlassOf) read gone. A destroyed birth attempt's row does not count. */
export const glassGoneOf = (events: readonly Seen[], id: string): Hit<"computer"> | null => {
  const name = incidentGlassOf(events, id);
  return glassRowsOf(events, id).find((s) => s.ev.row.state === "gone" && s.ev.row.name === name) ?? null;
};
/** The first birth of any of the incident's glasses: every page goes out before it (I-14), and the access window opens there. */
export const glassBornAt = (events: readonly Seen[], id: string): string | null =>
  glassRowsOf(events, id).reduce<string | null>((first, s) => (s.ev.row.born_at !== null && (first === null || Date.parse(s.ev.row.born_at) < Date.parse(first)) ? s.ev.row.born_at : first), null);
/** Birth attempts of the incident (born, so they existed) other than its glass that never read gone. */
export function attemptsLeft(events: readonly Seen[], id: string): string[] {
  const rows = glassRowsOf(events, id);
  const glass = incidentGlassOf(events, id);
  const names = [...new Set(rows.filter((s) => s.ev.row.born_at !== null).map((s) => s.ev.row.name))].filter((n) => n !== glass);
  return names.filter((n) => !rows.some((s) => s.ev.row.name === n && s.ev.row.state === "gone"));
}
export const modelReadyOf = (events: readonly Seen[], id: string): number | null =>
  ofType(events, "glass_status", id).find((s) => s.ev.status.model === "ready")?.rx ?? timelineOf(events, id, "model_ready")?.rx ?? null;
/** The glass's postmortem_ready as the door showed it: the `postmortem` UI event, or IncidentView.postmortem backfilled. */
export const postmortemOf = (events: readonly Seen[], id: string): Hit<"postmortem"> | null => ofType(events, "postmortem", id)[0] ?? null;
/** The desk's lessons_stored for this incident's ops_lessons: the `lessons` UI event, or IncidentView.lessons backfilled. */
export const lessonsOf = (events: readonly Seen[], id: string): Hit<"lessons"> | null => ofType(events, "lessons", id)[0] ?? null;
export const proofOf = (events: readonly Seen[], id: string, check: ProofCheck): Hit<"proof"> | null =>
  ofType(events, "proof", id).find((s) => s.ev.result.check === check) ?? null;
const modeOf = (events: readonly Seen[], id: string) => ofType(events, "incident", id)[0]?.ev.incident.mode ?? null;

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
 * The first escalation or re-ring. Any of: a page_escalated event; an escalation page; a page marked escalated; an
 * escalated phone; an ack-tracked page delivered again while still unacked (W6's pager re-sends the same page_id with
 * acked_at null and a new sent_at; an ack update carries acked_at); or a new ack-tracked page to the same role with a
 * later sent_at. A second delivery counts only when the stream carried it: a reload's copy of a page is its latest
 * state, not another delivery.
 */
export function reRingOf(events: readonly Seen[], id: string): { rx: number; how: string } | null {
  const found: Array<{ rx: number; how: string }> = [];
  const esc = timelineOf(events, id, "page_escalated");
  if (esc) found.push({ rx: esc.rx, how: `page_escalated (${esc.ev.event.role ?? "?"})` });
  const firstSent = new Map<string, number>();
  const unacked = new Map<string, number>();
  for (const s of ofType(events, "page", id)) {
    const p = s.ev.page;
    if (p.template_id === "escalation") found.push({ rx: s.rx, how: `escalation page to ${p.role}` });
    else if (p.escalated) found.push({ rx: s.rx, how: `page ${p.page_id} marked escalated` });
    if (!ACK_TEMPLATES.has(p.template_id)) continue;
    if (p.acked_at === null && !p.escalated) {
      const n = (unacked.get(p.page_id) ?? 0) + 1;
      unacked.set(p.page_id, n);
      if (n >= 2 && !s.backfilled) found.push({ rx: s.rx, how: `re-rang ${p.role}: ${p.page_id} (${p.template_id}) delivered again, still unacked` });
    }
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
  "proofs",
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
  plan_edit: "plan edit pages the new #1",
  logistics_memory: "logistics answer from memory",
  model_answer: "local-model answer in Box",
  proofs: "proof buttons inside the glass",
  postmortem: "postmortem written before the delete",
  lessons_kept: "lessons kept",
  lessons_superseded: "lessons superseded (second run)",
  access_after: "access after: 403",
  glass_gone: "glass deleted (404)",
  outside_window: "box_writes_outside_window = 0",
  contract: "every event and response valid",
};

export type BeatStatus = "pass" | "fail" | "skip";
export interface BeatResult {
  id: BeatId;
  label: string;
  required: boolean;
  status: BeatStatus;
  detail: string;
}

/** The checker's own requests. A refused one is named in the detail of the beat it drives. */
export type Action = "ack" | "verdict" | "edit" | "logistics" | "ask" | "proof" | "resolve";
const ACTION_FOR: Partial<Record<BeatId, Action>> = {
  ack: "ack",
  ask_answered: "verdict",
  plan_edit: "edit",
  logistics_memory: "logistics",
  model_answer: "ask",
  proofs: "proof",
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
  /** The demo token (demo) or --token (drill), for reopening the stream's backfill. Never printed. */
  token: string | null;
  /** Why there is no incident (a bad /health, the demo POST failed, a bad token…), else null. */
  startError: string | null;
  /** The PIN: just before POST /api/demo, or the drill's opened_at. */
  t0: number;
  editAt: number | null;
  verdictAt: number | null;
  logisticsAt: number | null;
  logisticsQueryId: string | null;
  askAt: number | null;
  askQid: string | null;
  /** The proof buttons the checker pressed (demo mode), in order. */
  proofsAsked: ProofCheck[];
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
    proofs: false,
    lessons_superseded: ctx.run >= 2,
  };
}

type Check = { ok: boolean; detail: string };

/**
 * Why an access row is out of §6 order, or null: "before" at or before the birth, "during" between the birth and the
 * delete, "after" at or after the delete (door clock on both sides). The birth is the incident's first (glassBornAt),
 * the delete its glass's (glassGoneOf), so a birth retry neither closes the window early nor opens it late.
 */
function accessOrderIssue(row: AccessRow, bornAt: string | null, goneAt: string | null): string | null {
  const at = Date.parse(row.at);
  const born = bornAt === null ? null : Date.parse(bornAt);
  const gone = goneAt === null ? null : Date.parse(goneAt);
  if (row.phase === "before") return born === null ? "no glass born_at to order it against" : at > born ? `probed ${secs(at - born)} after the birth` : null;
  if (row.phase === "during") {
    if (born === null) return "no glass born_at to order it against";
    if (at < born) return `probed ${secs(born - at)} before the birth`;
    return gone !== null && at > gone ? `probed ${secs(at - gone)} after the delete` : null;
  }
  return gone === null ? "the glass has no gone_at" : at < gone ? `probed ${secs(gone - at)} before the delete` : null;
}

function accessCheck(events: readonly Seen[], ctx: RunContext, id: string, phase: AccessRow["phase"]): Check {
  const want: Array<[Side, number]> = phase === "during" ? [["glass", 200]] : ctx.setup === "A" ? [["desk", 403], ["door", 403]] : [["desk", 403]];
  const shown = phase !== "during" && ctx.setup === "B" ? [...want, ["door", 0] as [Side, number]] : want;
  const bornAt = glassBornAt(events, id);
  const goneAt = glassGoneOf(events, id)?.ev.row.gone_at ?? null;
  let ok = true;
  const parts = shown.map(([caller, status]) => {
    const row = accessOf(events, id, caller, phase)?.ev.row;
    if (!row) {
      if (want.some(([c]) => c === caller)) ok = false;
      return `${caller}: no probe`;
    }
    const order = want.some(([c]) => c === caller) ? accessOrderIssue(row, bornAt, goneAt) : null;
    if (want.some(([c]) => c === caller)) ok &&= row.status === status && order === null;
    return `${caller} ${row.status} ${quote(row.body)}${order ? ` (out of order: ${order})` : ""}`;
  });
  return { ok, detail: parts.join(" · ") };
}

/** I-14: a correct PIN pages everyone before any birth. Each role's first incident_open page against the glass's born_at. */
function pagesFirstCheck(events: readonly Seen[], id: string): Check {
  const firsts = new Map<RoleId, number>();
  for (const s of ofType(events, "page", id)) {
    if (s.ev.page.template_id === "incident_open" && !firsts.has(s.ev.page.role)) firsts.set(s.ev.page.role, Date.parse(s.ev.page.sent_at));
  }
  const bornAt = glassBornAt(events, id);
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

function ackCheck(events: readonly Seen[], id: string): Check {
  const ack = ofType(events, "ack", id)[0];
  if (ack) return { ok: true, detail: `${ack.ev.role} acked ${ack.ev.page_id} after ${ack.ev.latency_s} s` };
  const tl = timelineOf(events, id, "page_acked");
  return tl ? { ok: true, detail: `page_acked: ${tl.ev.event.role} after ${tl.ev.event.latency_s} s` } : { ok: false, detail: "no ack" };
}

function reRingCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const rering = reRingOf(events, id);
  const firstPage = ofType(events, "page", id)[0];
  return rering ? { ok: true, detail: `${rering.how}; seen ${secs(rering.rx - (firstPage?.rx ?? ctx.t0))} after the first page` } : { ok: false, detail: "no re-ring or escalation seen" };
}

function askAnsweredCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const answered = timelineOf(events, id, "ask_answered");
  if (!answered) return { ok: false, detail: askDecisionOf(events, id) ? "an ASK was sent but no ask_answered event" : "no ASK decision from the desk" };
  const e = answered.ev.event;
  return { ok: true, detail: `${e.role} answered ${e.verdict}: ${e.step}${ctx.verdictAt === null ? "" : `, ${secs(answered.rx - ctx.verdictAt)} after the tap`}` };
}

/** The on_call_changed page of the plan edit: the first after the checker's own edit (demo), else after plan_changed. */
function planEditPage(events: readonly Seen[], ctx: RunContext, id: string): Hit<"page"> | null {
  const after = ctx.editAt ?? timelineOf(events, id, "plan_changed")?.rx ?? null;
  return after === null ? null : pageOf(events, id, "on_call_changed", after);
}

/**
 * The door's crossing for a scripted edit (door → glass, kind fake_edit, passed), the last one at or before `atMs` on
 * the door's clock: with the fake Box, when the edit reached the glass. The press on /drill itself is not on the stream.
 */
export function fakeEditCrossingOf(events: readonly Seen[], id: string, atMs: number): Hit<"airlock"> | null {
  const c = (s: Hit<"airlock">) => s.ev.crossing;
  return ofType(events, "airlock", id).filter((s) => c(s).from === "door" && c(s).to === "glass" && c(s).kind === "fake_edit" && c(s).verdict === "pass" && Date.parse(c(s).at) <= atMs).at(-1) ?? null;
}

/**
 * How fast the edit paged the new #1. The checker's own edit (demo, fake Box): from its POST to the page arriving.
 * Watching with the fake Box: from the fake_edit crossing to the page's sent_at, both on the door's clock. With real
 * Box the save is not on the door's clock, so the beat is not timed, and says so.
 */
function planEditTiming(events: readonly Seen[], ctx: RunContext, id: string, page: Hit<"page">): Check {
  const budget = `budget ${secs(PLAN_EDIT_BUDGET_MS)}`;
  const sentAt = Date.parse(page.ev.page.sent_at);
  const crossing = fakeEditCrossingOf(events, id, sentAt);
  if (ctx.editAt !== null) {
    const ms = page.rx - ctx.editAt;
    const queued = crossing && crossing.rx >= ctx.editAt ? ` (the edit reached the glass ${secs(crossing.rx - ctx.editAt)} after the POST)` : "";
    return { ok: ms <= PLAN_EDIT_BUDGET_MS, detail: `${secs(ms)} after the edit${queued}; ${budget}` };
  }
  if (ctx.backends?.box !== "fake") return { ok: true, detail: "(not timed: a Box save is not on the door's clock)" };
  if (!crossing) return { ok: false, detail: "(fake Box, but no fake_edit crossing to time it from)" };
  const ms = sentAt - Date.parse(crossing.ev.crossing.at);
  return { ok: ms <= PLAN_EDIT_BUDGET_MS, detail: `${secs(ms)} after the fake_edit reached the glass (door clock; the press is not on the stream); ${budget}` };
}

/** The Ada beat: plan.md's edit makes child_a #1, and the door pages her on_call_changed, in time when it can be timed. */
function planEditCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const changed = timelineOf(events, id, "plan_changed");
  const page = planEditPage(events, ctx, id);
  if (!page) {
    if (ctx.editAt !== null) return { ok: false, detail: `no on_call_changed page after the ${ADA_EDIT.edit_id} edit` };
    return { ok: false, detail: changed ? "plan_changed, but no on_call_changed page after it" : "no plan_changed event (a person edits plan.md in Box)" };
  }
  const role = page.ev.page.role;
  const okRole = role === ADA_EDIT.new_first;
  const editor = changed ? `${changed.ev.event.role ?? "?"} edited plan.md; ` : "";
  const timing = planEditTiming(events, ctx, id, page);
  return { ok: okRole && timing.ok, detail: `${editor}on_call_changed → ${role}${okRole ? "" : ` (expected ${ADA_EDIT.new_first})`} ${timing.detail}` };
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

/**
 * The proof buttons of the 68-76 s shot (docs/submission/shots.md) that apply to this take: the Box delete only with
 * the gateway Box, and ollama_ps only with the shelf on, since the shot cuts or labels the others.
 */
export function shotProofs(b: Backends | null): ProofCheck[] {
  const always: ProofCheck[] = ["dns_example", "dns_registry", "env_keys", "gateway_list"];
  return [...always, ...(b?.box === "gateway" ? (["box_delete_refused"] as const) : []), ...(b !== null && b.shelf !== "off" ? (["ollama_ps"] as const) : [])];
}

/** Every pressed proof (or, when watching, every proof people ran) came back ok. */
function proofsCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const checks = ctx.proofsAsked.length ? ctx.proofsAsked : [...new Set(ofType(events, "proof", id).map((s) => s.ev.result.check))];
  if (!checks.length) return { ok: false, detail: "no proof was run" };
  const results = checks.map((c) => ({ c, r: proofOf(events, id, c)?.ev.result ?? null }));
  const parts = results.map(({ c, r }) => (r ? `${c} ${r.ok ? "ok" : "NOT ok"} (${quote(r.observed)})` : `${c}: no result`));
  return { ok: results.every(({ r }) => r?.ok === true), detail: parts.join(" · ") };
}

const sinceResolve = (rx: number, ctx: RunContext) => (ctx.resolveAt === null ? "seen" : `${secs(rx - ctx.resolveAt)} after Resolve`);
const notResolved = (ctx: RunContext) => (ctx.resolveAt === null ? " (Resolve was not sent)" : "");

/** The postmortem: the glass reported it written (or the timeline did), and before the glass was deleted (§6 rows 15-16, I-1). */
function postmortemCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const pm = postmortemOf(events, id);
  const tl = timelineOf(events, id, "postmortem_written");
  if (!pm && !tl) return { ok: false, detail: `no postmortem event or postmortem_written${notResolved(ctx)}` };
  if (pm && !(pm.ev.result.ok && pm.ev.result.files.includes("postmortem"))) {
    const r = pm.ev.result;
    return { ok: false, detail: `the glass reported ok ${r.ok}, files [${r.files.join(", ")}], error ${r.error ?? "none"}` };
  }
  // Door-clock times only: a postmortem recovered from the incident view carries the reload's t, not the door's.
  const times = [pm && !pm.backfilled ? pm.ev.t : undefined, tl ? Date.parse(tl.ev.event.at) : undefined].filter((x): x is number => x !== undefined);
  const goneAt = glassGoneOf(events, id)?.ev.row.gone_at ?? null;
  if (goneAt === null) return { ok: false, detail: "postmortem seen, but the glass never read gone, so its order against the delete is unknown" };
  const files = pm ? `files [${pm.ev.result.files.join(", ")}]` : "timeline only (no postmortem UI event)";
  if (!times.length) return { ok: true, detail: `${files} · recovered from the incident view after the run, so its order against the delete was not checked` };
  const writtenAt = Math.min(...times);
  if (writtenAt > Date.parse(goneAt)) return { ok: false, detail: `written ${secs(writtenAt - Date.parse(goneAt))} after the glass was deleted` };
  return { ok: true, detail: `${sinceResolve((pm ?? tl)!.rx, ctx)} · ${files} · ${secs(Date.parse(goneAt) - writtenAt)} before the delete` };
}

function outsideWindowCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const pm = postmortemOf(events, id);
  if (!pm) return { ok: false, detail: `no postmortem UI event or IncidentView.postmortem${notResolved(ctx)}` };
  const r = pm.ev.result;
  const box = ctx.backends?.box === "fake" ? " (fake Box)" : "";
  return { ok: r.box_writes_outside_window === 0, detail: `${r.box_writes_outside_window} of ${r.box_writes_total} agent writes under Incidents/${id}/ outside the window${box}` };
}

/** The `lessons` event for this incident, in the namespace its mode keeps lessons in (demo, or the family's fam-<id>). */
function lessonsCheck(events: readonly Seen[], ctx: RunContext, id: string, field: "kept" | "superseded"): Check {
  const l = lessonsOf(events, id);
  if (!l) {
    const tl = timelineOf(events, id, "lessons_kept") ? "; lessons_kept on the timeline carries no kept/superseded split" : "";
    return { ok: false, detail: `no lessons UI event or IncidentView.lessons${notResolved(ctx)}${tl}` };
  }
  const s = l.ev.stored;
  const mode = modeOf(events, id);
  const nsOk = mode === null || (mode === "demo" ? s.namespace === "demo" : s.namespace.startsWith("fam-"));
  const audit = s.audit ? ` · audit: ${s.audit.canaries} canaries, max similarity ${s.audit.max_similarity}, ${s.audit.exact_hits} exact hits` : "";
  const detail = `${s.kept} kept, ${s.superseded} superseded, ${s.rejected} rejected in ${s.namespace}${nsOk ? "" : ` (wrong namespace for a ${mode} incident)`} · ${sinceResolve(l.rx, ctx)}${audit}`;
  return { ok: nsOk && s[field] >= 1, detail };
}

/** A row's lifetime in whole seconds: lived_s, else from born_at to gone_at (the computers panel may leave lived_s null). */
const livedOf = (row: ComputerRow): number | null =>
  row.lived_s ?? (row.born_at !== null && row.gone_at !== null ? Math.round((Date.parse(row.gone_at) - Date.parse(row.born_at)) / 1000) : null);

/**
 * The glass read gone on the stream, or in a reload the page also makes (a reconnect). A gone row seen only in the
 * reload after the run fails: the page follows the stream, so its computers panel never struck the glass through (the
 * 90-100 s shot). That is what a delete that did not confirm looks like when the reaper finishes it quietly.
 */
function glassGoneCheck(events: readonly Seen[], ctx: RunContext, id: string): Check {
  const gone = glassGoneOf(events, id);
  const glass = incidentGlassOf(events, id);
  if (!gone) return { ok: false, detail: `no glass row in state gone${glass ? ` for ${glass}` : ""}${notResolved(ctx)}` };
  const row = gone.ev.row;
  const deletedAt = `deleted at ${row.gone_at?.slice(11, 19) ?? "?"} on the door's clock`;
  if (gone.late) return { ok: false, detail: `${row.name} read gone only in GET /api/computers after the run (${deletedAt}): the stream never showed it, so the page did not strike it through` };
  const left = attemptsLeft(events, id);
  if (left.length) return { ok: false, detail: `${row.name} is gone, but the birth attempt ${left.join(", ")} never read gone` };
  const earlier = new Set(glassRowsOf(events, id).map((s) => s.ev.row.name)).size - 1;
  const retries = earlier > 0 ? ` · ${earlier} earlier birth attempt${earlier > 1 ? "s" : ""} also gone` : "";
  const when = gone.backfilled ? `recovered from GET /api/computers when the stream opened or reopened (${deletedAt})` : sinceResolve(gone.rx, ctx);
  return { ok: true, detail: `${when} · ${row.name} lived ${livedOf(row) ?? "?"} s${retries}` };
}

function contractCheck(issues: readonly string[], counts: Recorder["counts"], gaps: readonly StreamGap[]): Check {
  const note = gapsNote(gaps);
  const tail = note ? ` · ${note}` : "";
  return issues.length
    ? { ok: false, detail: `${issues.length} issue(s); first: ${issues[0]}${tail}` }
    : { ok: true, detail: `${counts.events} events and ${counts.responses} responses valid${tail}` };
}

function checksFor(events: readonly Seen[], ctx: RunContext, id: string, rec: Pick<Recorder, "issues" | "counts" | "gaps">): Record<BeatId, Check> {
  return {
    access_before: accessCheck(events, ctx, id, "before"),
    pages_first: pagesFirstCheck(events, id),
    er_sheet: erSheetCheck(events, ctx, id),
    ack: ackCheck(events, id),
    rering: reRingCheck(events, ctx, id),
    access_during: accessCheck(events, ctx, id, "during"),
    ask_answered: askAnsweredCheck(events, ctx, id),
    plan_edit: planEditCheck(events, ctx, id),
    logistics_memory: logisticsCheck(events, ctx, id),
    model_answer: modelAnswerCheck(events, ctx, id),
    proofs: proofsCheck(events, ctx, id),
    postmortem: postmortemCheck(events, ctx, id),
    lessons_kept: lessonsCheck(events, ctx, id, "kept"),
    lessons_superseded: lessonsCheck(events, ctx, id, "superseded"),
    access_after: accessCheck(events, ctx, id, "after"),
    glass_gone: glassGoneCheck(events, ctx, id),
    outside_window: outsideWindowCheck(events, ctx, id),
    contract: contractCheck(rec.issues, rec.counts, rec.gaps),
  };
}

/** Every beat of one run, in film order, with whether it is required and why it passed or not. */
export function evaluateBeats(events: readonly Seen[], ctx: RunContext, rec: Pick<Recorder, "issues" | "counts" | "gaps">): BeatResult[] {
  const required = requiredBeats(ctx);
  const id = ctx.incidentId;
  const checks = id === null ? null : checksFor(events, ctx, id, rec);
  const none: Check = { ok: false, detail: `no incident: ${ctx.startError ?? "not started"}` };
  return BEAT_IDS.map((b) => {
    // With no incident, the contract beat still names the first invalid response (a bad /health or DemoResponse).
    const c: Check = checks?.[b] ?? (b === "contract" && rec.issues.length ? contractCheck(rec.issues, rec.counts, rec.gaps) : none);
    const status: BeatStatus = c.ok ? "pass" : required[b] ? "fail" : "skip";
    const action = ACTION_FOR[b];
    const refused = action && !c.ok ? ctx.refused[action] : undefined;
    const detail = refused ? `${c.detail} (the door did not accept ${action}: ${refused})` : c.detail;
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
  /** The glass's postmortem_ready and the desk's lessons_stored, as the door showed them (null: not seen). */
  postmortem: { box_writes_total: number; box_writes_outside_window: number } | null;
  lessons: { kept: number; superseded: number; rejected: number; namespace: string } | null;
  stream_gaps: Array<{ from: string; to: string | null; why: string }>;
  /** The door's banners during the run (display grade), which say why a step did not happen ("airlock rejected …"). */
  banners: Array<{ at: string; level: "info" | "warn"; text: string }>;
  beats: BeatResult[];
  event_counts: Partial<Record<UiEventType, number>>;
  issues: string[];
}

export function timingsOf(rec: Recorder, ctx: RunContext, results: BeatResult[], meta: { door: string; health: Health | null; runs: number; finishedAt: number }): Timings {
  const id = ctx.incidentId ?? "";
  const ev = rec.events;
  const since = (rx: number | null | undefined, from: number | null) => (rx === null || rx === undefined || from === null ? null : rx - from);
  const seenLive = (h: { rx: number; backfilled?: boolean } | null) => (h === null || h.backfilled ? null : h.rx);
  const firstPage = ofType(ev, "page", id)[0]?.rx ?? null;
  const glassRows = ofType(ev, "computer", id).filter((s) => s.ev.row.role === "glass");
  const from = glassBornAt(ev, id);
  const to = glassGoneOf(ev, id)?.ev.row.gone_at ?? null;
  const logistics = ofType(ev, "logistics", id).find((s) => s.ev.answer.query_id === ctx.logisticsQueryId);
  const editPage = planEditPage(ev, ctx, id);
  const editSent = editPage ? Date.parse(editPage.ev.page.sent_at) : null;
  const editCrossing = editSent === null ? null : fakeEditCrossingOf(ev, id, editSent);
  const answer = ofType(ev, "answer", id).find((s) => s.ev.q_id === ctx.askQid);
  const pm = postmortemOf(ev, id);
  const lessons = lessonsOf(ev, id);
  const counts: Partial<Record<UiEventType, number>> = {};
  for (const s of ev) counts[s.ev.type] = (counts[s.ev.type] ?? 0) + 1;
  const isoOf = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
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
    glass: incidentGlassOf(ev, id) ?? glassRows[0]?.ev.row.name ?? null,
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
      edit_to_on_call_changed: since(editPage?.rx, ctx.editAt),
      fake_edit_to_on_call_changed_door: editSent === null || editCrossing === null ? null : editSent - Date.parse(editCrossing.ev.crossing.at),
      logistics_seen: since(logistics?.rx, ctx.logisticsAt),
      logistics_desk: logistics?.ev.answer.latency_ms ?? null,
      model_ready: since(modelReadyOf(ev, id), ctx.t0),
      answer_seen: since(answer?.rx, ctx.askAt),
      answer_glass: answer?.ev.ms ?? null,
      // A hit recovered from a reload carries the reload's time, not when it happened: not timed.
      resolve_to_postmortem: since(seenLive(pm) ?? seenLive(timelineOf(ev, id, "postmortem_written")), ctx.resolveAt),
      resolve_to_lessons: since(seenLive(lessons), ctx.resolveAt),
      resolve_to_gone: since(seenLive(glassGoneOf(ev, id)), ctx.resolveAt),
    },
    access_window: { from, to, seconds: from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 1000) : null },
    postmortem: pm ? { box_writes_total: pm.ev.result.box_writes_total, box_writes_outside_window: pm.ev.result.box_writes_outside_window } : null,
    lessons: lessons ? { kept: lessons.ev.stored.kept, superseded: lessons.ev.stored.superseded, rejected: lessons.ev.stored.rejected, namespace: lessons.ev.stored.namespace } : null,
    stream_gaps: rec.gaps.map((g) => ({ from: isoOf(g.from)!, to: isoOf(g.to), why: g.why })),
    banners: ev.flatMap((s) => (s.ev.type === "banner" && s.ev.text !== null ? [{ at: isoOf(s.ev.t)!, level: s.ev.level, text: s.ev.text }] : [])).slice(0, 30),
    beats: results,
    event_counts: counts,
    issues: rec.issues.slice(0, 50),
  };
}

/**
 * The pass/fail table. The door's warning banners follow the verdict (at most five), since they say why a beat did not
 * happen ("the glass sent no status within 60 s of the PIN").
 */
export function formatTable(results: readonly BeatResult[], header: string, banners: Timings["banners"] = []): string {
  const mark: Record<BeatStatus, string> = { pass: "PASS", fail: "FAIL", skip: "skip" };
  const w = Math.max(...results.map((r) => r.label.length));
  const lines = results.map((r) => `${mark[r.status].padEnd(5)}  ${(r.required ? "" : "(opt) ") + r.label}`.padEnd(w + 15) + r.detail);
  const req = results.filter((r) => r.required);
  const passed = req.filter((r) => r.status === "pass").length;
  const verdict = `${runPassed(results) ? "PASS" : "FAIL"}: ${passed}/${req.length} required beats passed`;
  const warns = banners.filter((b) => b.level === "warn");
  const said = warns.slice(0, 5).map((b) => `door warned at ${b.at.slice(11, 19)}: ${b.text}`);
  if (warns.length > 5) said.push(`and ${warns.length - 5} more warning(s) in the timings JSON`);
  return [header, ...lines, verdict, ...said].join("\n");
}

// ---- the door's API ----------------------------------------------------------------------------

export interface Reply<T> {
  /** The HTTP status, or 0 when no response came (a network error). */
  status: number;
  /** A 2xx whose body passed its schema. */
  ok: boolean;
  /** The body when ok, else null. */
  body: T | null;
  /** The error body when the status is not 2xx and the body passed ApiError, else null. */
  error: ApiError | null;
  /** Why it is not ok, in a few words ("409 busy", "200, but the body fails DemoResponse: …"), or null. */
  problem: string | null;
}

/** The first two schema issues of a body, in one line. */
const firstIssues = (issues: readonly string[]) => issues.slice(0, 2).join("; ");

/**
 * Calls one API_ROUTES route: the request body is checked against its `req` schema (a failure is a checker bug and
 * throws), the response against `res` (or ApiError). A response that fails its schema is a contract issue; it also
 * makes the reply not ok, so a driver never builds the next request from a malformed body.
 */
export function doorApi(base: string, rec: Recorder, fetchImpl: typeof fetch = fetch, timeoutMs = REQUEST_TIMEOUT_MS) {
  async function call<T>(method: "GET" | "POST", path: string, params: Record<string, string> = {}, body?: unknown, query = ""): Promise<Reply<T>> {
    const route = API_ROUTES.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`beat checker bug: ${method} ${path} is not in API_ROUTES`);
    if (route.req) {
      const bad = validateApi(route.req, body);
      if (bad.length) throw new Error(`beat checker bug: the ${method} ${path} body fails ${route.req}: ${firstIssues(bad)}`);
    }
    const url = base + path.replace(/:(\w+)/g, (_, k: string) => encodeURIComponent(params[k] ?? "")) + query;
    let r: Response;
    let text: string;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      r = await fetchImpl(url, { method, signal, headers: route.req ? { "content-type": "application/json" } : {}, body: route.req ? JSON.stringify(body) : undefined });
      text = await r.text();
    } catch (e) {
      return { status: 0, ok: false, body: null, error: null, problem: `no response (${(e as Error).message})` };
    }
    const is2xx = r.status >= 200 && r.status < 300;
    const label = `${method} ${path} → ${r.status}`;
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      rec.response(label, ["$: not JSON"]);
      return { status: r.status, ok: false, body: null, error: null, problem: `${r.status}, and the body is not JSON` };
    }
    const schema = is2xx ? route.res : "ApiError";
    const issues = schema === "html" || schema === "sse" || schema === "json" ? [] : validateApi(schema, parsed);
    rec.response(label, issues);
    if (is2xx) {
      return issues.length
        ? { status: r.status, ok: false, body: null, error: null, problem: `${r.status}, but the body fails ${schema}: ${firstIssues(issues)}` }
        : { status: r.status, ok: true, body: parsed as T, error: null, problem: null };
    }
    return issues.length
      ? { status: r.status, ok: false, body: null, error: null, problem: `${r.status}, and the body fails ApiError: ${firstIssues(issues)}` }
      : { status: r.status, ok: false, body: null, error: parsed as ApiError, problem: `${r.status} ${(parsed as ApiError).error}` };
  }
  const q = (token: string) => `?token=${encodeURIComponent(token)}`;
  return {
    health: () => call<Health>("GET", "/health"),
    demo: (pin: string) => call<DemoResponse>("POST", "/api/demo", {}, { demo_pin: pin }),
    view: (id: string, token: string) => call<IncidentView>("GET", "/api/incidents/:id", { id }, undefined, q(token)),
    computers: (token: string) => call<ComputerRow[]>("GET", "/api/computers", {}, undefined, q(token)),
    ack: (id: string, token: string, page_id: string) => call<{ ok: true }>("POST", "/api/incidents/:id/ack", { id }, { token, page_id }),
    verdict: (id: string, token: string, decision_id: string) => call<{ ok: true }>("POST", "/api/incidents/:id/verdict", { id }, { token, decision_id, verdict: "yes" }),
    edit: (id: string, token: string) => call<{ ok: true }>("POST", "/api/incidents/:id/edit", { id }, { token, edit_id: ADA_EDIT.edit_id }),
    logistics: (token: string, need: NeedKind, place: string) => call<{ query_id: string }>("POST", "/api/logistics", {}, { token, need, place, live: false }),
    ask: (id: string, token: string, question: string) => call<{ q_id: string }>("POST", "/api/incidents/:id/ask", { id }, { token, question }),
    proof: (id: string, token: string, check: ProofCheck) => call<{ ok: true }>("POST", "/api/incidents/:id/proof", { id }, { token, check }),
    resolve: (id: string, token: string) => call<{ ok: true }>("POST", "/api/incidents/:id/resolve", { id }, { token }),
  };
}
export type DoorApi = ReturnType<typeof doorApi>;

/** Note a refused request on the context; true when the door accepted it. */
function refuse(ctx: RunContext, action: Action, r: Reply<unknown>): boolean {
  if (!r.ok) ctx.refused[action] = r.problem ?? `${r.status}`;
  return r.ok;
}

/** The door answered nothing at all (no /health response, or the event stream would not open). */
export class DoorUnreachable extends Error {}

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
  proofs: 30_000,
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
    token: null,
    startError: null,
    t0: Date.now(),
    editAt: null,
    verdictAt: null,
    logisticsAt: null,
    logisticsQueryId: null,
    askAt: null,
    askQid: null,
    proofsAsked: [],
    resolveAt: null,
    refused: {},
  };
}

/**
 * POST /api/demo, waiting out a 429 (queue_full while a demo is live, or one demo per client per 5 min, §3.7) when
 * its retry_after_s fits the deadline. ctx.t0 is the moment of the request that started the demo.
 */
async function startDemo(api: DoorApi, args: BeatArgs, ctx: RunContext, wait: (ms: number) => number): Promise<Reply<DemoResponse>> {
  for (;;) {
    ctx.t0 = Date.now();
    const r = await api.demo(args.demoPin);
    const after = r.status === 429 ? r.error?.retry_after_s : undefined;
    const retryMs = after === undefined ? -1 : after * 1000;
    if (retryMs < 0 || wait(retryMs) < retryMs) return r;
    console.error(`POST /api/demo → ${r.problem}: retrying in ${retryMs / 1000} s`);
    await Bun.sleep(retryMs);
  }
}

/** Demo mode: start a demo and play every part, in film order. Returns the run's context. */
export async function driveDemo(api: DoorApi, rec: Recorder, args: BeatArgs, ctx: RunContext, wait: (ms: number) => number): Promise<RunContext> {
  const started = await startDemo(api, args, ctx, wait);
  if (!started.ok) return { ...ctx, startError: `POST /api/demo → ${started.problem}` };
  const { incident_id: id, token, queue_position } = started.body!;
  ctx.incidentId = id;
  ctx.token = token;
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
    const edit = await api.edit(id, token);
    // No response (status 0) is not a refusal: the door may still apply the edit, so its page is still awaited.
    if (refuse(ctx, "edit", edit) || edit.status === 0) await rec.until((e) => pageOf(e, id, "on_call_changed", ctx.editAt!), wait(WAIT_MS.edit));
  } else await rec.until((e) => pageOf(e, id, "on_call_changed"), wait(WAIT_MS.edit * 4));

  ctx.logisticsAt = Date.now();
  const query = await api.logistics(token, args.need, args.place);
  if (refuse(ctx, "logistics", query)) {
    const qid = query.body!.query_id;
    ctx.logisticsQueryId = qid;
    await rec.until((e) => ofType(e, "logistics", id).find((s) => s.ev.answer.query_id === qid) ?? null, wait(WAIT_MS.logistics));
  }

  for (const check of shotProofs(ctx.backends)) if (refuse(ctx, "proof", await api.proof(id, token, check))) ctx.proofsAsked.push(check);
  await rec.until((e) => (ctx.proofsAsked.every((c) => proofOf(e, id, c)) ? true : null), wait(WAIT_MS.proofs));

  if (ctx.backends !== null && ctx.backends.shelf !== "off" && (await rec.until((e) => modelReadyOf(e, id), wait(WAIT_MS.modelReady))) !== null) {
    ctx.askAt = Date.now();
    const asked = await api.ask(id, token, args.question);
    if (refuse(ctx, "ask", asked)) {
      const qid = asked.body!.q_id;
      ctx.askQid = qid;
      await rec.until((e) => ofType(e, "answer", id).find((s) => s.ev.q_id === qid) ?? null, wait(WAIT_MS.answer));
    }
  }

  const reRingBy = (first?.rx ?? ctx.t0) + WAIT_MS.reRingAfterFirstPage - Date.now();
  await rec.until((e) => reRingOf(e, id), wait(Math.max(0, reRingBy)));

  ctx.resolveAt = Date.now();
  // A refusal may only mean the door already resolved (a fake door with --auto on), so the events are still awaited.
  refuse(ctx, "resolve", await api.resolve(id, token));
  await afterResolution(api, rec, ctx, id, token, wait);
  return ctx;
}

/**
 * Wait for the Resolve beats in §6 order, then reload the incident so a missed postmortem or lessons event still counts
 * (IncidentView.postmortem and .lessons). That reload is `late`: the page never makes it.
 */
async function afterResolution(api: DoorApi, rec: Recorder, ctx: RunContext, id: string, token: string, wait: (ms: number) => number): Promise<void> {
  await rec.until((e) => postmortemOf(e, id) ?? glassGoneOf(e, id), wait(WAIT_MS.postmortem));
  await rec.until((e) => lessonsOf(e, id), wait(WAIT_MS.lessons));
  await rec.until((e) => glassGoneOf(e, id), wait(WAIT_MS.gone));
  const callers: Side[] = ctx.setup === "A" ? ["desk", "door"] : ["desk"];
  await rec.until((e) => (callers.every((c) => accessOf(e, id, c, "after")) ? true : null), wait(WAIT_MS.accessAfter));
  await reload(api, rec, id, token, true);
}

/**
 * GET /api/incidents/:id and /api/computers, and backfill what the stream did not deliver. The view has no computer
 * rows, so the glass's row (born_at, gone_at) comes from the computers panel.
 */
async function reload(api: DoorApi, rec: Recorder, id: string, token: string, late = false): Promise<Reply<IncidentView>> {
  const view = await api.view(id, token);
  if (!view.ok) return view;
  const rows = await api.computers(token);
  const at = Date.now();
  const glass = (rows.body ?? []).filter((row) => row.incident_id === id).map((row) => ({ ev: { type: "computer", t: at, row } as UiEvent, rx: at }));
  rec.backfill([...eventsFromView(view.body!, at), ...glass], at, late);
  return view;
}

/** The events an IncidentView already holds, so a checker that attaches mid-drill (or reconnects) sees what it missed. */
export function eventsFromView(v: IncidentView, t: number): Array<{ ev: UiEvent; rx: number }> {
  const id = v.incident_id;
  const { pages, decisions, timeline, airlock, glass_status, proofs, access, answers, postmortem = null, lessons = null, ...summary } = v;
  const out: Array<{ ev: UiEvent; rx: number }> = [{ ev: { type: "incident", t, incident: summary }, rx: t }];
  for (const page of pages) out.push({ ev: { type: "page", t, page }, rx: Date.parse(page.sent_at) });
  for (const decision of decisions) out.push({ ev: { type: "decision", t, incident_id: id, decision }, rx: t });
  for (const { event, text } of timeline) out.push({ ev: { type: "timeline", t, incident_id: id, event, text }, rx: Date.parse(event.at) });
  for (const crossing of airlock) out.push({ ev: { type: "airlock", t, crossing }, rx: Date.parse(crossing.at) });
  if (glass_status) out.push({ ev: { type: "glass_status", t, incident_id: id, status: glass_status }, rx: t });
  for (const result of proofs) out.push({ ev: { type: "proof", t, result }, rx: Date.parse(result.at) });
  for (const row of access) out.push({ ev: { type: "access", t, row }, rx: Date.parse(row.at) });
  for (const a of answers) out.push({ ev: { type: "answer", t, incident_id: id, ...a }, rx: t });
  if (postmortem) out.push({ ev: { type: "postmortem", t, incident_id: id, result: postmortem }, rx: t });
  if (lessons) out.push({ ev: { type: "lessons", t, incident_id: id, stored: lessons }, rx: t });
  return out.sort((a, b) => a.rx - b.rx);
}

/** Drill mode: attach with the incident token, backfill from the incident view, and watch until the glass is gone. */
export async function watchDrill(api: DoorApi, rec: Recorder, args: BeatArgs, ctx: RunContext, wait: (ms: number) => number): Promise<RunContext> {
  const id = tokenIncident(args.token ?? "");
  if (id === null) return { ...ctx, startError: "the token is not an incident or demo token" };
  const token = args.token!;
  ctx.incidentId = id;
  ctx.token = token;
  const view = await reload(api, rec, id, token);
  if (!view.ok) return { ...ctx, incidentId: null, startError: `GET /api/incidents/:id → ${view.problem}` };
  ctx.t0 = Date.parse(view.body!.opened_at);
  const resolve = await rec.until((e) => timelineOf(e, id, "resolve_requested"), wait(Infinity));
  ctx.resolveAt = resolve?.rx ?? null;
  await afterResolution(api, rec, ctx, id, token, wait);
  return ctx;
}

// ---- main --------------------------------------------------------------------------------------

export interface RunOutcome {
  results: BeatResult[];
  timings: Timings;
  table: string;
}

/** Injected for tests: the fetch, a cap on every wait (ms), the stream's reopen delay, the backfill fence and the request timeout. */
export interface CheckDeps {
  fetch?: typeof fetch;
  capMs?: number;
  retryMs?: number;
  fenceMs?: number;
  requestTimeoutMs?: number;
}

/** /health, as a Health that fits --setup, or why not. Throws DoorUnreachable when the door does not answer at all. */
async function healthFor(api: DoorApi, args: BeatArgs): Promise<{ health: Health | null; startError: string | null }> {
  const r = await api.health();
  if (r.status === 0) throw new DoorUnreachable(`GET /health: ${r.problem}`);
  if (!r.ok) return { health: null, startError: `GET /health → ${r.problem}` };
  return { health: r.body!, startError: setupIssue(args.setup, r.body!.backends) };
}

/** One run against a live door: health, stream, drive or watch, evaluate. Throws DoorUnreachable if the door answers nothing. */
export async function checkOnce(args: BeatArgs, run: number, deps: CheckDeps = {}): Promise<RunOutcome> {
  const fetchImpl = deps.fetch ?? fetch;
  const rec = new Recorder(deps.fenceMs);
  const api = doorApi(args.door, rec, fetchImpl, deps.requestTimeoutMs);
  const { health, startError } = await healthFor(api, args);
  const ctx = newContext(args, run, health?.backends ?? null);
  ctx.startError = startError;
  const deadline = Date.now() + args.timeoutS * 1000;
  const wait = (ms: number) => Math.min(ms, deps.capMs ?? Infinity, Math.max(0, deadline - Date.now()));
  let done = ctx;
  if (startError === null) {
    const hooks: StreamHooks = {
      onDrop: (why) => rec.drop(why),
      onReopen: () => {
        rec.reopen();
        if (ctx.incidentId !== null && ctx.token !== null) void reload(api, rec, ctx.incidentId, ctx.token);
      },
    };
    const stream = openStream(`${args.door}/events${args.token ? `?token=${encodeURIComponent(args.token)}` : ""}`, (m) => rec.onSse(m), hooks, fetchImpl, deps.retryMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`not open after ${STREAM_OPEN_TIMEOUT_MS / 1000} s`)), STREAM_OPEN_TIMEOUT_MS);
    });
    try {
      await Promise.race([stream.ready, late]);
    } catch (e) {
      stream.close();
      throw new DoorUnreachable(`the event stream would not open: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    done = args.mode === "demo" ? await driveDemo(api, rec, args, ctx, wait) : await watchDrill(api, rec, args, ctx, wait);
    stream.close();
  }
  const results = evaluateBeats(rec.events, done, rec);
  const timings = timingsOf(rec, done, results, { door: args.door, health, runs: args.runs, finishedAt: Date.now() });
  const header = `Beat checker · ${args.mode} · Setup ${args.setup} · run ${run}/${args.runs} · incident ${done.incidentId ?? "-"} · ${args.door}${timings.synthetic ? " · SYNTHETIC (fake door)" : ""}`;
  return { results, timings, table: formatTable(results, header, timings.banners) };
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
      console.error(e instanceof DoorUnreachable ? `cannot reach the door at ${args.door}: ${e.message}` : `beat checker bug: ${(e as Error).message}`);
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
