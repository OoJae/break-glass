/**
 * The label decks and the scenarios: valid airlock bodies for the Demo Family, the shapes BUILD_SPEC §3.3 asks for
 * (70 graduation items at p ≥ τ, 80 calibration items stratified by p, 150 labels in all), blind order, byte-identical
 * rebuilds, and scenarios that are exactly what the glass would compile from the binder's plan.md.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stableStringify, validate } from "../src/core/schema.ts";
import {
  BODY_SCHEMAS,
  DIAL,
  V,
  deckScope,
  domainIssues,
  maxEnvelopeBytes,
  parsePlanMd,
  validateApi,
  wilsonLowerBound,
  type DeckBody,
  type FamilyConfig,
  type JevState,
  type LabelsBody,
  type NeedsBody,
  type StepId,
} from "../src/shared/contracts.ts";
import { CALIBRATION_PER_STEP, GRADUATION_ITEMS, SYNTHETIC_GRADUATION_YES, deckFiles } from "../src/demo/decks.ts";
import { DEMO_DIR, loadDemoSeed } from "../src/demo/seed.ts";

const family = V.family.parse(JSON.parse(readFileSync(join(DEMO_DIR, "family.demo.json"), "utf8"))) as FamilyConfig;
const domains = { role: new Set<string>(family.roster.map((m) => m.role)), place: new Set(family.places.map((p) => p.id)) };
const read = <T>(rel: string): T => JSON.parse(readFileSync(join(DEMO_DIR, rel), "utf8")) as T;
const decks = [1, 2, 3].map((n) => read<DeckBody>(`decks/deck-0${n}.json`));
const labels = read<{ banner: string; synthetic: boolean; labels: LabelsBody[] }>("decks/labels-synthetic.json");
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

describe("label decks", () => {
  test("the committed decks and labels are byte-identical to a rebuild", () => {
    for (const g of deckFiles()) expect({ file: g.file, same: readFileSync(g.file, "utf8") === g.text }).toEqual({ file: g.file, same: true });
  });

  test("each deck is a valid desk_out.deck body for the Demo Family that fits one envelope", () => {
    for (const d of decks) {
      expect(validate(BODY_SCHEMAS.desk_out.deck, d)).toEqual([]);
      expect(V.deck.check(d).issues).toEqual([]);
      // Synthetic p: the desk registers the deck in the public demo namespace, and graduation never counts it.
      expect([d.namespace, d.p_source, deckScope(d)]).toEqual(["demo", "synthetic", { namespace: "demo", graduates: false }]);
      expect(domainIssues(BODY_SCHEMAS.desk_out.deck, d, domains)).toEqual([]);
      expect(JSON.stringify(d).length).toBeLessThan(maxEnvelopeBytes("desk_out", "deck") - 1024);
      expect(new Set(d.items.map((i) => stableStringify(i.state))).size).toBe(d.items.length);
      expect(d.items.map((i) => i.item_id)).toEqual(d.items.map((_, n) => `i-${d.deck_id.slice(5)}-${String(n + 1).padStart(3, "0")}`));
      const view = { deck_id: d.deck_id, purpose: d.purpose, items: d.items.map(({ item_id, step, state }) => ({ item_id, step, state })) };
      expect(validateApi("DeckView", view)).toEqual([]);
    }
  });

  test("deck-01: 70 notify_relative items, all at p ≥ τ, all nights the plan says Rosa may be told about", () => {
    const d = decks[0]!;
    expect([d.deck_id, d.purpose, d.items.length]).toEqual(["deck-01", "graduation", GRADUATION_ITEMS]);
    for (const it of d.items) {
      expect(it.step).toBe("notify_relative");
      expect(it.p).toBeGreaterThanOrEqual(DIAL.tau);
      const t = minutes(it.state.local_time);
      expect(it.state.situation === "admitted" || (t >= 7 * 60 && t < 22 * 60)).toBe(true);
    }
  });

  test("deck-02 and deck-03: 40 calibration items each, two per p decile for every step", () => {
    const steps = { "deck-02": ["overnight_bag", "pet_care"], "deck-03": ["hotel_for_relative", "school_pickup"] } as const;
    for (const d of decks.slice(1)) {
      expect([d.purpose, d.items.length]).toEqual(["calibration", 2 * CALIBRATION_PER_STEP]);
      expect([...new Set(d.items.map((i) => i.step))].sort()).toEqual([...steps[d.deck_id as keyof typeof steps]]);
      for (const step of steps[d.deck_id as keyof typeof steps]) {
        const deciles = d.items.filter((i) => i.step === step).map((i) => Math.floor(i.p * 10));
        expect(deciles.sort((a, b) => a - b)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9]);
      }
    }
    expect(decks.reduce((n, d) => n + d.items.length, 0)).toBe(150);
  });

  test("every item is a question the desk asks Jev: code never decides its step not_needed (§3.3)", () => {
    // §3.3 written out here (no src/desk import): code decides a step not_needed when plan.md's need for it is off,
    // and school_pickup on weekends; Jev is asked only about the rest.
    const open = (step: StepId, s: JevState): boolean => {
      const weekend = s.weekday === "Sat" || s.weekday === "Sun";
      if (step === "notify_relative") return s.notify.length > 0 && s.place !== null;
      if (step === "pet_care") return s.needs.pet_care_by !== null;
      if (step === "overnight_bag") return s.needs.overnight_bag && s.place !== null;
      if (step === "school_pickup") return s.needs.school_pickup_by !== null && !weekend;
      if (step === "hotel_for_relative") return s.needs.hotel_for !== null;
      return false;
    };
    for (const d of decks) for (const it of d.items) expect({ item: it.item_id, step: it.step, open: open(it.step, it.state) }).toEqual({ item: it.item_id, step: it.step, open: true });
    // Every situation and, for the steps that allow them, weekend nights still appear: the states are varied.
    const cal = decks.slice(1).flatMap((d) => d.items);
    expect(new Set(cal.map((i) => i.state.situation)).size).toBe(5);
    expect(cal.some((i) => i.step !== "school_pickup" && (i.state.weekday === "Sat" || i.state.weekday === "Sun"))).toBe(true);
  });

  test("labeling is blind: item order says nothing about p", () => {
    for (const d of decks.slice(1)) {
      const ps = d.items.map((i) => i.p);
      expect(ps).not.toEqual([...ps].sort((a, b) => a - b));
      expect(ps).not.toEqual([...ps].sort((a, b) => b - a));
    }
  });

  test("labels-synthetic: marked synthetic, valid desk_in.labels bodies, one label per item; deck-01 sits exactly at graduation", () => {
    expect([labels.banner.startsWith("SYNTHETIC: fictional people."), labels.synthetic]).toEqual([true, true]);
    for (const [i, l] of labels.labels.entries()) {
      expect(validate(BODY_SCHEMAS.desk_in.labels, l)).toEqual([]);
      expect(l.labels.map((x) => x.item_id)).toEqual(decks[i]!.items.map((it) => it.item_id));
    }
    const yes = labels.labels[0]!.labels.filter((x) => x.label === "yes").length;
    expect(yes).toBe(SYNTHETIC_GRADUATION_YES);
    expect(wilsonLowerBound(yes, GRADUATION_ITEMS)).toBeGreaterThanOrEqual(DIAL.target);
    expect(wilsonLowerBound(yes - 1, GRADUATION_ITEMS)).toBeLessThan(DIAL.target);
  });
});

describe("scenarios", () => {
  const seed = loadDemoSeed();
  const plans = new Map<number, string>(seed.files.find((f) => f.path === "plan.md")!.versions.map((v, i) => [i + 1, v.content]));
  plans.set(plans.size + 1, seed.edits.find((e) => e.edit_id === "ada_first_tonight")!.content);
  const files = readdirSync(join(DEMO_DIR, "scenarios")).filter((f) => f.endsWith(".json"));

  test("each is a valid needs body for the Demo Family", () => {
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      const n = read<NeedsBody>(`scenarios/${f}`);
      expect({ f, issues: [...validate(BODY_SCHEMAS.glass_out.needs, n), ...domainIssues(BODY_SCHEMAS.glass_out.needs, n, domains)] }).toEqual({ f, issues: [] });
    }
  });

  test("each is what the glass compiles from plan.md at its version: order, notify, place, needs, allow_auto", () => {
    for (const f of files) {
      const n = read<NeedsBody>(`scenarios/${f}`);
      const p = parsePlanMd(plans.get(n.plan_version)!);
      expect({ f, on_call: n.on_call, notify: n.notify, place: n.place, needs: n.needs, allow_auto: n.allow_auto }).toEqual({
        f,
        on_call: p.on_call.map((o) => o.role),
        notify: p.notify,
        place: p.places.er ?? null,
        needs: p.needs,
        allow_auto: family.allow_auto.filter((s) => p.allow_auto.includes(s)),
      });
      expect(f.startsWith(n.weekday.toLowerCase())).toBe(true);
      expect(f).toContain(n.local_time.replace(":", ""));
    }
  });
});
