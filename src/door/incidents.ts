/**
 * Incidents (BUILD_SPEC §2.1, §2.2, §2.4, §3.7): ids that never repeat, the state machine, and the glass slot.
 *
 *   ids     nextIncidentId(last, now, kind) with the prod floor (bg-door) or the dev floor (laptop), so a new or
 *           restored ops.db never reuses Incidents/<id>/ in Box. The last id of each kind is kept in ops.db.
 *   states  only INCIDENT_TRANSITIONS; anything else throws, so the UI never animates an invented change.
 *   slots   at most BG_MAX_GLASSES live glasses. Every bgx-glass- Sprite counts, including ones this door did not
 *           make (laptop builders and bg-door share the org's one slot). A real or drill scan preempts a demo glass
 *           of this door, and a real scan also preempts this door's drill glass (a drill is practice; with one slot
 *           a real emergency would otherwise wait for it). A demo waits.
 */
import {
  INCIDENT_TRANSITIONS,
  canTransition,
  maxAgeS,
  nextIncidentId,
  parseGlassName,
  type IncidentMode,
  type IncidentState,
  type IncidentSummary,
  type Situation,
  type SpriteInfo,
} from "../shared/contracts.ts";
import type { IncidentRow, Ops } from "./opslog.ts";

const CLOSED: ReadonlySet<IncidentState> = new Set(["resolved", "failed"]);

export class IncidentStateError extends Error {
  override readonly name = "IncidentStateError";
}

export function openIncident(
  ops: Ops,
  o: { mode: IncidentMode; familyId: string; situation: Situation; kind: "prod" | "dev"; now: Date; demoMaxAgeS?: number | null },
): IncidentRow {
  const id = nextIncidentId(ops.lastIncidentId(o.kind), o.now, o.kind);
  ops.setLastIncidentId(o.kind, id);
  const row: IncidentRow = {
    incident_id: id,
    mode: o.mode,
    family_id: o.familyId,
    situation: o.situation,
    state: "opening",
    opened_at: o.now.toISOString(),
    resolved_at: null,
    glass: null,
    max_age_s: maxAgeS(o.mode, o.mode === "demo" ? o.demoMaxAgeS : null),
    t_er_sheet_ms: null,
  };
  ops.insertIncident(row);
  return row;
}

/** Move an incident to `to` (a no-op if it is already there). Throws IncidentStateError on a change the table does not allow. */
export function transition(ops: Ops, id: string, to: IncidentState, patch: Partial<Omit<IncidentRow, "incident_id" | "state">> = {}): IncidentRow {
  const row = ops.incident(id);
  if (!row) throw new IncidentStateError(`no incident ${id}`);
  if (!canTransition(INCIDENT_TRANSITIONS, row.state, to)) throw new IncidentStateError(`incident ${id}: ${row.state} → ${to} is not allowed`);
  ops.updateIncident(id, { ...patch, state: to });
  return { ...row, ...patch, state: to };
}

/** The UI and API view of an incident row; `tz` is the family's time zone (family.tz). */
export function summaryOf(row: IncidentRow, tz?: string): IncidentSummary {
  return {
    ...(tz ? { tz } : {}),
    incident_id: row.incident_id,
    mode: row.mode,
    situation: row.situation,
    state: row.state,
    opened_at: row.opened_at,
    resolved_at: row.resolved_at,
    glass: row.glass,
    t_er_sheet_ms: row.t_er_sheet_ms,
  };
}

export function isLive(row: IncidentRow): boolean {
  return !CLOSED.has(row.state);
}

export function liveIncidents(ops: Ops): IncidentRow[] {
  return ops.incidents().filter(isLive);
}

export type SlotPlan = { kind: "free" } | { kind: "preempt"; incident_id: string; glass: string } | { kind: "busy"; glasses: string[] };

/** Which of this door's live modes an incident of `mode` may preempt: demos for a real or drill scan, drills for a real one. */
const PREEMPTS: Readonly<Record<IncidentMode, readonly IncidentMode[]>> = { real: ["demo", "drill"], drill: ["demo"], demo: [] };

/**
 * Can a `mode` incident have a glass now? `glasses` is fleet.list("bgx-glass-") (every door's). Only this door's own
 * live glasses of a mode in PREEMPTS[mode] may be preempted, demos first; nothing else ever is.
 */
export function planSlot(ops: Ops, mode: IncidentMode, glasses: readonly SpriteInfo[], maxGlasses: number): SlotPlan {
  if (glasses.length < maxGlasses) return { kind: "free" };
  for (const victim of PREEMPTS[mode]) {
    for (const g of glasses) {
      const name = parseGlassName(g.name);
      const row = name ? ops.incident(name.incident_id) : null;
      if (row && row.mode === victim && isLive(row) && row.glass === g.name) return { kind: "preempt", incident_id: row.incident_id, glass: g.name };
    }
  }
  return { kind: "busy", glasses: glasses.map((g) => g.name) };
}
