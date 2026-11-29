/** src/ui/public/js/contract.js repeats contract values for the browser; this fails the moment any of them drifts. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMPUTER_TRANSITIONS,
  DIAL,
  EGRESS_LABELS,
  INCIDENT_TRANSITIONS,
  MODE_RULES,
  NEED_KINDS,
  NEED_LABELS,
  PAGE_TEMPLATES,
  PHONE_TRANSITIONS,
  PROOF_CHECKS,
  PROOFS,
  STEPS,
  STEP_IDS,
  TEXT_PATTERNS,
  TEMPLATE_IDS,
  UI_EVENT_TYPES,
  canTransition,
  type FamilyConfig,
  type SignedLinkPayload,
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
    expect<Record<string, string>>({ ...mirror.STEP_LABELS }).toEqual(Object.fromEntries(STEP_IDS.map((step) => [step, STEPS[step].label])));
    expect([...mirror.YES_NO_TEMPLATES]).toEqual(TEMPLATE_IDS.filter((t) => PAGE_TEMPLATES[t].text.includes("{yes_url}")));
    expect(mirror.DIAL).toEqual({ tau: DIAL.tau, target: DIAL.target, minN: DIAL.minN });
    expect(Object.keys(mirror.PROOFS)).toEqual([...PROOF_CHECKS]);
    expect<Record<string, unknown>>({ ...mirror.PROOFS }).toEqual(Object.fromEntries(PROOF_CHECKS.map((c) => [c, { where: PROOFS[c].where, expect: PROOFS[c].expect }])));
    expect(Object.keys(mirror.NEED_LABELS)).toEqual([...NEED_KINDS]);
    expect(mirror.NEED_LABELS).toEqual(NEED_LABELS);
  });

  test("the Demo Family's places match demo/family.demo.json", () => {
    const family = JSON.parse(readFileSync(join(import.meta.dir, "../demo/family.demo.json"), "utf8")) as FamilyConfig;
    expect([...mirror.DEMO_PLACES]).toEqual(family.places.map((p) => ({ id: p.id, name: p.name })));
  });

  test("tokenClaims reads a token's payload and nothing malformed", () => {
    const payload: SignedLinkPayload = { i: "800123", a: "demo", r: null, p: null, d: null, q: null, k: null, h: null, e: 1_900_000_000 };
    const token = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${"x".repeat(43)}`;
    expect(mirror.tokenClaims(token)).toEqual(payload);
    expect(mirror.tokenClaims("not a token")).toBeNull();
    expect(mirror.tokenClaims(`${Buffer.from("[1,2]").toString("base64url")}x.${"x".repeat(43)}`)).toBeNull();
    expect(mirror.tokenClaims(null)).toBeNull();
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
