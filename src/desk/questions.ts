/**
 * The desk's one Jev call per incident (BUILD_SPEC §3.3). The state is exactly jevStateOf(session, needs); the questions
 * are only the genuinely uncertain calls, plus the playbook (asked in three option orders: a seeded shuffle, its
 * reverse, and a rotation), "none fits" and urgency. Plan facts never reach Jev: a step code can decide is not asked.
 */
import { createHash } from "node:crypto";
import { stableStringify } from "../core/schema.ts";
import { choice, noul, score, seededShuffle, type Answer, type ChoiceAnswer, type Content, type QuestionSet } from "../partners/jev.ts";
import { PLAYBOOKS, STEPS, type DeskConfig, type JevState, type NeedsBody, type Playbook, type StepId } from "../shared/contracts.ts";
import { notNeeded, placeOf } from "./facts.ts";

/** Steps with a Jev noul (STEPS[step].noul). Which of them are asked tonight depends on plan facts. */
export const JEV_STEPS = ["notify_relative", "overnight_bag", "pet_care", "school_pickup", "hotel_for_relative"] as const satisfies readonly StepId[];
export type JevStep = (typeof JEV_STEPS)[number];

const NOULS: Readonly<Record<JevStep, { instructions: string; yes: string; no: string }>> = {
  notify_relative: {
    instructions: "Should the relatives in `notify` (they are not on call) be told about tonight's emergency tonight, rather than in the morning?",
    yes: "Tell them tonight: they would want to know now, or may need to act tonight.",
    no: "It can wait until morning: nothing is needed from them, and waking them adds worry.",
  },
  overnight_bag: {
    instructions: "Is the patient likely to stay overnight at the place in `place`, so that someone should bring an overnight bag?",
    yes: "An overnight stay is likely.",
    no: "They will likely be home tonight.",
  },
  pet_care: {
    instructions: "Will someone who is not on-call #1 need to look after the pets by `needs.pet_care_by`?",
    yes: "The on-call people will still be busy at that time, so someone else is needed.",
    no: "The on-call people can manage the pets themselves.",
  },
  school_pickup: {
    instructions: "Will someone who is not on-call #1 need to do school pickup by `needs.school_pickup_by` today?",
    yes: "The on-call people will still be busy at pickup time.",
    no: "The on-call people can do pickup themselves.",
  },
  hotel_for_relative: {
    instructions: "Will the relative in `needs.hotel_for` need a hotel near the hospital tonight?",
    yes: "They are travelling in and will need somewhere to sleep near the hospital.",
    no: "They can go home or stay with family.",
  },
};

const PLAYBOOK_TEXT: Readonly<Record<Playbook, string>> = {
  er_visit: "An ER visit: seen in the emergency room, likely home within hours.",
  admitted: "Admitted: staying in the hospital at least one night.",
  fall_at_home: "A fall at home: help is needed at the house, maybe no hospital.",
  power_outage: "A power outage: medicine or equipment at home is at risk.",
};

export const PLAYBOOK_ORDERS = ["playbook_a", "playbook_b", "playbook_c"] as const;
const URGENCY_LEVELS = ["Routine: it can wait until morning.", "Needs attention today.", "Needs attention within a few hours.", "Needs attention within the hour.", "Needs attention right now."];

/** The Jev steps plan facts leave open tonight, in JEV_STEPS order. */
export function uncertainSteps(needs: NeedsBody, config: DeskConfig): JevStep[] {
  const place = placeOf(needs, config);
  return JEV_STEPS.filter((s) => !notNeeded(s, needs, place));
}

/** jevStateOf() as Jev content (an interface has no index signature, so it is spread into a plain object). */
export function jevContent(state: JevState): Content {
  return { ...state };
}

/** sha256(stableStringify(x)): the state_hash and spec_hash of the judgment log. */
export function hashOf(x: unknown): string {
  return createHash("sha256").update(stableStringify(x)).digest("hex");
}

/** The question set for one incident, or null when no step needs Jev (then no call is made). Send with shuffle: false. */
export function incidentQuestions(state: JevState, steps: readonly JevStep[]): QuestionSet | null {
  if (steps.length === 0) return null;
  const q: Record<string, QuestionSet[string]> = {};
  for (const s of steps) q[STEPS[s].noul!] = noul(NOULS[s].instructions, { true: NOULS[s].yes, false: NOULS[s].no });
  const a = seededShuffle(PLAYBOOKS, hashOf(state));
  const orders = [a, [...a].reverse(), [...a.slice(2), ...a.slice(0, 2)]];
  PLAYBOOK_ORDERS.forEach((name, i) => {
    q[name] = choice("Which playbook fits tonight's situation best?", Object.fromEntries(orders[i]!.map((k) => [k, PLAYBOOK_TEXT[k]])) as Record<Playbook, string>);
  });
  q.none_fits = noul("None of the four playbooks (ER visit, admitted, fall at home, power outage) fits tonight's situation.");
  q.urgency = score("How urgent is tonight for the family?", URGENCY_LEVELS);
  return q;
}

export interface IncidentReading {
  /** Jev's P(yes) per asked step. */
  p: Partial<Record<JevStep, number>>;
  playbook: { choice: Playbook; p: number; probabilities: Record<Playbook, number>; spread: number };
  none_fits: number;
  /** Expected urgency level, 0..4. */
  urgency: number;
}

/** Read one incident's answers: P(yes) per step, and the playbook averaged over its three orders. */
export function readIncident(answers: Readonly<Record<string, Answer>>, steps: readonly JevStep[]): IncidentReading {
  const p: Partial<Record<JevStep, number>> = {};
  for (const s of steps) p[s] = noulP(answers, STEPS[s].noul!);
  const dists = PLAYBOOK_ORDERS.map((name) => {
    const a = answers[name];
    if (a?.type !== "choice") throw new RangeError(`answer ${name} is not a choice`);
    return (a as ChoiceAnswer<Playbook>).probabilities;
  });
  const probabilities = Object.fromEntries(PLAYBOOKS.map((k) => [k, dists.reduce((t, d) => t + d[k], 0) / dists.length])) as Record<Playbook, number>;
  const best = PLAYBOOKS.reduce((b, k) => (probabilities[k] > probabilities[b] ? k : b), PLAYBOOKS[0]);
  const spread = Math.max(...PLAYBOOKS.map((k) => Math.max(...dists.map((d) => d[k])) - Math.min(...dists.map((d) => d[k]))));
  const urgency = answers.urgency;
  if (urgency?.type !== "score") throw new RangeError("answer urgency is not a score");
  return { p, playbook: { choice: best, p: probabilities[best], probabilities, spread }, none_fits: noulP(answers, "none_fits"), urgency: urgency.score };
}

function noulP(answers: Readonly<Record<string, Answer>>, name: string): number {
  const a = answers[name];
  if (a?.type !== "noul") throw new RangeError(`answer ${name} is not a noul`);
  return a.p;
}
