/**
 * The resolve flow (BUILD_SPEC §6 steps 15–16).
 *
 *   resolving       glass_in.resolve, then wait for the glass's postmortem_ready (at most POSTMORTEM_WAIT_MS).
 *                   Only a resolve or an abort waits: a preempted incident's glass only has to go, and a glass at
 *                   its max age has expired itself (I-31) or been reaped, so no postmortem is coming.
 *   cost            the fixed cpu_stat command before the delete: usage_usec × $0.0385 per CPU-hour, an estimate
 *                   (/v1/usage reads 0 tonight and 404 after a delete, D15).
 *   delete          DELETE, then GET until 404 (I-12). A delete that is not confirmed leaves the incident failed with a
 *                   banner, and the reaper retries it.
 *   resolved        ledger incident resolved/preempted, the `resolved` page to the on-call roster (normal priority).
 */
import { ledger } from "../core/ledger.ts";
import { FIXED_COMMANDS, audienceFor, ledgerData, ledgerScopeFor, type Emit, type Fleet, type ResolveBody, type RoleId } from "../shared/contracts.ts";
import type { Courier } from "./courier.ts";
import { summaryOf, transition } from "./incidents.ts";
import type { IncidentRow, Ops } from "./opslog.ts";
import type { PageSender } from "./roster.ts";

export const POSTMORTEM_WAIT_MS = 60_000;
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

export async function resolveIncident(incident: IncidentRow, reason: ResolveBody["reason"], by: ResolveBody["by"], deps: ResolveDeps): Promise<ResolveResult> {
  const { ops, fleet } = deps;
  const id = incident.incident_id;
  const audience = audienceFor(incident.mode, id);
  const resolving = incident.state === "failed" ? incident : transition(ops, id, "resolving");
  deps.emit("incident", { incident: summaryOf(resolving) }, audience);
  let postmortem = false;
  if (resolving.glass && resolving.state === "resolving" && (reason === "resolved" || reason === "aborted")) {
    await deps.courier.writeGlass(id, "resolve", { by, reason }).catch(() => undefined);
    postmortem = await deps.postmortem(id, POSTMORTEM_WAIT_MS);
  }
  let cpu: number | null = null;
  let confirmed404 = true;
  if (resolving.glass) {
    cpu = await fleet.exec(resolving.glass, [...FIXED_COMMANDS.cpu_stat.argv]).then((r) => usageUsec(r.stdout), () => null);
    const gone = await fleet.destroy(resolving.glass).catch(() => null);
    confirmed404 = gone?.confirmed404 ?? false;
  }
  const end = deps.now();
  const minutes = Math.max(0, Math.round((end.getTime() - Date.parse(incident.opened_at)) / 60_000));
  const cost = cpu === null ? null : (cpu / 3_600_000_000) * CPU_USD_PER_HOUR;
  if (cost !== null) ops.putCost(id, cost);
  const scope = ledgerScopeFor(incident.mode);
  if (!confirmed404) {
    const failed = transition(ops, id, "failed");
    deps.emit("incident", { incident: summaryOf(failed) }, audience);
    deps.emit("banner", { text: `the glass of incident ${id} is not confirmed deleted; the reaper will retry`, level: "warn" }, audience);
    ledger().record({ kind: "incident", actor: "door", summary: `incident ${id} failed: delete not confirmed`, data: ledgerData(scope, { incident_id: id, mode: incident.mode, event: "failed", situation: incident.situation, t_ms: null }) });
    return { incident_id: id, confirmed404, postmortem, cpu_usec: cpu, cost_usd: cost, minutes };
  }
  const done = transition(ops, id, "resolved", { resolved_at: end.toISOString() });
  deps.emit("incident", { incident: summaryOf(done) }, audience);
  ledger().record({
    kind: "incident",
    actor: "door",
    summary: `incident ${id} ${reason === "preempted" ? "preempted" : "resolved"} after ${minutes} min`,
    data: ledgerData(scope, { incident_id: id, mode: incident.mode, event: reason === "preempted" ? "preempted" : "resolved", situation: incident.situation, t_ms: null }),
  });
  if (reason !== "preempted") await Promise.allSettled(deps.onCall(done).map((role) => deps.pages.send(done, role, "resolved", { minutes })));
  return { incident_id: id, confirmed404, postmortem, cpu_usec: cpu, cost_usd: cost, minutes };
}
