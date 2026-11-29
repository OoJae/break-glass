/**
 * One desk tick: drain in/ (files failing parseEnvelope are dropped, I-5), apply each record, decide every incident that
 * has a session and needs but no decisions yet, and write out/.
 *
 * Deciding one incident (BUILD_SPEC §6 row 11): one Jev call, the plan-fact city lookups and the lesson retrieval all run
 * in parallel; the logistics answers are written first (the decisions' logistics_ready pages link to them), then
 * decideStep runs for every step and out/decisions is written. Lookups and lessons get DECIDE_WAIT_MS: after that the
 * desk decides without lessons, and a late answer is written when it comes. A city search that stalls is cut off and
 * sent once more (city.ts); one index can answer alone; and a lookup that still fails answers source "none", so every
 * query a page links to gets an answer. A logistics answer that cannot be written is logged and skipped; it never stops
 * the decisions. The Jev reading is stored before any decision is written, so a restart never asks Jev twice, and a
 * decisions envelope already in out/ for an undecided incident (a crash between the write and the store) is adopted
 * rather than sent again.
 *
 * The door's logistics queries are answered in background jobs started after the tick's incidents are decided, so a
 * slow lookup never holds a page. Live answers (a live_ok query memory cannot answer) run in the background, one at a
 * time, so a tick never waits on Apify. The slot is booked in desk.db before any run starts and every run Apify
 * accepts is recorded at once, so a failed, timed-out or abandoned run still counts toward the 10-minute limit, the
 * daily limit and the bill. Each run's cost is settled at least SETTLE_AFTER_MS after the desk stopped waiting on it,
 * and only once Apify says it is over; a run that is not over is read again later, with each wait twice the last.
 * desk_status is written after a tick that wrote something, and otherwise only when a counter changed.
 *
 * At start the desk registers the label decks in <root>/decks and publishes each changed one as desk_out.deck.
 * Kinds handled: session, needs, roster, verdict, labels, logistics_query, ops_lessons (→ bg-lessons, lessons_stored)
 * and dial_state (a replay after a restore, applied only when it names its namespace).
 */
import { join } from "node:path";
import { ledger } from "../core/ledger.ts";
import { isTerminal } from "../partners/apify.ts";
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
import { lookupMemory, noAnswer, type CityIndex } from "./city.ts";
import { domainsOf } from "./config.ts";
import { loadDecks } from "./decks.ts";
import { DESK_STEPS, LESSON_STEPS, decideStep, decisionIdOf, effectiveAllowAuto, queryIdOf } from "./dial.ts";
import { notNeeded, placeOf } from "./facts.ts";
import { openDeskInbox } from "./inbox.ts";
import { DIAL_STEPS, DeskStore } from "./judgments.ts";
import { retrieveLessons, storeLessons, type Lesson, type LessonIndex } from "./lessons.ts";
import { LIVE_MIN_INTERVAL_MS, canAnswerLive, liveAnswer, type LivePort } from "./live.ts";
import { SETTLE_AFTER_MS } from "./prep.ts";
import { OUTBOX_KEEP_MS, openDeskOutbox } from "./outbox.ts";
import { hashOf, incidentQuestions, jevContent, readIncident, uncertainSteps, type IncidentReading, type JevStep } from "./questions.ts";
import type { RunPort } from "./sommelier.ts";

/**
 * Rerank units this desk may spend per UTC day: today's team cap (30), inside the spec's 50. It is counted per desk.db,
 * so it bounds one desk, not every root a builder runs.
 */
export const RERANK_UNITS_PER_DAY = 30;
/** A serving desk prunes out/ (files older than 24 h) this often, not only when it opens. */
export const PRUNE_EVERY_MS = 3_600_000;
/** How long a decision waits for its city lookups and lessons (D10: 9–11 s stalls on 4.3% of gateway calls). */
export const DECIDE_WAIT_MS = 3_000;
/**
 * A live answer not ready by then is answered from memory; the live one replaces it when it comes (the door keeps the
 * newest answer per query_id). Measured runs take 6–20 s; a fallback can double that.
 */
export const LIVE_ANSWER_DEADLINE_MS = 90_000;
/** Live answers this desk starts per UTC day (each is at most two runs capped at $0.10): the brake on a public path. */
export const LIVE_ANSWERS_PER_DAY = 4;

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
  /** DECIDE_WAIT_MS unless a test needs it shorter. */
  decideWaitMs?: number;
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
  /** Wait for background work (live answers, late logistics answers, settling). Returns the out/ files it wrote. */
  idle(): Promise<string[]>;
  /** Background jobs in flight (a serving desk stays awake while there are any, awake.ts). */
  pending(): number;
  close(): void;
}

export async function openDesk(opts: DeskOptions): Promise<Desk> {
  const fs = opts.fs ?? nodeFs();
  const now = opts.now ?? (() => new Date());
  const store = new DeskStore(join(opts.root, "state", "desk.db"));
  const inbox = openDeskInbox({ fs, dir: join(opts.root, "in"), cursor: store.cursor() });
  const { outbox } = await openDeskOutbox({ fs, dir: join(opts.root, "out"), now });
  const ctx: Ctx = { ...opts, fs, link: opts.link ?? "off", city: opts.city ?? null, lessons: opts.lessons ?? null, live: opts.live ?? null, now, store, outbox, wrote: [], late: [], waiting: new Set(), jobs: new Set(), queries: [], lookups: 0, liveBusy: false, settling: false, lastStatus: null };
  // The counters live in desk.db, so a new process starts where the last desk_status left them.
  ctx.lastStatus = JSON.stringify(deskStatus(ctx));
  const orphans = store.endOrphanedLiveRuns(now().getTime());
  if (orphans) log("system", `${orphans} live run(s) a previous desk was waiting on: settling them from now`, { runs: orphans });
  const started = await registerDecks(ctx);
  let prunedAt = now().getTime();
  return {
    async tick() {
      ctx.wrote = [...started.splice(0), ...ctx.late.splice(0)];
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
      // Queries are answered after the incidents are decided, in the background (a slow lookup never holds a page).
      for (const { query, incidentId } of ctx.queries.splice(0)) answerQuery(ctx, query, incidentId);
      settleLiveRuns(ctx);
      if (ctx.wrote.length || statusChanged(ctx)) await writeStatus(ctx, ctx.wrote);
      return { processed: accepted.map((a) => a.name), dropped: dropped.map((d) => d.name), wrote: ctx.wrote };
    },
    async idle() {
      while (ctx.jobs.size) await Promise.allSettled([...ctx.jobs]);
      const late = ctx.late.splice(0);
      if (late.length || statusChanged(ctx)) await writeStatus(ctx, late);
      return late;
    },
    pending: () => ctx.jobs.size,
    close: () => store.close(),
  };
}

/** One pass over `root` (the `once --root` command and tests): one tick, then its background work. */
export async function runDeskOnce(opts: DeskOptions): Promise<TickResult> {
  const desk = await openDesk(opts);
  try {
    const r = await desk.tick();
    return { ...r, wrote: [...r.wrote, ...(await desk.idle())] };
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
  /** out/ files written by this tick. */
  wrote: string[];
  /** out/ files written by background work since the last tick. */
  late: string[];
  /** Incidents waiting for their namespace's config (logged once each). */
  waiting: Set<string>;
  /** Background work in flight. */
  jobs: Set<Promise<void>>;
  /** Logistics queries applied this tick, answered once its incidents are decided. */
  queries: Array<{ query: LogisticsQuery; incidentId: string | null }>;
  /** City lookups in flight: each holds back one rerank unit of the day's budget until it ends. */
  lookups: number;
  /** A live answer is running (one at a time). */
  liveBusy: boolean;
  /** Settling is running (one pass at a time). */
  settling: boolean;
  /** The last desk_status body written (JSON), so an unchanged one is not written again. */
  lastStatus: string | null;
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
    case "logistics_query":
      ctx.queries.push({ query: env.body, incidentId: id });
      return;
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

/**
 * Decks in <root>/decks: register each and publish the ones whose file changed. A rebuilt deck whose items changed
 * content loses their labels (judgments.ts), so its namespace's dial_state is published again. Returns the out/ names.
 */
async function registerDecks(ctx: Ctx): Promise<string[]> {
  const { decks, problems } = loadDecks(join(ctx.root, "decks"));
  for (const p of problems) log("system", `deck ${p.file} not registered: ${p.issues[0] ?? "invalid"}`, p);
  const at = ctx.now().toISOString();
  const written: string[] = [];
  const relabel = new Set<string>();
  for (const { deck, sha256 } of decks) {
    const r = ctx.store.putDeck(deck, sha256, at);
    if (!r) continue;
    if (r.dropped_labels) {
      log("system", `deck ${deck.deck_id} rebuilt: ${r.dropped_labels} label(s) of items whose content changed no longer count`, { deck_id: deck.deck_id, dropped_labels: r.dropped_labels });
      relabel.add(r.namespace);
    }
    await write(ctx, "deck", null, deck, written);
  }
  for (const ns of relabel) {
    ctx.store.updateGraduation(ns, at);
    await write(ctx, "dial_state", null, ctx.store.dialState(ns), written);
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
    return await retrieveLessons(ctx.lessons, namespace, LESSON_STEPS);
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
  const wait = ctx.decideWaitMs ?? DECIDE_WAIT_MS;
  const lookups = planFactQueries(incidentId, needs, config).map((q) => lookupAnswer(ctx, q, session.namespace));
  const [jev, answers, kept] = await Promise.all([
    prior ? Promise.resolve(fromStored(prior, steps)) : askJev(ctx, incidentId, session, needs, steps, at),
    within(Promise.all(lookups), wait, null),
    within(lessonsFor(ctx, session.namespace, incidentId), wait, null),
  ]);
  if (answers) for (const a of answers) if (a) await writeAnswer(ctx, incidentId, a, ctx.wrote);
  if (!answers) {
    log("system", `incident ${incidentId}: city lookups not back after ${wait} ms; deciding now, the answers follow`, { incident_id: incidentId });
    for (const l of lookups) background(ctx, `incident ${incidentId}: late logistics answer`, async () => {
      const a = await l;
      if (a) await writeAnswer(ctx, incidentId, a, ctx.late);
    });
  }
  if (!kept) log("system", `incident ${incidentId}: lessons not back after ${wait} ms; deciding without them`, { incident_id: incidentId });
  const lessons = kept ?? [];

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
  // Only a live call is a measurement: the fixtures backend answers with generated answers or replayed recordings.
  ctx.store.recordJevCall({ incident_id: incidentId, backend: ctx.jev.backend, model: j.model, synthetic: ctx.jev.backend !== "live", ms: j.ms, input_tokens: j.usage.inputTokens, cost_usd: j.costUsd, state_hash: judgment.state_hash, spec_hash: judgment.spec_hash }, at);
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
 * A logistics query from the door, answered in a background job after the tick's incidents are decided: from memory,
 * or live when memory has no answer and the query allows it (startLive). The answer always comes, "none" included.
 */
function answerQuery(ctx: Ctx, q: LogisticsQuery, incidentId: string | null): void {
  background(ctx, `logistics ${q.query_id}`, async () => {
    const ns = namespaceOfQuery(ctx, incidentId);
    const memory = await lookupAnswer(ctx, q, ns);
    const missed = !memory || memory.source === "none";
    if (missed && q.live_ok && ns && startLive(ctx, q, incidentId, ns, memory)) return;
    if (memory) await writeAnswer(ctx, incidentId, memory, ctx.late);
  });
}

/**
 * One lookup in city memory. null only when there is nothing to answer for: no city index on this desk, or a place
 * the namespace's config does not hold. When the search itself fails (both indexes, after their retries), the answer
 * is source "none", so the page or card that links to the query still hears back (V3R-02).
 * Each lookup in flight holds back one rerank unit, so parallel lookups never spend past the day's budget.
 */
async function lookupAnswer(ctx: Ctx, q: LogisticsQuery, namespace: string | null): Promise<LogisticsAnswer | null> {
  if (!ctx.city) return null;
  const place = namespace ? ctx.configs(namespace)?.places.find((p) => p.id === q.place) : undefined;
  if (!namespace || !place || !new RegExp(PATTERNS.namespace).test(namespace)) {
    log("system", `logistics ${q.query_id}: no ${namespace ?? "namespace"} place ${q.place}; not answered`, { query_id: q.query_id });
    return null;
  }
  const day = `rerank_units_${ctx.now().toISOString().slice(0, 10)}`;
  const t0 = performance.now();
  const held = ctx.lookups++;
  try {
    const r = await lookupMemory(ctx.city, { query_id: q.query_id, need: q.need, place, namespace, now: ctx.now(), rerankBudget: Math.max(0, RERANK_UNITS_PER_DAY - ctx.store.counter(day) - held) });
    ctx.store.bump("pinecone_searches", r.searches);
    if (r.rerank_units) {
      ctx.store.bump(day, r.rerank_units);
      ctx.store.bump("rerank_units", r.rerank_units);
    }
    return r.answer;
  } catch (err) {
    const answer = noAnswer({ query_id: q.query_id, need: q.need, place, now: ctx.now() }, t0);
    log("system", `logistics ${q.query_id}: city memory failed after ${answer.latency_ms} ms (${(err as Error).message.slice(0, 120)}); answering none`, { query_id: q.query_id, ms: answer.latency_ms });
    return answer;
  } finally {
    ctx.lookups--;
  }
}

/**
 * Start a live answer in the background when memory has none. Returns false when it cannot start (no live port, a
 * need with no live recipe, a place without coordinates, a live answer already running, the 10-minute limit or the
 * daily limit); the caller then writes the memory answer. Once started, the job writes the answer: the live one, or
 * the memory one if the run fails or is not back by LIVE_ANSWER_DEADLINE_MS (a later live answer still replaces it).
 */
function startLive(ctx: Ctx, q: LogisticsQuery, incidentId: string | null, namespace: string, memory: LogisticsAnswer | null): boolean {
  const config = ctx.configs(namespace);
  const place = config?.places.find((p) => p.id === q.place);
  if (!ctx.live || !config || !place || !canAnswerLive(q, place)) return false;
  const nowMs = ctx.now().getTime();
  const refused = liveRefusal(ctx, nowMs);
  if (refused) {
    log("system", `logistics ${q.query_id}: not run live (${refused}); answering from memory`, { query_id: q.query_id });
    return false;
  }
  ctx.store.reserveLiveSlot(nowMs);
  ctx.liveBusy = true;
  const run = liveAnswer({ ...ctx.live, runs: trackedRuns(ctx, ctx.live.runs) }, q, place, namespace, config.tz, ctx.now()).then(
    (r) => ({ ok: true as const, r }),
    (err: Error) => ({ ok: false as const, err }),
  );
  background(ctx, `logistics ${q.query_id}: live answer`, async () => {
    const first = await within(run, LIVE_ANSWER_DEADLINE_MS, null);
    if (!first) {
      log("system", `logistics ${q.query_id}: no live answer after ${LIVE_ANSWER_DEADLINE_MS / 1000} s; answering from memory meanwhile`, { query_id: q.query_id });
      if (memory) await writeAnswer(ctx, incidentId, memory, ctx.late);
    }
    const outcome = first ?? (await run);
    ctx.liveBusy = false;
    if (!outcome.ok) {
      log("system", `logistics ${q.query_id}: live run failed (${outcome.err.message.slice(0, 160)})`, { query_id: q.query_id });
      if (first && memory) await writeAnswer(ctx, incidentId, memory, ctx.late);
      return;
    }
    const r = outcome.r;
    ctx.store.bump("pinecone_upserts", r.kept * 2);
    if (r.upsert_error) log("system", `logistics ${q.query_id}: ${r.records} live record(s) not kept in city memory (${r.upsert_error.slice(0, 120)})`, { query_id: q.query_id });
    await writeAnswer(ctx, incidentId, r.answer, ctx.late);
  });
  return true;
}

/** Why a live answer cannot start now, or null when it can. */
function liveRefusal(ctx: Ctx, nowMs: number): string | null {
  if (ctx.liveBusy) return "a live answer is already running";
  const last = ctx.store.lastLiveSlotMs();
  if (last !== null && nowMs - last < LIVE_MIN_INTERVAL_MS) return `a live answer started ${Math.round((nowMs - last) / 1000)} s ago; the next one in ${Math.ceil((LIVE_MIN_INTERVAL_MS - (nowMs - last)) / 1000)} s`;
  const day = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate());
  if (ctx.store.liveSlotsSince(day) >= LIVE_ANSWERS_PER_DAY) return `${LIVE_ANSWERS_PER_DAY} live answers already today`;
  return null;
}

/**
 * The runs API with every run recorded as soon as Apify accepts it (counted in apify_runs), and its end when the desk
 * stops waiting on it, with the cost booked by then (0 for a failed or timed-out wait). settleLiveRuns books the rest.
 */
function trackedRuns(ctx: Ctx, runs: RunPort): RunPort {
  return {
    ...runs,
    async start(actor, input, caps) {
      const run = await runs.start(actor, input, caps);
      ctx.store.startLiveRun(run.id, ctx.now().getTime());
      ctx.store.bump("apify_runs");
      return run;
    },
    async wait(runId, timeoutMs) {
      try {
        const run = await runs.wait(runId, timeoutMs);
        ctx.store.endLiveRun(runId, ctx.now().getTime(), run.usageTotalUsd);
        ctx.store.bump("apify_cost_usd", run.usageTotalUsd);
        return run;
      } catch (err) {
        ctx.store.endLiveRun(runId, ctx.now().getTime(), 0);
        throw err;
      }
    },
  };
}

/** Settle reads per run before the desk keeps the booked cost (the waits double from SETTLE_AFTER_MS up to 10 min). */
export const SETTLE_MAX_TRIES = 10;
const SETTLE_MAX_WAIT_MS = 600_000;

/**
 * Settle each live run's cost once, ≥ SETTLE_AFTER_MS after the desk stopped waiting on it (pay-per-event charges
 * arrive late, MEASURED) and only when Apify says the run is over (a run our wait gave up on may still be going). It
 * runs in the background, one pass at a time, so a slow Apify read never holds a tick. A run that is not over yet, or
 * whose read failed, is tried again later, each wait twice the last (15 s, 30 s, … at most 10 min), not on every tick
 * (V3R-03); after SETTLE_MAX_TRIES its booked cost stands, and the ledger says so.
 */
function settleLiveRuns(ctx: Ctx): void {
  const live = ctx.live;
  if (!live || ctx.settling) return;
  const due = ctx.store.unsettledRuns(ctx.now().getTime(), SETTLE_AFTER_MS);
  if (!due.length) return;
  ctx.settling = true;
  background(ctx, "settling live runs", async () => {
    try {
      for (const r of due) {
        let why: string;
        try {
          const c = await live.runs.settle(r.run_id);
          if (isTerminal(c.status)) {
            ctx.store.settleLiveRun(r.run_id, c.finalUsd);
            ctx.store.bump("apify_cost_usd", c.finalUsd - r.booked_usd);
            continue;
          }
          why = `still ${c.status}`;
        } catch (err) {
          why = `read failed: ${(err as Error).message.slice(0, 120)}`;
        }
        const tries = ctx.store.deferLiveRun(r.run_id, ctx.now().getTime() + Math.min(SETTLE_AFTER_MS * 2 ** r.tries, SETTLE_MAX_WAIT_MS));
        if (tries >= SETTLE_MAX_TRIES) {
          ctx.store.settleLiveRun(r.run_id, r.booked_usd);
          log("system", `apify run ${r.run_id}: not settled after ${tries} reads (${why}); its booked $${r.booked_usd} stands`, { run_id: r.run_id, tries });
        } else log("system", `apify run ${r.run_id}: not settled yet (${why}); read ${tries} of ${SETTLE_MAX_TRIES}`, { run_id: r.run_id, tries });
      }
    } finally {
      ctx.settling = false;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

async function write<K extends KindOf<"desk_out">>(ctx: Ctx, kind: K, incidentId: string | null, body: BodiesByDirection["desk_out"][K], into: string[] = ctx.wrote): Promise<void> {
  const w = await ctx.outbox.write(kind, incidentId, body);
  into.push(w.name);
}

/** A logistics answer the outbox refuses (it fails the contract) is logged and skipped; nothing else waits on it. */
async function writeAnswer(ctx: Ctx, incidentId: string | null, answer: LogisticsAnswer, into: string[]): Promise<void> {
  try {
    await write(ctx, "logistics_answer", incidentId, answer, into);
  } catch (err) {
    log("system", `logistics ${answer.query_id}: answer not written (${(err as Error).message.slice(0, 160)})`, { query_id: answer.query_id, incident_id: incidentId });
  }
}

/** Run `work` without waiting for it; idle() waits for it. A failure is logged. */
function background(ctx: Ctx, what: string, work: () => Promise<void>): void {
  const job: Promise<void> = work()
    .catch((err: Error) => log("system", `${what} failed: ${err.message.slice(0, 160)}`, {}))
    .finally(() => ctx.jobs.delete(job));
  ctx.jobs.add(job);
}

/** A desk_status is due when a counter changed since the last one written; an identical one is never sent again. */
function statusChanged(ctx: Ctx): boolean {
  return JSON.stringify(deskStatus(ctx)) !== ctx.lastStatus;
}

async function writeStatus(ctx: Ctx, into: string[]): Promise<void> {
  const body = deskStatus(ctx);
  await write(ctx, "desk_status", null, body, into);
  ctx.lastStatus = JSON.stringify(body);
}

/** `p`'s value, or `fallback` if `ms` pass first (the timer is cleared either way; `p` keeps running). */
async function within<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<F>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]);
  } finally {
    clearTimeout(timer);
  }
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
