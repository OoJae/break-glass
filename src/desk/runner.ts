/**
 * One desk tick: drain in/ (files failing parseEnvelope are dropped, I-5), apply each record, decide every incident that
 * has a session and needs but no decisions yet, and write out/.
 *
 * Deciding one incident (BUILD_SPEC §6 row 11): one Jev call, the plan-fact city lookups and the lesson retrieval all run
 * in parallel; the logistics answers are written first (the decisions' logistics_ready pages link to them), then
 * decideStep runs for every step and out/decisions is written. The Jev reading is stored before any decision is written,
 * so a restart never asks Jev twice, and a decisions envelope already in out/ for an undecided incident (a crash between
 * the write and the store) is adopted rather than sent again.
 *
 * At start the desk registers the label decks in <root>/decks and publishes each changed one as desk_out.deck.
 * Kinds handled: session, needs, roster, verdict, labels, logistics_query, ops_lessons (→ bg-lessons, lessons_stored)
 * and dial_state (a replay after a restore, applied only when it names its namespace).
 */
import { join } from "node:path";
import { ledger } from "../core/ledger.ts";
import { nodeFs, pruneOutbox, type Outbox } from "../shared/airlock-io.ts";
import {
  BODY_SCHEMAS,
  MODE_RULES,
  PATTERNS,
  V,
  decisionIssues,
  domainIssues,
  jevStateOf,
  parseEnvelope,
  type AnyEnvelope,
  type BodiesByDirection,
  type DecisionRecord,
  type DeskConfig,
  type DeskStatus,
  type JevPort,
  type KindOf,
  type LinkBackend,
  type LogisticsAnswer,
  type LogisticsQuery,
  type NeedsBody,
  type OpsLessonsBody,
  type SessionBody,
  type SpriteFs,
  type StepId,
} from "../shared/contracts.ts";
import { latestAudit } from "./audit.ts";
import { lookupMemory, type CityIndex } from "./city.ts";
import { domainsOf } from "./config.ts";
import { loadDecks } from "./decks.ts";
import { DESK_STEPS, decideStep, decisionIdOf, effectiveAllowAuto, queryIdOf } from "./dial.ts";
import { notNeeded, placeOf } from "./facts.ts";
import { openDeskInbox } from "./inbox.ts";
import { DIAL_STEPS, DeskStore } from "./judgments.ts";
import { retrieveLessons, storeLessons, type Lesson, type LessonIndex } from "./lessons.ts";
import { LIVE_MIN_INTERVAL_MS, liveAnswer, type LivePort } from "./live.ts";
import { SETTLE_AFTER_MS } from "./prep.ts";
import { OUTBOX_KEEP_MS, openDeskOutbox } from "./outbox.ts";
import { hashOf, incidentQuestions, jevContent, readIncident, uncertainSteps, type IncidentReading, type JevStep } from "./questions.ts";

/**
 * Rerank units this desk may spend per UTC day: today's team cap (30), inside the spec's 50. It is counted per desk.db,
 * so it bounds one desk, not every root a builder runs.
 */
export const RERANK_UNITS_PER_DAY = 30;
/** A serving desk prunes out/ (files older than 24 h) this often, not only when it opens. */
export const PRUNE_EVERY_MS = 3_600_000;

export interface DeskOptions {
  root: string;
  configs: (namespace: string) => DeskConfig | null;
  jev: JevPort;
  now?: () => Date;
  /** City memory for logistics answers; null: no lookups (no logistics_answer is written). */
  city?: CityIndex | null;
  /** The lessons index (bg-lessons); null: lessons are neither stored nor retrieved, and the desk says so. */
  lessons?: LessonIndex | null;
  /** Live Apify answers for queries with live_ok that memory cannot answer; null: never run live. */
  live?: LivePort | null;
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
  const ctx: Ctx = { ...opts, fs, link: opts.link ?? "off", city: opts.city ?? null, lessons: opts.lessons ?? null, live: opts.live ?? null, now, store, outbox, wrote: [], waiting: new Set() };
  const started = await registerDecks(ctx);
  let prunedAt = now().getTime();
  return {
    async tick() {
      ctx.wrote = started.splice(0);
      if (ctx.now().getTime() - prunedAt >= PRUNE_EVERY_MS) {
        prunedAt = ctx.now().getTime();
        await pruneOutbox(fs, join(opts.root, "out"), OUTBOX_KEEP_MS, prunedAt);
      }
      const { accepted, dropped, gaps } = await inbox.drain();
      for (const d of dropped) log("system", `dropped in/${d.name} (${d.kind}, ${d.issues.length} issue(s)): ${d.issues[0] ?? "invalid"}`, { name: d.name, kind: d.kind, bytes: d.bytes, sha256: d.sha256, issues: d.issues.slice(0, 3) });
      for (const g of gaps) log("system", `in/ gap: ${g.epoch} seq ${g.seq} (${g.reason})`, g);
      // Each record is attempted exactly once: the inbox's cursor has already moved past it, so a failure is logged
      // and the next record still runs.
      for (const a of accepted) await apply(ctx, a.envelope).catch((err: Error) => log("system", `in/${a.name}: ${a.envelope.kind} failed: ${err.message}`, { name: a.name, kind: a.envelope.kind }));
      store.setCursor(inbox.cursor());
      for (const id of store.undecided()) await decideIncident(ctx, id).catch((err: Error) => log("system", `incident ${id}: deciding failed: ${err.message}`, { incident_id: id }));
      await settleLiveRuns(ctx);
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
  fs: SpriteFs;
  link: LinkBackend;
  city: CityIndex | null;
  lessons: LessonIndex | null;
  live: LivePort | null;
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
    case "session": {
      const wrong = sessionNamespaceIssue(env.body);
      if (wrong) {
        log("system", `incident ${id}: session refused: ${wrong}`, { incident_id: id, mode: env.body.mode, namespace: env.body.namespace });
        return;
      }
      ctx.store.putSession(id!, env.body);
      return;
    }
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
      if (r.unknown) log("system", `labels: ${r.unknown} for items of no registered deck`, { deck_id: env.body.deck_id, unknown: r.unknown });
      for (const ns of r.namespaces) await publishDialState(ctx, ns, null);
      return;
    }
    case "logistics_query": {
      const ns = namespaceOfQuery(ctx, id);
      const memory = await lookupAnswer(ctx, env.body, ns, 0);
      const answer = (!memory || memory.source === "none") && env.body.live_ok && ns ? ((await askLive(ctx, env.body, ns)) ?? memory) : memory;
      if (answer) await write(ctx, "logistics_answer", id, answer);
      return;
    }
    case "ops_lessons":
      await keepLessons(ctx, id, env.body, at);
      return;
    case "dial_state": {
      const ns = env.body.namespace;
      if (!ns) {
        ctx.store.bump("dial_state_replays_skipped");
        log("system", "dial_state replay without a namespace: not applied", { incident_id: id });
        return;
      }
      ctx.store.putReplay(ns, env.body.steps, at);
      log("system", `dial_state replay for ${ns}: applied as a floor under ${env.body.steps.length} step(s)`, { namespace: ns, steps: env.body.steps.length });
      await publishDialState(ctx, ns, id);
      return;
    }
  }
}

/** A session must name its mode's namespace (MODE_RULES): a demo uses the demo namespace, real and drill fam-<id>. */
export function sessionNamespaceIssue(s: SessionBody): string | null {
  const family = MODE_RULES[s.mode].namespace === "family";
  if (family && s.namespace === "demo") return `a ${s.mode} session cannot use the demo namespace`;
  if (!family && s.namespace !== "demo") return `a demo session must use the demo namespace, not ${s.namespace}`;
  return null;
}

async function publishDialState(ctx: Ctx, namespace: string, incidentId: string | null): Promise<void> {
  ctx.store.updateGraduation(namespace, ctx.now().toISOString());
  await write(ctx, "dial_state", incidentId, ctx.store.dialState(namespace));
}

/** Decks in <root>/decks: register each and publish the ones whose file changed. Returns the out/ names written. */
async function registerDecks(ctx: Ctx): Promise<string[]> {
  const { decks, problems } = loadDecks(join(ctx.root, "decks"));
  for (const p of problems) log("system", `deck ${p.file} not registered: ${p.issues[0] ?? "invalid"}`, p);
  const at = ctx.now().toISOString();
  const written: string[] = [];
  for (const { deck, sha256 } of decks) {
    if (!ctx.store.putDeck(deck, sha256, at)) continue;
    const w = await ctx.outbox.write("deck", null, deck);
    written.push(w.name);
  }
  return written;
}

// ---------------------------------------------------------------------------------------------
// Lessons
// ---------------------------------------------------------------------------------------------

/** ops_lessons → bg-lessons in the incident's namespace, answered with lessons_stored (same incident_id). */
async function keepLessons(ctx: Ctx, incidentId: string | null, body: OpsLessonsBody, at: string): Promise<void> {
  const namespace = incidentId ? ctx.store.incident(incidentId)?.session?.namespace : null;
  if (!namespace) {
    log("system", `ops_lessons for ${incidentId ?? "no incident"}: no session namespace; not stored`, { incident_id: incidentId });
    return;
  }
  if (!ctx.lessons) {
    ctx.store.bump("ops_lessons_unstored");
    log("system", `ops_lessons for ${incidentId}: no lessons index on this desk; not stored`, { incident_id: incidentId });
    return;
  }
  const config = ctx.configs(namespace);
  const roles = new Set(config?.roles.map((r) => r.role) ?? []);
  const counts = await storeLessons(ctx.lessons, namespace, body, roles, at);
  ctx.store.bump("pinecone_upserts", counts.kept);
  await write(ctx, "lessons_stored", incidentId, { ...counts, namespace, audit: latestAudit(ctx.root) });
  log("system", `lessons for ${incidentId} in ${namespace}: ${counts.kept} kept, ${counts.superseded} superseded, ${counts.rejected} rejected`, { incident_id: incidentId, namespace, ...counts });
}

async function lessonsFor(ctx: Ctx, namespace: string, incidentId: string): Promise<Lesson[]> {
  if (!ctx.lessons) return [];
  try {
    return await retrieveLessons(ctx.lessons, namespace, DESK_STEPS);
  } catch (err) {
    log("system", `incident ${incidentId}: lessons not retrieved (${(err as Error).message.slice(0, 120)}); deciding without them`, { incident_id: incidentId });
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Decisions: one Jev call per incident
// ---------------------------------------------------------------------------------------------

async function decideIncident(ctx: Ctx, incidentId: string): Promise<void> {
  const inc = ctx.store.incident(incidentId)!;
  const session = inc.session!;
  const needs: NeedsBody = { ...inc.needs!, on_call: inc.on_call ?? inc.needs!.on_call };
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
  if (await adoptWrittenDecisions(ctx, incidentId, session, at)) return;
  const prior = ctx.store.reading(incidentId);

  const steps = uncertainSteps(needs, config);
  const [jev, answers, lessons] = await Promise.all([
    prior ? Promise.resolve(fromStored(prior, steps)) : askJev(ctx, incidentId, session, needs, steps, at),
    Promise.all(planFactQueries(incidentId, needs, config).map((q, i) => lookupAnswer(ctx, q, session.namespace, i))),
    lessonsFor(ctx, session.namespace, incidentId),
  ]);
  for (const a of answers) if (a) await write(ctx, "logistics_answer", incidentId, a);

  const decisions = decideAll(ctx, incidentId, session.namespace, needs, config, jev, lessons);
  try {
    await write(ctx, "decisions", incidentId, { decisions });
  } catch (err) {
    // Jev's reading is stored, so a retry would not ask again; but a half-written outbox needs a person. Fail closed.
    log("system", `incident ${incidentId}: decisions not written (${(err as Error).message.slice(0, 160)})`, { incident_id: incidentId });
    ctx.store.putDecisions(incidentId, session.namespace, session.mode, [], at);
    return;
  }
  ctx.store.putDecisions(incidentId, session.namespace, session.mode, decisions, at);
  const reading = jev.reading;
  log("decision", `incident ${incidentId}: ${summarize(decisions)}${reading ? ` · playbook ${reading.playbook.choice} p=${reading.playbook.p.toFixed(2)}` : ""}`, {
    incident_id: incidentId,
    namespace: session.namespace,
    judgment: jev.judgment,
    playbook: reading?.playbook ?? null,
    none_fits: reading?.none_fits ?? null,
    urgency: reading?.urgency ?? null,
    lessons: lessons.map((l) => l.id),
    decisions: decisions.map((d) => ({ step: d.step, decision: d.decision, reason: d.reason, p: d.p, lesson_ids: d.lesson_ids })),
  });
}

function decideAll(ctx: Ctx, incidentId: string, namespace: string, needs: NeedsBody, config: DeskConfig, jev: JevOutcome, lessons: Lesson[]): DecisionRecord[] {
  const allowAuto = effectiveAllowAuto(config, needs);
  const out: DecisionRecord[] = [];
  for (const step of DESK_STEPS) {
    const p = jev.reading?.p[step as JevStep] ?? null;
    const d = decideStep(step, {
      decision_id: decisionIdOf(incidentId, step),
      p,
      needs,
      stats: DIAL_STEPS.includes(step) ? ctx.store.stepStats(namespace, step) : null,
      config,
      judgment: p === null ? null : jev.judgment,
      lessons,
      link: ctx.link,
      none_fits: jev.reading?.none_fits ?? null,
    });
    const bad = [...V.decision.check(d).issues, ...decisionIssues(d, { allowAuto, link: ctx.link })];
    if (bad.length) log("system", `decision ${d.decision_id} not sent: ${bad[0]}`, { decision_id: d.decision_id, issues: bad.slice(0, 3) });
    else out.push(d);
  }
  return out;
}

interface JevOutcome {
  reading: IncidentReading | null;
  judgment: DecisionRecord["judgment"];
}

/**
 * The incident's one Jev call. The answers are stored (and the call logged for the bill) as soon as Jev replies, before
 * they are read: a reply that fails the shape is still billed, and a restart never asks again.
 */
async function askJev(ctx: Ctx, incidentId: string, session: SessionBody, needs: NeedsBody, steps: readonly JevStep[], at: string): Promise<JevOutcome> {
  const state = jevStateOf(session, needs);
  const questions = incidentQuestions(state, steps);
  if (!questions) return { reading: null, judgment: null };
  let j: Awaited<ReturnType<JevPort["judge"]>>;
  try {
    j = await ctx.jev.judge(jevContent(state), questions, { shuffle: false, orders: 1, actor: "desk", label: `desk incident ${incidentId}` });
  } catch (err) {
    log("system", `incident ${incidentId}: Jev failed (${(err as Error).message.slice(0, 120)}); judged steps will ASK`, { incident_id: incidentId });
    return { reading: null, judgment: null };
  }
  const judgment = { state_hash: hashOf(state), spec_hash: hashOf(questions), model: jevModelId(j.model) };
  ctx.store.recordJevCall({ incident_id: incidentId, backend: ctx.jev.backend, model: j.model, synthetic: j.model === "fixtures", ms: j.ms, input_tokens: j.usage.inputTokens, cost_usd: j.costUsd, state_hash: judgment.state_hash, spec_hash: judgment.spec_hash }, at);
  ctx.store.putReading(incidentId, j.answers, judgment, at);
  return fromStored({ answers: j.answers, judgment }, steps, incidentId);
}

function fromStored(r: { answers: unknown; judgment: NonNullable<DecisionRecord["judgment"]> }, steps: readonly JevStep[], incidentId?: string): JevOutcome {
  try {
    return { reading: readIncident(r.answers as Parameters<typeof readIncident>[0], steps), judgment: r.judgment };
  } catch (err) {
    log("system", `incident ${incidentId ?? "?"}: Jev's answers do not read (${(err as Error).message.slice(0, 120)}); judged steps will ASK`, { incident_id: incidentId ?? null });
    return { reading: null, judgment: null };
  }
}

/**
 * After a restart between writing out/decisions and recording them: adopt the envelope already in out/ (its pages may
 * have gone) instead of writing a second one with the same decision ids. Returns true when it adopted one.
 */
async function adoptWrittenDecisions(ctx: Ctx, incidentId: string, session: SessionBody, at: string): Promise<boolean> {
  const dir = join(ctx.root, "out");
  for (const e of await ctx.fs.list(dir)) {
    if (!e.name.endsWith("-decisions.json")) continue;
    const bytes = await ctx.fs.read(join(dir, e.name));
    const r = bytes ? parseEnvelope("desk_out", bytes, e.name) : null;
    if (r?.ok && r.value.kind === "decisions" && r.value.incident_id === incidentId) {
      ctx.store.putDecisions(incidentId, session.namespace, session.mode, r.value.body.decisions, at);
      log("system", `incident ${incidentId}: adopted out/${e.name} written before a restart; not deciding again`, { incident_id: incidentId, name: e.name });
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Logistics answers from city memory
// ---------------------------------------------------------------------------------------------

const PLAN_FACT_NEEDS: ReadonlyArray<readonly [StepId, LogisticsQuery["need"]]> = [
  ["pharmacy_lookup", "pharmacy_24h"],
  ["parking_info", "parking"],
];

/** The lookups the plan-fact steps' logistics_ready pages will link to, known before Jev answers. */
export function planFactQueries(incidentId: string, needs: NeedsBody, config: DeskConfig): LogisticsQuery[] {
  const place = placeOf(needs, config);
  if (!place) return [];
  return PLAN_FACT_NEEDS.filter(([step]) => !notNeeded(step, needs, place)).map(([step, need]) => ({ query_id: queryIdOf(decisionIdOf(incidentId, step)), need, place, live_ok: false }));
}

/** A query with an incident uses the session's namespace; one with incident_id null is always "demo" (contracts §8). */
function namespaceOfQuery(ctx: Ctx, incidentId: string | null): string | null {
  return incidentId ? (ctx.store.incident(incidentId)?.session?.namespace ?? null) : "demo";
}

/**
 * One lookup in city memory, or null (no city index, a place the namespace's config does not hold, or a failure).
 * `slot` reserves rerank budget for parallel lookups: lookup i may spend only what is left after the i before it.
 */
async function lookupAnswer(ctx: Ctx, q: LogisticsQuery, namespace: string | null, slot: number): Promise<LogisticsAnswer | null> {
  if (!ctx.city) return null;
  const place = namespace ? ctx.configs(namespace)?.places.find((p) => p.id === q.place) : undefined;
  if (!namespace || !place || !new RegExp(PATTERNS.namespace).test(namespace)) {
    log("system", `logistics ${q.query_id}: no ${namespace ?? "namespace"} place ${q.place}; not answered`, { query_id: q.query_id });
    return null;
  }
  const day = `rerank_units_${ctx.now().toISOString().slice(0, 10)}`;
  try {
    const r = await lookupMemory(ctx.city, { query_id: q.query_id, need: q.need, place, namespace, now: ctx.now(), rerankBudget: Math.max(0, RERANK_UNITS_PER_DAY - ctx.store.counter(day) - slot) });
    ctx.store.bump("pinecone_searches", r.searches);
    if (r.rerank_units) {
      ctx.store.bump(day, r.rerank_units);
      ctx.store.bump("rerank_units", r.rerank_units);
    }
    return r.answer;
  } catch (err) {
    log("system", `logistics ${q.query_id}: city memory failed (${(err as Error).message.slice(0, 120)})`, { query_id: q.query_id });
    return null;
  }
}

/** A live answer when memory has none (at most one live run per LIVE_MIN_INTERVAL_MS); null when not possible. */
async function askLive(ctx: Ctx, q: LogisticsQuery, namespace: string): Promise<LogisticsAnswer | null> {
  const config = ctx.configs(namespace);
  const place = config?.places.find((p) => p.id === q.place);
  const nowMs = ctx.now().getTime();
  const last = ctx.store.lastLiveRunMs();
  if (!ctx.live || !config || !place) return null;
  if (last !== null && nowMs - last < LIVE_MIN_INTERVAL_MS) {
    log("system", `logistics ${q.query_id}: a live run went ${Math.round((nowMs - last) / 1000)} s ago; next one in ${Math.ceil((LIVE_MIN_INTERVAL_MS - (nowMs - last)) / 1000)} s`, { query_id: q.query_id });
    return null;
  }
  try {
    const r = await liveAnswer(ctx.live, q, place, namespace, config.tz, ctx.now());
    if (!r) return null;
    for (const id of r.run_ids) ctx.store.putLiveRun(id, nowMs, id === r.run_ids.at(-1) ? r.answer.cost_usd : 0);
    ctx.store.bump("apify_runs", r.run_ids.length);
    ctx.store.bump("apify_cost_usd", r.answer.cost_usd);
    ctx.store.bump("pinecone_upserts", r.kept * 2);
    return r.answer;
  } catch (err) {
    log("system", `logistics ${q.query_id}: live run failed (${(err as Error).message.slice(0, 160)})`, { query_id: q.query_id });
    return null;
  }
}

/** Settle each live run's cost once, ≥ 15 s after it ended (pay-per-event charges arrive late, MEASURED). */
async function settleLiveRuns(ctx: Ctx): Promise<void> {
  if (!ctx.live) return;
  for (const r of ctx.store.unsettledRuns(ctx.now().getTime(), SETTLE_AFTER_MS)) {
    try {
      const c = await ctx.live.runs.settle(r.run_id);
      ctx.store.settleLiveRun(r.run_id, c.finalUsd);
      ctx.store.bump("apify_cost_usd", c.finalUsd - r.booked_usd);
    } catch (err) {
      log("system", `apify run ${r.run_id}: not settled yet (${(err as Error).message.slice(0, 120)})`, { run_id: r.run_id });
    }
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
  const c = (name: string) => ctx.store.counter(name);
  return {
    jev: { backend: ctx.jev.backend, ...ctx.store.jevSummary() },
    pinecone: { searches: c("pinecone_searches"), upserts: c("pinecone_upserts"), rerank_units: c("rerank_units") },
    apify: { runs: c("apify_runs"), cost_usd: c("apify_cost_usd") },
    anthropic: { calls: c("anthropic_calls"), cost_usd: c("anthropic_cost_usd") },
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
