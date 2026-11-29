/**
 * The tabletop batch (BUILD_SPEC §3.3 label budget, §5 W3 "Now"): nights the family has not had, so the dial can be
 * calibrated before it has to decide one for real.
 *
 *   write  Claude writes up to 200 JevStates for one family config (its roles and places only), in batches. Each
 *          state is validated against the deck item schema and the family's domains, and duplicates are dropped. The
 *          file is synthetic: the nights are made up, which is the point of a tabletop.
 *   judge  Jev answers the desk's own incident questions for each state (fanout), and the states become label decks:
 *          a graduation deck for notify_relative (items with p ≥ τ, where graduation is counted) and calibration decks
 *          stratified by p for the other judged steps. p_source is "jev" only when every answer came from a live Jev
 *          model; fixtures give p_source "synthetic", and such labels never graduate a step.
 */
import { createHash } from "node:crypto";
import { extract } from "../partners/anthropic.ts";
import { BODY_SCHEMAS, DIAL, SITUATIONS, V, WEEKDAYS, domainIssues, type DeckBody, type DeckItem, type DeskConfig, type JevPort, type JevState, type JsonSchema, type StepId } from "../shared/contracts.ts";
import { domainsOf } from "./config.ts";
import { hashOf, incidentQuestions, jevContent, readIncident, uncertainSteps, type JevStep } from "./questions.ts";

export const TABLETOP_MAX = 200;
const BATCH = 25;
export const TABLETOP_MODEL = "claude-haiku-5-5";

export interface ScenarioFile {
  v: 1;
  synthetic: true;
  about: string;
  namespace: string;
  model: string;
  generated_at: string;
  cost_usd: number;
  calls: number;
  rejected: number;
  /** Batches dropped whole (their tool input failed the schema); their cost is on the ledger, not in cost_usd. */
  failed_batches: string[];
  scenarios: JevState[];
}

const STATE_SCHEMA = (BODY_SCHEMAS.desk_out.deck.properties!.items!.items!.properties!.state as JsonSchema)!;

/** Strip the contracts' own keywords (x-domain) so the tool schema is plain JSON Schema. */
function plain(s: JsonSchema): JsonSchema {
  return JSON.parse(JSON.stringify(s), (k, v) => (k === "x-domain" ? undefined : v)) as JsonSchema;
}

function prompt(config: DeskConfig, n: number, seen: number): string {
  const roles = config.roles.map((r) => `${r.role}${r.on_call ? " (on call)" : " (notify only)"}${r.can.length ? `, can do: ${r.can.join(", ")}` : ""}`).join("; ");
  return [
    `Write ${n} different nights for a family emergency tabletop exercise. Each night is one JSON state in the tool's schema.`,
    `Family roles: ${roles}. The owner is ${config.owner}. Places: ${config.places.map((p) => `${p.id} (${p.kind})`).join(", ")}.`,
    `situation is one of ${SITUATIONS.join(", ")}; weekday one of ${WEEKDAYS.join(", ")}; local_time HH:MM (24 h), mostly at night but some by day.`,
    "on_call lists on-call roles in tonight's order (1 to 3 of them); notify lists roles to tell (often the notify-only relative, sometimes none).",
    "needs: pet_care_by and school_pickup_by are HH:MM or null; overnight_bag, pharmacy_tonight and parking are true or false; hotel_for is a role or null.",
    "Make the hard calls genuinely uncertain: whether to wake a relative tonight, whether an overnight stay is likely, whether someone else must do pets or school pickup, whether a relative needs a hotel.",
    `Vary everything. Do not repeat a night${seen ? ` (${seen} were written already)` : ""}. No names, only the role ids.`,
  ].join("\n");
}

/** The model call (live: Claude through the gateway; tests: a fake). */
export type Writer = (prompt: string, schema: JsonSchema, label: string) => Promise<{ scenarios: unknown[]; costUsd: number }>;
export const claudeWriter: Writer = async (p, schema, label) => {
  const r = await extract<{ scenarios: unknown[] }>({ model: TABLETOP_MODEL, prompt: p, schema, toolName: "record_nights", maxTokens: 8000, actor: "desk-tabletop", label });
  return { scenarios: Array.isArray(r.data.scenarios) ? r.data.scenarios : [], costUsd: r.costUsd };
};

/** Claude writes up to `n` validated, distinct states for `config`, in batches of 25. */
export async function writeScenarios(config: DeskConfig, n: number, write: Writer = claudeWriter, now: () => Date = () => new Date()): Promise<ScenarioFile> {
  const want = Math.min(n, TABLETOP_MAX);
  // maxItems is generous: the model sometimes writes a few more than asked, and the extras are simply not kept.
  const schema = plain({ type: "object", properties: { scenarios: { type: "array", items: STATE_SCHEMA, maxItems: BATCH * 2 } }, required: ["scenarios"], additionalProperties: false });
  const keep = new Map<string, JevState>();
  let cost = 0;
  let calls = 0;
  let rejected = 0;
  const failed: string[] = [];
  for (let round = 0; keep.size < want && round < Math.ceil(want / BATCH) + 2; round++) {
    calls++;
    let r: Awaited<ReturnType<Writer>>;
    try {
      r = await write(prompt(config, Math.min(BATCH, want - keep.size), keep.size), schema, `tabletop batch ${round + 1}`);
    } catch (err) {
      // A batch whose tool input fails the schema is dropped whole (its cost is on the ledger row); the next batch runs.
      failed.push((err as Error).message.slice(0, 160));
      continue;
    }
    cost += r.costUsd;
    for (const s of r.scenarios) {
      const state = validState(s, config);
      if (!state) rejected++;
      else if (keep.size < want) keep.set(hashOf(state), state);
    }
  }
  return {
    v: 1,
    synthetic: true,
    about: "Made-up nights for a tabletop exercise, written by Claude and checked by code. Not real incidents.",
    namespace: config.namespace,
    model: TABLETOP_MODEL,
    generated_at: now().toISOString(),
    cost_usd: Number(cost.toFixed(6)),
    calls,
    rejected,
    failed_batches: failed,
    scenarios: [...keep.values()],
  };
}

/** A state from the model, or null: it must pass the deck item schema and name only the family's roles and places. */
export function validState(raw: unknown, config: DeskConfig): JevState | null {
  const item = { deck_id: "deck-99", purpose: "calibration", namespace: config.namespace, p_source: "synthetic", items: [{ item_id: "i-99-001", step: "notify_relative", p: 0.5, source: "tabletop", state: raw }] };
  if (!V.deck.check(item).ok) return null;
  const s = raw as JevState;
  if (domainIssues(STATE_SCHEMA, s, domainsOf(config)).length) return null;
  if (s.on_call.some((r) => !config.roles.find((x) => x.role === r)?.on_call) || new Set(s.on_call).size !== s.on_call.length) return null;
  return s;
}

/** Which deck an item belongs to: graduation is counted on notify_relative items with p ≥ τ. */
const GRADUATION_STEP: StepId = "notify_relative";
export const DECK_SIZES = { graduation: 70, calibration: 40 } as const;

/**
 * Judge every state with the desk's own incident questions, one Jev call per state (the state Jev sees is exactly the
 * item's, so a labeler judges what Jev judged, and each call has its own fixture key), and build the label decks.
 * Calibration items are stratified by p: the same number from each of the five p bands, as far as they go.
 */
export async function judgeScenarios(file: ScenarioFile, config: DeskConfig, jev: JevPort, firstDeck = 11, concurrency = 4): Promise<{ decks: DeckBody[]; p_source: "jev" | "synthetic"; models: string[]; cost_usd: number; calls: number }> {
  const states = file.scenarios.map((s) => ({ s, steps: uncertainSteps(needsOf(s), config) })).filter((x) => x.steps.length > 0);
  const judged: Array<{ step: JevStep; p: number; state: JevState }> = [];
  const models = new Set<string>();
  let cost = 0;
  let next = 0;
  const worker = async () => {
    while (next < states.length) {
      const { s, steps } = states[next++]!;
      const j = await jev.judge(jevContent(s), incidentQuestions(s, steps)!, { shuffle: false, orders: 1, actor: "desk-tabletop", label: "tabletop judge" });
      models.add(j.model);
      cost += j.costUsd;
      const reading = readIncident(j.answers as Parameters<typeof readIncident>[0], steps);
      for (const step of steps) judged.push({ step, p: reading.p[step]!, state: s });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, states.length) }, worker));
  const live = models.size > 0 && [...models].every((m) => m !== "fixtures");
  const p_source = live ? "jev" : "synthetic";
  const deck = (n: number, purpose: DeckBody["purpose"], picked: typeof judged): DeckBody => {
    const tag = String(n).padStart(2, "0");
    return { deck_id: `deck-${tag}`, purpose, namespace: file.namespace, p_source, items: picked.map((j, i): DeckItem => ({ item_id: `i-${tag}-${String(i + 1).padStart(3, "0")}`, step: j.step, p: round4(j.p), source: "tabletop", state: j.state })) };
  };
  const ordered = [...judged].sort((a, b) => key(a).localeCompare(key(b)));
  const grad = ordered.filter((j) => j.step === GRADUATION_STEP && j.p >= DIAL.tau).slice(0, DECK_SIZES.graduation);
  const others = stratify(ordered.filter((j) => j.step !== GRADUATION_STEP), DECK_SIZES.calibration * 2);
  const decks = [deck(firstDeck, "graduation", grad), deck(firstDeck + 1, "calibration", others.slice(0, DECK_SIZES.calibration)), deck(firstDeck + 2, "calibration", others.slice(DECK_SIZES.calibration))].filter((d) => d.items.length > 0);
  return { decks, p_source, models: [...models], cost_usd: Number(cost.toFixed(6)), calls: states.length };
}

/** The NeedsBody parts of a state that plan facts read (uncertainSteps), with everything else neutral. */
function needsOf(s: JevState) {
  return { playbook_hint: s.situation, local_time: s.local_time, weekday: s.weekday, on_call: s.on_call, notify: s.notify, place: s.place, needs: s.needs, allow_auto: [], plan_version: 0 };
}

/** Up to `n` items, round-robin over the five p bands [0, .2), [.2, .4), …, so every band is labeled. */
function stratify<T extends { p: number; state: JevState; step: string }>(xs: readonly T[], n: number): T[] {
  const bands: T[][] = [[], [], [], [], []];
  for (const x of xs) bands[Math.min(4, Math.floor(x.p * 5))]!.push(x);
  const out: T[] = [];
  for (let i = 0; out.length < n && bands.some((b) => b.length > i); i++) for (const b of bands) if (b[i] && out.length < n) out.push(b[i]!);
  return out;
}
const key = (x: { state: JevState; step: string }) => createHash("sha256").update(`${x.step}|${hashOf(x.state)}`).digest("hex");
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
