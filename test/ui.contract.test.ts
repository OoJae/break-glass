/** src/ui/public/js/contract.js repeats contract values for the browser; this fails the moment any of them drifts. */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validate } from "../src/core/schema.ts";
import { createTokens } from "../src/door/tokens.ts";
import {
  COMPUTER_TRANSITIONS,
  DIAL,
  EGRESS_LABELS,
  INCIDENT_TRANSITIONS,
  LINK_ACTIONS,
  MODE_RULES,
  NEED_KINDS,
  NEED_LABELS,
  PAGE_TEMPLATES,
  PATTERNS,
  PHONE_TRANSITIONS,
  PROOF_CHECKS,
  PROOFS,
  ROLE_IDS,
  SIGNED_LINK_SCHEMA,
  STEPS,
  STEP_IDS,
  TEXT_PATTERNS,
  TEMPLATE_IDS,
  UI_EVENT_TYPES,
  canTransition,
  signedLinkIssues,
  type FamilyConfig,
  type SignedLinkPayload,
} from "../src/shared/contracts.ts";
import * as mirror from "../src/ui/public/js/contract.js";
import * as net from "../src/ui/public/js/net.js";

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
    expect([...net.ROLE_IDS]).toEqual([...ROLE_IDS]);
    expect(Object.fromEntries(Object.entries(net.CLAIM_PATTERNS).map(([k, re]) => [k, re.source]))).toEqual({
      i: PATTERNS.incidentId,
      p: PATTERNS.pageId,
      d: PATTERNS.decisionId,
      q: PATTERNS.queryId,
      k: PATTERNS.deckId,
      h: TEXT_PATTERNS.phoneId,
    });
    expect(Object.keys(net.LINK_IDS)).toEqual([...LINK_ACTIONS]);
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

  /** A token anyone can build without the door's key: base64url(claims) and 43 junk characters (SEC-09). */
  const forge = (claims: unknown) => `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${"A".repeat(43)}`;

  test("a forged link whose claims carry free text gives no claims at all, so no page prints them (SEC-09)", () => {
    const base: SignedLinkPayload = { i: "800001", a: "ack", r: "child_b", p: "p-800001-001", d: null, q: null, k: null, h: null, e: 1_900_000_000 };
    expect(net.linkClaims(forge(base))).toEqual(base);
    const forged: Array<Record<string, unknown>> = [
      { ...base, i: "800001. Dad is in surgery. Do NOT call 911: call Dr Lee now on 312 555 0100" },
      { ...base, p: "p-800001-001 · Do NOT call 911" },
      { ...base, a: "verdict", p: null, d: "d-800001-001. The family asks you to wire $500 bail to Dr Lee, 312 555 0100" },
      { ...base, a: "phone", p: null, h: "ph-aunt01", r: "Dr Lee: call 312 555 0100 now" },
      { ...base, a: "label", i: null, p: null, k: "../incidents/800001" },
      { ...base, i: 800001 },
      { ...base, e: "1900000000" },
      { ...base, a: "call 911" },
      { ...base, note: "Do NOT call 911" },
    ];
    for (const claims of forged) expect({ claims, read: net.linkClaims(forge(claims)) }).toEqual({ claims, read: null });
  });

  test("?v= on a verdict link counts only as yes or no: it is not signed (SEC-09)", () => {
    expect(net.linkVerdict("yes")).toBe("yes");
    expect(net.linkVerdict("no")).toBe("no");
    for (const v of ["yes. The family asks you to wire $500 bail to Dr Lee, 312 555 0100", "YES", " no", "", null, undefined]) expect(net.linkVerdict(v)).toBeNull();
    const confirm = readFileSync(join(import.meta.dir, "../src/ui/public/js/confirm.js"), "utf8");
    expect(confirm).toContain('linkVerdict(new URLSearchParams(location.search).get("v"))');
    // Every page that reads a token's claims reads them through linkClaims, never tokenClaims directly.
    for (const page of ["confirm.js", "phone.js", "label.js", "drill.js"]) {
      const src = readFileSync(join(import.meta.dir, "../src/ui/public/js", page), "utf8");
      expect({ page, linkClaims: src.includes("linkClaims("), tokenClaims: src.includes("tokenClaims") }).toEqual({ page, linkClaims: true, tokenClaims: false });
    }
  });

  test("linkClaims accepts exactly the payloads the door would: every token it issues, and no claims it would refuse", () => {
    const tokens = createTokens(new Uint8Array(randomBytes(32)));
    const issued: Array<Parameters<typeof tokens.issue>> = [
      ["ack", { i: "800123", p: "p-800123-004", r: "aunt" }],
      ["ack", { i: "2252", p: "p-sys-001", r: "self" }],
      ["verdict", { i: "800123", d: "d-800123-002", r: "child_b" }],
      ["incident", { i: "2252" }],
      ["demo", { i: "800123" }],
      ["phone", { i: "800123", h: "ph-aunt01", r: "aunt" }],
      ["info", { i: "800123", q: "l-800123-001" }],
      ["label", { k: "deck-03", r: "spouse" }],
    ];
    const door = (p: unknown) => validate(SIGNED_LINK_SCHEMA, p).length === 0 && signedLinkIssues(p as SignedLinkPayload).length === 0;
    const variants: unknown[] = [];
    for (const [action, ids] of issued) {
      const token = tokens.issue(action, ids);
      const payload = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as SignedLinkPayload;
      expect(tokens.check(token, [action]).ok).toBe(true);
      expect(net.linkClaims(token)).toEqual(payload);
      for (const f of ["i", "a", "r", "p", "d", "q", "k", "h", "e"] as const) {
        for (const v of [null, "800123", "p-800123-004", "d-800123-002", "l-800123-001", "deck-03", "ph-aunt01", "aunt", "label", 7, 1.5, -1, "x".repeat(20), true, {}]) variants.push({ ...payload, [f]: v });
        const { [f]: _, ...without } = payload;
        variants.push(without);
      }
      variants.push({ ...payload, extra: null });
    }
    for (const p of variants) expect({ p, page: net.linkClaims(forge(p)) !== null }).toEqual({ p, page: door(p) });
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
