/**
 * Ledger rows for the report. Real ledgers are the door's ledger.db (src/core/ledger.ts). Test ledgers are built at test
 * time from a JSON fixture, because *.db is git-ignored: every Break Glass row is validated against the frozen ledger
 * schemas on the way in, and a marker row records that the ledger is synthetic, so a fixture can never pass for a
 * measurement (the report flags every record it derives from such a ledger).
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Ledger, type LedgerInput } from "../core/ledger.ts";
import { BG_LEDGER_KINDS, validateLedgerData, type BgLedgerKind, type LedgerPublicPayloads, type LedgerScope } from "../shared/contracts.ts";

/** The actor of the marker row written by ledgerFromJson(). */
export const FIXTURE_ACTOR = "fixture";

export interface LedgerFixture {
  /** Must be true: fixtures hold made-up rows, never measurements. */
  synthetic: true;
  note: string;
  rows: LedgerInput[];
}

/** One Break Glass ledger row, with its payload unwrapped from {public} or {family}. */
export interface BgRow<K extends BgLedgerKind = BgLedgerKind> {
  id: number;
  ts: string;
  kind: K;
  scope: LedgerScope;
  payload: LedgerPublicPayloads[K];
}
/** A core `call` row (bill and cost). */
export interface CallRow {
  ts: string;
  provider: string;
  costUsd: number;
}

export interface LedgerRead {
  rows: BgRow[];
  calls: CallRow[];
  synthetic: boolean;
  /** Break Glass rows whose payload failed its schema; skipped, and reported by the CLI. */
  invalid: Array<{ id: number; kind: string; issues: string[] }>;
}

const isBgKind = (k: string): k is BgLedgerKind => (BG_LEDGER_KINDS as readonly string[]).includes(k);

function parseFixture(raw: unknown, source: string): LedgerFixture {
  const f = raw as Partial<LedgerFixture> | null;
  if (f?.synthetic !== true) throw new Error(`${source}: a ledger fixture must say "synthetic": true`);
  if (typeof f.note !== "string" || !f.note) throw new Error(`${source}: a ledger fixture needs a "note"`);
  if (!Array.isArray(f.rows)) throw new Error(`${source}: "rows" must be an array`);
  return f as LedgerFixture;
}

/** Build a ledger.db at `dbPath` from a JSON fixture. Throws on any row that does not validate. */
export function ledgerFromJson(jsonPath: string, dbPath: string): { rows: number } {
  const fixture = parseFixture(JSON.parse(readFileSync(jsonPath, "utf8")), jsonPath);
  fixture.rows.forEach((row, i) => {
    if (!isBgKind(row.kind)) return;
    const issues = validateLedgerData(row.kind, row.data);
    if (issues.length) throw new Error(`${jsonPath}: rows[${i}] (${row.kind}): ${issues.join("; ")}`);
  });
  const ledger = new Ledger(dbPath);
  try {
    ledger.record({ kind: "system", actor: FIXTURE_ACTOR, summary: `SYNTHETIC ledger built from a fixture: ${fixture.note}`, data: { public: { synthetic: true } } });
    for (const row of fixture.rows) ledger.record(row);
  } finally {
    ledger.db.close();
  }
  return { rows: fixture.rows.length };
}

function unwrap(data: unknown): { scope: LedgerScope; payload: unknown } {
  const d = data as Record<string, unknown> | null;
  if (d && Object.hasOwn(d, "family")) return { scope: "family", payload: d.family };
  return { scope: "public", payload: d?.public };
}

/** Read every Break Glass row (public and family scope) and every call row from a ledger.db. */
export function readLedger(dbPath: string): LedgerRead {
  const db = new Database(dbPath, { readonly: true });
  try {
    const out: LedgerRead = { rows: [], calls: [], synthetic: false, invalid: [] };
    const all = db.query("SELECT id, ts, kind, actor, provider, cost_usd, data FROM events ORDER BY id").all() as Array<{
      id: number;
      ts: string;
      kind: string;
      actor: string;
      provider: string;
      cost_usd: number;
      data: string;
    }>;
    for (const r of all) {
      const data = JSON.parse(r.data) as unknown;
      if (r.kind === "system" && r.actor === FIXTURE_ACTOR && (data as { public?: { synthetic?: unknown } } | null)?.public?.synthetic === true) out.synthetic = true;
      if (r.kind === "call") out.calls.push({ ts: r.ts, provider: r.provider, costUsd: r.cost_usd });
      if (!isBgKind(r.kind)) continue;
      const issues = validateLedgerData(r.kind, data);
      if (issues.length) {
        out.invalid.push({ id: r.id, kind: r.kind, issues });
        continue;
      }
      const { scope, payload } = unwrap(data);
      out.rows.push({ id: r.id, ts: r.ts, kind: r.kind, scope, payload } as BgRow);
    }
    return out;
  } finally {
    db.close();
  }
}

/** The rows of one kind, typed. */
export function rowsOf<K extends BgLedgerKind>(read: LedgerRead, kind: K): Array<BgRow<K>> {
  return read.rows.filter((r): r is BgRow<K> => r.kind === kind);
}
