/**
 * The desk's state (bun:sqlite, PATHS.desk.state/desk.db): the in/ cursor, each incident's session and needs, its Jev
 * reading, the decisions sent, verdicts, label decks and labels, graduation, dial_state replays, and the Jev call log.
 * Everything here is airlock grade (it arrived through in/ or was computed from it); nothing the desk stores names a person.
 *
 * Stats per (namespace, step), BUILD_SPEC §3.3:
 *   n, k       labels of items with p ≥ τ in the namespace's graduating decks (p_source "jev"; the latest non-skip
 *              label per item), k = "yes". A label belongs to the item's content when it was given: a deck rebuilt
 *              under the same ids drops the labels of every item whose content changed (contentSha).
 *   drill_n/k  verdicts on the step's ASKs in drill and demo sessions; k = "yes"
 * A replayed dial_state (after a restore) is a floor: a step whose replayed counts exceed what the store can count again
 * reports the replayed pair.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  CURSOR_START,
  DIAL,
  type Cursor,
  deckScope,
  type DecisionRecord,
  type DeckBody,
  type DialStateBody,
  type DialStep,
  type IncidentMode,
  type LabelsBody,
  type NeedsBody,
  type RoleId,
  type SessionBody,
  type StepId,
  type VerdictBody,
} from "../shared/contracts.ts";
import { isGraduated } from "./dial.ts";
import { hashOf } from "./questions.ts";

/** Steps that can graduate: T1/T2 with a Jev question (plan facts need no labels; T3 and TM never run alone). */
export const DIAL_STEPS: readonly StepId[] = ["notify_relative", "pet_care", "school_pickup", "overnight_bag"];

export interface JevCall {
  incident_id: string | null;
  backend: string;
  model: string;
  synthetic: boolean;
  ms: number;
  input_tokens: number;
  cost_usd: number;
  state_hash: string;
  spec_hash: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK (id = 1), epoch TEXT NOT NULL, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS incidents (
  incident_id TEXT PRIMARY KEY, namespace TEXT, mode TEXT, session TEXT, needs TEXT, on_call TEXT, decided_at TEXT
);
CREATE TABLE IF NOT EXISTS decisions (decision_id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, namespace TEXT NOT NULL, mode TEXT NOT NULL, step TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL, p REAL);
CREATE TABLE IF NOT EXISTS verdicts (decision_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, mode TEXT NOT NULL, step TEXT NOT NULL, verdict TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS deck_items (item_id TEXT PRIMARY KEY, deck_id TEXT NOT NULL, namespace TEXT NOT NULL, step TEXT NOT NULL, p REAL NOT NULL, content_sha TEXT);
CREATE TABLE IF NOT EXISTS decks (deck_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, graduates INTEGER NOT NULL, sha256 TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS readings (incident_id TEXT PRIMARY KEY, answers TEXT NOT NULL, judgment TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dial_replay (namespace TEXT NOT NULL, step TEXT NOT NULL, n INTEGER NOT NULL, k INTEGER NOT NULL, drill_n INTEGER NOT NULL, drill_k INTEGER NOT NULL, graduated_at TEXT, at TEXT NOT NULL, PRIMARY KEY (namespace, step));
CREATE TABLE IF NOT EXISTS labels (item_id TEXT NOT NULL, by TEXT NOT NULL, label TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (item_id, by));
CREATE TABLE IF NOT EXISTS graduation (namespace TEXT NOT NULL, step TEXT NOT NULL, graduated_at TEXT NOT NULL, PRIMARY KEY (namespace, step));
CREATE TABLE IF NOT EXISTS jev_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, incident_id TEXT, backend TEXT NOT NULL, model TEXT NOT NULL, synthetic INTEGER NOT NULL, ms REAL NOT NULL, input_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, state_hash TEXT NOT NULL, spec_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value REAL NOT NULL);
CREATE TABLE IF NOT EXISTS live_slots (at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS apify_live_runs (run_id TEXT PRIMARY KEY, started_ms INTEGER NOT NULL, ended_ms INTEGER, booked_usd REAL NOT NULL DEFAULT 0, final_usd REAL, next_try_ms INTEGER, tries INTEGER NOT NULL DEFAULT 0);
`;

/** Columns added after a table first shipped (CREATE TABLE IF NOT EXISTS leaves an older table as it was). */
const ADDED_COLUMNS: ReadonlyArray<readonly [table: string, column: string, type: string]> = [
  ["deck_items", "content_sha", "TEXT"],
  ["apify_live_runs", "next_try_ms", "INTEGER"],
  ["apify_live_runs", "tries", "INTEGER NOT NULL DEFAULT 0"],
];

export class DeskStore {
  readonly db: Database;

  /** `path` is a file (created with its directory) or ":memory:". */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    // bun:sqlite defaults to synchronous FULL: every commit waits for an fsync. On hg-dev's overlay root, 50 commits
    // took 306 ms that way and 2 ms with NORMAL (MEASURED 15:24 UTC), and the overlay has I/O stalls (PSI full ≈ 4% of
    // uptime), during which each fsync blocks the desk's event loop. WAL + NORMAL never corrupts; a power loss may lose
    // the last commits, which the desk recovers from (records are idempotent, written decisions are adopted).
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
    for (const [table, column, type] of ADDED_COLUMNS) {
      const cols = this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- cursor ---------------------------------------------------------------------------------

  cursor(): Cursor {
    const r = this.db.query("SELECT epoch, seq FROM cursor WHERE id = 1").get() as Cursor | null;
    return r ?? { ...CURSOR_START };
  }
  setCursor(c: Cursor): void {
    this.db.query("INSERT INTO cursor (id, epoch, seq) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq").run(c.epoch, c.seq);
  }

  // ---- incidents ------------------------------------------------------------------------------

  putSession(incidentId: string, s: SessionBody): void {
    this.db
      .query(
        "INSERT INTO incidents (incident_id, namespace, mode, session, on_call) VALUES (?, ?, ?, ?, ?) ON CONFLICT(incident_id) DO UPDATE SET namespace = excluded.namespace, mode = excluded.mode, session = excluded.session, on_call = COALESCE(incidents.on_call, excluded.on_call)",
      )
      .run(incidentId, s.namespace, s.mode, JSON.stringify(s), JSON.stringify(s.on_call));
  }
  /** The latest needs, and the on-call order they carry. */
  putNeeds(incidentId: string, n: NeedsBody): void {
    this.db
      .query("INSERT INTO incidents (incident_id, needs, on_call) VALUES (?, ?, ?) ON CONFLICT(incident_id) DO UPDATE SET needs = excluded.needs, on_call = excluded.on_call")
      .run(incidentId, JSON.stringify(n), JSON.stringify(n.on_call));
  }
  /** A roster from plan.md (the Ada beat): the newest on-call order wins over the one in needs. */
  putOnCall(incidentId: string, onCall: readonly RoleId[]): void {
    this.db.query("INSERT INTO incidents (incident_id, on_call) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET on_call = excluded.on_call").run(incidentId, JSON.stringify(onCall));
  }
  incident(incidentId: string): { session: SessionBody | null; needs: NeedsBody | null; on_call: RoleId[] | null; decided: boolean } | null {
    const r = this.db.query("SELECT session, needs, on_call, decided_at FROM incidents WHERE incident_id = ?").get(incidentId) as {
      session: string | null;
      needs: string | null;
      on_call: string | null;
      decided_at: string | null;
    } | null;
    if (!r) return null;
    return { session: parse(r.session), needs: parse(r.needs), on_call: parse(r.on_call), decided: r.decided_at !== null };
  }
  /** Incidents with a session and needs that have no decisions yet (one Jev call per incident). */
  undecided(): string[] {
    return (this.db.query("SELECT incident_id FROM incidents WHERE session IS NOT NULL AND needs IS NOT NULL AND decided_at IS NULL ORDER BY incident_id").all() as Array<{ incident_id: string }>).map(
      (r) => r.incident_id,
    );
  }
  putDecisions(incidentId: string, namespace: string, mode: IncidentMode, decisions: readonly DecisionRecord[], at: string): void {
    const ins = this.db.query("INSERT OR REPLACE INTO decisions (decision_id, incident_id, namespace, mode, step, decision, reason, p) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const d of decisions) ins.run(d.decision_id, incidentId, namespace, mode, d.step, d.decision, d.reason, d.p);
      this.db.query("UPDATE incidents SET decided_at = ? WHERE incident_id = ?").run(at, incidentId);
    })();
  }

  // ---- verdicts, decks, labels ----------------------------------------------------------------

  /** A verdict on one of this desk's ASKs. Returns its namespace, or null for an unknown decision or a repeat. */
  putVerdict(v: VerdictBody, at: string): string | null {
    const d = this.db.query("SELECT namespace, mode, step FROM decisions WHERE decision_id = ?").get(v.decision_id) as { namespace: string; mode: string; step: string } | null;
    if (!d || d.step !== v.step) return null;
    const r = this.db.query("INSERT OR IGNORE INTO verdicts (decision_id, namespace, mode, step, verdict, at) VALUES (?, ?, ?, ?, ?, ?)").run(v.decision_id, d.namespace, d.mode, d.step, v.verdict, at);
    return r.changes > 0 ? d.namespace : null;
  }
  /**
   * Register a deck's items under its namespace (deckScope). Returns null when this exact file (sha256) is already
   * registered, so the caller publishes a deck only when it changed. A label was given to an item's content: when an
   * item id comes back with other content (another night, step, p, namespace or p_source), or leaves the deck, its
   * labels are deleted, and `dropped_labels` says how many.
   */
  putDeck(deck: DeckBody, sha256: string, at: string): { namespace: string; dropped_labels: number } | null {
    const scope = deckScope(deck);
    const known = this.db.query("SELECT sha256 FROM decks WHERE deck_id = ?").get(deck.deck_id) as { sha256: string } | null;
    if (known?.sha256 === sha256) return null;
    const prior = this.db.query("SELECT content_sha FROM deck_items WHERE item_id = ?");
    const dropLabels = this.db.query("DELETE FROM labels WHERE item_id = ?");
    const ins = this.db.query("INSERT OR REPLACE INTO deck_items (item_id, deck_id, namespace, step, p, content_sha) VALUES (?, ?, ?, ?, ?, ?)");
    let dropped = 0;
    this.db.transaction(() => {
      const ids = new Set(deck.items.map((it) => it.item_id));
      const gone = (this.db.query("SELECT item_id FROM deck_items WHERE deck_id = ?").all(deck.deck_id) as Array<{ item_id: string }>).filter((r) => !ids.has(r.item_id));
      for (const r of gone) dropped += dropLabels.run(r.item_id).changes;
      const shas = deck.items.map((it) => contentSha(it, scope));
      deck.items.forEach((it, i) => {
        const was = prior.get(it.item_id) as { content_sha: string | null } | null;
        if (was && was.content_sha !== shas[i]) dropped += dropLabels.run(it.item_id).changes;
      });
      this.db.query("DELETE FROM deck_items WHERE deck_id = ?").run(deck.deck_id);
      deck.items.forEach((it, i) => ins.run(it.item_id, deck.deck_id, scope.namespace, it.step, it.p, shas[i]!));
      this.db
        .query("INSERT INTO decks (deck_id, namespace, graduates, sha256, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(deck_id) DO UPDATE SET namespace = excluded.namespace, graduates = excluded.graduates, sha256 = excluded.sha256, at = excluded.at")
        .run(deck.deck_id, scope.namespace, scope.graduates ? 1 : 0, sha256, at);
    })();
    return { namespace: scope.namespace, dropped_labels: dropped };
  }

  // ---- Jev readings ---------------------------------------------------------------------------

  /** The incident's Jev answers, kept before any decision is written, so a restart never asks Jev again. */
  putReading(incidentId: string, answers: unknown, judgment: NonNullable<DecisionRecord["judgment"]>, at: string): void {
    this.db.query("INSERT OR REPLACE INTO readings (incident_id, answers, judgment, at) VALUES (?, ?, ?, ?)").run(incidentId, JSON.stringify(answers), JSON.stringify(judgment), at);
  }
  reading(incidentId: string): { answers: unknown; judgment: NonNullable<DecisionRecord["judgment"]> } | null {
    const r = this.db.query("SELECT answers, judgment FROM readings WHERE incident_id = ?").get(incidentId) as { answers: string; judgment: string } | null;
    return r ? { answers: JSON.parse(r.answers) as unknown, judgment: JSON.parse(r.judgment) as NonNullable<DecisionRecord["judgment"]> } : null;
  }
  /** Labels for items of a deck this desk made. Returns the namespaces touched and how many labels had no item. */
  putLabels(body: LabelsBody, at: string): { namespaces: string[]; unknown: number } {
    const item = this.db.query("SELECT namespace FROM deck_items WHERE item_id = ? AND deck_id = ?");
    const ins = this.db.query("INSERT OR REPLACE INTO labels (item_id, by, label, at) VALUES (?, ?, ?, ?)");
    const namespaces = new Set<string>();
    let unknown = 0;
    this.db.transaction(() => {
      for (const l of body.labels) {
        const it = item.get(l.item_id, body.deck_id) as { namespace: string } | null;
        if (!it) {
          unknown++;
          continue;
        }
        ins.run(l.item_id, body.by ?? "unknown", l.label, at);
        namespaces.add(it.namespace);
      }
    })();
    return { namespaces: [...namespaces], unknown };
  }

  // ---- stats and graduation -------------------------------------------------------------------

  stepStats(namespace: string, step: StepId): DialStep {
    const lab = this.db
      .query(
        `SELECT COUNT(*) AS n, COALESCE(SUM(label = 'yes'), 0) AS k FROM (
           SELECT l.item_id, l.label FROM labels l JOIN deck_items d ON d.item_id = l.item_id JOIN decks k ON k.deck_id = d.deck_id
           WHERE d.namespace = ? AND d.step = ? AND d.p >= ? AND k.graduates = 1 AND l.label != 'skip'
             AND l.at = (SELECT MAX(at) FROM labels l2 WHERE l2.item_id = l.item_id AND l2.label != 'skip')
           GROUP BY l.item_id)`,
      )
      .get(namespace, step, DIAL.tau) as { n: number; k: number };
    const dr = this.db
      .query("SELECT COUNT(*) AS n, COALESCE(SUM(verdict = 'yes'), 0) AS k FROM verdicts WHERE namespace = ? AND step = ? AND mode IN ('drill', 'demo')")
      .get(namespace, step) as { n: number; k: number };
    const g = this.db.query("SELECT graduated_at FROM graduation WHERE namespace = ? AND step = ?").get(namespace, step) as { graduated_at: string } | null;
    const floor = this.db.query("SELECT n, k, drill_n, drill_k FROM dial_replay WHERE namespace = ? AND step = ?").get(namespace, step) as { n: number; k: number; drill_n: number; drill_k: number } | null;
    const labels = floor && floor.n > lab.n ? { n: floor.n, k: floor.k } : lab;
    const drills = floor && floor.drill_n > dr.n ? { n: floor.drill_n, k: floor.drill_k } : dr;
    return { step, n: labels.n, k: labels.k, drill_n: drills.n, drill_k: drills.k, graduated_at: g?.graduated_at ?? null };
  }

  /** A desk_in.dial_state replay (after a restore): stored as a floor under each step's counts. */
  putReplay(namespace: string, steps: readonly DialStep[], at: string): void {
    const ins = this.db.query("INSERT OR REPLACE INTO dial_replay (namespace, step, n, k, drill_n, drill_k, graduated_at, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const s of steps) if (DIAL_STEPS.includes(s.step)) ins.run(namespace, s.step, s.n, Math.min(s.k, s.n), s.drill_n, Math.min(s.drill_k, s.drill_n), s.graduated_at, at);
    })();
  }

  /** Record when each step graduates (or stops being graduated). Returns true if anything changed. */
  updateGraduation(namespace: string, at: string): boolean {
    let changed = false;
    for (const step of DIAL_STEPS) {
      const s = this.stepStats(namespace, step);
      const now = isGraduated(s);
      if (now && s.graduated_at === null) {
        this.db.query("INSERT INTO graduation (namespace, step, graduated_at) VALUES (?, ?, ?)").run(namespace, step, at);
        changed = true;
      } else if (!now && s.graduated_at !== null) {
        this.db.query("DELETE FROM graduation WHERE namespace = ? AND step = ?").run(namespace, step);
        changed = true;
      }
    }
    return changed;
  }

  dialState(namespace: string): DialStateBody {
    return { namespace, steps: DIAL_STEPS.map((s) => this.stepStats(namespace, s)) };
  }

  // ---- Jev calls and counters -----------------------------------------------------------------

  recordJevCall(c: JevCall, at: string): void {
    this.db
      .query("INSERT INTO jev_calls (at, incident_id, backend, model, synthetic, ms, input_tokens, cost_usd, state_hash, spec_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(at, c.incident_id, c.backend, c.model, c.synthetic ? 1 : 0, c.ms, c.input_tokens, c.cost_usd, c.state_hash, c.spec_hash);
  }
  /**
   * Calls, tokens and cost of the Jev calls this desk made, and the nearest-rank p50/p95 latency of the measured ones:
   * a call the fixtures backend answered (generated, or a replayed recording) has no latency worth reporting.
   */
  jevSummary(): { calls: number; input_tokens: number; cost_usd: number; p50_ms: number | null; p95_ms: number | null } {
    const ms = (this.db.query("SELECT ms FROM jev_calls WHERE synthetic = 0 ORDER BY ms").all() as Array<{ ms: number }>).map((r) => r.ms);
    const t = this.db.query("SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM jev_calls").get() as { calls: number; tokens: number; cost: number };
    return { calls: t.calls, input_tokens: t.tokens, cost_usd: t.cost, p50_ms: nearestRank(ms, 0.5), p95_ms: nearestRank(ms, 0.95) };
  }
  // ---- live Apify answers: slots (the rate limit) and runs (settled ≥ 15 s after they end) ---------

  /** A live answer is about to start runs: recorded first, so a failed run or a restart still counts. */
  reserveLiveSlot(atMs: number): void {
    this.db.query("INSERT INTO live_slots (at_ms) VALUES (?)").run(atMs);
  }
  lastLiveSlotMs(): number | null {
    return (this.db.query("SELECT MAX(at_ms) AS t FROM live_slots").get() as { t: number | null }).t;
  }
  liveSlotsSince(sinceMs: number): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM live_slots WHERE at_ms >= ?").get(sinceMs) as { n: number }).n;
  }
  /** A run Apify accepted (start returned its id), before anything else can fail. */
  startLiveRun(runId: string, startedMs: number): void {
    this.db.query("INSERT OR IGNORE INTO apify_live_runs (run_id, started_ms) VALUES (?, ?)").run(runId, startedMs);
  }
  /** The desk stopped waiting on the run (it finished, failed or timed out), with the cost Apify had booked by then. */
  endLiveRun(runId: string, endedMs: number, bookedUsd: number): void {
    this.db.query("UPDATE apify_live_runs SET ended_ms = ?, booked_usd = ? WHERE run_id = ? AND ended_ms IS NULL").run(endedMs, bookedUsd, runId);
  }
  /** Runs a previous process was still waiting on: it is gone, so they count as ended now and settle from here. */
  endOrphanedLiveRuns(nowMs: number): number {
    return this.db.query("UPDATE apify_live_runs SET ended_ms = ? WHERE ended_ms IS NULL").run(nowMs).changes;
  }
  /** Runs not settled yet that ended at least `afterMs` before `nowMs` and whose next try (if any) is due. */
  unsettledRuns(nowMs: number, afterMs: number): Array<{ run_id: string; booked_usd: number; tries: number }> {
    return this.db
      .query("SELECT run_id, booked_usd, tries FROM apify_live_runs WHERE final_usd IS NULL AND ended_ms IS NOT NULL AND ended_ms <= ? AND (next_try_ms IS NULL OR next_try_ms <= ?) ORDER BY ended_ms")
      .all(nowMs - afterMs, nowMs) as Array<{ run_id: string; booked_usd: number; tries: number }>;
  }
  settleLiveRun(runId: string, finalUsd: number): void {
    this.db.query("UPDATE apify_live_runs SET final_usd = ?, next_try_ms = NULL WHERE run_id = ?").run(finalUsd, runId);
  }
  /** A settle read that could not settle the run (still running, or the read failed): try again at `nextTryMs`. */
  deferLiveRun(runId: string, nextTryMs: number): number {
    this.db.query("UPDATE apify_live_runs SET tries = tries + 1, next_try_ms = ? WHERE run_id = ?").run(nextTryMs, runId);
    return (this.db.query("SELECT tries FROM apify_live_runs WHERE run_id = ?").get(runId) as { tries: number } | null)?.tries ?? 0;
  }

  /** Jev calls answered by the fixtures backend (their numbers are never a measurement). */
  syntheticJevCalls(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM jev_calls WHERE synthetic = 1").get() as { n: number }).n;
  }
  bump(name: string, by = 1): void {
    this.db.query("INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = value + excluded.value").run(name, by);
  }
  counter(name: string): number {
    return (this.db.query("SELECT value FROM counters WHERE name = ?").get(name) as { value: number } | null)?.value ?? 0;
  }
}

/** Nearest-rank percentile of sorted values, rounded to whole ms; null when empty. */
export function nearestRank(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  return Math.round(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!);
}

/** What a label judged: the item's step, p and night, in the deck's namespace and p_source (deckScope). */
export function contentSha(it: DeckBody["items"][number], scope: { namespace: string; graduates: boolean }): string {
  return hashOf({ namespace: scope.namespace, graduates: scope.graduates, step: it.step, p: it.p, state: it.state });
}

function parse<T>(s: string | null): T | null {
  return s === null ? null : (JSON.parse(s) as T);
}
