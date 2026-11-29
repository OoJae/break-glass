/**
 * Roster rules (BUILD_SPEC §3.6): what the door does with a glass's roster. No model is ever in the paging loop.
 *
 *   initial, plan_edit  adopted at once, then forwarded to desk_in.roster. A changed order goes to the pager first
 *                       (setOnCall: the new #1 is responsible from now) and re-sorts the phones panel. If #1 changed,
 *                       the new #1 gets on_call_changed (an ack page) and every unanswered ASK is re-sent to them. Both
 *                       sets of links stay valid and the first answer wins (ops.answerAsk). This is the Ada beat. The
 *                       door's own action pages (below) are not re-sent: they ask a helper, not #1.
 *   model_proposal      the local model compiled plan.md prose. Not adopted: roster_confirm (yes/no) goes to the editor
 *                       (or the owner), and the order is adopted, paged and forwarded only on yes. A proposal compiled
 *                       from an older plan.md than the adopted roster's is stale (a compile still running when a newer
 *                       edit landed) and is dropped, so it can never undo that edit (the Ada beat).
 */
import { DOOR_DECISION_SEQ_MIN, decisionSeq, type FamilyConfig, type PageSlots, type RoleId, type RosterBody, type TemplateId, type TimelineEvent } from "../shared/contracts.ts";
import { onCallOf } from "./config.ts";
import type { IncidentRow, Ops } from "./opslog.ts";

/** Ids a page's links need: the ASK (or roster confirm) behind yes/no links, the ER sheet's link, the logistics answer. */
export interface PageLinks {
  decision_id?: string;
  sheet_url?: string;
  query_id?: string;
}
/**
 * The door's page sender: renders, signs the links, sends and records one page; returns its page id. It never throws
 * for a page the pager refused (the cap, a Pushover 4xx): that is logged and shown as a banner.
 */
export interface PageSender {
  send(incident: IncidentRow, to: RoleId, template: TemplateId, slots: PageSlots, link?: PageLinks): Promise<string>;
}

export interface RosterDeps {
  ops: Ops;
  family: FamilyConfig;
  pages: PageSender;
  writeDesk(incidentId: string, body: RosterBody): Promise<void>;
  timeline(incident: IncidentRow, type: TimelineEvent["type"], fields?: Partial<TimelineEvent>): void;
  /** The adopted on-call order changed: the pager's escalation order and the phones panel follow it. */
  onOrder(incident: IncidentRow, order: readonly RoleId[]): void;
}

export type RosterOutcome = { adopted: true; newFirst: RoleId | null; resent: string[] } | { adopted: false; confirm_id: string } | { adopted: false; confirm_id: null; stale: true };

/**
 * The door's own yes/no decisions (D36), d-<id>-900…999 from one counter per incident: roster confirms, and the
 * action pages whose text has yes/no links (pet_care, school_pickup, overnight_bag), which are kept as asks.
 */
export function isDoorDecision(decisionId: string): boolean {
  return (decisionSeq(decisionId) ?? 0) >= DOOR_DECISION_SEQ_MIN;
}

/** The incident's next door decision id, or null once the 100 ids are used. */
export function nextDoorDecisionId(ops: Ops, incidentId: string): string | null {
  const seq = DOOR_DECISION_SEQ_MIN + ops.nextSeq(`door_decision:${incidentId}`);
  return seq <= 999 ? `d-${incidentId}-${seq}` : null;
}

/** A verdict for a door decision that is not an action page answers a roster confirm. */
export function isRosterConfirm(ops: Ops, decisionId: string): boolean {
  return isDoorDecision(decisionId) && ops.ask(decisionId) === null;
}

/** The incident's place for pages: plan.md's er from the latest needs, else the family's first hospital. */
function placeOf(ops: Ops, incident: IncidentRow, family: FamilyConfig): string {
  return ops.needs(incident.incident_id)?.place ?? family.places.find((p) => p.kind === "hosp")?.id ?? family.places[0]!.id;
}

/** The on-call order in force: adopted from the glass, else family.json's. */
export function currentOnCall(ops: Ops, incident: IncidentRow, family: FamilyConfig): RoleId[] {
  return ops.roster(incident.incident_id)?.on_call ?? onCallOf(family);
}

async function adopt(incident: IncidentRow, body: RosterBody, deps: RosterDeps): Promise<RosterOutcome> {
  const { ops } = deps;
  const before = currentOnCall(ops, incident, deps.family);
  ops.putRoster({ incident_id: incident.incident_id, on_call: [...body.on_call], plan_version: body.plan_version, pending: null });
  if (body.on_call.join() !== before.join()) deps.onOrder(incident, body.on_call);
  const first = body.on_call[0]!;
  const resent: string[] = [];
  let newFirst: RoleId | null = null;
  if (first !== before[0]) {
    newFirst = first;
    await deps.pages.send(incident, first, "on_call_changed", { rank: 1, place: placeOf(ops, incident, deps.family) });
    for (const a of ops.openAsks(incident.incident_id).filter((x) => !isDoorDecision(x.decision_id))) {
      const pageId = await deps.pages.send(incident, first, "ask_yes_no", { step: a.step }, { decision_id: a.decision_id });
      ops.readdressAsk(a.decision_id, first, pageId);
      resent.push(a.decision_id);
    }
  }
  if (body.source !== "initial") deps.timeline(incident, "roster_updated");
  await deps.writeDesk(incident.incident_id, body);
  return { adopted: true, newFirst, resent };
}

export async function onRoster(incident: IncidentRow, body: RosterBody, deps: RosterDeps): Promise<RosterOutcome> {
  if (body.source === "plan_edit" && body.edited_by) deps.timeline(incident, "plan_changed", { role: body.edited_by });
  if (body.source !== "model_proposal") return adopt(incident, body, deps);
  const { ops } = deps;
  const current = ops.roster(incident.incident_id);
  if (current && body.plan_version < current.plan_version) {
    console.error(`door: incident ${incident.incident_id}: a model proposal from plan.md v${body.plan_version} is older than the adopted v${current.plan_version}; dropped`);
    return { adopted: false, confirm_id: null, stale: true };
  }
  const confirm_id = nextDoorDecisionId(ops, incident.incident_id);
  if (!confirm_id) throw new Error(`incident ${incident.incident_id} has used its door decision ids; the proposal is not confirmed`);
  ops.putRoster({
    incident_id: incident.incident_id,
    on_call: current?.on_call ?? onCallOf(deps.family),
    plan_version: current?.plan_version ?? 0,
    pending: { on_call: [...body.on_call], plan_version: body.plan_version, edited_by: body.edited_by, confirm_id },
  });
  const to = body.edited_by ?? deps.family.owner;
  await deps.pages.send(incident, to, "roster_confirm", { role: to, order: [...body.on_call] }, { decision_id: confirm_id });
  return { adopted: false, confirm_id };
}

/** The editor answered roster_confirm. Yes adopts the proposal (paging a new #1); no discards it. Returns null if the id is not pending. */
export async function onRosterConfirm(incident: IncidentRow, confirmId: string, verdict: "yes" | "no", deps: RosterDeps): Promise<RosterOutcome | "discarded" | null> {
  const row = deps.ops.roster(incident.incident_id);
  const pending = row?.pending;
  if (!row || !pending || pending.confirm_id !== confirmId) return null;
  if (verdict === "no") {
    deps.ops.putRoster({ ...row, pending: null });
    return "discarded";
  }
  return adopt(incident, { on_call: pending.on_call, plan_version: pending.plan_version, changed_by: "human", source: "model_proposal", edited_by: pending.edited_by }, deps);
}
