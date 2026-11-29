/**
 * ops.db: the door's own state on bun:sqlite (BUILD_SPEC §1, §3.2). It holds what the door must not forget across a
 * restart: incidents and their states, the last incident id of each kind, PIN failures and locks, the courier's
 * cursors, glass_out counts for the covert-channel caps, page-id counters, the ASKs sent and their verdicts, the
 * adopted on-call order of each incident, its latest needs (for allow_auto), the desk's logistics answers and decks,
 * and every glass create the door sent (`creations`: the restricted token's lifetime cap, the demo budget of budget.ts).
 *
 * It never holds a question, a token, a signed link or anything from the binder (I-8). Family-scoped facts (who is on
 * call) are role ids. Pages are kept only as their UI copy (PageView: every link replaced, I-26), so a reload after
 * resolve still shows them. Demos also keep their public UI events, for the replay export.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AnswerReady,
  Cursor,
  DeckBody,
  DecisionRecord,
  DialStateBody,
  GlassStatus,
  IncidentMode,
  IncidentState,
  LessonsStored,
  LogisticsAnswer,
  NeedsBody,
  PageView,
  PostmortemReady,
  RoleId,
  Situation,
  StepId,
  TimelineEvent,
  UiEvent,
} from "../shared/contracts.ts";
import type { PinStore } from "./auth.ts";

export interface IncidentRow {
  incident_id: string;
  mode: IncidentMode;
  family_id: string;
  situation: Situation;
  state: IncidentState;
  opened_at: string;
  resolved_at: string | null;
  /** The current glass name (null until create returned). */
  glass: string | null;
  max_age_s: number;
  /** PIN accepted → ER sheet written, ms. */
  t_er_sheet_ms: number | null;
}

export interface AskRow {
  decision_id: string;
  incident_id: string;
  step: StepId;
  /** The role the ASK went to most recently (on_call[0] when sent; the new #1 after a plan edit). */
  to_role: RoleId;
  page_id: string;
  verdict: "yes" | "no" | null;
  decision: DecisionRecord;
}

export interface RosterRow {
  incident_id: string;
  on_call: RoleId[];
  plan_version: number;
  /** A model proposal waiting for roster_confirm (adopted only on yes), or null. confirm_id is the verdict token's d. */
  pending: { on_call: RoleId[]; plan_version: number; edited_by: RoleId | null; confirm_id: string } | null;
}

/** One create the door sent (POST /v1/sprites): each spends one of the restricted token's lifetime creations. */
export interface CreationRow {
  sprite: string;
  mode: IncidentMode;
  incident_id: string;
  at_ms: number;
}

export interface Ops extends PinStore {
  readonly path: string;
  lastIncidentId(kind: "prod" | "dev"): string | null;
  setLastIncidentId(kind: "prod" | "dev", id: string): void;
  insertIncident(row: IncidentRow): void;
  updateIncident(id: string, patch: Partial<Omit<IncidentRow, "incident_id">>): void;
  incident(id: string): IncidentRow | null;
  incidents(): IncidentRow[];
  /** When each incident of `mode` opened at or after `sinceIso`, oldest first (the demo budget's windows). */
  openedSince(mode: IncidentMode, sinceIso: string): string[];
  /** Keep one create; false if that sprite name was already kept (a create is sent once per name). */
  noteCreation(row: CreationRow): boolean;
  /** Creates kept at or after `sinceMs` (every mode). */
  creationsSince(sinceMs: number): number;
  cursor(stream: string): Cursor | null;
  setCursor(stream: string, cursor: Cursor): void;
  /** glass_out files of `kind` accepted so far for the incident, and the `at` (ms) of the last one. */
  glassOut(incidentId: string, kind: string): { n: number; lastMs: number | null };
  acceptGlassOut(incidentId: string, kind: string, atMs: number): void;
  needs(incidentId: string): NeedsBody | null;
  putNeeds(incidentId: string, needs: NeedsBody): void;
  /** The desk's logistics answers (display grade: shown on the drill page and the info card only). */
  answer(queryId: string): LogisticsAnswer | null;
  putAnswer(answer: LogisticsAnswer): void;
  /** Label decks from the desk (served blind: GET /api/decks/:id drops p). */
  deck(deckId: string): DeckBody | null;
  decks(): DeckBody[];
  /** The desk's latest dial_state per namespace, kept so a restored desk can be replayed (D13). */
  putDialState(state: DialStateBody): void;
  dialState(namespace: string): DialStateBody | null;
  putDeck(deck: DeckBody): void;
  /** Keep the largest provider_bytes_out a glass reported; totalProviderBytes() sums them (the bill, I-19). */
  noteProviderBytes(incidentId: string, bytes: number): void;
  providerBytes(incidentId: string): number | null;
  /** Summed over incidents of `mode` (the public bill passes "demo", I-27), or over all of them. */
  totalProviderBytes(mode?: IncidentMode): number;
  /** The cpu.stat cost estimate of a deleted glass (USD); totalCost() sums them, null if none. */
  putCost(incidentId: string, usd: number): void;
  totalCost(mode?: IncidentMode): number | null;
  putPostmortem(incidentId: string, body: PostmortemReady): void;
  postmortem(incidentId: string): PostmortemReady | null;
  putLessons(incidentId: string, body: LessonsStored): void;
  lessons(incidentId: string): LessonsStored | null;
  /** The UI copies of an incident's pages, saved when the pager forgets the incident. */
  putPageViews(incidentId: string, views: readonly PageView[]): void;
  pageViews(incidentId: string): PageView[];
  /** A demo's public UI events, in order (GET /api/incidents/:id/replay). Bounded per incident. */
  putReplayEvent(incidentId: string, event: UiEvent): void;
  replayEvents(incidentId: string): UiEvent[];
  /** A counter's value without bumping it (0 if never bumped). */
  count(scope: string): number;
  /** What GET /api/incidents/:id shows after a reload: the timeline, decisions, the last glass status, the answers. */
  putEvent(incidentId: string, event: TimelineEvent): void;
  events(incidentId: string): TimelineEvent[];
  putDecision(incidentId: string, decision: DecisionRecord): void;
  decisions(incidentId: string): DecisionRecord[];
  putStatus(incidentId: string, status: GlassStatus): void;
  status(incidentId: string): GlassStatus | null;
  putAnswerReady(incidentId: string, answer: AnswerReady): void;
  answersReady(incidentId: string): AnswerReady[];
  /** Next page id: p-<incident>-NNN, or p-sys-NNN for pages outside an incident. */
  nextPageId(incidentId: string | null): string;
  /** Next id in a per-incident sequence (decisions d-<id>-NNN, logistics queries l-<id>-NNN). */
  nextSeq(scope: string): number;
  putAsk(row: AskRow): void;
  ask(decisionId: string): AskRow | null;
  /** Every ASK of an incident (answered or not). */
  asks(incidentId: string): AskRow[];
  openAsks(incidentId: string): AskRow[];
  answerAsk(decisionId: string, verdict: "yes" | "no"): boolean;
  readdressAsk(decisionId: string, role: RoleId, pageId: string): void;
  roster(incidentId: string): RosterRow | null;
  putRoster(row: RosterRow): void;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS incidents (
  incident_id TEXT PRIMARY KEY, mode TEXT NOT NULL, family_id TEXT NOT NULL, situation TEXT NOT NULL, state TEXT NOT NULL,
  opened_at TEXT NOT NULL, resolved_at TEXT, glass TEXT, max_age_s INTEGER NOT NULL, t_er_sheet_ms INTEGER);
CREATE TABLE IF NOT EXISTS pin_failures (family_id TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pin_locks (family_id TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cursors (stream TEXT PRIMARY KEY, epoch TEXT NOT NULL, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS glass_out (incident_id TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, last_ms INTEGER NOT NULL, PRIMARY KEY (incident_id, kind));
CREATE TABLE IF NOT EXISTS counters (scope TEXT PRIMARY KEY, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS asks (decision_id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, step TEXT NOT NULL, to_role TEXT NOT NULL,
  page_id TEXT NOT NULL, verdict TEXT, decision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rosters (incident_id TEXT PRIMARY KEY, on_call TEXT NOT NULL, plan_version INTEGER NOT NULL, pending TEXT);
CREATE TABLE IF NOT EXISTS needs (incident_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers (query_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS decks (deck_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS provider_bytes (incident_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS costs (incident_id TEXT PRIMARY KEY, usd REAL NOT NULL);
CREATE TABLE IF NOT EXISTS events (incident_id TEXT NOT NULL, n INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (incident_id, n));
CREATE TABLE IF NOT EXISTS decisions (decision_id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS statuses (incident_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers_ready (incident_id TEXT NOT NULL, q_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (incident_id, q_id));
CREATE TABLE IF NOT EXISTS postmortems (incident_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dial_states (namespace TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lessons (incident_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS page_views (incident_id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS replay (incident_id TEXT NOT NULL, n INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (incident_id, n));
CREATE TABLE IF NOT EXISTS creations (sprite TEXT PRIMARY KEY, mode TEXT NOT NULL, incident_id TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS incidents_opened ON incidents (mode, opened_at);
`;
/** Replay events kept per demo (API_SCHEMAS.ReplayFile allows 5000). */
export const REPLAY_MAX_EVENTS = 5000;

const INCIDENT_COLS = ["mode", "family_id", "situation", "state", "opened_at", "resolved_at", "glass", "max_age_s", "t_er_sheet_ms"] as const;

export function openOps(path: string): Ops {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  const one = <T>(sql: string, ...args: Array<string | number | null>) => db.query(sql).get(...args) as T | null;
  const all = <T>(sql: string, ...args: Array<string | number | null>) => db.query(sql).all(...args) as T[];
  const run = (sql: string, ...args: Array<string | number | null>) => db.query(sql).run(...args);
  const bump = db.transaction((scope: string) => {
    run("INSERT INTO counters (scope, n) VALUES (?, 1) ON CONFLICT(scope) DO UPDATE SET n = n + 1", scope);
    return one<{ n: number }>("SELECT n FROM counters WHERE scope = ?", scope)!.n;
  });
  const parsed = <T>(r: { body: string } | null): T | null => (r ? (JSON.parse(r.body) as T) : null);
  const askOf = (r: { decision_id: string; incident_id: string; step: string; to_role: string; page_id: string; verdict: string | null; decision: string }): AskRow => ({
    decision_id: r.decision_id,
    incident_id: r.incident_id,
    step: r.step as StepId,
    to_role: r.to_role as RoleId,
    page_id: r.page_id,
    verdict: r.verdict as AskRow["verdict"],
    decision: JSON.parse(r.decision) as DecisionRecord,
  });

  return {
    path,
    lastIncidentId: (kind) => one<{ value: string }>("SELECT value FROM meta WHERE key = ?", `last_incident_${kind}`)?.value ?? null,
    setLastIncidentId: (kind, id) => void run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `last_incident_${kind}`, id),
    insertIncident: (r) =>
      void run(
        `INSERT INTO incidents (incident_id, ${INCIDENT_COLS.join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.incident_id,
        r.mode,
        r.family_id,
        r.situation,
        r.state,
        r.opened_at,
        r.resolved_at,
        r.glass,
        r.max_age_s,
        r.t_er_sheet_ms,
      ),
    updateIncident(id, patch) {
      const keys = INCIDENT_COLS.filter((k) => Object.hasOwn(patch, k));
      if (!keys.length) return;
      run(`UPDATE incidents SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE incident_id = ?`, ...keys.map((k) => (patch[k] ?? null) as string | number | null), id);
    },
    incident: (id) => one<IncidentRow>("SELECT * FROM incidents WHERE incident_id = ?", id),
    incidents: () => all<IncidentRow>("SELECT * FROM incidents ORDER BY opened_at, incident_id"),
    openedSince: (mode, sinceIso) => all<{ opened_at: string }>("SELECT opened_at FROM incidents WHERE mode = ? AND opened_at >= ? ORDER BY opened_at", mode, sinceIso).map((r) => r.opened_at),
    noteCreation: (c) => run("INSERT INTO creations (sprite, mode, incident_id, at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(sprite) DO NOTHING", c.sprite, c.mode, c.incident_id, c.at_ms).changes === 1,
    creationsSince: (sinceMs) => one<{ n: number }>("SELECT COUNT(*) AS n FROM creations WHERE at_ms >= ?", sinceMs)!.n,
    pinFailures: (familyId, sinceMs) => one<{ n: number }>("SELECT COUNT(*) AS n FROM pin_failures WHERE family_id = ? AND at_ms >= ?", familyId, sinceMs)!.n,
    addPinFailure: (familyId, atMs) => void run("INSERT INTO pin_failures (family_id, at_ms) VALUES (?, ?)", familyId, atMs),
    clearPinFailures: (familyId) => void run("DELETE FROM pin_failures WHERE family_id = ?", familyId),
    lockedUntil: (familyId) => one<{ until_ms: number }>("SELECT until_ms FROM pin_locks WHERE family_id = ?", familyId)?.until_ms ?? null,
    lockPins: (familyId, untilMs) => void run("INSERT INTO pin_locks (family_id, until_ms) VALUES (?, ?) ON CONFLICT(family_id) DO UPDATE SET until_ms = excluded.until_ms", familyId, untilMs),
    cursor: (stream) => one<Cursor>("SELECT epoch, seq FROM cursors WHERE stream = ?", stream),
    setCursor: (stream, c) => void run("INSERT INTO cursors (stream, epoch, seq) VALUES (?, ?, ?) ON CONFLICT(stream) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq", stream, c.epoch, c.seq),
    glassOut(incidentId, kind) {
      const r = one<{ n: number; last_ms: number }>("SELECT n, last_ms FROM glass_out WHERE incident_id = ? AND kind = ?", incidentId, kind);
      return { n: r?.n ?? 0, lastMs: r?.last_ms ?? null };
    },
    acceptGlassOut: (incidentId, kind, atMs) =>
      void run(
        "INSERT INTO glass_out (incident_id, kind, n, last_ms) VALUES (?, ?, 1, ?) ON CONFLICT(incident_id, kind) DO UPDATE SET n = n + 1, last_ms = excluded.last_ms",
        incidentId,
        kind,
        atMs,
      ),
    needs(incidentId) {
      const r = one<{ body: string }>("SELECT body FROM needs WHERE incident_id = ?", incidentId);
      return r ? (JSON.parse(r.body) as NeedsBody) : null;
    },
    putNeeds: (incidentId, needs) => void run("INSERT INTO needs (incident_id, body) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET body = excluded.body", incidentId, JSON.stringify(needs)),
    answer(queryId) {
      const r = one<{ body: string }>("SELECT body FROM answers WHERE query_id = ?", queryId);
      return r ? (JSON.parse(r.body) as LogisticsAnswer) : null;
    },
    putAnswer: (a) => void run("INSERT INTO answers (query_id, body) VALUES (?, ?) ON CONFLICT(query_id) DO UPDATE SET body = excluded.body", a.query_id, JSON.stringify(a)),
    deck(deckId) {
      const r = one<{ body: string }>("SELECT body FROM decks WHERE deck_id = ?", deckId);
      return r ? (JSON.parse(r.body) as DeckBody) : null;
    },
    putDialState(st) {
      if (!st.namespace) throw new RangeError("dial_state without a namespace (D39)");
      run("INSERT INTO dial_states (namespace, body) VALUES (?, ?) ON CONFLICT(namespace) DO UPDATE SET body = excluded.body", st.namespace, JSON.stringify(st));
    },
    dialState: (ns) => parsed<DialStateBody>(one<{ body: string }>("SELECT body FROM dial_states WHERE namespace = ?", ns)),
    decks: () => all<{ body: string }>("SELECT body FROM decks ORDER BY deck_id").map((r) => JSON.parse(r.body) as DeckBody),
    putDeck: (d) => void run("INSERT INTO decks (deck_id, body) VALUES (?, ?) ON CONFLICT(deck_id) DO UPDATE SET body = excluded.body", d.deck_id, JSON.stringify(d)),
    noteProviderBytes: (incidentId, bytes) =>
      void run("INSERT INTO provider_bytes (incident_id, bytes) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET bytes = MAX(bytes, excluded.bytes)", incidentId, bytes),
    providerBytes: (incidentId) => one<{ bytes: number }>("SELECT bytes FROM provider_bytes WHERE incident_id = ?", incidentId)?.bytes ?? null,
    totalProviderBytes: (mode) =>
      (mode
        ? one<{ n: number | null }>("SELECT SUM(p.bytes) AS n FROM provider_bytes p JOIN incidents i USING (incident_id) WHERE i.mode = ?", mode)
        : one<{ n: number | null }>("SELECT SUM(bytes) AS n FROM provider_bytes"))?.n ?? 0,
    putCost: (incidentId, usd) => void run("INSERT INTO costs (incident_id, usd) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET usd = excluded.usd", incidentId, usd),
    totalCost: (mode) =>
      (mode
        ? one<{ n: number | null }>("SELECT SUM(c.usd) AS n FROM costs c JOIN incidents i USING (incident_id) WHERE i.mode = ?", mode)
        : one<{ n: number | null }>("SELECT SUM(usd) AS n FROM costs"))?.n ?? null,
    putPostmortem: (id, body) => void run("INSERT INTO postmortems (incident_id, body) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET body = excluded.body", id, JSON.stringify(body)),
    postmortem: (id) => parsed<PostmortemReady>(one<{ body: string }>("SELECT body FROM postmortems WHERE incident_id = ?", id)),
    putLessons: (id, body) => void run("INSERT INTO lessons (incident_id, body) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET body = excluded.body", id, JSON.stringify(body)),
    lessons: (id) => parsed<LessonsStored>(one<{ body: string }>("SELECT body FROM lessons WHERE incident_id = ?", id)),
    putPageViews: (id, views) => void run("INSERT INTO page_views (incident_id, body) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET body = excluded.body", id, JSON.stringify(views)),
    pageViews: (id) => parsed<PageView[]>(one<{ body: string }>("SELECT body FROM page_views WHERE incident_id = ?", id)) ?? [],
    putReplayEvent(id, event) {
      const n = bump(`replay:${id}`);
      if (n <= REPLAY_MAX_EVENTS) run("INSERT INTO replay (incident_id, n, body) VALUES (?, ?, ?)", id, n, JSON.stringify(event));
    },
    replayEvents: (id) => all<{ body: string }>("SELECT body FROM replay WHERE incident_id = ? ORDER BY n", id).map((r) => JSON.parse(r.body) as UiEvent),
    count: (scope) => one<{ n: number }>("SELECT n FROM counters WHERE scope = ?", scope)?.n ?? 0,
    putEvent: (id, ev) => void run("INSERT INTO events (incident_id, n, body) VALUES (?, ?, ?) ON CONFLICT(incident_id, n) DO NOTHING", id, ev.n, JSON.stringify(ev)),
    events: (id) => all<{ body: string }>("SELECT body FROM events WHERE incident_id = ? ORDER BY n", id).map((r) => JSON.parse(r.body) as TimelineEvent),
    putDecision: (id, d) => void run("INSERT INTO decisions (decision_id, incident_id, body) VALUES (?, ?, ?) ON CONFLICT(decision_id) DO UPDATE SET body = excluded.body", d.decision_id, id, JSON.stringify(d)),
    decisions: (id) => all<{ body: string }>("SELECT body FROM decisions WHERE incident_id = ? ORDER BY decision_id", id).map((r) => JSON.parse(r.body) as DecisionRecord),
    putStatus: (id, st) => void run("INSERT INTO statuses (incident_id, body) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET body = excluded.body", id, JSON.stringify(st)),
    status(id) {
      const r = one<{ body: string }>("SELECT body FROM statuses WHERE incident_id = ?", id);
      return r ? (JSON.parse(r.body) as GlassStatus) : null;
    },
    putAnswerReady: (id, a) => void run("INSERT INTO answers_ready (incident_id, q_id, body) VALUES (?, ?, ?) ON CONFLICT(incident_id, q_id) DO UPDATE SET body = excluded.body", id, a.q_id, JSON.stringify(a)),
    answersReady: (id) => all<{ body: string }>("SELECT body FROM answers_ready WHERE incident_id = ? ORDER BY q_id", id).map((r) => JSON.parse(r.body) as AnswerReady),
    nextPageId: (incidentId) => `p-${incidentId ?? "sys"}-${String(bump(`page:${incidentId ?? "sys"}`)).padStart(3, "0")}`,
    nextSeq: (scope) => bump(scope),
    putAsk: (a) =>
      void run(
        "INSERT INTO asks (decision_id, incident_id, step, to_role, page_id, verdict, decision) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(decision_id) DO NOTHING",
        a.decision_id,
        a.incident_id,
        a.step,
        a.to_role,
        a.page_id,
        a.verdict,
        JSON.stringify(a.decision),
      ),
    ask(decisionId) {
      const r = one<Parameters<typeof askOf>[0]>("SELECT * FROM asks WHERE decision_id = ?", decisionId);
      return r ? askOf(r) : null;
    },
    asks: (incidentId) => all<Parameters<typeof askOf>[0]>("SELECT * FROM asks WHERE incident_id = ? ORDER BY decision_id", incidentId).map(askOf),
    openAsks: (incidentId) => all<Parameters<typeof askOf>[0]>("SELECT * FROM asks WHERE incident_id = ? AND verdict IS NULL ORDER BY decision_id", incidentId).map(askOf),
    /** The first answer wins: false if the ASK was already answered (or is unknown). */
    answerAsk: (decisionId, verdict) => run("UPDATE asks SET verdict = ? WHERE decision_id = ? AND verdict IS NULL", verdict, decisionId).changes === 1,
    readdressAsk: (decisionId, role, pageId) => void run("UPDATE asks SET to_role = ?, page_id = ? WHERE decision_id = ? AND verdict IS NULL", role, pageId, decisionId),
    roster(incidentId) {
      const r = one<{ incident_id: string; on_call: string; plan_version: number; pending: string | null }>("SELECT * FROM rosters WHERE incident_id = ?", incidentId);
      return r ? { incident_id: r.incident_id, on_call: JSON.parse(r.on_call) as RoleId[], plan_version: r.plan_version, pending: r.pending ? (JSON.parse(r.pending) as RosterRow["pending"]) : null } : null;
    },
    putRoster: (r) =>
      void run(
        "INSERT INTO rosters (incident_id, on_call, plan_version, pending) VALUES (?, ?, ?, ?) ON CONFLICT(incident_id) DO UPDATE SET on_call = excluded.on_call, plan_version = excluded.plan_version, pending = excluded.pending",
        r.incident_id,
        JSON.stringify(r.on_call),
        r.plan_version,
        r.pending ? JSON.stringify(r.pending) : null,
      ),
    close: () => db.close(),
  };
}
