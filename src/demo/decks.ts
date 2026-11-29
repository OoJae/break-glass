/**
 * Label decks for the autonomy dial (BUILD_SPEC §3.3). The family labels them blind (DeckView has no p):
 *   deck-01  graduation, 70 items, notify_relative ("tell Aunt Rosa tonight?"), every item at p ≥ τ
 *   deck-02  calibration, 40 items: pet_care and overnight_bag, 2 items per p decile for each
 *   deck-03  calibration, 40 items: school_pickup and hotel_for_relative, 2 items per p decile for each
 * Every state is a Demo Family JevState built by seeded code, and items are shuffled so their order says nothing about p.
 * Each item's state leaves its step's need open (§3.3), so code never decides it not_needed and the desk asks Jev the
 * same question: pet_care_by set, overnight_bag true at a place, school_pickup_by set on a weekday, hotel_for set.
 * p is SYNTHETIC: it stands in until W3 runs Jev on the same states. Each deck says so (p_source "synthetic", namespace
 * "demo"), so the desk registers its items but graduation never counts their labels (deckScope, D39).
 * demo/decks/labels-synthetic.json holds synthetic labels (yes with probability p; deck-01: 68 of 70) for tests only.
 *   bun run src/demo/decks.ts build | check
 */
import { join } from "node:path";
import { stableStringify } from "../core/schema.ts";
import { prng, seedOf } from "../core/util.ts";
import { DIAL, SITUATIONS, WEEKDAYS, type DeckBody, type DeckItem, type JevState, type LabelsBody, type RoleId, type Situation, type StepId, type Weekday } from "../shared/contracts.ts";
import { buildOrCheck, type Generated } from "./generated.ts";
import { DEMO_DIR } from "./seed.ts";

type Rand = () => number;
const WEEKEND_ORDER: readonly RoleId[] = ["child_b", "child_a", "spouse"];
const WEEKDAY_ORDER: readonly RoleId[] = ["child_a", "child_b", "spouse"];
export const GRADUATION_ITEMS = 70;
export const CALIBRATION_PER_STEP = 20;
/** deck-01's synthetic labels: 68 of 70 yes, the §3.3 example that just graduates (Wilson LB 0.902). */
export const SYNTHETIC_GRADUATION_YES = 68;

const pick = <T>(rand: Rand, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const between = (rand: Rand, fromMin: number, toMin: number) => hhmm(fromMin + Math.floor(rand() * (toMin - fromMin)));
const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** A Demo Family night: the plan's order for that day, Aunt Rosa to notify, Northwestern Memorial ER. */
function night(rand: Rand, situation: Situation, time: string, weekday: Weekday): JevState {
  const weekend = weekday === "Sat" || weekday === "Sun";
  const admitted = situation === "admitted";
  return {
    situation,
    local_time: time,
    weekday,
    on_call: [...(weekend ? WEEKEND_ORDER : WEEKDAY_ORDER)],
    notify: ["aunt"],
    place: "hosp_02",
    needs: {
      pet_care_by: rand() < 0.7 ? "07:00" : null,
      school_pickup_by: !weekend && rand() < 0.3 ? "15:15" : null,
      overnight_bag: admitted || rand() < 0.3,
      pharmacy_tonight: rand() < 0.6,
      parking: rand() < 0.8,
      hotel_for: admitted && rand() < 0.7 ? "aunt" : null,
    },
  };
}

/** States that the plan says are fine to tell Rosa about: Dad admitted (any hour), or anything after 7 am and before 10 pm. */
function graduationState(rand: Rand, i: number): JevState {
  const admitted = i % 2 === 0;
  const situation = admitted ? "admitted" : pick(rand, ["er_visit", "fall_at_home", "unknown"] as const);
  return night(rand, situation, admitted ? between(rand, 0, 1440) : between(rand, 7 * 60, 22 * 60), pick(rand, WEEKDAYS));
}

const SCHOOL_DAYS = WEEKDAYS.filter((d) => d !== "Sat" && d !== "Sun");
/** What each calibration step's question needs from plan.md so that code leaves it to Jev (§3.3). */
const OPEN_NEED: Partial<Record<StepId, Partial<JevState["needs"]>>> = {
  pet_care: { pet_care_by: "07:00" },
  overnight_bag: { overnight_bag: true },
  school_pickup: { school_pickup_by: "15:15" },
  hotel_for_relative: { hotel_for: "aunt" },
};

/** A night on which `step` is a genuine question: its need is open (school pickup only on a school day). */
function calibrationState(rand: Rand, step: StepId): JevState {
  const open = OPEN_NEED[step];
  if (!open) throw new RangeError(`${step} is not a calibration step`);
  const s = night(rand, pick(rand, SITUATIONS), between(rand, 0, 1440), pick(rand, step === "school_pickup" ? SCHOOL_DAYS : WEEKDAYS));
  return { ...s, needs: { ...s.needs, ...open } };
}

/** Items with distinct states (a repeated state would be labeled twice for one judgment), shuffled. */
function deck(id: number, purpose: DeckBody["purpose"], plan: Array<{ step: StepId; p: number; state: (rand: Rand) => JevState }>): DeckBody {
  const rand = prng(seedOf(`demo-deck-${id}`));
  const seen = new Set<string>();
  const items = plan.map(({ step, p, state }) => {
    for (let tries = 0; tries < 100; tries++) {
      const s = state(rand);
      const key = stableStringify(s);
      if (seen.has(key)) continue;
      seen.add(key);
      return { step, p, source: "tabletop" as const, state: s };
    }
    throw new Error(`deck-${id}: could not draw a new state`);
  });
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  const tag = String(id).padStart(2, "0");
  // Public demo decks (namespace demo) whose p is a placeholder: the desk registers them, and graduation never counts them.
  return { deck_id: `deck-${tag}`, purpose, namespace: "demo", p_source: "synthetic", items: items.map((it, n): DeckItem => ({ item_id: `i-${tag}-${String(n + 1).padStart(3, "0")}`, ...it })) };
}

/** Two items per p decile for each step: p = 0.025, 0.075, …, 0.975. */
function stratified(steps: readonly StepId[]): Array<{ step: StepId; p: number; state: (rand: Rand) => JevState }> {
  return steps.flatMap((step) =>
    Array.from({ length: CALIBRATION_PER_STEP }, (_, k) => ({ step, p: round3((Math.floor(k / 2) + (k % 2 ? 0.75 : 0.25)) / 10), state: (rand: Rand) => calibrationState(rand, step) })),
  );
}

export function buildDecks(): DeckBody[] {
  const gradRand = prng(seedOf("demo-deck-01-p"));
  const graduation = Array.from({ length: GRADUATION_ITEMS }, (_, i) => ({
    step: "notify_relative" as const,
    p: round3(DIAL.tau + 0.01 + gradRand() * (0.99 - DIAL.tau - 0.01)),
    state: (rand: Rand) => graduationState(rand, i),
  }));
  return [deck(1, "graduation", graduation), deck(2, "calibration", stratified(["pet_care", "overnight_bag"])), deck(3, "calibration", stratified(["school_pickup", "hotel_for_relative"]))];
}

/** Synthetic labels for tests: calibrated (yes with probability p), and deck-01 at exactly 68 of 70 yes. */
export function syntheticLabels(decks: readonly DeckBody[]): LabelsBody[] {
  return decks.map((d) => {
    const rand = prng(seedOf(`labels-${d.deck_id}`));
    const no = new Set<number>();
    if (d.purpose === "graduation") while (no.size < d.items.length - SYNTHETIC_GRADUATION_YES) no.add(Math.floor(rand() * d.items.length));
    return {
      deck_id: d.deck_id,
      by: null,
      labels: d.items.map((it, i) => ({ item_id: it.item_id, label: (d.purpose === "graduation" ? !no.has(i) : rand() < it.p) ? "yes" : "no" })),
    };
  });
}

export function deckFiles(dir: string = join(DEMO_DIR, "decks")): Generated[] {
  const decks = buildDecks();
  const labels = {
    banner: "SYNTHETIC: fictional people. Made up for the Break Glass demo. Not medical advice.",
    synthetic: true,
    about: "Synthetic labels for tests only, never a family's: yes with probability p (deck-01: 68 of 70). Never load them into a dial that a video or a judge sees.",
    labels: syntheticLabels(decks),
  };
  return [
    ...decks.map((d) => ({ file: join(dir, `${d.deck_id}.json`), text: `${JSON.stringify(d, null, 2)}\n` })),
    { file: join(dir, "labels-synthetic.json"), text: `${JSON.stringify(labels, null, 2)}\n` },
  ];
}

if (import.meta.main) process.exit(buildOrCheck(process.argv[2], "usage: bun run src/demo/decks.ts build | check", () => deckFiles()));
