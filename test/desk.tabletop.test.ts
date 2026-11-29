/**
 * The tabletop batch: Claude's nights are checked by code, and Jev's judgments become label decks.
 * test/fixtures/desk/tabletop/scenarios.json is SYNTHETIC (written by Claude Haiku 5.5 on hg-dev, 10:28 UTC).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createJev } from "../src/desk/jev-backend.ts";
import { hashOf } from "../src/desk/questions.ts";
import { DECK_SIZES, TABLETOP_MAX, judgeScenarios, validState, writeScenarios, type ScenarioFile, type Writer } from "../src/desk/tabletop.ts";
import { DIAL, V, type JevState } from "../src/shared/contracts.ts";
import { DEMO_CONFIG } from "./fixtures/desk/samples.ts";

const FILE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/desk/tabletop/scenarios.json"), "utf8")) as ScenarioFile;
const NIGHT: JevState = { situation: "er_visit", local_time: "02:07", weekday: "Sun", on_call: ["child_b", "child_a"], notify: ["aunt"], place: "hosp_02", needs: { pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: "aunt" } };

describe("tabletop nights are checked by code", () => {
  test("a night must fit the deck item schema and name only the family's on-call roles and places", () => {
    expect(validState(NIGHT, DEMO_CONFIG)).toEqual(NIGHT);
    expect(validState({ ...NIGHT, on_call: ["aunt"] }, DEMO_CONFIG)).toBeNull(); // notify-only, not on call
    expect(validState({ ...NIGHT, on_call: ["child_b", "child_b"] }, DEMO_CONFIG)).toBeNull();
    expect(validState({ ...NIGHT, notify: ["child_c"] }, DEMO_CONFIG)).toBeNull(); // not in this family
    expect(validState({ ...NIGHT, place: "hosp_09" }, DEMO_CONFIG)).toBeNull();
    expect(validState({ ...NIGHT, local_time: "2am" }, DEMO_CONFIG)).toBeNull();
    expect(validState({ ...NIGHT, note: "Dad takes warfarin" }, DEMO_CONFIG)).toBeNull();
  });

  test("the writer's batches are validated and de-duplicated; a failed batch is dropped whole; at most 200", async () => {
    let call = 0;
    const fake: Writer = async () => {
      call++;
      if (call === 2) throw new Error("record_nights input failed the schema");
      return { scenarios: [NIGHT, NIGHT, { ...NIGHT, local_time: `0${call}:15` }, { ...NIGHT, notify: ["child_c"] }], costUsd: 0.001 };
    };
    const f = await writeScenarios(DEMO_CONFIG, 3, fake, () => new Date("2026-11-29T10:00:00Z"));
    expect([f.scenarios.length, f.rejected, f.failed_batches.length, f.synthetic, f.cost_usd]).toEqual([3, 2, 1, true, 0.002]);
    expect(new Set(f.scenarios.map(hashOf)).size).toBe(3);
    expect(TABLETOP_MAX).toBe(200);
  });

  test("the committed batch: 131 distinct nights that all still pass the check", () => {
    expect([FILE.synthetic, FILE.scenarios.length, FILE.model]).toEqual([true, 131, "claude-haiku-5-5"]);
    expect(FILE.scenarios.every((s) => validState(s, DEMO_CONFIG) !== null)).toBe(true);
    expect(new Set(FILE.scenarios.map(hashOf)).size).toBe(131);
  });
});

describe("Jev's judgments become label decks", () => {
  test("with fixtures the decks are p_source synthetic (they never graduate); graduation holds only notify items with p ≥ τ", async () => {
    const r = await judgeScenarios(FILE, DEMO_CONFIG, createJev("fixtures"));
    expect([r.p_source, r.models, r.cost_usd]).toEqual(["synthetic", ["fixtures"], 0]);
    const [grad, cal1, cal2] = r.decks;
    expect(r.decks.map((d) => d.deck_id)).toEqual(["deck-11", "deck-12", "deck-13"]);
    for (const d of r.decks) expect([V.deck.check(d).issues, d.namespace, d.p_source]).toEqual([[], "demo", "synthetic"]);
    expect(grad!.purpose).toBe("graduation");
    expect(grad!.items.length).toBeLessThanOrEqual(DECK_SIZES.graduation);
    expect(grad!.items.every((it) => it.step === "notify_relative" && it.p >= DIAL.tau)).toBe(true);
    expect([...cal1!.items, ...cal2!.items].every((it) => it.step !== "notify_relative")).toBe(true);
    expect([cal1!.items.length, cal2!.items.length]).toEqual([DECK_SIZES.calibration, DECK_SIZES.calibration]);
    // Stratified: every p band is labeled in the first calibration deck.
    expect(new Set(cal1!.items.map((it) => Math.min(4, Math.floor(it.p * 5)))).size).toBe(5);
    const known = new Set(FILE.scenarios.map(hashOf));
    expect(r.decks.every((d) => d.items.every((it) => known.has(hashOf(it.state))))).toBe(true);
  });
});
