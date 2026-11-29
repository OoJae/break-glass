/**
 * The resolve flow (BUILD_SPEC §6 steps 15–16).
 *
 *   resolving       a person's resolve or abort: timeline resolve_requested, glass_in.resolve (after every event
 *                   queued before it; tried RESOLVE_WRITE_ATTEMPTS times), then wait for the glass's postmortem_ready
 *                   (at most POSTMORTEM_WAIT_MS, and not at all if in/resolve could not be written). A preempted
 *                   incident's glass only has to go, and a glass at its max age has expired itself (I-31) or been
 *                   reaped, so neither waits.
 *   lessons         desk_in.ops_lessons from the door's own log (lessons.ts); the desk answers lessons_stored later.
 *   cost            the fixed cpu_stat command before the delete: usage_usec × $0.0385 per CPU-hour, an estimate
 *                   (/v1/usage reads 0 tonight and 404 after a delete, D15).
 *   delete          the glass row goes dying, then DELETE and GET until 404 (I-12), with birth/delete and
 *                   birth/confirm_404 ledger rows; the row goes gone with its cost. A delete that is not confirmed
 *                   leaves the incident failed with a banner, and the reaper retries it.
 *   resolved        ledger incident resolved / preempted / expired (with box_writes_outside_window and
 *                   provider_bytes_out), the access probes "after" (desk, door), the `resolved` page to the on-call
 *                   roster, then the pager forgets the incident (no more re-rings or escalations).
 * deleteGlass() is also the cleanup of a failed incident: its glass goes, the incident stays failed.
 */
import { ledger } from "../core/ledger.ts";
import {
  FIXED_COMMANDS,
  audienceFor,
  ledgerData,
  ledgerScopeFor,
  parseGlassName,
  type ComputerState,
  type Emit,
  type Fleet,
  type IncidentSummary,
  type OpsLesson,
  type ResolveBody,
  type RoleId,
  type TimelineEvent,
} from "../shared/contracts.ts";
import { recordBirthRow } from "./birth.ts";
import type { Courier } from "./courier.ts";
import { transition } from "./incidents.ts";
import type { IncidentRow, Ops } from "./opslog.ts";
import type { PageSender } from "./roster.ts";

export const POSTMORTEM_WAIT_MS = 60_000;
/** in/resolve is sent at most this often: a write lost to a stall must not cost the postmortem. */
export const RESOLVE_WRITE_ATTEMPTS = 2;
/** $ per CPU-hour (BUILD_SPEC §6 step 16). */
export const CPU_USD_PER_HOUR = 0.0385;

export interface ResolveDeps {
  ops: Ops;
  fleet: Fleet;
  courier: Courier;
  pages: PageSender;
  emit: Emit;
  now: () => Date;
  /** Resolves when the glass reports postmortem_ready for the incident (the courier's handler calls it). */
  postmortem(incidentId: string, timeoutMs: number): Promise<boolean>;
  /** Roles to tell it is over: the on-call order in force. */
  onCall(incident: IncidentRow): readonly RoleId[];
  timeline(incident: IncidentRow, type: TimelineEvent["type"], fields?: Partial<TimelineEvent>): void;
  /** The glass's computer row changed (dying, gone with its cost). */
  computer(incident: IncidentRow, sprite: string, state: ComputerState, costUsd?: number | null): void;
  /** The door's lessons from this incident's log (sent as desk_in.ops_lessons). */
  lessons(incident: IncidentRow): OpsLesson[];
  /** Save the pages' UI copies and stop the pager for the incident. */
  closePages(incident: IncidentRow): Promise<void>;
  /** Access probes "after" (BUILD_SPEC §6 step 16): desk and door. */
  probeAfter(incident: IncidentRow): Promise<void>;
  /** A glass is still there: make sure the reaper runs again. */
  pokeReaper(): void;
  /** The incident as the UI sees it (with the family's time zone). */
  summary(row: IncidentRow): IncidentSummary;
}

export interface ResolveResult {
  incident_id: string;
  confirmed404: boolean;
  postmortem: boolean;
  cpu_usec: number | null;
  cost_usd: number | null;
  minutes: number;
}

/** usage_usec from `cat /sys/fs/cgroup/cpu.stat`, or null. */
export function usageUsec(cpuStat: string): number | null {
  const m = /^usage_usec (\d+)$/m.exec(cpuStat);
  return m ? Number(m[1]) : null;
}

/** cpu_stat, then DELETE and GET until 404, with the birth rows and the glass row. */
export async function deleteGlass(incident: IncidentRow, deps: Pick<ResolveDeps, "ops" | "fleet" | "courier" | "now" | "computer" | "pokeReaper">): Promise<{ confirmed404: boolean; cpu: number | null; cost: number | null }> {
  const sprite = incident.glass;
  if (!sprite) return { confirmed404: true, cpu: null, cost: null };
  const { fleet } = deps;
  deps.courier.detachGlass(incident.incident_id);
  const cpu = await fleet.exec(sprite, [...FIXED_COMMANDS.cpu_stat.argv]).then((r) => usageUsec(r.stdout), () => null);
  const cost = cpu === null ? null : (cpu / 3_600_000_000) * CPU_USD_PER_HOUR;
  if (cost !== null) deps.ops.putCost(incident.incident_id, cost);
  deps.computer(incident, sprite, "dying");
  const t0 = deps.now().getTime();
  const gone = await fleet.destroy(sprite).catch(() => null);
  const row = (step: "delete" | "confirm_404", ms: number, ok: boolean) =>
    recordBirthRow(incident.mode, { incident_id: incident.incident_id, sprite, step, attempt: parseGlassName(sprite)?.attempt ?? 1, ms, t_ms: Math.max(0, deps.now().getTime() - Date.parse(incident.opened_at)), ok, error: ok ? null : "delete_failed" });
  row("delete", gone ? gone.ms : deps.now().getTime() - t0, gone !== null);
  const confirmed404 = gone?.confirmed404 ?? false;
  row("confirm_404", gone ? gone.ms : 0, confirmed404);
  if (confirmed404) deps.computer(incident, sprite, "gone", cost);
  else deps.pokeReaper();
  return { confirmed404, cpu, cost };
}

/** in/resolve, up to RESOLVE_WRITE_ATTEMPTS times; false when no attempt was written (then no postmortem can come). */
async function sendResolve(courier: Courier, id: string, body: ResolveBody): Promise<boolean> {
  for (let attempt = 1; attempt <= RESOLVE_WRITE_ATTEMPTS; attempt++) {
    try {
      await courier.writeGlass(id, "resolve", body);
      return true;
    } catch (err) {
      console.error(`door: in/resolve of ${id}, attempt ${attempt} of ${RESOLVE_WRITE_ATTEMPTS}: ${(err as Error).message}`);
      if (!courier.glassAttached(id)) return false;
    }
  }
  return false;
}

export async function resolveIncident(incident: IncidentRow, reason: ResolveBody["reason"], by: ResolveBody["by"], deps: ResolveDeps): Promise<ResolveResult> {
  const id = incident.incident_id;
  const audience = audienceFor(incident.mode, id);
  const resolving = transition(deps.ops, id, "resolving");
  deps.emit("incident", { incident: deps.summary(resolving) }, audience);
  let postmortem = false;
  const asked = reason === "resolved" || reason === "aborted";
  if (asked) deps.timeline(resolving, "resolve_requested");
  if (resolving.glass && asked && deps.courier.glassAttached(id) && (await sendResolve(deps.courier, id, { by, reason }))) {
    postmortem = await deps.postmortem(id, POSTMORTEM_WAIT_MS);
  }
  if (reason !== "preempted") await deps.courier.writeDesk("ops_lessons", id, { lessons: deps.lessons(resolving) });
  const { confirmed404, cpu, cost } = await deleteGlass(resolving, deps);
  const end = deps.now();
  const minutes = Math.max(0, Math.round((end.getTime() - Date.parse(incident.opened_at)) / 60_000));
  const scope = ledgerScopeFor(incident.mode);
  if (!confirmed404) {
    const failed = transition(deps.ops, id, "failed");
    deps.emit("incident", { incident: deps.summary(failed) }, audience);
    deps.emit("banner", { text: `the glass of incident ${id} is not confirmed deleted; the reaper will retry`, level: "warn" }, audience);
    ledger().record({ kind: "incident", actor: "door", summary: `incident ${id} failed: delete not confirmed`, data: ledgerData(scope, { incident_id: id, mode: incident.mode, event: "failed", situation: incident.situation, t_ms: null }) });
    await deps.closePages(failed);
    return { incident_id: id, confirmed404, postmortem, cpu_usec: cpu, cost_usd: cost, minutes };
  }
  const done = transition(deps.ops, id, "resolved", { resolved_at: end.toISOString() });
  deps.emit("incident", { incident: deps.summary(done) }, audience);
  const event = reason === "preempted" ? "preempted" : reason === "max_age" ? "expired" : "resolved";
  const audit = event === "preempted" ? {} : { box_writes_outside_window: deps.ops.postmortem(id)?.box_writes_outside_window ?? null, provider_bytes_out: deps.ops.providerBytes(id) };
  ledger().record({
    kind: "incident",
    actor: "door",
    summary: `incident ${id} ${event} after ${minutes} min`,
    data: ledgerData(scope, { incident_id: id, mode: incident.mode, event, situation: incident.situation, t_ms: null, ...audit }),
  });
  await deps.probeAfter(done).catch(() => undefined);
  if (reason !== "preempted") await Promise.allSettled(deps.onCall(done).map((role) => deps.pages.send(done, role, "resolved", { minutes })));
  await deps.closePages(done);
  return { incident_id: id, confirmed404, postmortem, cpu_usec: cpu, cost_usd: cost, minutes };
}
