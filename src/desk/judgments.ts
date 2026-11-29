/**
 * The desk's state (bun:sqlite, PATHS.desk.state/desk.db): the in/ cursor, each incident's session and needs, its Jev
 * reading, the decisions sent, verdicts, label decks and labels, graduation, dial_state replays, and the Jev call log.
 * Everything here is airlock grade (it arrived through in/ or was computed from it); nothing the desk stores names a person.
 *
 * Stats per (namespace, step), BUILD_SPEC §3.3:
 *   n, k       labels of items with p ≥ τ in the namespace's graduating decks (p_source "jev"; the latest non-skip
 *              label per item), k = "yes"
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
CREATE TABLE IF NOT EXISTS deck_items (item_id TEXT PRIMARY KEY, deck_id TEXT NOT NULL, namespace TEXT NOT NULL, step TEXT NOT NULL, p REAL NOT NULL);
CREATE TABLE IF NOT EXISTS decks (deck_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, graduates INTEGER NOT NULL, sha256 TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS readings (incident_id TEXT PRIMARY KEY, answers TEXT NOT NULL, judgment TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dial_replay (namespace TEXT NOT NULL, step TEXT NOT NULL, n INTEGER NOT NULL, k INTEGER NOT NULL, drill_n INTEGER NOT NULL, drill_k INTEGER NOT NULL, graduated_at TEXT, at TEXT NOT NULL, PRIMARY KEY (namespace, step));
CREATE TABLE IF NOT EXISTS labels (item_id TEXT NOT NULL, by TEXT NOT NULL, label TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (item_id, by));
CREATE TABLE IF NOT EXISTS graduation (namespace TEXT NOT NULL, step TEXT NOT NULL, graduated_at TEXT NOT NULL, PRIMARY KEY (namespace, step));
CREATE TABLE IF NOT EXISTS jev_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, incident_id TEXT, backend TEXT NOT NULL, model TEXT NOT NULL, synthetic INTEGER NOT NULL, ms REAL NOT NULL, input_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, state_hash TEXT NOT NULL, spec_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value REAL NOT NULL);
CREATE TABLE IF NOT EXISTS live_runs (run_id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, booked_usd REAL NOT NULL, final_usd REAL);
`;

export class DeskStore {
  readonly db: Database;

  /** `path` is a file (created with its directory) or ":memory:". */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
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
   * Register a deck's items under its namespace (deckScope). Returns false when this exact file (sha256) is already
   * registered, so the caller publishes a deck only when it changed.
   */
  putDeck(deck: DeckBody, sha256: string, at: string): boolean {
    const scope = deckScope(deck);
    const known = this.db.query("SELECT sha256 FROM decks WHERE deck_id = ?").get(deck.deck_id) as { sha256: string } | null;
    if (known?.sha256 === sha256) return false;
    const ins = this.db.query("INSERT OR REPLACE INTO deck_items (item_id, deck_id, namespace, step, p) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      this.db.query("DELETE FROM deck_items WHERE deck_id = ?").run(deck.deck_id);
      for (const it of deck.items) ins.run(it.item_id, deck.deck_id, scope.namespace, it.step, it.p);
      this.db
        .query("INSERT INTO decks (deck_id, namespace, graduates, sha256, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(deck_id) DO UPDATE SET namespace = excluded.namespace, graduates = excluded.graduates, sha256 = excluded.sha256, at = excluded.at")
        .run(deck.deck_id, scope.namespace, scope.graduates ? 1 : 0, sha256, at);
    })();
    return true;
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
  /** Calls, tokens, cost and nearest-rank p50/p95 latency of the Jev calls this desk made. */
  jevSummary(): { calls: number; input_tokens: number; cost_usd: number; p50_ms: number | null; p95_ms: number | null } {
    const ms = (this.db.query("SELECT ms FROM jev_calls ORDER BY ms").all() as Array<{ ms: number }>).map((r) => r.ms);
    const t = this.db.query("SELECT COALESCE(SUM(input_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM jev_calls").get() as { tokens: number; cost: number };
    return { calls: ms.length, input_tokens: t.tokens, cost_usd: t.cost, p50_ms: nearestRank(ms, 0.5), p95_ms: nearestRank(ms, 0.95) };
  }
  // ---- live Apify runs (settled ≥ 15 s after they end) --------------------------------------

  putLiveRun(runId: string, atMs: number, bookedUsd: number): void {
    this.db.query("INSERT OR IGNORE INTO live_runs (run_id, at_ms, booked_usd) VALUES (?, ?, ?)").run(runId, atMs, bookedUsd);
  }
  /** Runs not settled yet that ended at least `afterMs` before `nowMs`. */
  unsettledRuns(nowMs: number, afterMs: number): Array<{ run_id: string; booked_usd: number }> {
    return this.db.query("SELECT run_id, booked_usd FROM live_runs WHERE final_usd IS NULL AND at_ms <= ? ORDER BY at_ms").all(nowMs - afterMs) as Array<{ run_id: string; booked_usd: number }>;
  }
  settleLiveRun(runId: string, finalUsd: number): void {
    this.db.query("UPDATE live_runs SET final_usd = ? WHERE run_id = ?").run(finalUsd, runId);
  }
  lastLiveRunMs(): number | null {
    return (this.db.query("SELECT MAX(at_ms) AS t FROM live_runs").get() as { t: number | null }).t;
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

function parse<T>(s: string | null): T | null {
  return s === null ? null : (JSON.parse(s) as T);
}
