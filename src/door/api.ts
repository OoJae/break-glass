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
import { ledger } from "../core/ledger.ts";
import {
  MODE_RULES,
  PAGE_TEMPLATES,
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
  type IncidentSummary,
  type LinkAction,
  type OutgoingPage,
  type PageSlots,
  type RoleId,
  type SignedLinkPayload,
  type TemplateId,
  type UiViewer,
} from "../shared/contracts.ts";
import type { DoorPager } from "./pager/index.ts";
import { capabilityMatches, type PinGate } from "./auth.ts";
import { familyFor, renderContextOf, type DoorConfig, type Families } from "./config.ts";
import type { Courier } from "./courier.ts";
import { isLive, liveIncidents, openIncident, transition } from "./incidents.ts";
import type { IncidentRow, Ops } from "./opslog.ts";
import { onRosterConfirm, type PageSender, type RosterDeps } from "./roster.ts";
import type { Tokens } from "./tokens.ts";

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_QUESTIONS = 10;

export interface DoorContext {
  cfg: DoorConfig;
  ops: Ops;
  families: Families;
  tokens: Tokens;
  pins: PinGate;
  pager: DoorPager;
  fleet: Fleet;
  courier: Courier;
  emit: Emit;
  now: () => Date;
  /** Start the glass birth of an incident whose pages have gone out (background). */
  startBirth(incident: IncidentRow): void;
  /** Roster rules' dependencies for an incident (the desk link and the timeline). */
  rosterDeps(incident: IncidentRow): RosterDeps;
}

type Handler = (req: Request, url: URL, params: string[]) => Promise<Response>;
interface Route {
  method: "GET" | "POST" | "OPTIONS";
  re: RegExp;
  handler: Handler;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
const fail = (status: number, error: ApiErrorCode, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => json(status, { error, ...extra }, headers);
const TOKEN_STATUS = 403;

/** Parse and check a JSON body against its API schema; a Response is the 400 to send. */
async function bodyOf<T>(req: Request, schema: ApiSchemaName): Promise<T | Response> {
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

export function summaryOf(row: IncidentRow): IncidentSummary {
  return {
    incident_id: row.incident_id,
    mode: row.mode,
    situation: row.situation,
    state: row.state,
    opened_at: row.opened_at,
    resolved_at: row.resolved_at,
    glass: row.glass,
    t_er_sheet_ms: row.t_er_sheet_ms,
  };
}

/** Pages with their own signed links (one ack link per page, one verdict link per ASK and role), rendered and sent. */
export function createPageSender(ctx: Pick<DoorContext, "cfg" | "ops" | "families" | "tokens" | "pager">): PageSender & { build(incident: IncidentRow, to: RoleId, template: TemplateId, slots: PageSlots, link?: { decision_id: string }): OutgoingPage } {
  const base = ctx.cfg.doorUrl;
  const build = (incident: IncidentRow, to: RoleId, template: TemplateId, slots: PageSlots, link?: { decision_id: string }): OutgoingPage => {
    const family = familyFor(ctx.families, incident.mode);
    if (!family) throw new Error(`no family for ${incident.mode} incident ${incident.incident_id}`);
    const i = incident.incident_id;
    const page_id = ctx.ops.nextPageId(i);
    const urls: Partial<Record<"ack_url" | "yes_url" | "no_url" | "incident_url" | "sheet_url" | "info_url", string>> = {};
    const t = PAGE_TEMPLATES[template].text;
    if (t.includes("{ack_url}")) urls.ack_url = `${base}/a/${ctx.tokens.issue("ack", { i, p: page_id, r: to })}`;
    if (t.includes("{yes_url}") || t.includes("{no_url}")) {
      if (!link) throw new Error(`${template} needs a decision id for its yes/no links`);
      const v = ctx.tokens.issue("verdict", { i, d: link.decision_id, r: to });
      urls.yes_url = `${base}/q/${v}?v=yes`;
      urls.no_url = `${base}/q/${v}?v=no`;
    }
    if (t.includes("{incident_url}")) {
      const action: LinkAction = incident.mode === "demo" ? "demo" : "incident";
      urls.incident_url = `${base}/drill#t=${ctx.tokens.issue(action, { i })}`;
    }
    const text = renderPage(template, slots, { ...renderContextOf(family, incident.mode, i), urls });
    const drill = MODE_RULES[incident.mode].drill;
    const priority = !drill && PAGE_TEMPLATES[template].priority === "emergency" ? 2 : 0;
    return { page_id, incident_id: i, role: to, template_id: template, text, priority, drill, url: urls.ack_url ?? null };
  };
  return {
    build,
    async send(incident, to, template, slots, link) {
      const page = build(incident, to, template, slots, link);
      await ctx.pager.send(page);
      return page.page_id;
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
  const viewerOf = (url: URL): UiViewer => {
    const t = url.searchParams.get("token");
    if (!t) return {};
    const r = ctx.tokens.check(t, ["incident", "demo"]);
    return r.ok ? { incident_id: r.payload.i } : {};
  };

  on("GET", /^\/health$/, async () =>
    json(200, { ok: true, role: "door", mode: ctx.cfg.mode, version: "2.0.0", uptime_s: Math.floor((ctx.now().getTime() - started) / 1000), ledger_ok: ledger().verifyChain().ok, backends: ctx.cfg.backends }),
  );

  on("OPTIONS", /^\/api\/scan$/, async (req) => new Response(null, { status: 204, headers: corsFor(req) }));
  on("POST", /^\/api\/scan$/, async (req) => {
    const cors = corsFor(req);
    const body = await bodyOf<{ cap: string; pin: string; situation?: IncidentRow["situation"]; drill?: boolean }>(req, "ScanRequest");
    if (body instanceof Response) return new Response(body.body, { status: body.status, headers: { ...cors, "content-type": "application/json" } });
    const family = ctx.families.real;
    if (!family) return fail(503, "not_available", {}, cors);
    if (!capabilityMatches(body.cap, family.auth.capability_sha256)) return fail(401, "bad_capability", {}, cors);
    const pin = await ctx.pins.check(family.family_id, body.pin, family.auth.pin_hash);
    if (!pin.ok) return pin.error === "locked" ? fail(423, "locked", { retry_after_s: pin.retry_after_s }, cors) : fail(401, "bad_pin", { tries_left: pin.tries_left }, cors);
    const live = liveIncidents(ctx.ops).find((r) => r.mode === "real");
    if (live) return json(200, { incident_id: live.incident_id, state: live.state, token: ctx.tokens.issue("incident", { i: live.incident_id }) }, cors);
    const mode = body.drill ? "drill" : "real";
    const row = openIncident(ctx.ops, { mode, familyId: family.family_id, situation: body.situation ?? "unknown", kind: ctx.cfg.idKind, now: ctx.now() });
    const paging = transition(ctx.ops, row.incident_id, "paging");
    ledger().record({ kind: "incident", actor: "door", summary: `${mode} incident ${row.incident_id} opened`, data: ledgerData(ledgerScopeFor(mode), { incident_id: row.incident_id, mode, event: "opened", situation: paging.situation, t_ms: 0 }) });
    ctx.emit("incident", { incident: summaryOf(paging) }, audienceFor(mode, row.incident_id));
    const place = family.places.find((p) => p.kind === "hosp")?.id ?? family.places[0]!.id;
    const local_time = localTime(paging.opened_at, family.tz);
    const ranked = family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!);
    await Promise.allSettled(ranked.map((m) => pages.send(paging, m.role, "incident_open", { rank: m.rank!, place, local_time })));
    ctx.startBirth(paging);
    return json(200, { incident_id: row.incident_id, state: paging.state, token: ctx.tokens.issue("incident", { i: row.incident_id }) }, cors);
  });

  on("POST", /^\/a\/([^/]+)$/, async (_req, _url, [token]) => {
    const p = tokenFor(token, ["ack"]);
    if (p instanceof Response) return p;
    const status = await ctx.pager.ack(p.p!, ctx.now());
    return status ? json(200, { ok: true }) : fail(404, "not_found");
  });

  on("POST", /^\/q\/([^/]+)$/, async (req, _url, [token]) => {
    const p = tokenFor(token, ["verdict"]);
    if (p instanceof Response) return p;
    const body = await bodyOf<{ v: "yes" | "no" }>(req, "LinkVerdictRequest");
    if (body instanceof Response) return body;
    const incident = ctx.ops.incident(p.i!);
    if (!incident || !isLive(incident)) return fail(409, "busy");
    const confirm = await onRosterConfirm(incident, p.d!, body.v, ctx.rosterDeps(incident));
    if (confirm !== null) return json(200, { ok: true });
    const ask = ctx.ops.ask(p.d!);
    if (!ask) return fail(404, "not_found");
    if (!ctx.ops.answerAsk(p.d!, body.v)) return fail(409, "busy");
    if (body.v === "yes" && ask.decision.on_yes) {
      const y = ask.decision.on_yes;
      await Promise.allSettled(y.to.map((role) => pages.send(incident, role, y.template_id, y.slots)));
    }
    const verdict: BodiesByDirection["desk_in"]["verdict"] = { decision_id: ask.decision_id, step: ask.step, verdict: body.v, by: p.r, latency_s: 0 };
    await ctx.courier.writeDesk("verdict", incident.incident_id, verdict);
    return json(200, { ok: true });
  });

  on("GET", /^\/api\/incidents$/, async (_req, url) => {
    const viewer = viewerOf(url);
    return json(200, ctx.ops.incidents().filter((r) => canSee(r, viewer)).map(summaryOf));
  });
  on("GET", /^\/api\/incidents\/([0-9]{4,6})$/, async (_req, url, [id]) => {
    const row = ctx.ops.incident(id!);
    if (!row || !canSee(row, viewerOf(url))) return fail(404, "not_found");
    return json(200, { ...summaryOf(row), pages: ctx.pager.views(row.incident_id), decisions: [], timeline: [], airlock: [], glass_status: null, proofs: [], access: [], answers: [] });
  });

  on("POST", /^\/api\/incidents\/([0-9]{4,6})\/ask$/, async (req, _url, [id]) => {
    const body = await bodyOf<{ token: string; question: string }>(req, "AskRequest");
    if (body instanceof Response) return body;
    const p = tokenFor(body.token, ["incident", "demo"], id);
    if (p instanceof Response) return p;
    const row = ctx.ops.incident(id!);
    if (!row || !isLive(row) || !row.glass) return fail(409, "busy");
    const n = ctx.ops.nextSeq(`question:${row.incident_id}`);
    if (n > MAX_QUESTIONS) return fail(429, "rate_limited", { retry_after_s: 0 });
    const q_id = `q${String(n).padStart(2, "0")}`;
    await ctx.courier.writeGlass(row.incident_id, "question", { q_id, text: body.question, asked_by: p.r });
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
            console.error(`door: ${req.method} ${url.pathname} failed: ${(err as Error).name}`);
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
