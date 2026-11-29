/**
 * Escalation, the same for both pager backends (BUILD_SPEC §4.2), as a pure function of one incident's page log and
 * the clock, so every rule is tested with a fake clock:
 *   1. At the scan the door pages every on-call role at once, with its rank (incident_open).
 *   2. A role's latest unacked ack page is re-sent every 60 s, at most 5 times. A Pushover priority-2 page is re-rung by
 *      Pushover itself (retry 60, expire 1800), so the door only polls its receipt. Two exceptions: the role an
 *      escalation pages is not also re-rung in that pass (the escalation is its new ring), and a role whose ack already
 *      counts (ackCounts) is told once and never chased: its later escalation page is information, not a new alarm.
 *   3. #1 is responsible first. If nobody from #1 down to the responsible role has acked since the current #1 took over,
 *      3 minutes after the responsible role became responsible the next role gets `escalation`, and so on down the list.
 *      An ack counts by when it happened, not by when its page was sent, so a late ack from #1 or an ack from the
 *      escalated-to role stops the chain.
 *   4. Nothing more happens 30 minutes after the first page, and an incident never gets more than 60 pages.
 */
import { PAGE_TEMPLATES, PUSHOVER, type OutgoingPage, type RoleId } from "../../shared/contracts.ts";

export interface EscalationPolicy {
  reRingS: number;
  maxReRings: number;
  escalateAfterS: number;
  stopAfterS: number;
  receiptPollS: number;
  pageCap: number;
}
export const ESCALATION: Readonly<EscalationPolicy> = {
  reRingS: PUSHOVER.drillReRingS,
  maxReRings: PUSHOVER.drillReRings,
  escalateAfterS: 180,
  stopAfterS: 1800,
  receiptPollS: 10,
  pageCap: PUSHOVER.pageCap,
};

export interface TrackedPage {
  page: OutgoingPage;
  /** The first send plus every re-ring. */
  sends: number;
  sent_ms: number;
  last_sent_ms: number;
  acked_ms: number | null;
  /** Pushover answered 4xx: the same request is never sent again. */
  rejected: boolean;
  /** Pushover priority 2 with a receipt: Pushover re-rings it, and the door polls the receipt. */
  self_ringing: boolean;
  /** Its role was escalated past while it was unacked. */
  escalated: boolean;
}

export interface IncidentPages {
  incident_id: string;
  opened_ms: number;
  /** The current on-call order, #1 first (a plan edit changes it). */
  order: RoleId[];
  /** Index in `order` of the role that is responsible now. */
  level: number;
  responsible_since_ms: number;
  /** When the current #1 took over: the first page, or a plan edit with a new #1. Earlier acks do not count. */
  chain_since_ms: number;
  pages: TrackedPage[];
  /** Every send attempt, for the page cap. */
  sends: number;
  /** closed: resolved (close(), or a `resolved` page); its later pages are delivered but never re-rung or escalated. */
  stopped: "timeout" | "cap" | "closed" | null;
}

export type EscalationAction =
  | { kind: "re_ring"; page_id: string }
  | { kind: "escalate"; from: RoleId; to: RoleId; minutes: number }
  | { kind: "stop"; reason: "timeout" | "cap" };

const isAck = (t: TrackedPage) => PAGE_TEMPLATES[t.page.template_id].ack;

/** A new incident's state: #1 responsible from the first page. */
export function openIncident(incidentId: string, order: readonly RoleId[], nowMs: number): IncidentPages {
  return { incident_id: incidentId, opened_ms: nowMs, order: [...order], level: 0, responsible_since_ms: nowMs, chain_since_ms: nowMs, pages: [], sends: 0, stopped: null };
}

/** Is `role` in the chain (#1 down to the responsible role) with an ack since the current #1 took over? */
export function ackCounts(inc: IncidentPages, role: RoleId): boolean {
  if (!inc.order.slice(0, inc.level + 1).includes(role)) return false;
  return inc.pages.some((t) => t.page.role === role && isAck(t) && t.acked_ms !== null && t.acked_ms >= inc.chain_since_ms);
}

/** Has anyone from #1 down to the responsible role acked an ack page since the current #1 took over? */
export function answered(inc: IncidentPages): boolean {
  return inc.order.slice(0, inc.level + 1).some((role) => ackCounts(inc, role));
}

/** The ack page a role's phone is ringing for: the latest one sent to it. */
export function latestAckPage(inc: IncidentPages, role: RoleId): TrackedPage | null {
  let hit: TrackedPage | null = null;
  for (const t of inc.pages) if (t.page.role === role && isAck(t) && (!hit || t.sent_ms >= hit.sent_ms)) hit = t;
  return hit;
}

/** What is due now: an escalation first, then re-rings, within the page cap; or a stop. */
export function dueActions(inc: IncidentPages, nowMs: number, policy: Readonly<EscalationPolicy> = ESCALATION): EscalationAction[] {
  if (inc.stopped) return [];
  if (nowMs - inc.opened_ms >= policy.stopAfterS * 1000) return [{ kind: "stop", reason: "timeout" }];
  const budget = policy.pageCap - inc.sends;
  if (budget <= 0) return [{ kind: "stop", reason: "cap" }];
  const due: EscalationAction[] = [];
  const responsible = inc.order[inc.level];
  const next = inc.order[inc.level + 1];
  const waitedMs = nowMs - inc.responsible_since_ms;
  const escalating = responsible && next && inc.pages.some(isAck) && !answered(inc) && waitedMs >= policy.escalateAfterS * 1000;
  if (escalating) due.push({ kind: "escalate", from: responsible, to: next, minutes: Math.floor(waitedMs / 60_000) });
  const roles = [...new Set([...inc.order, ...inc.pages.map((t) => t.page.role)])];
  for (const role of roles) {
    if ((escalating && role === next) || ackCounts(inc, role)) continue;
    const t = latestAckPage(inc, role);
    if (!t || t.acked_ms !== null || t.rejected || t.self_ringing) continue;
    if (t.sends - 1 < policy.maxReRings && nowMs - t.last_sent_ms >= policy.reRingS * 1000) due.push({ kind: "re_ring", page_id: t.page.page_id });
  }
  if (due.length <= budget) return due;
  return [...due.slice(0, budget), { kind: "stop", reason: "cap" }];
}

/**
 * Adopt a new on-call order (a plan edit). A new #1 becomes responsible now and must ack after the edit (the door then
 * sends it on_call_changed); otherwise the responsible role keeps its place and its clock, and earlier acks still count.
 */
export function adoptOrder(inc: IncidentPages, order: readonly RoleId[], nowMs: number): void {
  const before = inc.order[inc.level];
  const newFirst = order[0] !== inc.order[0];
  inc.order = [...order];
  const at = before === undefined ? -1 : inc.order.indexOf(before);
  if (newFirst || at < 0) {
    inc.level = 0;
    inc.responsible_since_ms = nowMs;
    inc.chain_since_ms = nowMs;
  } else inc.level = at;
}
