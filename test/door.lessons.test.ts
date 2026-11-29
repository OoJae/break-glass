/** Ops lessons at resolve (src/door/lessons.ts): from acks, escalations, failed sends and ASK outcomes only. */
import { describe, expect, test } from "bun:test";
import { MAX_LESSONS, SLOW_ACK_S, opsLessons } from "../src/door/lessons.ts";
import type { AskRow } from "../src/door/opslog.ts";
import { BODY_SCHEMAS, type DecisionRecord, type PageView } from "../src/shared/contracts.ts";
import { validate } from "../src/core/schema.ts";

const view = (n: number, role: PageView["role"], template: PageView["template_id"], o: Partial<PageView> = {}): PageView => ({
  page_id: `p-800100-${String(n).padStart(3, "0")}`,
  incident_id: "800100",
  role,
  template_id: template,
  text: "DRILL · [link]",
  backend: "webphones",
  priority: 0,
  drill: true,
  sent_at: "2026-11-29T08:00:00Z",
  acked_at: null,
  escalated: false,
  ...o,
});
const ask = (step: AskRow["step"], verdict: AskRow["verdict"]): AskRow => ({ decision_id: `d-800100-00${step.length % 9}`, incident_id: "800100", step, to_role: "child_b", page_id: "p-800100-009", verdict, decision: {} as DecisionRecord });

describe("opsLessons", () => {
  test("no ack (#1: page the next first; others: add a backup), a slow ack, an escalation, a refused send, declined and unanswered ASKs", () => {
    const pages = [
      view(1, "child_b", "incident_open", { escalated: true }),
      view(2, "child_a", "incident_open", { acked_at: "2026-11-29T08:03:00Z" }),
      view(3, "spouse", "incident_open"),
      view(4, "child_b", "er_sheet_ready"),
    ];
    const lessons = opsLessons({ pages, asks: [ask("pet_care", "no"), ask("overnight_bag", null), ask("school_pickup", "yes")], onCall: ["child_b", "child_a", "spouse"], failedRoles: ["spouse", "spouse"], ackLatencyS: new Map([["p-800100-002", SLOW_ACK_S + 60]]) });
    expect(lessons.map((l) => `${l.step}:${l.role}:${l.issue}:${l.fix}`)).toEqual([
      "page_on_call:child_b:no_ack:page_next_first",
      "page_on_call:child_b:escalated:page_next_first",
      "page_on_call:child_a:slow_ack:page_earlier",
      "page_on_call:spouse:no_ack:add_backup",
      "page_on_call:spouse:page_failed:add_backup",
      "pet_care:child_b:ask_declined:none",
      "overnight_bag:child_b:ask_timeout:ask_earlier",
    ]);
    expect(lessons.find((l) => l.issue === "slow_ack")?.ack_s).toBe(SLOW_ACK_S + 60);
    expect(validate(BODY_SCHEMAS.desk_in.ops_lessons, { lessons })).toEqual([]);
  });

  test("a quick ack teaches nothing; the list is capped at the schema's 32", () => {
    expect(opsLessons({ pages: [view(1, "child_b", "incident_open", { acked_at: "2026-11-29T08:00:20Z" })], asks: [], onCall: ["child_b"], failedRoles: [], ackLatencyS: new Map([["p-800100-001", 20]]) })).toEqual([]);
    const many = Array.from({ length: 40 }, (_, i) => ({ ...ask("pet_care", null), decision_id: `d-800100-${String(i + 1).padStart(3, "0")}` }));
    expect(opsLessons({ pages: [], asks: many, onCall: [], failedRoles: [], ackLatencyS: new Map() })).toHaveLength(MAX_LESSONS);
  });
});
