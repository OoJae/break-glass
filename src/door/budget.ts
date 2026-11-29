/**
 * The demo birth budget (SEC-12). Every glass birth is a POST /v1/sprites, and on bg-door that spends one of the
 * restricted token's 1000 lifetime creations (max_sprites_total, docs/facts/prod-setup.md). Real and drill births need
 * that token too, so anonymous public demos must not spend it all. Real and drill scans are never limited here.
 *
 * Door-wide, from ops.db (so a restart does not reset it), on top of §3.7's one demo at a time and one per client per
 * 5 min. The env vars are read by config.ts (demoBudgetFromEnv):
 *   per hour   at most BG_DEMO_PER_HOUR demo incidents opened in any rolling hour (default 12)
 *   per day    at most BG_DEMO_PER_DAY demo incidents opened per UTC day (default 100)
 *   reserve    with the restricted token (BG_TRANSPORT=token), no new demo once one more create would leave fewer
 *              than BG_DEMO_RESERVE (default 200) of the token's BG_TOKEN_CREATIONS (default 1000). Every create the
 *              door sent since the token was minted counts, whatever its mode or answer (ops.db `creations`, plus
 *              the door's own `birth` ledger rows from before that table existed, see importLedgerCreations).
 *              The mint time is BG_TOKEN_MINTED_AT (ISO 8601), else the token file's mtime (BG_TOKEN_FILE), else
 *              every kept create counts. Creates made with the token outside this door: lower BG_TOKEN_CREATIONS by
 *              that many.
 * A refused demo is 503 not_available (§3.7's "no free slot for a demo"), with retry_after_s when waiting helps; the
 * drill page shows it as "Not available right now. Try again in N s.".
 */
import type { Database } from "bun:sqlite";
import { parseGlassName } from "../shared/contracts.ts";
import type { DemoBudget } from "./config.ts";
import type { Ops } from "./opslog.ts";

const HOUR_MS = 3_600_000;

export interface DemoRefusal {
  why: "hour" | "day" | "reserve" | "off";
  /** Seconds until a demo may start again, or null when waiting does not help (the reserve, a budget of 0). */
  retry_after_s: number | null;
  /** For the door's log only. */
  detail: string;
}

/**
 * Why a new demo may not start now, or null when it may. `restrictedToken`: births spend the restricted token's
 * lifetime creations (BG_TRANSPORT=token), so the reserve applies.
 */
export function demoRefusal(ops: Pick<Ops, "openedSince" | "creationsSince">, budget: DemoBudget, o: { now: Date; restrictedToken: boolean }): DemoRefusal | null {
  const t = o.now.getTime();
  if (o.restrictedToken) {
    const used = ops.creationsSince(budget.mintedAtMs ?? 0);
    const left = budget.tokenCreations - used;
    if (left - 1 < budget.reserve) return { why: "reserve", retry_after_s: null, detail: `${used} of the token's ${budget.tokenCreations} creations used; ${budget.reserve} are kept for real and drill births` };
  }
  if (budget.perHour === 0 || budget.perDay === 0) return { why: "off", retry_after_s: null, detail: "the demo budget is 0" };
  const midnight = Date.UTC(o.now.getUTCFullYear(), o.now.getUTCMonth(), o.now.getUTCDate());
  const today = ops.openedSince("demo", new Date(midnight).toISOString());
  if (today.length >= budget.perDay) {
    return { why: "day", retry_after_s: Math.max(1, Math.ceil((midnight + 24 * HOUR_MS - t) / 1000)), detail: `${today.length} demos today (budget ${budget.perDay} per UTC day)` };
  }
  // A demo leaves the rolling hour exactly an hour after it opened.
  const hour = ops.openedSince("demo", new Date(t - HOUR_MS + 1).toISOString());
  if (hour.length >= budget.perHour) {
    // The window holds perHour - 1 once this many of its oldest demos have left it.
    const frees = Date.parse(hour[hour.length - budget.perHour]!) + HOUR_MS;
    return { why: "hour", retry_after_s: Math.min(3600, Math.max(1, Math.ceil((frees - t) / 1000))), detail: `${hour.length} demos in the last hour (budget ${budget.perHour})` };
  }
  return null;
}

/**
 * Keep in ops.db the creates the door's ledger recorded (its `birth` rows of step create), so the reserve also counts
 * the births from before ops.db kept creations. A create already kept is skipped (one per sprite name). Returns how
 * many were added.
 */
export function importLedgerCreations(ops: Pick<Ops, "noteCreation" | "incident">, ledgerDb: Database): number {
  const rows = ledgerDb
    .query(
      `SELECT ts, COALESCE(json_extract(data, '$.public.sprite'), json_extract(data, '$.family.sprite')) AS sprite,
              COALESCE(json_extract(data, '$.public.incident_id'), json_extract(data, '$.family.incident_id')) AS incident_id
         FROM events WHERE kind = 'birth' AND COALESCE(json_extract(data, '$.public.step'), json_extract(data, '$.family.step')) = 'create'`,
    )
    .all() as Array<{ ts: string; sprite: unknown; incident_id: unknown }>;
  let added = 0;
  for (const r of rows) {
    const name = typeof r.sprite === "string" ? parseGlassName(r.sprite) : null;
    const at = Date.parse(r.ts);
    if (!name || !Number.isFinite(at)) continue;
    const id = typeof r.incident_id === "string" ? r.incident_id : name.incident_id;
    const mode = ops.incident(id)?.mode ?? (name.letter === "d" ? "demo" : "real");
    if (ops.noteCreation({ sprite: r.sprite as string, mode, incident_id: id, at_ms: at })) added++;
  }
  return added;
}
