/** src/ui/public/js/contract.js repeats contract values for the browser; this fails the moment any of them drifts. */
import { describe, expect, test } from "bun:test";
import {
  COMPUTER_TRANSITIONS,
  EGRESS_LABELS,
  INCIDENT_TRANSITIONS,
  MODE_RULES,
  PAGE_TEMPLATES,
  PHONE_TRANSITIONS,
  TEXT_PATTERNS,
  TEMPLATE_IDS,
  UI_EVENT_TYPES,
  canTransition,
} from "../src/shared/contracts.ts";
import * as mirror from "../src/ui/public/js/contract.js";

describe("the browser copy of the contract", () => {
  test("values match", () => {
    expect([...mirror.UI_EVENT_TYPES]).toEqual([...UI_EVENT_TYPES]);
    expect(mirror.INCIDENT_TRANSITIONS).toEqual(INCIDENT_TRANSITIONS);
    expect(mirror.COMPUTER_TRANSITIONS).toEqual(COMPUTER_TRANSITIONS);
    expect(mirror.PHONE_TRANSITIONS).toEqual(PHONE_TRANSITIONS);
    expect(mirror.EGRESS_LABELS).toEqual(EGRESS_LABELS);
    expect(mirror.MODE_LABELS).toEqual({ real: MODE_RULES.real.label, drill: MODE_RULES.drill.label, demo: MODE_RULES.demo.label });
    expect([...mirror.ACK_TEMPLATES]).toEqual(TEMPLATE_IDS.filter((t) => PAGE_TEMPLATES[t].ack));
    expect(mirror.TOKEN_RE.source).toBe(TEXT_PATTERNS.token);
  });

  test("canTransition agrees on every pair", () => {
    function agree<S extends string>(table: Readonly<Record<S, readonly S[]>>) {
      const states = Object.keys(table) as S[];
      for (const from of states) for (const to of states) expect(mirror.canTransition(table, from, to)).toBe(canTransition(table, from, to));
    }
    agree(INCIDENT_TRANSITIONS);
    agree(COMPUTER_TRANSITIONS);
    agree(PHONE_TRANSITIONS);
  });
});
