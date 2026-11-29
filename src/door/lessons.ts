/**
 * Ops lessons (BUILD_SPEC §3.3, §6 step 15): what the door learned from its own log of one incident, sent to the desk
 * as desk_in.ops_lessons at resolve. Only acks, escalations, failed sends and ASK outcomes: role and step enums with
 * bounded numbers, never page text or anything from the glass. The desk keys each one lesson:<step>:<role>:<issue>,
 * so the next incident's decisions can cite it.
 *
 *   page_on_call  per on-call role, from its ack pages (incident_open, escalation, on_call_changed):
 *                 never acked → no_ack (#1: page_next_first, others: add_backup) · acked after SLOW_ACK_S → slow_ack
 *                 (page_earlier) · escalated past → escalated (page_next_first) · a send Pushover refused → page_failed
 *   ASK steps     answered no → ask_declined (none) · unanswered at resolve → ask_timeout (ask_earlier)
 */
import { PAGE_TEMPLATES, type OpsLesson, type PageView, type RoleId } from "../shared/contracts.ts";
import type { AskRow } from "./opslog.ts";

/** An ack slower than this is a lesson (the escalation rule pages the next person at 3 min). */
export const SLOW_ACK_S = 120;
/** OpsLessonsBody.lessons holds at most 32 (its schema). */
export const MAX_LESSONS = 32;

export interface LessonInput {
  /** Every page of the incident (UI copies; acked_at, escalated). */
  pages: readonly PageView[];
  asks: readonly AskRow[];
  /** The on-call order in force at resolve. */
  onCall: readonly RoleId[];
  /** Roles with a page Pushover refused. */
  failedRoles: readonly RoleId[];
  /** The pager's ack latency (s) of each acked page, from its first send. */
  ackLatencyS: ReadonlyMap<string, number>;
}

function pageLessons(role: RoleId, pages: readonly PageView[], first: boolean, latency: ReadonlyMap<string, number>): OpsLesson[] {
  const mine = pages.filter((p) => p.role === role && PAGE_TEMPLATES[p.template_id].ack);
  if (!mine.length) return [];
  const escalations = mine.filter((p) => p.escalated).length;
  const acked = mine.find((p) => p.acked_at !== null);
  const ackS = acked ? Math.min(86_400, latency.get(acked.page_id) ?? 0) : null;
  const out: OpsLesson[] = [];
  const lesson = (issue: OpsLesson["issue"], fix: OpsLesson["fix"], strength: number): OpsLesson => ({ step: "page_on_call", role, issue, fix, ack_s: ackS, escalations: Math.min(20, escalations), strength });
  if (ackS === null) out.push(lesson("no_ack", first ? "page_next_first" : "add_backup", 0.8));
  else if (ackS > SLOW_ACK_S) out.push(lesson("slow_ack", "page_earlier", 0.5));
  if (escalations) out.push(lesson("escalated", "page_next_first", 0.7));
  return out;
}

function askLessons(asks: readonly AskRow[]): OpsLesson[] {
  return asks.flatMap((a): OpsLesson[] => {
    if (a.verdict === "no") return [{ step: a.step, role: a.to_role, issue: "ask_declined", fix: "none", ack_s: null, escalations: 0, strength: 0.5 }];
    if (a.verdict === null) return [{ step: a.step, role: a.to_role, issue: "ask_timeout", fix: "ask_earlier", ack_s: null, escalations: 0, strength: 0.6 }];
    return [];
  });
}

export function opsLessons(o: LessonInput): OpsLesson[] {
  const paging = o.onCall.flatMap((role, i) => pageLessons(role, o.pages, i === 0, o.ackLatencyS));
  const failed = [...new Set(o.failedRoles)].map((role): OpsLesson => ({ step: "page_on_call", role, issue: "page_failed", fix: "add_backup", ack_s: null, escalations: 0, strength: 0.6 }));
  return [...paging, ...failed, ...askLessons(o.asks)].slice(0, MAX_LESSONS);
}
