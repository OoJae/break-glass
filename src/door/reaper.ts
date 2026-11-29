/**
 * The reaper (BUILD_SPEC §2.4, I-12, I-13). It runs at every wake and every REAP_INTERVAL_MS while any glass exists.
 *
 * Glasses of this door's own incidents (the incident is in ops.db):
 *   max_age   the incident is older than its limits.max_age_s (the glass also expires itself, I-31)
 *   resolved  the incident is closed but its glass is still there (a delete that did not confirm)
 *   orphan    the incident is live, its birth is over, and this is not its current glass (an earlier attempt)
 * Strays, deleted only when older than STRAY_MIN_AGE_MS:
 *   any bgx-glass- name that is not a valid glass name, or a valid name in this door's own id range (dev 8xxxxx, prod
 *   the rest) with no incident in ops.db.
 * Never touched: test glasses (TEST_INCIDENT_RE ids), valid names in another door's id range (incidentIdKind: bg-door
 * and a laptop door both see every bgx-glass- Sprite, and one must never reap the other's 8-hour real incident), and
 * anything whose age cannot be told. Every deletion is a `reap` ledger row (and birth/delete + birth/confirm_404 rows
 * for this door's own incidents); the caller shows a banner. A live incident past its max age is handed to `expire`
 * (the resolve flow), so its cpu.stat is read before the delete.
 */
import { ledger } from "../core/ledger.ts";
import { GLASS_ANY_PREFIX, incidentIdKind, ledgerData, ledgerScopeFor, parseGlassName, type Fleet, type SpriteInfo } from "../shared/contracts.ts";
import { recordBirthRow } from "./birth.ts";
import { isLive } from "./incidents.ts";
import type { Ops } from "./opslog.ts";

export const STRAY_MIN_AGE_MS = 30 * 60_000;
export const REAP_INTERVAL_MS = 60_000;
export type ReapReason = "max_age" | "orphan" | "resolved" | "stray";

export interface ReapPlanItem {
  sprite: string;
  reason: ReapReason;
  age_s: number;
  incident_id: string | null;
}
export interface ReapAction extends ReapPlanItem {
  confirmed404: boolean;
}

const BIRTH_STATES: ReadonlySet<string> = new Set(["opening", "paging", "birthing"]);

function ageMs(g: SpriteInfo, now: Date): number | null {
  const t = Date.parse(g.created_at);
  return Number.isFinite(t) ? Math.max(0, now.getTime() - t) : null;
}

/** What the reaper would delete now, and why. Pure: reads ops.db, deletes nothing. */
export function reapPlan(glasses: readonly SpriteInfo[], ops: Ops, idKind: "prod" | "dev", now: Date, strays = true): ReapPlanItem[] {
  const plan: ReapPlanItem[] = [];
  for (const g of glasses) {
    if (!g.name.startsWith(GLASS_ANY_PREFIX)) continue;
    const age = ageMs(g, now);
    const name = parseGlassName(g.name);
    if (name && incidentIdKind(name.incident_id) === "test") continue;
    if (age === null) continue;
    const item = (reason: ReapReason, incidentId: string | null) => plan.push({ sprite: g.name, reason, age_s: Math.floor(age / 1000), incident_id: incidentId });
    if (!name) {
      if (strays && age >= STRAY_MIN_AGE_MS) item("stray", null);
      continue;
    }
    const row = ops.incident(name.incident_id);
    if (!row) {
      if (strays && incidentIdKind(name.incident_id) === idKind && age >= STRAY_MIN_AGE_MS) item("stray", null);
      continue;
    }
    const incidentAgeMs = now.getTime() - Date.parse(row.opened_at);
    if (!isLive(row)) item("resolved", row.incident_id);
    else if (incidentAgeMs > row.max_age_s * 1000) item("max_age", row.incident_id);
    else if (!BIRTH_STATES.has(row.state) && row.glass !== g.name) item("orphan", row.incident_id);
  }
  return plan;
}

export interface ReapDeps {
  fleet: Fleet;
  ops: Ops;
  idKind: "prod" | "dev";
  now?: () => Date;
  /** Resolve a live incident past its max age (it reads cpu.stat, deletes and confirms); true if the 404 was confirmed. */
  expire?: (incidentId: string) => Promise<boolean>;
  /**
   * Reap strays (default true). A throwaway door (the selftest, with a new ops.db) passes false: it knows no other
   * door's incidents, so every glass of another door in its id range would look like its own stray.
   */
  strays?: boolean;
}

async function destroyOne(o: ReapDeps, item: ReapPlanItem, now: () => Date): Promise<boolean> {
  const t0 = now().getTime();
  const gone = await o.fleet.destroy(item.sprite).catch(() => null);
  const confirmed404 = gone?.confirmed404 ?? false;
  const row = item.incident_id ? o.ops.incident(item.incident_id) : null;
  if (row) {
    const base = { incident_id: row.incident_id, sprite: item.sprite, attempt: parseGlassName(item.sprite)?.attempt ?? 1, t_ms: Math.max(0, now().getTime() - Date.parse(row.opened_at)) };
    recordBirthRow(row.mode, { ...base, step: "delete", ms: gone ? gone.ms : now().getTime() - t0, ok: gone !== null, error: gone ? null : "delete_failed" });
    recordBirthRow(row.mode, { ...base, step: "confirm_404", ms: gone ? gone.ms : 0, ok: confirmed404, error: confirmed404 ? null : "delete_failed" });
  }
  return confirmed404;
}

/** Delete what reapPlan() lists, confirming each 404, with one `reap` ledger row per glass. */
export async function reapOnce(o: ReapDeps): Promise<ReapAction[]> {
  const now = o.now ?? (() => new Date());
  const glasses = await o.fleet.list(GLASS_ANY_PREFIX);
  const actions: ReapAction[] = [];
  for (const item of reapPlan(glasses, o.ops, o.idKind, now(), o.strays ?? true)) {
    const expire = item.reason === "max_age" && item.incident_id && o.expire ? o.expire : null;
    const confirmed404 = expire ? await expire(item.incident_id!).catch(() => false) : await destroyOne(o, item, now);
    const mode = item.incident_id ? (o.ops.incident(item.incident_id)?.mode ?? null) : parseGlassName(item.sprite)?.letter === "r" ? "real" : null;
    const scope = ledgerScopeFor(mode);
    ledger().record({
      kind: "reap",
      actor: "door",
      summary: `reaped ${item.sprite} (${item.reason}, ${item.age_s} s old)${confirmed404 ? "" : ": delete not confirmed"}`,
      data: ledgerData(scope, { sprite: item.sprite, age_s: item.age_s, reason: item.reason }),
    });
    actions.push({ ...item, confirmed404 });
  }
  return actions;
}

/**
 * Run reapOnce now and then every REAP_INTERVAL_MS while any glass exists. poke() makes sure a pass is scheduled: after
 * a create, after a birth, or sooner (0) when a glass this door could not delete holds the slot. Passes never overlap:
 * a pass due while one runs follows it. `onReap` gets each pass's actions (banners, incident updates).
 */
export function startReaper(o: ReapDeps & { intervalMs?: number; onReap: (a: ReapAction[]) => void; onError: (err: unknown) => void }) {
  const interval = o.intervalMs ?? REAP_INTERVAL_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dueAt = Number.POSITIVE_INFINITY;
  let running = false;
  let again = false;
  let stopped = false;
  const schedule = (ms: number) => {
    const at = Date.now() + ms;
    if (stopped || (timer && dueAt <= at)) return;
    if (timer) clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(pass, ms);
  };
  async function pass(): Promise<void> {
    timer = null;
    dueAt = Number.POSITIVE_INFINITY;
    if (running) return void (again = true);
    running = true;
    try {
      const actions = await reapOnce(o);
      if (actions.length) o.onReap(actions);
    } catch (err) {
      o.onError(err);
    } finally {
      running = false;
    }
    if (stopped) return;
    if (again) {
      again = false;
      return schedule(0);
    }
    const any = await o.fleet.list(GLASS_ANY_PREFIX).then((l) => l.length > 0, () => true);
    if (any) schedule(interval);
  }
  void pass();
  return {
    /** Make sure a pass runs within `delayMs` (default: the interval). */
    poke(delayMs: number = interval) {
      schedule(delayMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
