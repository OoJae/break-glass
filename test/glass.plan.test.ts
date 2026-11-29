/**
 * plan.md → needs and roster (src/glass/plan.ts). What leaves the glass must pass the envelope schema and name only the
 * family's roles and places, or the courier would quarantine it. SYNTHETIC fixtures.
 */
import { describe, expect, test } from "bun:test";
import { compileNeeds, compilePlan, compileRoster, onCallTonight, planSections } from "../src/glass/plan.ts";
import { validate } from "../src/core/schema.ts";
import { BODY_SCHEMAS, domainIssues, type IncidentFile } from "../src/shared/contracts.ts";
import { current, loadIncident, loadSeed } from "./fixtures/glass/fixtures.ts";

const NOW = "2026-11-29T04:07:30Z"; // 22:07 on Saturday in Chicago
const PLAN = current(loadSeed(), "plan.md");
const BEN = { id: "u-ben", name: "Ben" };
const plan = (text = PLAN, by: { id: string; name: string } | null = BEN, version: number | null = 2) => compilePlan({ text, version, modifiedBy: by });
const domains = (inc: IncidentFile) => ({ role: new Set<string>(inc.roster.map((m) => m.role)), place: new Set(inc.places.map((p) => p.id)) });
function expectForwardable(kind: "needs" | "roster", body: unknown, inc: IncidentFile) {
  expect(validate(BODY_SCHEMAS.glass_out[kind], body)).toEqual([]);
  expect(domainIssues(BODY_SCHEMAS.glass_out[kind], body, domains(inc))).toEqual([]);
}

describe("needs", () => {
  test("the fixture plan: order, notify, ER, needs, allow_auto = family ∩ plan, version, local time", () => {
    const inc = loadIncident();
    const needs = compileNeeds(inc, plan(), NOW);
    expect(needs).toEqual({
      playbook_hint: "er_visit",
      local_time: "22:07",
      weekday: "Sat",
      on_call: ["child_b", "child_a", "spouse"],
      notify: ["aunt"],
      place: "hosp_02",
      needs: { pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: "aunt" },
      allow_auto: ["notify_relative", "pharmacy_lookup"],
      plan_version: 2,
    });
    expectForwardable("needs", needs, inc);
  });

  test("allow_auto: the family's list alone without the section, nothing with an empty section", () => {
    const inc = loadIncident();
    const noSection = PLAN.slice(0, PLAN.indexOf("## Agent may do alone"));
    expect(compileNeeds(inc, plan(noSection), NOW).allow_auto).toEqual(inc.allow_auto);
    expect(compileNeeds(inc, plan(`${noSection}## Agent may do alone\n`), NOW).allow_auto).toEqual([]);
    expect(compileNeeds(inc, null, NOW).allow_auto).toEqual(inc.allow_auto);
  });

  test("roles and places the family does not know are dropped, never forwarded", () => {
    const inc = loadIncident();
    const odd = PLAN.replace("3. Mom — spouse", "3. Sam — neighbor\n4. Mom — spouse").replace("- er: hosp_02", "- er: hosp_09").replace("- aunt", "- aunt\n- cousin").replace("hotel_for: aunt", "hotel_for: uncle");
    const needs = compileNeeds(inc, plan(odd), NOW);
    expect(needs.on_call).toEqual(["child_b", "child_a", "spouse"]);
    expect(needs.notify).toEqual(["aunt"]);
    expect(needs.place).toBeNull();
    expect(needs.needs.hotel_for).toBeNull();
    expectForwardable("needs", needs, inc);
  });

  test("no plan.md, or no known role on call in it: the door's roster order, and notify-only members", () => {
    const inc = loadIncident();
    const unknownOnly = PLAN.replace(/## On call\n[\s\S]*?\n\n/, "## On call\n1. Sam — neighbor\n\n");
    for (const p of [null, plan(unknownOnly)]) {
      const needs = compileNeeds(inc, p, NOW);
      expect(needs.on_call).toEqual(["child_b", "child_a", "spouse"]);
      expectForwardable("needs", needs, inc);
    }
    expect(compileNeeds(inc, null, NOW)).toMatchObject({ notify: ["aunt"], place: null, plan_version: 0 });
  });
});

describe("roster", () => {
  test("initial roster from the plan: edited_by is the role whose Box user made the version", () => {
    const inc = loadIncident();
    const roster = compileRoster(inc, plan(), "u-agent", "initial");
    expect(roster).toEqual({ on_call: ["child_b", "child_a", "spouse"], plan_version: 2, changed_by: "human", source: "initial", edited_by: "child_b" });
    expectForwardable("roster", roster, inc);
  });

  test("changed_by: agent for the agent's account, unknown with no plan; edited_by null for a stranger", () => {
    const inc = loadIncident();
    expect(compileRoster(inc, plan(PLAN, { id: "u-agent", name: "agent" }), "u-agent", "initial")).toMatchObject({ changed_by: "agent", edited_by: null });
    expect(compileRoster(inc, plan(PLAN, { id: "5555", name: "someone" }), "u-agent", "initial")).toMatchObject({ changed_by: "human", edited_by: null });
    expect(compileRoster(inc, null, "u-agent", "initial")).toEqual({ on_call: ["child_b", "child_a", "spouse"], plan_version: 0, changed_by: "unknown", source: "initial", edited_by: null });
  });

  test("on-call ranks are renumbered 1..n after unknown roles are dropped", () => {
    const inc = loadIncident();
    const text = PLAN.replace("1. Ben — child_b", "1. Sam — neighbor\n2. Ben — child_b").replace("2. Ada — child_a", "3. Ada — child_a").replace("3. Mom — spouse", "4. Mom — spouse");
    expect(onCallTonight(inc, plan(text)).map((e) => [e.rank, e.role, e.display_name])).toEqual([
      [1, "child_b", "Ben"],
      [2, "child_a", "Ada"],
      [3, "spouse", "Mom"],
    ]);
  });
});

describe("planSections", () => {
  test("matches headings the way parsePlanMd does (case-insensitive, trimmed)", () => {
    expect([...planSections("## on call\n##  Agent May Do Alone \n## Something else\n### Notify\n")]).toEqual(["On call", "Agent may do alone"]);
  });
});
