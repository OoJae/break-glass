/**
 * Ledger: one append-only, hash-chained SQLite log of everything the agent does.
 *
 * Every connector call, judgment, decision, checkpoint and payment step is one row.
 * Each row stores the SHA-256 of (prev_hash + canonical row), so tampering with history
 * is detectable with `verifyChain()`. The UI streams rows live; cost and egress totals
 * are computed from the same rows, so the numbers on screen are the numbers on disk.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

export type EventKind =
  | "call" // outbound HTTP via the connector gateway (or local service)
  | "judgment" // a Jev probability (or other model judgment)
  | "decision" // code turned judgments into an action
  | "checkpoint" // Sprite checkpoint create/restore
  | "payment" // Link spend-request lifecycle
  | "memory" // Pinecone / Box memory writes
  | "human" // something a human did (approval, edit in Box, reply)
  | "system" // boot, config, errors
  | (string & {});

export interface LedgerInput {
  kind: EventKind;
  actor: string; // which agent/Sprite/component did this
  summary: string; // one human-readable line (shown in UI; never secrets, never raw JSON dumps)
  provider?: string; // anthropic | typesafe | pinecone | box | apify | ollama | ollama-local | link | sprites | ...
  endpoint?: string; // path only, no query secrets
  status?: number;
  ms?: number;
  bytesOut?: number; // bytes that left this VM (request body + headers we control)
  bytesIn?: number;
  costUsd?: number; // best-effort estimate, see partner modules for formulas
  data?: unknown; // small structured payload for the UI / replay (redacted)
}

export interface LedgerRow extends Required<Omit<LedgerInput, "data">> {
  id: number;
  ts: string;
  data: unknown;
  prevHash: string;
  hash: string;
}

const GENESIS = "0".repeat(64);

function canonical(x: unknown): string {
  // Stable JSON: sorted keys, so the hash does not depend on insertion order.
  if (x === null || typeof x !== "object") return JSON.stringify(x ?? null);
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  const o = x as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

export class Ledger extends EventEmitter {
  readonly db: Database;
  private lastHash: string;

  constructor(path: string) {
    super();
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      summary TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      ms REAL NOT NULL DEFAULT 0,
      bytes_out INTEGER NOT NULL DEFAULT 0,
      bytes_in INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      data TEXT NOT NULL DEFAULT 'null',
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );`);
    this.db.exec("CREATE INDEX IF NOT EXISTS events_kind ON events(kind);");
    this.db.exec("CREATE INDEX IF NOT EXISTS events_provider ON events(provider);");
    const last = this.db.query("SELECT hash FROM events ORDER BY id DESC LIMIT 1").get() as
      | { hash: string }
      | null;
    this.lastHash = last?.hash ?? GENESIS;
  }

  record(input: LedgerInput): LedgerRow {
    const row = {
      ts: new Date().toISOString(),
      kind: input.kind,
      actor: input.actor,
      summary: input.summary,
      provider: input.provider ?? "",
      endpoint: input.endpoint ?? "",
      status: input.status ?? 0,
      ms: Math.round((input.ms ?? 0) * 10) / 10,
      bytesOut: input.bytesOut ?? 0,
      bytesIn: input.bytesIn ?? 0,
      costUsd: input.costUsd ?? 0,
      data: input.data ?? null,
    };
    const prevHash = this.lastHash;
    const hash = createHash("sha256").update(prevHash).update(canonical(row)).digest("hex");
    const res = this.db
      .query(
        `INSERT INTO events (ts, kind, actor, summary, provider, endpoint, status, ms, bytes_out, bytes_in, cost_usd, data, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.ts,
        row.kind,
        row.actor,
        row.summary,
        row.provider,
        row.endpoint,
        row.status,
        row.ms,
        row.bytesOut,
        row.bytesIn,
        row.costUsd,
        JSON.stringify(row.data),
        prevHash,
        hash,
      );
    this.lastHash = hash;
    const full: LedgerRow = { id: Number(res.lastInsertRowid), ...row, prevHash, hash };
    this.emit("row", full);
    return full;
  }

  recent(limit = 200, kind?: string): LedgerRow[] {
    const rows = (
      kind
        ? this.db.query("SELECT * FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?").all(kind, limit)
        : this.db.query("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map(fromDb).reverse();
  }

  /** Totals by provider: calls, cost, bytes that left the VM. Drives the live bill + byte ledger. */
  totals(sinceIso?: string): Array<{
    provider: string;
    calls: number;
    costUsd: number;
    bytesOut: number;
    bytesIn: number;
    avgMs: number;
  }> {
    const where = sinceIso ? "WHERE kind = 'call' AND ts >= ?" : "WHERE kind = 'call'";
    const q = this.db.query(
      `SELECT provider, COUNT(*) AS calls, SUM(cost_usd) AS costUsd, SUM(bytes_out) AS bytesOut,
              SUM(bytes_in) AS bytesIn, AVG(ms) AS avgMs
       FROM events ${where} GROUP BY provider ORDER BY costUsd DESC`,
    );
    const rows = (sinceIso ? q.all(sinceIso) : q.all()) as Array<Record<string, number | string>>;
    return rows.map((r) => ({
      provider: String(r.provider),
      calls: Number(r.calls),
      costUsd: Number(r.costUsd ?? 0),
      bytesOut: Number(r.bytesOut ?? 0),
      bytesIn: Number(r.bytesIn ?? 0),
      avgMs: Math.round(Number(r.avgMs ?? 0)),
    }));
  }

  /** Re-derive every hash from genesis. Returns the first broken row id, or null if intact. */
  verifyChain(): { ok: boolean; rows: number; brokenAt: number | null } {
    let prev = GENESIS;
    let n = 0;
    for (const r of this.db.query("SELECT * FROM events ORDER BY id ASC").iterate() as Iterable<
      Record<string, unknown>
    >) {
      const row = fromDb(r);
      const { id: _id, prevHash, hash, ...body } = row;
      const expect = createHash("sha256").update(prev).update(canonical(body)).digest("hex");
      if (prevHash !== prev || hash !== expect) return { ok: false, rows: n, brokenAt: row.id };
      prev = hash;
      n++;
    }
    return { ok: true, rows: n, brokenAt: null };
  }
}

function fromDb(r: Record<string, unknown>): LedgerRow {
  return {
    id: Number(r.id),
    ts: String(r.ts),
    kind: String(r.kind),
    actor: String(r.actor),
    summary: String(r.summary),
    provider: String(r.provider),
    endpoint: String(r.endpoint),
    status: Number(r.status),
    ms: Number(r.ms),
    bytesOut: Number(r.bytes_out),
    bytesIn: Number(r.bytes_in),
    costUsd: Number(r.cost_usd),
    data: JSON.parse(String(r.data ?? "null")),
    prevHash: String(r.prev_hash),
    hash: String(r.hash),
  };
}

let _ledger: Ledger | null = null;
/** Process-wide ledger. Path: $AGENT_HOME/ledger.db (default ~/.agent/ledger.db). */
export function ledger(): Ledger {
  if (!_ledger) {
    const home = process.env.AGENT_HOME ?? `${process.env.HOME ?? "/home/sprite"}/.agent`;
    _ledger = new Ledger(`${home}/ledger.db`);
  }
  return _ledger;
}
