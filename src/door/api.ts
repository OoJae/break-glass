/**
 * The door's JSON routes (API_ROUTES owner W1) and the viewer hook for src/ui/server.ts (BUILD_SPEC §3.7).
 *
 * Bodies are checked with validateApi() and errors are ApiError with the §3.7 statuses. Links and session tokens are
 * HMAC tokens (tokens.ts); a forged, expired or wrong-action token is 403. Link actions change state only on POST:
 * the GET of /a/:token and /q/:token is W4's confirm page and never reaches these handlers (I-33).
 * Real and drill incidents stay off public routes: they need their incident token (I-27). The question of
 * /ask is held in RAM and written only to the glass's /dev/shm through the courier (I-8).
 *
 * The scan, in BUILD_SPEC §6 order: capability (constant time), PIN (argon2id, lockout), then the incident is opened
 * and every on-call role is paged BEFORE the birth starts (I-14); ctx.startBirth runs it in the background.
 */
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { ledger } from "../core/ledger.ts";
import {
  CONTRACTS_VERSION,
  GLASS_ANY_PREFIX,
  MODE_RULES,
  PAGE_TEMPLATES,
  PROOFS,
  V,
  renderEventText,
  audienceFor,
  ledgerData,
  ledgerScopeFor,
  localTime,
  renderPage,
  sanitizeIssues,
  validateApi,
  type ApiErrorCode,
  type ApiSchemaName,
  type BodiesByDirection,
  type Emit,
  type Fleet,
  type AccessRow,
  type AirlockCrossing,
  type DecisionRecord,
  type LinkAction,
  type OutgoingPage,
  type PageView,
  type ProofResult,
  type ProofCheck,
  type PageSlots,
  type RoleId,
  type SignedLinkPayload,
  type SpriteInfo,
  type TemplateId,
  type TimelineEvent,
  type UiViewer,
} from "../shared/contracts.ts";
import type { DoorPager } from "./pager/index.ts";
import { runProof } from "./proof.ts";
import { capabilityMatches, type PinGate } from "./auth.ts";
import { buildBill, readUsage } from "./bill.ts";
import { demoRefusal } from "./budget.ts";
import { computerRows, newestFirst, phoneRows, type AccessSeen, type PhoneRegistry } from "./computers.ts";
import { doorPaths, familyFor, renderContextOf, type DoorConfig, type Families } from "./config.ts";
import type { Courier } from "./courier.ts";
import { sessionBody } from "./desk.ts";
import { isLive, liveIncidents, openIncident, summaryOf, transition } from "./incidents.ts";
import type { IncidentRow, Ops } from "./opslog.ts";
import { currentOnCall, isDoorDecision, isRosterConfirm, nextDoorDecisionId, onRosterConfirm, type PageLinks, type PageSender, type RosterDeps } from "./roster.ts";
import type { Tokens } from "./tokens.ts";

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_QUESTIONS = 10;
/** One demo per client per this long (BUILD_SPEC §3.7). */
export const DEMO_PER_IP_MS = 5 * 60_000;
/** Live Apify runs: one per this long, across the door (BUILD_SPEC §3.7). A real or drill query waits only for another family query's run (SEC-05). */
export const LIVE_LOGISTICS_MS = 10 * 60_000;
/** Incident-less logistics queries (token null, the public drill page): one per client per this long (SEC-04)… */
export const PUBLIC_QUERY_PER_CLIENT_MS = 5_000;
/** …and at most this many in any minute across the door. They never run live. */
export const PUBLIC_QUERIES_PER_MIN = 30;
/** Logistics queries per demo incident (SEC-04: each demo would otherwise open another 899-query scope). */
export const MAX_DEMO_QUERIES = 20;
/** The door's own logistics query ids are l-<scope>-001…899; the desk's decisions use 900–999 (W3). */
export const MAX_DOOR_QUERY_SEQ = 899;
/** GET /api/incidents lists at most this many (API_SCHEMAS.IncidentSummaries). */
export const MAX_SUMMARIES = 200;
/** fleet.list() behind GET /api/computers is reused this long (on the laptop each call is a `sprite api` spawn). */
export const LIST_CACHE_MS = 2_000;
/** Proofs and plan edits per incident (each is Fleet work; one of each check, and one edit, in flight at a time). */
export const MAX_PROOFS = 30;
export const MAX_EDITS = 10;
/** /health's ledger_ok is checked again at most this often (verifyChain reads every row, on the event loop). */
export const LEDGER_CHECK_MS = 60_000;

/** A route's path with its parameters as :x, for logs: a link route's path is its signed token (I-26). */
export function routeLabel(re: RegExp): string {
  return re.source.replace(/\(\[[^\]]*\][^)]*\)|\([^)]*\)/g, ":x").replace(/\\\//g, "/").replace(/^\^|\$$/g, "");
}

/** The scope of an incident-less logistics query: one per UTC day, as a 4-digit id below the prod floor ("0" + day of year). */
export function queryDayScope(now: Date): string {
  const day = Math.floor((now.getTime() - Date.UTC(now.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
  return `0${String(day).padStart(3, "0")}`;
}

/**
 * The client a request came from, for the demo rate limit: the last X-Forwarded-For entry (the nearest proxy's,
 * which a client cannot forge), else "direct" (the laptop door, where every client shares one bucket).
 */
export function clientOf(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  return xff ? xff.split(",").at(-1)!.trim() || "direct" : "direct";
}

/** Seconds until the next UTC midnight (when an incident-less logistics scope starts again). */
function secondsToUtcMidnight(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface DoorContext {
  cfg: DoorConfig;
  ops: Ops;
  families: Families;
  tokens: Tokens;
  pins: PinGate;
  pager: DoorPager;
  phones: PhoneRegistry;
  fleet: Fleet;
  courier: Courier;
  emit: Emit;
  now: () => Date;
  /** Start the glass birth of an incident whose pages have gone out (background). */
  startBirth(incident: IncidentRow): void;
  /** Roster rules' dependencies for an incident (the desk link and the timeline). */
  rosterDeps(incident: IncidentRow): RosterDeps;
  /** The resolve flow (background; the route answers 202). */
  resolve(incident: IncidentRow, reason: "resolved" | "aborted", by: RoleId | null): Promise<unknown>;
  /** A timeline event: ops.db, the UI and (once the glass is up) glass_in (§3.4). */
  timeline(incident: IncidentRow, type: TimelineEvent["type"], fields?: Partial<TimelineEvent>): void;
  /** One person's ack: the page, and that role's earlier unacked ack pages of the incident with it. */
  ack(pageId: string, at: Date): Promise<boolean>;
  /** The UI copies of an incident's pages (the pager's while live, ops.db's after). */
  views(incidentId: string): PageView[];
  /** Access probes for an incident at a phase (off the path; rows go to the ledger and the UI). */
  probe(incident: IncidentRow, phase: "before" | "during" | "after"): Promise<void>;
  /** The latest access probe made from a computer, for the computers panel. */
  accessSeen(computer: string): AccessSeen | null;
}

type Handler = (req: Request, url: URL, params: string[]) => Promise<Response>;
interface Route {
  method: "GET" | "POST" | "OPTIONS";
  re: RegExp;
  handler: Handler;
}

/** Every door answer is state of the moment, a family's with its token (I-27): never kept in a browser's HTTP cache (SEC-24). */
const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
const fail = (status: number, error: ApiErrorCode, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => json(status, { error, ...extra }, headers);
const TOKEN_STATUS = 403;

/**
 * Parse and check a JSON body against its API schema; a Response is the error to send. The body must be sent as
 * application/json (415 otherwise): a cross-site page can then only send it after a CORS preflight, which the door
 * answers only for /api/scan and its allowed origins (SEC-20).
 */
async function bodyOf<T>(req: Request, schema: ApiSchemaName): Promise<T | Response> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return fail(415, "bad_request", { issues: ["the body must be sent as application/json"] });
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return fail(400, "bad_request", { issues: ["the body is too large"] });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail(400, "bad_request", { issues: ["the body is not JSON"] });
  }
  const issues = validateApi(schema, value);
  return issues.length ? fail(400, "bad_request", { issues: sanitizeIssues(issues) }) : (value as T);
}

/** A template whose text has yes/no links (ask_yes_no, roster_confirm and the T2 action pages). */
const hasVerdictLinks = (template: TemplateId) => /\{(yes|no)_url\}/.test(PAGE_TEMPLATES[template].text);

export interface DoorPages extends PageSender {
  build(incident: IncidentRow, to: RoleId, template: TemplateId, slots: PageSlots, link?: PageLinks): OutgoingPage;
  /**
   * An action page (an AUTO's, or an ASK's on_yes) to one role. A template with yes/no links (pet_care, school_pickup,
   * overnight_bag) gets its own door decision id (D36), kept as an ask with its own ask_sent event, so the helper's
   * answer is taken (first wins) and every ask_answered has its ask_sent. Resolves to the page id, or null when the
   * incident has no door decision id left (logged, with a banner).
   */
  action(incident: IncidentRow, to: RoleId, template: TemplateId, slots: PageSlots, link: PageLinks, decision: DecisionRecord): Promise<string | null>;
}

/**
 * Pages with their own signed links (one ack link per page, one verdict link per ASK and role), rendered and sent.
 * A page with yes/no links names its decision (OutgoingPage.decision_id), so an on-page phone can answer it.
 */
export function createPageSender(ctx: Pick<DoorContext, "cfg" | "ops" | "families" | "tokens" | "pager" | "emit" | "timeline">): DoorPages {
  const base = ctx.cfg.doorUrl;
  const build = (incident: IncidentRow, to: RoleId, template: TemplateId, slots: PageSlots, link: PageLinks = {}): OutgoingPage => {
    const family = familyFor(ctx.families, incident.mode);
    if (!family) throw new Error(`no family for ${incident.mode} incident ${incident.incident_id}`);
    const i = incident.incident_id;
    const page_id = ctx.ops.nextPageId(i);
    const urls: Partial<Record<"ack_url" | "yes_url" | "no_url" | "incident_url" | "sheet_url" | "info_url", string>> = {};
    const t = PAGE_TEMPLATES[template].text;
    if (t.includes("{ack_url}")) urls.ack_url = `${base}/a/${ctx.tokens.issue("ack", { i, p: page_id, r: to })}`;
    if (t.includes("{yes_url}") || t.includes("{no_url}")) {
      if (!link.decision_id) throw new Error(`${template} needs a decision id for its yes/no links`);
      const v = ctx.tokens.issue("verdict", { i, d: link.decision_id, r: to });
      urls.yes_url = `${base}/q/${v}?v=yes`;
      urls.no_url = `${base}/q/${v}?v=no`;
    }
    const action: LinkAction = incident.mode === "demo" ? "demo" : "incident";
    if (t.includes("{incident_url}")) urls.incident_url = `${base}/drill#t=${ctx.tokens.issue(action, { i })}`;
    if (t.includes("{sheet_url}")) urls.sheet_url = link.sheet_url ?? `${base}/drill#t=${ctx.tokens.issue(action, { i })}`;
    if (t.includes("{info_url}")) {
      if (!link.query_id) throw new Error(`${template} needs the logistics query id for its info link`);
      urls.info_url = `${base}/i/${ctx.tokens.issue("info", { i, q: link.query_id })}`;
    }
    const text = renderPage(template, slots, { ...renderContextOf(family, incident.mode, i), urls });
    const drill = MODE_RULES[incident.mode].drill;
    const priority = !drill && PAGE_TEMPLATES[template].priority === "emergency" ? 2 : 0;
    const decision = urls.yes_url ? { decision_id: link.decision_id! } : {};
    return { page_id, incident_id: i, role: to, template_id: template, text, priority, drill, url: urls.ack_url ?? null, ...decision };
  };
  const warn = (incident: IncidentRow, text: string) => ctx.emit("banner", { text: text.slice(0, 200), level: "warn" }, audienceFor(incident.mode, incident.incident_id));
  const send: PageSender["send"] = async (incident, to, template, slots, link) => {
    let page: OutgoingPage;
    try {
      page = build(incident, to, template, slots, link);
    } catch (err) {
      // A door bug (a page without the ids its links need): said out loud, never swallowed by a caller's allSettled.
      console.error(`door: the ${template} page to ${to} of ${incident.incident_id} was not made: ${(err as Error).message}`);
      warn(incident, `a ${template} page to ${to} could not be made`);
      throw err;
    }
    try {
      await ctx.pager.send(page);
    } catch (err) {
      // The cap, or Pushover refusing it: the UI copy may still show; the rest of the flow goes on (onEvent logs a 4xx).
      console.error(`door: page ${page.page_id} (${template}): ${(err as Error).name}: ${(err as Error).message.slice(0, 160)}`);
      warn(incident, `page ${page.page_id} could not be sent`);
    }
    return page.page_id;
  };
  return {
    build,
    send,
    async action(incident, to, template, slots, link, decision) {
      if (!hasVerdictLinks(template)) return send(incident, to, template, slots, link);
      const id = incident.incident_id;
      const decisionId = nextDoorDecisionId(ctx.ops, id);
      if (!decisionId) {
        console.error(`door: incident ${id} has used its door decision ids; the ${template} page to ${to} is not sent`);
        warn(incident, `the ${template} page to ${to} was not sent`);
        return null;
      }
      const pageId = await send(incident, to, template, slots, { ...link, decision_id: decisionId });
      ctx.ops.putAsk({ decision_id: decisionId, incident_id: id, step: decision.step, to_role: to, page_id: pageId, verdict: null, decision });
      ctx.timeline(incident, "ask_sent", { role: to, step: decision.step });
      return pageId;
    },
  };
}

export function createDoorApi(ctx: DoorContext) {
  const pages = createPageSender(ctx);
  const routes: Route[] = [];
  const on = (method: Route["method"], re: RegExp, handler: Handler) => routes.push({ method, re, handler });
  const started = ctx.now().getTime();

  /** A token for one of `actions` (403 otherwise), optionally for one incident. */
  const tokenFor = (token: unknown, actions: readonly LinkAction[], incidentId?: string): SignedLinkPayload | Response => {
    const r = ctx.tokens.check(token, actions);
    if (!r.ok) return fail(TOKEN_STATUS, r.error);
    if (incidentId !== undefined && r.payload.i !== incidentId) return fail(TOKEN_STATUS, "forbidden");
    return r.payload;
  };
  const corsFor = (req: Request): Record<string, string> => {
    const origin = req.headers.get("origin");
    if (!origin) return {};
    const allowed = ctx.cfg.mode === "dev" ? true : (ctx.families.real?.cors_origins ?? []).includes(origin);
    return allowed ? { "access-control-allow-origin": ctx.cfg.mode === "dev" ? "*" : origin, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", vary: "origin" } : {};
  };
  /** Who may see an incident: anyone for a demo; its own token (incident or demo session) otherwise. */
  const canSee = (row: IncidentRow, viewer: UiViewer) => MODE_RULES[row.mode].audience === "public" || viewer.incident_id === row.incident_id;
  const demoByClient = new Map<string, number>();
  /** The demo budget's last refusal reason, so the door's log says it once, not once per request. */
  let saidBudget: string | null = null;
  /** Open an incident, page every on-call role, then start the birth (I-14: pages never wait on the birth). */
  const summary = (row: IncidentRow) => summaryOf(row, familyFor(ctx.families, row.mode)?.tz);
  /**
   * Open an incident: the timeline's first event, the desk's session, every on-call role paged at once, the access
   * probe "before" (off the path), then the birth (I-14: pages never wait on the birth).
   */
  const open = async (mode: IncidentRow["mode"], situation: IncidentRow["situation"]): Promise<IncidentRow> => {
    const family = familyFor(ctx.families, mode)!;
    const row = openIncident(ctx.ops, { mode, familyId: family.family_id, situation, kind: ctx.cfg.idKind, now: ctx.now(), demoMaxAgeS: ctx.cfg.demoMaxAgeS });
    const paging = transition(ctx.ops, row.incident_id, "paging");
    ledger().record({ kind: "incident", actor: "door", summary: `${mode} incident ${row.incident_id} opened`, data: ledgerData(ledgerScopeFor(mode), { incident_id: row.incident_id, mode, event: "opened", situation, t_ms: 0 }) });
    ctx.emit("incident", { incident: summary(paging) }, audienceFor(mode, row.incident_id));
    ctx.timeline(paging, "incident_opened");
    void ctx.courier.writeDesk("session", paging.incident_id, sessionBody(paging, family, currentOnCall(ctx.ops, paging, family)));
    const place = family.places.find((p) => p.kind === "hosp")?.id ?? family.places[0]!.id;
    const local_time = localTime(paging.opened_at, family.tz);
    const ranked = family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!);
    await Promise.allSettled(ranked.map((m) => pages.send(paging, m.role, "incident_open", { rank: m.rank!, place, local_time })));
    void ctx.probe(paging, "before").catch((err: unknown) => console.error(`door: access probe before ${paging.incident_id}: ${(err as Error).message}`));
    ctx.startBirth(paging);
    return paging;
  };
  /** Seconds since the page an ASK was last sent on (0 if the pager no longer knows it). */
  const latencyS = (incidentId: string, pageId: string): number => {
    const sent = ctx.views(incidentId).find((v) => v.page_id === pageId)?.sent_at;
    return sent ? Math.min(86_400, Math.max(0, Math.round((ctx.now().getTime() - Date.parse(sent)) / 1000))) : 0;
  };
  /**
   * An answer to an ASK, to one of the door's roster confirms or to one of its action pages (both d-<id>-9NN, D36): the
   * first answer wins; yes to an ASK sends its action page; the desk learns an ASK's verdict (queued, so a desk outage
   * never fails the answer). A helper's answer to an action page is kept (ops.db, the timeline, the lessons) and ends
   * there: the desk has no such decision.
   */
  const answer = async (incident: IncidentRow, decisionId: string, verdict: "yes" | "no", by: RoleId | null): Promise<Response> => {
    if (isRosterConfirm(ctx.ops, decisionId)) return (await onRosterConfirm(incident, decisionId, verdict, ctx.rosterDeps(incident))) === null ? fail(404, "not_found") : json(200, { ok: true });
    const ask = ctx.ops.ask(decisionId);
    if (!ask || ask.incident_id !== incident.incident_id) return fail(404, "not_found");
    if (!ctx.ops.answerAsk(decisionId, verdict)) return fail(409, "busy");
    ctx.timeline(incident, "ask_answered", { role: by ?? ask.to_role, step: ask.step, verdict });
    if (isDoorDecision(decisionId)) return json(200, { ok: true });
    if (verdict === "yes" && ask.decision.on_yes) {
      const y = ask.decision.on_yes;
      const links = ask.decision.query_id ? { query_id: ask.decision.query_id } : {};
      await Promise.allSettled(y.to.map((to) => pages.action(incident, to, y.template_id, y.slots, links, ask.decision)));
    }
    const body: BodiesByDirection["desk_in"]["verdict"] = { decision_id: ask.decision_id, step: ask.step, verdict, by, latency_s: latencyS(incident.incident_id, ask.page_id) };
    await ctx.courier.writeDesk("verdict", incident.incident_id, body);
    return json(200, { ok: true });
  };
  /** A live incident of the path for a session token (incident or demo) of that same incident. */
  const sessionIncident = (token: unknown, id: string, actions: readonly LinkAction[] = ["incident", "demo"]): { row: IncidentRow; p: SignedLinkPayload } | Response => {
    const p = tokenFor(token, actions, id);
    if (p instanceof Response) return p;
    const row = ctx.ops.incident(id);
    if (!row || !isLive(row)) return fail(409, "busy");
    return { row, p };
  };

  /** The incident a session token names (or "" when it names none), for routes whose path has no id. */
  const tokenIncident = (token: unknown): string => {
    const r = ctx.tokens.check(token, ["incident", "demo"]);
    return r.ok ? (r.payload.i ?? "") : "";
  };

  const viewerOf = (url: URL): UiViewer => {
    const t = url.searchParams.get("token");
    if (!t) return {};
    const r = ctx.tokens.check(t, ["incident", "demo"]);
    return r.ok ? { incident_id: r.payload.i } : {};
  };

  /** ledger_ok for /health: verified now, then again at most once per LEDGER_CHECK_MS, after the answer that found it stale. */
  let ledgerOk = { ok: ledger().verifyChain().ok, at: Date.now(), checking: false };
  const ledgerOkNow = (): boolean => {
    if (!ledgerOk.checking && Date.now() - ledgerOk.at >= LEDGER_CHECK_MS) {
      ledgerOk.checking = true;
      setTimeout(() => (ledgerOk = { ok: ledger().verifyChain().ok, at: Date.now(), checking: false }), 0);
    }
    return ledgerOk.ok;
  };
  /** The backends /health shows: a local desk without its directory (a host path, SEC-22). */
  const publicBackends = { ...ctx.cfg.backends, desk: ctx.cfg.backends.desk.startsWith("local:") ? "local:" : ctx.cfg.backends.desk };
  on("GET", /^\/health$/, async () =>
    json(200, { ok: true, role: "door", mode: ctx.cfg.mode, version: CONTRACTS_VERSION, uptime_s: Math.floor((ctx.now().getTime() - started) / 1000), ledger_ok: ledgerOkNow(), backends: publicBackends }),
  );

  on("OPTIONS", /^\/api\/scan$/, async (req) => new Response(null, { status: 204, headers: corsFor(req) }));
  on("POST", /^\/api\/scan$/, async (req) => {
    const cors = corsFor(req);
    const body = await bodyOf<{ cap: string; pin: string; situation?: IncidentRow["situation"]; drill?: boolean }>(req, "ScanRequest");
    if (body instanceof Response) return new Response(body.body, { status: body.status, headers: { ...NO_STORE, ...cors, "content-type": "application/json" } });
    const family = ctx.families.real;
    if (!family) return fail(503, "not_available", {}, cors);
    if (!capabilityMatches(body.cap, family.auth.capability_sha256)) return fail(401, "bad_capability", {}, cors);
    const pin = await ctx.pins.check(family.family_id, body.pin, family.auth.pin_hash);
    if (!pin.ok) return pin.error === "locked" ? fail(423, "locked", { retry_after_s: pin.retry_after_s }, cors) : fail(401, "bad_pin", { tries_left: pin.tries_left }, cors);
    // A scan while a real incident is live joins it; so does a drill scan while a drill is live (a re-sent POST, R1).
    const open_ = liveIncidents(ctx.ops);
    const live = open_.find((r) => r.mode === "real") ?? (body.drill ? open_.find((r) => r.mode === "drill") : undefined);
    if (live) return json(200, { incident_id: live.incident_id, state: live.state, token: ctx.tokens.issue("incident", { i: live.incident_id }) }, cors);
    const paging = await open(body.drill ? "drill" : "real", body.situation ?? "unknown");
    return json(200, { incident_id: paging.incident_id, state: paging.state, token: ctx.tokens.issue("incident", { i: paging.incident_id }) }, cors);
  });

  on("POST", /^\/api\/demo$/, async (req) => {
    const body = await bodyOf<{ demo_pin: string }>(req, "DemoRequest");
    if (body instanceof Response) return body;
    const pin = ctx.families.demo.auth.demo_pin;
    if (!pin || !sameText(body.demo_pin, pin)) return fail(401, "bad_pin");
    const client = clientOf(req);
    const t = ctx.now().getTime();
    const last = demoByClient.get(client);
    if (last !== undefined && t - last < DEMO_PER_IP_MS) return fail(429, "rate_limited", { retry_after_s: Math.ceil((DEMO_PER_IP_MS - (t - last)) / 1000) });
    const live = liveIncidents(ctx.ops);
    const demo = live.find((r) => r.mode === "demo");
    if (demo) {
      const left = Math.max(1, Math.ceil((Date.parse(demo.opened_at) + demo.max_age_s * 1000 - t) / 1000));
      return fail(429, "queue_full", { retry_after_s: Math.min(left, 86_400) });
    }
    // The door-wide demo birth budget (budget.ts, SEC-12): §3.7's 503 for "no free slot for a demo", which the drill
    // page shows as "Not available right now. Try again in N s.".
    const refused = demoRefusal(ctx.ops, ctx.cfg.demoBudget, { now: ctx.now(), restrictedToken: ctx.cfg.backends.transport === "token" });
    if (refused) {
      if (saidBudget !== refused.why) console.error(`door: demos refused: ${refused.detail}`);
      saidBudget = refused.why;
      return fail(503, "not_available", refused.retry_after_s === null ? {} : { retry_after_s: refused.retry_after_s });
    }
    saidBudget = null;
    if (live.length >= ctx.cfg.maxGlasses) return fail(503, "not_available");
    demoByClient.set(client, t);
    const paging = await open("demo", "er_visit");
    return json(200, { incident_id: paging.incident_id, token: ctx.tokens.issue("demo", { i: paging.incident_id }), queue_position: 0 });
  });

  on("POST", /^\/a\/([^/]+)$/, async (_req, _url, [token]) => {
    const p = tokenFor(token, ["ack"]);
    if (p instanceof Response) return p;
    return (await ctx.ack(p.p!, ctx.now())) ? json(200, { ok: true }) : fail(404, "not_found");
  });

  on("POST", /^\/q\/([^/]+)$/, async (req, _url, [token]) => {
    const p = tokenFor(token, ["verdict"]);
    if (p instanceof Response) return p;
    const body = await bodyOf<{ v: "yes" | "no" }>(req, "LinkVerdictRequest");
    if (body instanceof Response) return body;
    const incident = ctx.ops.incident(p.i!);
    if (!incident || !isLive(incident)) return fail(409, "busy");
    return answer(incident, p.d!, body.v, p.r);
  });

  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/resolve$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string }>(req, "TokenRequest");
    if (body instanceof Response) return body;
    const s = sessionIncident(body.token, id!);
    if (s instanceof Response) return s;
    void ctx.resolve(s.row, "resolved", s.p.r).catch((err: unknown) => console.error(`resolve ${id}: ${(err as Error).message}`));
    return json(202, { ok: true });
  });

  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/ack$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string; page_id: string }>(req, "AckRequest");
    if (body instanceof Response) return body;
    const s = sessionIncident(body.token, id!, ["demo"]);
    if (s instanceof Response) return s;
    if (!body.page_id.startsWith(`p-${id}-`)) return fail(404, "not_found");
    return (await ctx.ack(body.page_id, ctx.now())) ? json(200, { ok: true }) : fail(404, "not_found");
  });

  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/verdict$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string; decision_id: string; verdict: "yes" | "no" }>(req, "VerdictRequest");
    if (body instanceof Response) return body;
    const s = sessionIncident(body.token, id!, ["demo"]);
    if (s instanceof Response) return s;
    return answer(s.row, body.decision_id, body.verdict, null);
  });

  /** Seconds until an incident's max age (when a per-incident limit no longer matters). */
  const untilMaxAgeS = (row: IncidentRow) => Math.min(86_400, Math.max(1, Math.ceil((Date.parse(row.opened_at) + row.max_age_s * 1000 - ctx.now().getTime()) / 1000)));
  /** Fleet work a token may start: one per key at a time and `max` per incident (409 busy, 429 rate_limited). */
  const running = new Set<string>();
  const limit = (row: IncidentRow, key: string, max: number): Response | null => {
    if (running.has(key)) return fail(409, "busy");
    if (ctx.ops.nextSeq(`${key.split(":")[0]}:${row.incident_id}`) > max) return fail(429, "rate_limited", { retry_after_s: untilMaxAgeS(row) });
    running.add(key);
    return null;
  };

  /** A plan edit (demo + fake Box): 202 once queued; the courier writes it before any timeline event still waiting. */
  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/edit$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string; edit_id: BodiesByDirection["glass_in"]["fake_edit"]["edit_id"] }>(req, "EditRequest");
    if (body instanceof Response) return body;
    const s = sessionIncident(body.token, id!, ["demo"]);
    if (s instanceof Response) return s;
    if (!MODE_RULES[s.row.mode].fake_edits || ctx.cfg.backends.box !== "fake" || !s.row.glass) return fail(503, "not_available");
    if (s.row.state === "resolving") return fail(409, "busy"); // the glass reads nothing after its resolve
    const key = `edit:${s.row.incident_id}`;
    const refused = limit(s.row, key, MAX_EDITS);
    if (refused) return refused;
    void ctx.courier
      .writeGlass(s.row.incident_id, "fake_edit", { edit_id: body.edit_id })
      .catch((err: unknown) => {
        console.error(`door: edit ${body.edit_id} of ${id}: ${(err as Error).message}`);
        ctx.emit("banner", { text: `the ${body.edit_id} edit could not be written to the glass`, level: "warn" }, audienceFor(s.row.mode, s.row.incident_id));
      })
      .finally(() => running.delete(key));
    return json(202, { ok: true });
  });

  let listed: { at: number; value: Promise<[SpriteInfo[], SpriteInfo | null]> } | null = null;
  const computersNow = (): Promise<[SpriteInfo[], SpriteInfo | null]> => {
    const t = ctx.now().getTime();
    if (listed && t - listed.at < LIST_CACHE_MS) return listed.value;
    const desk = ctx.cfg.backends.desk;
    const value = Promise.all([ctx.fleet.list(GLASS_ANY_PREFIX), desk.startsWith("local:") ? null : ctx.fleet.get(desk).catch(() => null)]);
    listed = { at: t, value };
    value.catch(() => (listed = null));
    return value;
  };
  on("GET", /^\/api\/computers$/, async (_req, url) => {
    const [glasses, deskInfo] = await computersNow();
    return json(200, computerRows({ cfg: ctx.cfg, incidents: ctx.ops.incidents(), glasses, deskStatus: deskInfo?.status ?? null, viewer: viewerOf(url), now: ctx.now(), access: ctx.accessSeen }));
  });

  on("GET", /^\/api\/phones$/, async (_req, url) => {
    const viewer = viewerOf(url);
    const row = (viewer.incident_id ? ctx.ops.incident(viewer.incident_id) : null) ?? liveIncidents(ctx.ops).find((r) => r.mode === "demo") ?? null;
    const family = row ? familyFor(ctx.families, row.mode)! : ctx.families.demo;
    const onCall = row ? currentOnCall(ctx.ops, row, family) : family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!).map((m) => m.role);
    return json(200, phoneRows(family, row ? ctx.views(row.incident_id) : [], row ? ctx.phones.joined(row.incident_id) : [], onCall));
  });

  on("POST", /^\/api\/phones\/join$/, async (req) => {
    const body = await bodyOf<{ role: RoleId; incident_id: string | null }>(req, "JoinPhoneRequest");
    if (body instanceof Response) return body;
    const row = body.incident_id ? ctx.ops.incident(body.incident_id) : (liveIncidents(ctx.ops).find((r) => r.mode === "demo") ?? null);
    if (!row || row.mode !== "demo" || !isLive(row)) return fail(409, "busy");
    if (!ctx.families.demo.roster.some((m) => m.role === body.role)) return fail(400, "bad_request", { issues: [`${body.role} is not a Demo Family role`] });
    const phone = ctx.phones.join(body.role, row.incident_id);
    const token = ctx.tokens.issue("phone", { i: row.incident_id, h: phone.phone_id, r: body.role });
    return json(200, { phone_id: phone.phone_id, token, url: `${ctx.cfg.doorUrl}/phone/${token}` });
  });

  on("POST", /^\/phone\/([^/]+)\/ack$/, async (req, _url, [token]) => {
    const p = tokenFor(token, ["phone"]);
    if (p instanceof Response) return p;
    const body = await bodyOf<{ page_id: string }>(req, "PhoneAckRequest");
    if (body instanceof Response) return body;
    const page = ctx.views(p.i!).find((v) => v.page_id === body.page_id);
    if (!page || page.role !== p.r) return fail(404, "not_found");
    return (await ctx.ack(body.page_id, ctx.now())) ? json(200, { ok: true }) : fail(404, "not_found");
  });

  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/proof$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string; check: ProofCheck }>(req, "ProofRequest");
    if (body instanceof Response) return body;
    const s = sessionIncident(body.token, id!);
    if (s instanceof Response) return s;
    const desk = ctx.cfg.backends.desk;
    const where = PROOFS[body.check].where;
    const sprite = where === "desk" ? (desk.startsWith("local:") ? null : desk) : s.row.glass;
    if (!sprite) return fail(503, "not_available");
    const boxConnection = s.row.mode === "demo" ? ctx.cfg.boxConnections.demo : ctx.cfg.boxConnections.binder;
    const audience = audienceFor(s.row.mode, s.row.incident_id);
    const key = `proof:${s.row.incident_id}:${body.check}`;
    const refused = limit(s.row, key, MAX_PROOFS);
    if (refused) return refused;
    void runProof(ctx.fleet, { incident_id: s.row.incident_id, sprite, check: body.check, boxConnection, doorIsSprite: ctx.cfg.mode === "prod" })
      .then((result) => {
        ctx.emit("proof", { result }, audience);
        const { transcript: _t, ...kept } = result;
        ledger().record({ kind: "proof", actor: "door", summary: `proof ${result.check}: ${result.ok ? "ok" : "not ok"}`, ms: result.ms, data: ledgerData(ledgerScopeFor(s.row.mode), kept) });
      })
      .catch((err: unknown) => {
        console.error(`door: proof ${body.check} failed: ${(err as Error).message}`);
        ctx.emit("banner", { text: `proof ${body.check} could not run`, level: "warn" }, audience);
      })
      .finally(() => running.delete(key));
    return json(202, { ok: true });
  });

  /** When an accepted query last took the live slot, and when a real or drill one did (a demo's never delays theirs). */
  let lastLiveMs = Number.NEGATIVE_INFINITY;
  let lastFamilyLiveMs = Number.NEGATIVE_INFINITY;
  /** Incident-less queries: each client's last accepted one, and the door's accepted ones of the last minute. */
  const publicByClient = new Map<string, number>();
  let publicLastMinute: number[] = [];
  /**
   * A logistics query. Incident-less ones (token null) are limited per client and door-wide and never run live (SEC-04,
   * SEC-05); a demo's are capped at MAX_DEMO_QUERIES. A query takes the client's turn, the minute's count and the live
   * slot only once it is accepted.
   */
  on("POST", /^\/api\/logistics$/, async (req) => {
    const body = await bodyOf<{ token: string | null; need: BodiesByDirection["desk_in"]["logistics_query"]["need"]; place: string; live: boolean }>(req, "LogisticsRequest");
    if (body instanceof Response) return body;
    let incident: IncidentRow | null = null;
    if (body.token !== null) {
      const s = sessionIncident(body.token, tokenIncident(body.token));
      if (s instanceof Response) return s;
      incident = s.row;
    }
    const family = incident ? familyFor(ctx.families, incident.mode)! : ctx.families.demo;
    if (!family.places.some((p) => p.id === body.place)) return fail(400, "bad_request", { issues: [`${body.place} is not one of the family's places`] });
    const t = ctx.now().getTime();
    const client = clientOf(req);
    if (!incident) {
      const last = publicByClient.get(client);
      if (last !== undefined && t - last < PUBLIC_QUERY_PER_CLIENT_MS) return fail(429, "rate_limited", { retry_after_s: Math.max(1, Math.ceil((PUBLIC_QUERY_PER_CLIENT_MS - (t - last)) / 1000)) });
      publicLastMinute = publicLastMinute.filter((at) => t - at < 60_000);
      if (publicLastMinute.length >= PUBLIC_QUERIES_PER_MIN) return fail(429, "rate_limited", { retry_after_s: Math.max(1, Math.ceil((publicLastMinute[0]! + 60_000 - t) / 1000)) });
    }
    // An incident-less query is answered from memory: it never takes the live slot.
    const live = body.live && incident !== null;
    const familyQuery = incident !== null && MODE_RULES[incident.mode].audience !== "public";
    const slotSince = familyQuery ? lastFamilyLiveMs : lastLiveMs;
    if (live && t - slotSince < LIVE_LOGISTICS_MS) return fail(429, "rate_limited", { retry_after_s: Math.ceil((LIVE_LOGISTICS_MS - (t - slotSince)) / 1000) });
    const scope = incident?.incident_id ?? queryDayScope(ctx.now());
    const n = ctx.ops.nextSeq(`logistics:${scope}`);
    const max = incident?.mode === "demo" ? MAX_DEMO_QUERIES : MAX_DOOR_QUERY_SEQ;
    if (n > max) return fail(429, "rate_limited", { retry_after_s: !incident ? secondsToUtcMidnight(ctx.now()) : incident.mode === "demo" ? untilMaxAgeS(incident) : 3600 });
    // Accepted.
    if (!incident) {
      if (publicByClient.size >= 1000) for (const [c, at] of publicByClient) if (t - at >= PUBLIC_QUERY_PER_CLIENT_MS) publicByClient.delete(c);
      publicByClient.set(client, t);
      publicLastMinute.push(t);
    }
    if (live) lastLiveMs = t;
    if (live && familyQuery) lastFamilyLiveMs = t;
    const query_id = `l-${scope}-${String(n).padStart(3, "0")}`;
    await ctx.courier.writeDesk("logistics_query", incident?.incident_id ?? null, { query_id, need: body.need, place: body.place, live_ok: live });
    return json(200, { query_id });
  });

  on("GET", /^\/api\/info\/([^/]+)$/, async (_req, _url, [token]) => {
    const p = tokenFor(token, ["info"]);
    if (p instanceof Response) return p;
    const answer = ctx.ops.answer(p.q!);
    return answer ? json(200, answer) : fail(404, "not_found");
  });

  on("GET", /^\/api\/decks\/(deck-[0-9]{2})$/, async (_req, url, [deckId]) => {
    const p = tokenFor(url.searchParams.get("token"), ["label"]);
    if (p instanceof Response) return p;
    const deck = p.k === deckId ? ctx.ops.deck(deckId!) : null;
    if (!deck) return fail(404, "not_found");
    return json(200, { deck_id: deck.deck_id, purpose: deck.purpose, items: deck.items.map((i) => ({ item_id: i.item_id, step: i.step, state: i.state })) });
  });

  on("POST", /^\/api\/labels$/, async (req) => {
    const body = await bodyOf<{ token: string; deck_id: string; labels: BodiesByDirection["desk_in"]["labels"]["labels"] }>(req, "LabelsRequest");
    if (body instanceof Response) return body;
    const p = tokenFor(body.token, ["label"]);
    if (p instanceof Response) return p;
    if (p.k !== body.deck_id || !ctx.ops.deck(body.deck_id)) return fail(404, "not_found");
    await ctx.courier.writeDesk("labels", null, { deck_id: body.deck_id, by: p.r, labels: body.labels });
    return json(200, { ok: true });
  });

  on("GET", /^\/api\/bill$/, async () => {
    const usageText = await Bun.file(doorPaths(ctx.cfg.doorHome).usage).text().catch(() => null);
    const since = `${ctx.now().toISOString().slice(0, 10)}T00:00:00Z`;
    // Public: demos' costs and bytes only (I-27). W5's report reads the family's totals from ops.db and ledger.db.
    return json(200, buildBill({ ledger: ledger(), since, usage: readUsage(usageText), estimateUsd: ctx.ops.totalCost("demo"), glassToProvidersBytes: ctx.ops.totalProviderBytes("demo"), now: ctx.now() }));
  });

  on("GET", /^\/api\/metrics$/, async () => {
    try {
      const checked = V.metrics.check(JSON.parse(readFileSync(`${doorPaths(ctx.cfg.doorHome).state}/metrics.json`, "utf8")));
      return checked.ok ? json(200, checked.value) : fail(404, "not_found");
    } catch {
      return fail(404, "not_found");
    }
  });

  on("GET", /^\/api\/incidents$/, async (_req, url) => {
    const viewer = viewerOf(url);
    return json(200, newestFirst(ctx.ops.incidents().filter((r) => canSee(r, viewer))).slice(0, MAX_SUMMARIES).map(summary));
  });
  /** This incident's ledger payloads of one kind (public or family scope), oldest first. */
  const payloadsOf = <T>(kind: "airlock" | "proof" | "access", id: string, max: number): T[] =>
    ledger()
      .db.query(`SELECT data FROM events WHERE kind = ? AND COALESCE(json_extract(data, '$.public.incident_id'), json_extract(data, '$.family.incident_id')) = ? ORDER BY id DESC LIMIT ?`)
      .all(kind, id, max)
      .map((r) => {
        const d = JSON.parse((r as { data: string }).data) as { public?: T; family?: T };
        return (d.public ?? d.family) as T;
      })
      .reverse();
  on("GET", /^\/api\/incidents\/([0-9]{4,6})$/, async (_req, url, [id]) => {
    const row = ctx.ops.incident(id!);
    if (!row || !canSee(row, viewerOf(url))) return fail(404, "not_found");
    const family = familyFor(ctx.families, row.mode)!;
    const rctx = renderContextOf(family, row.mode, row.incident_id);
    return json(200, {
      ...summary(row),
      pages: ctx.views(row.incident_id),
      decisions: ctx.ops.decisions(row.incident_id).slice(0, 64),
      timeline: ctx.ops.events(row.incident_id).slice(0, 999).map((event) => ({ event, text: renderEventText(event, rctx) })),
      airlock: payloadsOf<AirlockCrossing>("airlock", row.incident_id, 1000),
      glass_status: ctx.ops.status(row.incident_id),
      proofs: payloadsOf<Omit<ProofResult, "transcript">>("proof", row.incident_id, 64).map((p) => ({ ...p, transcript: "" })),
      access: payloadsOf<AccessRow>("access", row.incident_id, 64),
      answers: ctx.ops.answersReady(row.incident_id).map((a) => ({ q_id: a.q_id, ok: a.ok, ms: a.ms, version: a.version, box_file_id: a.box_file_id })),
      postmortem: ctx.ops.postmortem(row.incident_id),
      lessons: ctx.ops.lessons(row.incident_id),
    });
  });

  on("GET", /^\/api\/incidents\/([0-9]{4,6})\/replay$/, async (_req, _url, [id]) => {
    const row = ctx.ops.incident(id!);
    if (!row || row.mode !== "demo") return fail(404, "not_found");
    return json(200, { v: 1, incident_id: row.incident_id, recorded_at: row.resolved_at ?? ctx.now().toISOString(), label: `Replay of demo ${row.incident_id} (recorded events, not live)`, events: ctx.ops.replayEvents(row.incident_id) });
  });

  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/ask$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string; question: string }>(req, "AskRequest");
    if (body instanceof Response) return body;
    const p = tokenFor(body.token, ["incident", "demo"], id);
    if (p instanceof Response) return p;
    const row = ctx.ops.incident(id!);
    if (!row || !isLive(row) || row.state === "resolving" || !row.glass) return fail(409, "busy");
    const n = ctx.ops.nextSeq(`question:${row.incident_id}`);
    if (n > MAX_QUESTIONS) return fail(429, "rate_limited", { retry_after_s: 0 });
    const q_id = `q${String(n).padStart(2, "0")}`;
    await ctx.courier.writeGlass(row.incident_id, "question", { q_id, text: body.question, asked_by: p.r });
    ctx.timeline(row, "question_asked");
    return json(202, { q_id });
  });

  return {
    routes,
    /** extraRoutes handler for startServer: a Response for W1's routes, undefined for everything else. */
    async handle(req: Request, url: URL): Promise<Response | undefined> {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (m) {
          try {
            return await r.handler(req, url, m.slice(1));
          } catch (err) {
            console.error(`door: ${req.method} ${routeLabel(r.re)} failed: ${(err as Error).name}`);
            return fail(500, "internal");
          }
        }
      }
      return undefined;
    },
    /** startServer's viewer hook: ?token= (incident or demo token) for /events, the phone token for /phone/:token/events. */
    viewer(_req: Request, url: URL): UiViewer | null {
      const phone = /^\/phone\/([^/]+)\/events$/.exec(url.pathname);
      if (phone) {
        const r = ctx.tokens.check(phone[1], ["phone"]);
        return r.ok ? { phone_id: r.payload.h } : null;
      }
      const v = viewerOf(url);
      return v.incident_id ? v : null;
    },
  };
}
