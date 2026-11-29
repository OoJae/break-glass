/**
 * One desk tick: drain in/ (files failing parseEnvelope are dropped, I-5), apply each record, decide every incident that
 * has a session and needs but no decisions yet (one Jev call per incident), and write out/: decisions, the logistics
 * answers their logistics_ready pages open, dial_state after every stats change, and desk_status.
 *
 * Kinds handled here: session, needs, roster, verdict, labels, logistics_query. ops_lessons and dial_state replays are
 * logged and counted but not applied yet (lessons storage and golden restore come later).
 */
import { join } from "node:path";
import { ledger } from "../core/ledger.ts";
import { nodeFs, type Outbox } from "../shared/airlock-io.ts";
import {
  BODY_SCHEMAS,
  PATTERNS,
  V,
  decisionIssues,
  domainIssues,
  jevStateOf,
  type AnyEnvelope,
  type BodiesByDirection,
  type DecisionRecord,
  type DeskStatus,
  type DeskConfig,
  type JevPort,
  type KindOf,
  type LinkBackend,
  type LogisticsQuery,
  type Place,
  type SpriteFs,
} from "../shared/contracts.ts";
import { lookupMemory, type CityIndex } from "./city.ts";
import { domainsOf } from "./config.ts";
import { DESK_STEPS, decideStep, decisionIdOf, effectiveAllowAuto } from "./dial.ts";
import { openDeskInbox } from "./inbox.ts";
import { DIAL_STEPS, DeskStore } from "./judgments.ts";
import { openDeskOutbox } from "./outbox.ts";
import { hashOf, incidentQuestions, jevContent, readIncident, uncertainSteps, type IncidentReading } from "./questions.ts";

/** Rerank units the desk may spend per UTC day (BUILD_SPEC §0: ≤ 50 today). */
export const RERANK_UNITS_PER_DAY = 50;

export interface DeskOptions {
  root: string;
  configs: (namespace: string) => DeskConfig | null;
  jev: JevPort;
  now?: () => Date;
  /** City memory for logistics answers; null: no lookups (no logistics_answer is written). */
  city?: CityIndex | null;
  link?: LinkBackend;
  fs?: SpriteFs;
}
export interface TickResult {
  /** in/ files read and applied. */
  processed: string[];
  /** in/ files dropped because they failed parseEnvelope (I-5). */
  dropped: string[];
  /** out/ files written. */
  wrote: string[];
}
export interface Desk {
  tick(): Promise<TickResult>;
  close(): void;
}

export async function openDesk(opts: DeskOptions): Promise<Desk> {
  const fs = opts.fs ?? nodeFs();
  const now = opts.now ?? (() => new Date());
  const store = new DeskStore(join(opts.root, "state", "desk.db"));
  const inbox = openDeskInbox({ fs, dir: join(opts.root, "in"), cursor: store.cursor() });
  const { outbox } = await openDeskOutbox({ fs, dir: join(opts.root, "out"), now });
  const ctx: Ctx = { ...opts, link: opts.link ?? "off", city: opts.city ?? null, now, store, outbox, wrote: [], waiting: new Set() };
  return {
    async tick() {
      ctx.wrote = [];
      const { accepted, dropped, gaps } = await inbox.drain();
      for (const d of dropped) log("system", `dropped in/${d.name}: ${d.issues[0] ?? "invalid"}`, { name: d.name, kind: d.kind, bytes: d.bytes, sha256: d.sha256, issues: d.issues.slice(0, 3) });
      for (const g of gaps) log("system", `in/ gap: ${g.epoch} seq ${g.seq} (${g.reason})`, g);
      // Each record is attempted exactly once: the inbox's cursor has already moved past it, so a failure is logged
      // and the next record still runs.
      for (const a of accepted) await apply(ctx, a.envelope).catch((err: Error) => log("system", `in/${a.name}: ${a.envelope.kind} failed: ${err.message}`, { name: a.name, kind: a.envelope.kind }));
      store.setCursor(inbox.cursor());
      for (const id of store.undecided()) await decideIncident(ctx, id).catch((err: Error) => log("system", `incident ${id}: deciding failed: ${err.message}`, { incident_id: id }));
      if (ctx.wrote.length) await write(ctx, "desk_status", null, deskStatus(ctx));
      return { processed: accepted.map((a) => a.name), dropped: dropped.map((d) => d.name), wrote: ctx.wrote };
    },
    close: () => store.close(),
  };
}

/** One pass over `root` (the `once --root` command and tests). */
export async function runDeskOnce(opts: DeskOptions): Promise<TickResult> {
  const desk = await openDesk(opts);
  try {
    return await desk.tick();
  } finally {
    desk.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------

interface Ctx extends DeskOptions {
  link: LinkBackend;
  city: CityIndex | null;
  now: () => Date;
  store: DeskStore;
  outbox: Outbox<"desk_out">;
  wrote: string[];
  /** Incidents waiting for their namespace's config (logged once each). */
  waiting: Set<string>;
}

async function apply(ctx: Ctx, env: AnyEnvelope<"desk_in">): Promise<void> {
  const at = ctx.now().toISOString();
  const id = env.incident_id;
  switch (env.kind) {
    case "session":
      ctx.store.putSession(id!, env.body);
      return;
    case "needs":
      ctx.store.putNeeds(id!, env.body);
      return;
    case "roster":
      ctx.store.putOnCall(id!, env.body.on_call);
      return;
    case "verdict": {
      const ns = ctx.store.putVerdict(env.body, at);
      if (ns) await publishDialState(ctx, ns, id);
      return;
    }
    case "labels": {
      const r = ctx.store.putLabels(env.body, at);
      if (r.unknown) log("system", `labels: ${r.unknown} for items this desk never sent`, { deck_id: env.body.deck_id, unknown: r.unknown });
      for (const ns of r.namespaces) await publishDialState(ctx, ns, null);
      return;
    }
    case "logistics_query":
      await answerQuery(ctx, env.body, id);
      return;
    case "ops_lessons":
    case "dial_state":
      ctx.store.bump(`unapplied_${env.kind}`);
      log("system", `${env.kind} received for ${id ?? "no incident"}: not applied by this desk version`, { kind: env.kind, incident_id: id });
      return;
  }
}

async function publishDialState(ctx: Ctx, namespace: string, incidentId: string | null): Promise<void> {
  ctx.store.updateGraduation(namespace, ctx.now().toISOString());
  await write(ctx, "dial_state", incidentId, ctx.store.dialState(namespace));
}

// ---------------------------------------------------------------------------------------------
// Decisions: one Jev call per incident
// ---------------------------------------------------------------------------------------------

async function decideIncident(ctx: Ctx, incidentId: string): Promise<void> {
  const inc = ctx.store.incident(incidentId)!;
  const session = inc.session!;
  const needs = { ...inc.needs!, on_call: inc.on_call ?? inc.needs!.on_call };
  const config = ctx.configs(session.namespace);
  if (!config) {
    if (!ctx.waiting.has(incidentId)) log("system", `incident ${incidentId}: no desk config for namespace ${session.namespace}; waiting`, { incident_id: incidentId, namespace: session.namespace });
    ctx.waiting.add(incidentId);
    return;
  }
  const at = ctx.now().toISOString();
  const issues = domainIssues(BODY_SCHEMAS.desk_in.needs, needs, domainsOf(config));
  if (issues.length) {
    log("system", `incident ${incidentId}: needs name roles or places outside the family; nothing decided`, { incident_id: incidentId, issues: issues.slice(0, 3) });
    ctx.store.putDecisions(incidentId, session.namespace, session.mode, [], at);
    return;
  }
  const steps = uncertainSteps(needs, config);
  const state = jevStateOf(session, needs);
  const questions = incidentQuestions(state, steps);
  let reading: IncidentReading | null = null;
  let judgment: DecisionRecord["judgment"] = null;
  if (questions) {
    try {
      const j = await ctx.jev.judge(jevContent(state), questions, { shuffle: false, orders: 1, actor: "desk", label: `desk incident ${incidentId}` });
      reading = readIncident(j.answers as Parameters<typeof readIncident>[0], steps);
      judgment = { state_hash: hashOf(state), spec_hash: hashOf(questions), model: jevModelId(j.model) };
      ctx.store.recordJevCall({ incident_id: incidentId, backend: ctx.jev.backend, model: j.model, synthetic: j.model === "fixtures", ms: j.ms, input_tokens: j.usage.inputTokens, cost_usd: j.costUsd, state_hash: judgment.state_hash, spec_hash: judgment.spec_hash }, at);
    } catch (err) {
      log("system", `incident ${incidentId}: Jev failed (${(err as Error).message.slice(0, 120)}); judged steps will ASK`, { incident_id: incidentId });
    }
  }
  const allowAuto = effectiveAllowAuto(config, needs);
  const decisions: DecisionRecord[] = [];
  for (const step of DESK_STEPS) {
    const p = reading?.p[step as keyof IncidentReading["p"]] ?? null;
    const d = decideStep(step, {
      decision_id: decisionIdOf(incidentId, step),
      p,
      needs,
      stats: DIAL_STEPS.includes(step) ? ctx.store.stepStats(session.namespace, step) : null,
      config,
      judgment: p === null ? null : judgment,
      lessons: [],
      link: ctx.link,
      none_fits: reading?.none_fits ?? null,
    });
    const bad = [...V.decision.check(d).issues, ...decisionIssues(d, { allowAuto, link: ctx.link })];
    if (bad.length) log("system", `decision ${d.decision_id} not sent: ${bad[0]}`, { decision_id: d.decision_id, issues: bad.slice(0, 3) });
    else decisions.push(d);
  }
  try {
    await write(ctx, "decisions", incidentId, { decisions });
  } catch (err) {
    // Retrying would ask Jev again for the same incident; fail closed and say so instead.
    log("system", `incident ${incidentId}: decisions not written (${(err as Error).message.slice(0, 160)})`, { incident_id: incidentId });
    ctx.store.putDecisions(incidentId, session.namespace, session.mode, [], at);
    return;
  }
  ctx.store.putDecisions(incidentId, session.namespace, session.mode, decisions, at);
  log("decision", `incident ${incidentId}: ${summarize(decisions)}${reading ? ` · playbook ${reading.playbook.choice} p=${reading.playbook.p.toFixed(2)}` : ""}`, {
    incident_id: incidentId,
    namespace: session.namespace,
    judgment,
    playbook: reading?.playbook ?? null,
    none_fits: reading?.none_fits ?? null,
    urgency: reading?.urgency ?? null,
    decisions: decisions.map((d) => ({ step: d.step, decision: d.decision, reason: d.reason, p: d.p })),
  });
  for (const d of decisions) {
    const action = d.template_id === "logistics_ready" ? d.slots : d.on_yes?.template_id === "logistics_ready" ? d.on_yes.slots : null;
    if (d.query_id && action?.need && action.place) await answerQuery(ctx, { query_id: d.query_id, need: action.need, place: action.place, live_ok: false }, incidentId);
  }
}

// ---------------------------------------------------------------------------------------------
// Logistics answers from city memory
// ---------------------------------------------------------------------------------------------

/**
 * The namespace of a query is its incident's; an incident-less query comes from the public demo page, so it is "demo".
 * A place the namespace's config does not hold gets no answer.
 */
async function answerQuery(ctx: Ctx, q: LogisticsQuery, incidentId: string | null): Promise<void> {
  if (!ctx.city) return;
  const namespace = incidentId ? (ctx.store.incident(incidentId)?.session?.namespace ?? null) : "demo";
  const place: Place | undefined = namespace ? ctx.configs(namespace)?.places.find((p) => p.id === q.place) : undefined;
  if (!namespace || !place || !new RegExp(PATTERNS.namespace).test(namespace)) {
    log("system", `logistics ${q.query_id}: no ${namespace ?? "namespace"} place ${q.place}; not answered`, { query_id: q.query_id });
    return;
  }
  const day = `rerank_units_${ctx.now().toISOString().slice(0, 10)}`;
  try {
    const r = await lookupMemory(ctx.city, { query_id: q.query_id, need: q.need, place, namespace, now: ctx.now(), rerankBudget: RERANK_UNITS_PER_DAY - ctx.store.counter(day) });
    ctx.store.bump("pinecone_searches", r.searches);
    if (r.rerank_units) ctx.store.bump(day, r.rerank_units);
    if (r.rerank_units) ctx.store.bump("rerank_units", r.rerank_units);
    await write(ctx, "logistics_answer", incidentId, r.answer);
  } catch (err) {
    log("system", `logistics ${q.query_id}: city memory failed (${(err as Error).message.slice(0, 120)})`, { query_id: q.query_id });
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

async function write<K extends KindOf<"desk_out">>(ctx: Ctx, kind: K, incidentId: string | null, body: BodiesByDirection["desk_out"][K]): Promise<void> {
  const w = await ctx.outbox.write(kind, incidentId, body);
  ctx.wrote.push(w.name);
}

function deskStatus(ctx: Ctx): DeskStatus {
  return {
    jev: { backend: ctx.jev.backend, ...ctx.store.jevSummary() },
    pinecone: { searches: ctx.store.counter("pinecone_searches"), upserts: ctx.store.counter("pinecone_upserts"), rerank_units: ctx.store.counter("rerank_units") },
    apify: { runs: 0, cost_usd: 0 },
    anthropic: { calls: 0, cost_usd: 0 },
  };
}

/** The decision's model field must match PATTERNS.jevModel; the raw string stays in the Jev call log. */
export function jevModelId(raw: string): string {
  if (new RegExp(PATTERNS.jevModel).test(raw)) return raw;
  const s = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "");
  const id = `jev-${s.startsWith("jev-") ? s.slice(4) : s}`.slice(0, 35);
  return new RegExp(PATTERNS.jevModel).test(id) ? id : "jev-unrecognized";
}

function summarize(ds: readonly DecisionRecord[]): string {
  const n = (k: string) => ds.filter((d) => d.decision === k).length;
  return `${ds.length} decisions (${n("auto")} auto, ${n("ask")} ask, ${n("skip")} skip)`;
}

function log(kind: "system" | "decision", summary: string, data: unknown): void {
  ledger().record({ kind, actor: "desk", summary: summary.slice(0, 240), data });
}
