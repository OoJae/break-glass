/**
 * JevPort backends (BUILD_SPEC §4.4).
 *   live      src/partners/jev.ts judge()/fanout() through the gateway. With `record`, each answer set is written to
 *             <fixturesDir>/<state_hash:16>-<spec_hash:16>.json (synthetic: false, the live model id).
 *   fixtures  loads that file by key. A missing key gets deterministic synthetic answers with model "fixtures"; every
 *             metric computed from them is synthetic. A file marked synthetic always answers as model "fixtures".
 * Keys: state_hash = sha256(stableStringify(state)), spec_hash = sha256(stableStringify(questions)).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledger } from "../core/ledger.ts";
import {
  JevShapeError,
  fanout as liveFanout,
  judge as liveJudge,
  scoreConfidence,
  type Answer,
  type Answers,
  type Content,
  type FanoutItem,
  type FanoutOptions,
  type FanoutResult,
  type JudgeOptions,
  type Judgment,
  type QuestionSet,
  type QuestionSpec,
} from "../partners/jev.ts";
import type { JevBackend, JevPort } from "../shared/contracts.ts";
import { hashOf } from "./questions.ts";

export const FIXTURE_MODEL = "fixtures";

export interface JevFixture {
  v: 1;
  state_hash: string;
  spec_hash: string;
  /** The model that answered: a live jev-… id, or "fixtures" for made-up answers. */
  model: string;
  /** true: made up, never shown as a measurement. false: a recorded live answer. */
  synthetic: boolean;
  recorded_at: string;
  usage: { inputTokens: number; outputTokens: number };
  answers: Record<string, Answer>;
}

export function fixtureKey(state: Content, questions: QuestionSet): { state_hash: string; spec_hash: string; file: string } {
  const state_hash = hashOf(state);
  const spec_hash = hashOf(questions);
  return { state_hash, spec_hash, file: `${state_hash.slice(0, 16)}-${spec_hash.slice(0, 16)}.json` };
}

export function createJev(backend: JevBackend, opts: { fixturesDir?: string; record?: boolean } = {}): JevPort {
  if (opts.record && !opts.fixturesDir) throw new RangeError("createJev: record needs fixturesDir");
  return backend === "live" ? liveJev(opts) : fixtureJev(opts.fixturesDir ?? null);
}

// ---------------------------------------------------------------------------------------------
// live
// ---------------------------------------------------------------------------------------------

function liveJev(opts: { fixturesDir?: string; record?: boolean }): JevPort {
  const save = (state: Content, questions: QuestionSet, answers: Record<string, Answer>, model: string, usage: JevFixture["usage"]) => {
    if (!opts.record || !opts.fixturesDir) return;
    const key = fixtureKey(state, questions);
    const fx: JevFixture = { v: 1, state_hash: key.state_hash, spec_hash: key.spec_hash, model, synthetic: false, recorded_at: new Date().toISOString(), usage, answers };
    mkdirSync(opts.fixturesDir, { recursive: true });
    writeFileSync(join(opts.fixturesDir, key.file), `${JSON.stringify(fx, null, 2)}\n`);
  };
  return {
    backend: "live",
    async judge(state, questions, o) {
      const j = await liveJudge(state, questions, o);
      save(state, questions, j.answers as unknown as Record<string, Answer>, j.model, j.usage);
      return j;
    },
    async fanout(state, items, questionsFor, o) {
      const r = await liveFanout(state, items, questionsFor, o);
      // Usage is billed per request, not per item, so a fanout recording carries none.
      const model = r.models[0];
      if (model) for (const it of r.items) save(state, questionsFor(it.item, it.index), it.answers as unknown as Record<string, Answer>, model, { inputTokens: 0, outputTokens: 0 });
      return r;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

function fixtureJev(dir: string | null): JevPort {
  const answer = (state: Content, questions: QuestionSet): { answers: Record<string, Answer>; model: string; usage: JevFixture["usage"]; recorded: boolean } => {
    const key = fixtureKey(state, questions);
    const fx = dir ? readFixture(join(dir, key.file)) : null;
    if (fx) {
      checkFixture(fx, questions, key.file);
      return { answers: fx.answers, model: fx.synthetic ? FIXTURE_MODEL : fx.model, usage: fx.usage, recorded: true };
    }
    return { answers: syntheticAnswers(key.state_hash, key.spec_hash, questions), model: FIXTURE_MODEL, usage: { inputTokens: 0, outputTokens: 0 }, recorded: false };
  };
  const judge = async <Q extends QuestionSet>(state: Content, questions: Q, o: JudgeOptions<Q> = {}): Promise<Judgment<Q>> => {
    const t0 = performance.now();
    const a = answer(state, questions);
    const answers = a.answers as unknown as Answers<Q>;
    const decision = o.decide?.(answers);
    const row = ledger().record({
      kind: "judgment",
      actor: o.actor ?? "jev",
      provider: "jev-fixtures",
      endpoint: "fixtures",
      status: 200,
      ms: performance.now() - t0,
      summary: `${o.label ?? "judge"} (fixtures: ${a.model === FIXTURE_MODEL ? (a.recorded ? "synthetic file" : "synthetic, generated") : "recorded live"}): ${Object.keys(questions).length} questions${decision ? ` → ${decision}` : ""}`.slice(0, 240),
      data: { model: a.model, synthetic: a.model === FIXTURE_MODEL, stateSha: hashOf(state).slice(0, 16), decision },
    });
    return { answers, model: a.model, usage: a.usage, costUsd: 0, ms: performance.now() - t0, ...(decision !== undefined ? { decision } : {}), ledgerId: row.id };
  };
  return {
    backend: "fixtures",
    judge,
    async fanout<T, Q extends QuestionSet>(state: Content, items: readonly T[], questionsFor: (item: T, index: number) => Q, o: FanoutOptions<T, Q> = {}): Promise<FanoutResult<T, Q>> {
      const t0 = performance.now();
      const out: FanoutItem<T, Q>[] = [];
      const models = new Set<string>();
      for (const [index, item] of items.entries()) {
        const a = answer(state, questionsFor(item, index));
        models.add(a.model);
        const answers = a.answers as unknown as Answers<Q>;
        const decision = o.decide?.(answers, item, index);
        out.push({ item, index, answers, ...(decision !== undefined ? { decision } : {}) });
      }
      return { items: out, requests: 0, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, ms: performance.now() - t0, models: [...models] };
    },
  };
}

function readFixture(path: string): JevFixture | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  return JSON.parse(text) as JevFixture;
}

/** A fixture must answer exactly the questions asked, with the right types: a stale file is loud, not silently used. */
function checkFixture(fx: JevFixture, questions: QuestionSet, file: string): void {
  for (const [name, spec] of Object.entries(questions)) {
    const a = fx.answers[name];
    if (!a || a.type !== spec.type) throw new JevShapeError(`fixture ${file}: answer "${name}" missing or not a ${spec.type}`);
  }
  const extra = Object.keys(fx.answers).filter((k) => !Object.hasOwn(questions, k));
  if (extra.length) throw new JevShapeError(`fixture ${file}: answers for questions not asked: ${extra.join(", ")}`);
}

/** Deterministic made-up answers: each draw is the sha256 of (state, spec, question, i) mapped to [0, 1). */
export function syntheticAnswers(stateHash: string, specHash: string, questions: QuestionSet): Record<string, Answer> {
  const out: Record<string, Answer> = {};
  for (const [name, spec] of Object.entries(questions)) out[name] = synthetic(spec, (i) => unit(`${stateHash}|${specHash}|${name}|${i}`));
  return out;
}

function synthetic(spec: QuestionSpec, u: (i: number) => number): Answer {
  const dist = (n: number) => {
    const w = Array.from({ length: n }, (_, i) => u(i) + 0.05);
    const t = w.reduce((a, b) => a + b, 0);
    return w.map((x) => x / t);
  };
  switch (spec.type) {
    case "noul":
      return { type: "noul", p: u(0) };
    case "choice": {
      const probs = dist(spec.options.length);
      const best = probs.indexOf(Math.max(...probs));
      return { type: "choice", choice: spec.options[best]!, p: probs[best]!, probabilities: Object.fromEntries(spec.options.map((k, i) => [k, probs[i]!])), orders: 1, orderSpread: 0 };
    }
    case "score": {
      const probs = dist(spec.levels.length);
      return { type: "score", score: probs.reduce((s, p, i) => s + p * i, 0), probabilities: probs, mode: probs.indexOf(Math.max(...probs)), confidence: scoreConfidence(probs) };
    }
    case "box":
      return { type: "box", box: { top: 0.25, bottom: 0.75, left: 0.25, right: 0.75 }, confidence: null };
  }
}

function unit(s: string): number {
  return createHash("sha256").update(s).digest().readUInt32LE(0) / 4294967296;
}
