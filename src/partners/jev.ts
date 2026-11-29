/**
 * TypeSafe Jev ("System One") through the Sprites connector gateway (provider "typesafe").
 *
 * Jev makes judgments; code makes decisions. This module:
 *  - builds typed questions (noul / choice / score / box); each answer's type follows from its builder,
 *  - sends a whole question set in ONE `POST /v1/systemone` (the state is ingested once per request),
 *  - shuffles Choice options with a seeded PRNG (Jev leans toward the first option) and can ask two
 *    opposite orders in the same request and average them,
 *  - returns probabilities (not `confidence`), usage, cost, latency and the versioned model that answered,
 *  - writes one ledger row of kind "judgment" per request: the probabilities plus the decision code made.
 *
 * Spec: https://docs.typesafe.ai/api/system-one.md and https://api.typesafe.ai/openapi.json (0.2.0).
 * The gateway forwards only POST /v1/systemone and GET /v1/models. The Sprite holds no TypeSafe key.
 */
import { createHash } from "node:crypto";
import { call, GatewayError, hasProvider } from "../core/gateway.ts";
import { ledger } from "../core/ledger.ts";

export const JEV_PROVIDER = "typesafe";
/** Pinned version ID, never an alias: thresholds are tuned against one model version. */
export const JEV_MODEL = "jev-1.14.0";
/** $0.042 per million input tokens. Output tokens are free. */
export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
/** Per-request context: the state plus all questions (32k per question; 262k with the long-context header). */
export const JEV_CONTEXT_TOKENS = 64_000;

// ---------------------------------------------------------------------------------------------
// Wire types (OpenAPI 0.2.0)
// ---------------------------------------------------------------------------------------------

/** What Jev reads in `state`, `instructions` and `criteria` (OpenAPI `x-accepts: string | object | array`). */
export type Content = string | { readonly [key: string]: unknown } | readonly unknown[];

export interface ImageAsset {
  readonly type: "image";
  readonly format: "png" | "jpg" | "jpeg";
  readonly data_base64: string;
}

export interface BoxCoordinates {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export type WireQuestion =
  | { type: "noul"; instructions: Content; criteria?: { true?: Content; false?: Content } }
  | { type: "choice"; instructions: Content; criteria: Record<string, Content | null> }
  | { type: "score"; instructions: Content; criteria: Content[] }
  | { type: "box"; instructions: Content };

export interface SystemOneRequest {
  model: string;
  state: Content;
  questions: Record<string, WireQuestion>;
  assets?: Record<string, ImageAsset>;
}

export type WireAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | {
      type: "score";
      score: number;
      confidence: number;
      legend: Record<string, Content>;
      probabilities: Record<string, number>;
    }
  | { type: "box"; box: BoxCoordinates; confidence: number | null };

export interface SystemOneResponse {
  model: string;
  answers: Record<string, WireAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

export interface ModelMetadata {
  name: string;
  description: string;
  release_date: string;
}

/** The response did not match the documented schema. Never papered over: the caller paid for it, so it is loud. */
export class JevShapeError extends Error {
  override name = "JevShapeError";
}

// ---------------------------------------------------------------------------------------------
// Question builders
// ---------------------------------------------------------------------------------------------

export interface NoulSpec {
  readonly type: "noul";
  readonly instructions: Content;
  readonly criteria?: { readonly true?: Content; readonly false?: Content };
}
export interface ChoiceSpec<K extends string = string> {
  readonly type: "choice";
  readonly instructions: Content;
  readonly criteria: Readonly<Record<K, Content | null>>;
  /** Option names in the order you wrote them (used for tie-breaks; never sent in this order). */
  readonly options: readonly K[];
}
export interface ScoreSpec {
  readonly type: "score";
  readonly instructions: Content;
  /** Ordered rubric; the index is the score. Never shuffled. */
  readonly levels: readonly Content[];
}
export interface BoxSpec {
  readonly type: "box";
  readonly instructions: Content;
}
export type QuestionSpec = NoulSpec | ChoiceSpec | ScoreSpec | BoxSpec;
export type QuestionSet = { readonly [name: string]: QuestionSpec };

/** Yes/no question. The answer is P(yes); Noul answers carry no confidence. */
export function noul(instructions: Content, criteria?: { true?: Content; false?: Content }): NoulSpec {
  return criteria ? { type: "noul", instructions, criteria } : { type: "noul", instructions };
}

/**
 * One of N (1–255). Option names must not look like array indices ("1", "42"): JS objects put
 * integer-like keys first, so their order could not be shuffled. Jev also reads names better than numbers.
 */
export function choice<K extends string>(instructions: Content, criteria: Record<K, Content | null>): ChoiceSpec<K> {
  const options = Object.keys(criteria) as K[];
  if (options.length < 1 || options.length > 255) {
    throw new RangeError(`choice needs 1–255 options, got ${options.length}`);
  }
  const numeric = options.find((k) => /^(0|[1-9]\d*)$/.test(k));
  if (numeric !== undefined) {
    throw new TypeError(`choice option "${numeric}" is integer-like; use a name such as "opt_${numeric}"`);
  }
  return { type: "choice", instructions, criteria, options };
}

/** Ordered rubric of 1–10 levels; the answer is the expected level plus a probability per level. */
export function score(instructions: Content, levels: readonly Content[]): ScoreSpec {
  if (levels.length < 1 || levels.length > 10) throw new RangeError(`score needs 1–10 levels, got ${levels.length}`);
  return { type: "score", instructions, levels };
}

/** Bounding box in an image asset (jev-1.14; sends `TypeSafe-Danger-Zone-Images: true`). */
export function box(instructions: Content): BoxSpec {
  return { type: "box", instructions };
}

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

export interface NoulAnswer {
  readonly type: "noul";
  /** P(yes / the statement is true). */
  readonly p: number;
}
export interface ChoiceAnswer<K extends string = string> {
  readonly type: "choice";
  /** Argmax of `probabilities`; ties go to the option you wrote first. */
  readonly choice: K;
  /** P(choice): the number to threshold on. */
  readonly p: number;
  /** Probability per option, averaged over the orders asked; sums to about 1. */
  readonly probabilities: Readonly<Record<K, number>>;
  /** Option orders asked in this request (1, or 2 = a seeded shuffle and its reverse). */
  readonly orders: 1 | 2;
  /** max over options of |P(order 1) − P(order 2)|; 0 with one order. How much option order moved the answer. */
  readonly orderSpread: number;
}
export interface ScoreAnswer {
  readonly type: "score";
  /** Expected level, the sum of i·P(i) (the API's `score`). Compare it to thresholds; don't interpolate magnitudes. */
  readonly score: number;
  /** P(level i) at index i. */
  readonly probabilities: readonly number[];
  /** Most likely level. */
  readonly mode: number;
  /** TypeSafe's ordinal spread measure (see scoreConfidence). Low means the answer is split across distant levels. */
  readonly confidence: number;
}
export interface BoxAnswer {
  readonly type: "box";
  readonly box: BoxCoordinates;
  readonly confidence: number | null;
}
export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer | BoxAnswer;

export type AnswerOf<S extends QuestionSpec> =
  S extends ChoiceSpec<infer K>
    ? ChoiceAnswer<K>
    : S extends NoulSpec
      ? NoulAnswer
      : S extends ScoreSpec
        ? ScoreAnswer
        : S extends BoxSpec
          ? BoxAnswer
          : never;
export type Answers<Q extends QuestionSet> = { readonly [N in keyof Q]: AnswerOf<Q[N]> };

export type Band = "yes" | "no" | "unsure";

/**
 * Three-way reading of a probability, per TypeSafe's guidance: above `hi` is yes, below `lo` is no, and the
 * band in between is its own outcome (never rounded to a side). Tune lo/hi on your own data.
 */
export function band(p: number, lo = 0.3, hi = 0.7): Band {
  if (!(p >= 0 && p <= 1)) throw new RangeError(`band: p must be in [0, 1], got ${p}`);
  if (!(lo >= 0 && lo <= hi && hi <= 1)) throw new RangeError(`band: need 0 <= lo <= hi <= 1, got ${lo}, ${hi}`);
  return p > hi ? "yes" : p < lo ? "no" : "unsure";
}

/** TypeSafe's Choice confidence: (p_max − 1/n) / (1 − 1/n). A function of p_max alone, so threshold on p instead. */
export function choiceConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length;
  if (n < 2) return 1;
  return (Math.max(...probabilities) - 1 / n) / (1 - 1 / n);
}

/** TypeSafe's Score confidence: max(0, 1 − Σ p_i·|i − mode| / MAD of a uniform spread). */
export function scoreConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length;
  if (n < 2) return 1;
  const m = argmax(probabilities);
  const spread = probabilities.reduce((s, p, i) => s + p * Math.abs(i - m), 0);
  let even = 0;
  for (let i = 0; i < n; i++) even += Math.abs(i - (n - 1) / 2);
  return Math.max(0, 1 - spread / (even / n));
}

// ---------------------------------------------------------------------------------------------
// judge() and fanout()
// ---------------------------------------------------------------------------------------------

export interface RequestOptions {
  /** Defaults to the pinned JEV_MODEL. */
  model?: string;
  /** Choice option orders per question: 1 (default) or 2 (shuffle + reverse, averaged; doubles choice tokens only). */
  orders?: 1 | 2;
  /** Seeded shuffle of Choice options (default true). The seed is (seed, state, question), so it is reproducible. */
  shuffle?: boolean;
  seed?: string | number;
  /** Image assets keyed by placeholder; sends the Danger-Zone images header. */
  images?: Record<string, ImageAsset>;
  /** Raise context to 262k (slower and less accurate, per TypeSafe). */
  longContext?: boolean;
  actor?: string;
  label?: string;
  timeoutMs?: number;
  retries?: number;
}

export interface JudgeOptions<Q extends QuestionSet> extends RequestOptions {
  /** Code that turns the probabilities into an action. Its return value is logged with the judgment. */
  decide?: (answers: Answers<Q>) => string;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface Judgment<Q extends QuestionSet> {
  readonly answers: Answers<Q>;
  /** Versioned model ID that answered (from the response, not the request). */
  readonly model: string;
  readonly usage: Usage;
  /** input_tokens × $0.042/1M. */
  readonly costUsd: number;
  /** Wall time through the gateway, including retries. */
  readonly ms: number;
  readonly decision?: string;
  /** Ledger row id of the "judgment" row. */
  readonly ledgerId: number;
}

/** Ask every question about one state in one request. */
export async function judge<Q extends QuestionSet>(
  state: Content,
  questions: Q,
  opts: JudgeOptions<Q> = {},
): Promise<Judgment<Q>> {
  assertJson(state, "state");
  const stateSha = sha256(JSON.stringify(state)).slice(0, 16);
  const wire: Record<string, WireQuestion> = {};
  const plan = compile(questions, "", shuffleCtx(opts, stateSha), wire);
  if (plan.length === 0) throw new RangeError("judge: at least one question is required");

  const { res, ms, costUsd } = await post(state, wire, opts);
  const answers = decodePlan(plan, res.answers) as unknown as Answers<Q>;
  const usage = toUsage(res);
  const { decision, decisionError } = runDecide(() => opts.decide?.(answers));
  // The judgment is logged even when `decide` throws: it happened and it was paid for.
  const row = ledger().record({
    kind: "judgment",
    actor: opts.actor ?? "jev",
    provider: JEV_PROVIDER,
    endpoint: "/v1/systemone",
    status: 200,
    ms,
    summary: `${opts.label ?? "judge"}: ${describeAnswers(plan, answers)}${decision ? ` → ${decision}` : ""}`.slice(0, 240),
    data: {
      model: res.model,
      stateSha,
      usage,
      costUsd,
      answers: compactAll(answers),
      decision,
      decisionError: decisionError?.message,
    },
  });
  if (decisionError) throw decisionError.cause;
  return { answers, model: res.model, usage, costUsd, ms, ...(decision !== undefined ? { decision } : {}), ledgerId: row.id };
}

export interface FanoutOptions<T, Q extends QuestionSet> extends RequestOptions {
  /** Most wire questions per request (default 128). Two orders count twice. */
  maxQuestions?: number;
  /** Estimated token budget per request, state included (default 56k of the 64k context, as estimator headroom). */
  maxTokens?: number;
  /** Requests in flight at once (default 4). 429/529 are retried by the gateway client with retry-after. */
  concurrency?: number;
  decide?: (answers: Answers<Q>, item: T, index: number) => string;
}

export interface FanoutItem<T, Q extends QuestionSet> {
  readonly item: T;
  readonly index: number;
  readonly answers: Answers<Q>;
  readonly decision?: string;
}

export interface FanoutResult<T, Q extends QuestionSet> {
  /** One entry per input item, in input order. */
  readonly items: readonly FanoutItem<T, Q>[];
  readonly requests: number;
  readonly usage: Usage;
  readonly costUsd: number;
  /** Wall time for the whole fan-out. */
  readonly ms: number;
  readonly models: readonly string[];
}

/**
 * Judge many items against one shared state, packing many items' questions into each request so the state is
 * ingested once per request rather than once per item. Requests are cut by question count and by an estimated
 * token budget; if Jev still answers 400 max_tokens_exceeded, the chunk is split in half and retried.
 * Put each item in its questions (instructions accept objects), not in a big state array: per TypeSafe,
 * accuracy falls as the state fills with detail unrelated to a question.
 */
export async function fanout<T, Q extends QuestionSet>(
  state: Content,
  items: readonly T[],
  questionsFor: (item: T, index: number) => Q,
  opts: FanoutOptions<T, Q> = {},
): Promise<FanoutResult<T, Q>> {
  const t0 = performance.now();
  assertJson(state, "state");
  const stateJson = JSON.stringify(state);
  const stateSha = sha256(stateJson).slice(0, 16);
  const ctx = shuffleCtx(opts, stateSha);
  const maxQuestions = opts.maxQuestions ?? 128;
  const stateTokens = estimateTokens(stateJson) + REQUEST_OVERHEAD_TOKENS;
  const budget = (opts.maxTokens ?? JEV_CONTEXT_TOKENS - 8_000) - stateTokens;
  if (budget <= 0) throw new RangeError(`fanout: the state alone is ~${stateTokens} tokens, over the request budget`);

  const units: Unit<T>[] = items.map((item, index) => {
    const wire: Record<string, WireQuestion> = {};
    const plan = compile(questionsFor(item, index), `i${index}__`, ctx, wire);
    const count = Object.keys(wire).length;
    const tokens = estimateTokens(JSON.stringify(wire)) + count * QUESTION_OVERHEAD_TOKENS;
    if (count === 0) throw new RangeError(`fanout: item ${index} has no questions`);
    if (count > maxQuestions || tokens > budget) {
      throw new RangeError(`fanout: item ${index} alone needs ~${tokens} tokens / ${count} questions, over the request budget`);
    }
    return { item, index, wire, plan, count, tokens };
  });

  const chunks: Unit<T>[][] = [];
  let cur: Unit<T>[] = [];
  let curQ = 0;
  let curT = 0;
  for (const u of units) {
    if (cur.length > 0 && (curQ + u.count > maxQuestions || curT + u.tokens > budget)) {
      chunks.push(cur);
      cur = [];
      curQ = 0;
      curT = 0;
    }
    cur.push(u);
    curQ += u.count;
    curT += u.tokens;
  }
  if (cur.length > 0) chunks.push(cur);

  const out: FanoutItem<T, Q>[] = new Array(items.length);
  const models = new Set<string>();
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;

  const runChunk = async (chunk: Unit<T>[], tag: string): Promise<void> => {
    const wire: Record<string, WireQuestion> = Object.assign({}, ...chunk.map((u) => u.wire));
    let posted: Posted;
    try {
      posted = await post(state, wire, { ...opts, label: `${opts.label ?? "fanout"} ${tag}` });
    } catch (err) {
      if (chunk.length > 1 && isContextOverflow(err)) {
        const mid = Math.ceil(chunk.length / 2);
        await runChunk(chunk.slice(0, mid), `${tag}a`);
        await runChunk(chunk.slice(mid), `${tag}b`);
        return;
      }
      throw err;
    }
    const { res, ms } = posted;
    requests++;
    models.add(res.model);
    inputTokens += res.usage.input_tokens;
    outputTokens += res.usage.output_tokens;
    costUsd += posted.costUsd;
    const rows: Array<{ index: number; answers: unknown; decision?: string }> = [];
    let firstError: unknown;
    for (const u of chunk) {
      const answers = decodePlan(u.plan, res.answers) as unknown as Answers<Q>;
      const { decision, decisionError } = runDecide(() => opts.decide?.(answers, u.item, u.index));
      firstError ??= decisionError?.cause;
      out[u.index] = { item: u.item, index: u.index, answers, ...(decision !== undefined ? { decision } : {}) };
      rows.push({ index: u.index, answers: compactAll(answers), ...(decision !== undefined ? { decision } : {}) });
    }
    ledger().record({
      kind: "judgment",
      actor: opts.actor ?? "jev",
      provider: JEV_PROVIDER,
      endpoint: "/v1/systemone",
      status: 200,
      ms,
      summary: `${opts.label ?? "fanout"} ${tag}: ${chunk.length} items × ${Object.keys(wire).length} questions in one request · ${res.usage.input_tokens} in-tok`,
      data: { model: res.model, stateSha, usage: toUsage(res), costUsd: posted.costUsd, items: rows },
    });
    if (firstError !== undefined) throw firstError;
  };

  await mapLimit(chunks, opts.concurrency ?? 4, (chunk, k) => runChunk(chunk, `${k + 1}/${chunks.length}`));
  return {
    items: out,
    requests,
    usage: { inputTokens, outputTokens },
    costUsd,
    ms: performance.now() - t0,
    models: [...models],
  };
}

/** GET /v1/models: the names and aliases this account may use. */
export async function listModels(opts: { actor?: string } = {}): Promise<ModelMetadata[]> {
  const r = await call<unknown>(JEV_PROVIDER, "/v1/models", {
    actor: opts.actor ?? "jev",
    label: "jev list models",
    cost: () => 0,
    summarize: (d) => `jev models: ${modelsOf(d).map((m) => m.name).join(", ")}`,
  });
  return modelsOf(r.data);
}

/** Whether the TypeSafe connector is visible to this Sprite. */
export function jevAvailable(): Promise<boolean> {
  return hasProvider(JEV_PROVIDER);
}

/** Validate a raw /v1/systemone body against the documented response schema. */
export function parseSystemOneResponse(raw: unknown): SystemOneResponse {
  const r = raw as Partial<SystemOneResponse> | null;
  if (!r || typeof r !== "object") throw new JevShapeError("response is not an object");
  if (typeof r.model !== "string" || r.model === "") throw new JevShapeError("response.model missing");
  if (!r.answers || typeof r.answers !== "object") throw new JevShapeError("response.answers missing");
  const u = r.usage as Partial<SystemOneResponse["usage"]> | undefined;
  if (!u || !Number.isInteger(u.input_tokens) || !Number.isInteger(u.output_tokens)) {
    throw new JevShapeError("response.usage.{input_tokens,output_tokens} missing");
  }
  return r as SystemOneResponse;
}

/** Deterministic Fisher–Yates shuffle (mulberry32 seeded from SHA-256 of `seed`). */
export function seededShuffle<T>(xs: readonly T[], seed: string): T[] {
  const rand = mulberry32(createHash("sha256").update(seed).digest().readUInt32LE(0));
  const out = xs.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/** Conservative token estimate (UTF-8 bytes / 3). Only for chunking; usage.input_tokens is the billed truth. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 3);
}

// ---------------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------------

/** Fixed per-request overhead. Third-party measurement: about 261 tokens (UNVERIFIED); padded. */
const REQUEST_OVERHEAD_TOKENS = 300;
const QUESTION_OVERHEAD_TOKENS = 8;
const REVERSED = "__rev";

interface Planned {
  readonly name: string;
  readonly spec: QuestionSpec;
  /** Wire question names: one per order asked. */
  readonly wire: readonly string[];
}

interface Unit<T> {
  item: T;
  index: number;
  wire: Record<string, WireQuestion>;
  plan: Planned[];
  count: number;
  tokens: number;
}

interface ShuffleCtx {
  shuffle: boolean;
  orders: 1 | 2;
  seed: string;
}

function shuffleCtx(opts: RequestOptions, stateSha: string): ShuffleCtx {
  return { shuffle: opts.shuffle ?? true, orders: opts.orders ?? 1, seed: `${opts.seed ?? 0}|${stateSha}` };
}

function compile(questions: QuestionSet, prefix: string, ctx: ShuffleCtx, out: Record<string, WireQuestion>): Planned[] {
  const add = (name: string, q: WireQuestion) => {
    if (name in out) throw new RangeError(`duplicate wire question name "${name}"`);
    out[name] = q;
    return name;
  };
  return Object.entries(questions).map(([name, spec]) => {
    assertJson(spec, name);
    const base = `${prefix}${name}`;
    switch (spec.type) {
      case "noul":
        return { name, spec, wire: [add(base, { ...spec })] };
      case "score":
        return { name, spec, wire: [add(base, { type: "score", instructions: spec.instructions, criteria: [...spec.levels] })] };
      case "box":
        return { name, spec, wire: [add(base, { type: "box", instructions: spec.instructions })] };
      case "choice": {
        const first = ctx.shuffle ? seededShuffle(spec.options, `${ctx.seed}|${base}`) : [...spec.options];
        const orders = ctx.orders === 2 ? [first, [...first].reverse()] : [first];
        const wire = orders.map((order, o) =>
          add(o === 0 ? base : `${base}${REVERSED}`, {
            type: "choice",
            instructions: spec.instructions,
            criteria: Object.fromEntries(order.map((k) => [k, spec.criteria[k] ?? null])),
          }),
        );
        return { name, spec, wire };
      }
    }
  });
}

function decodePlan(plan: readonly Planned[], answers: Record<string, unknown>): Record<string, Answer> {
  const out: Record<string, Answer> = {};
  for (const p of plan) out[p.name] = decode(p, answers);
  return out;
}

function decode(p: Planned, answers: Record<string, unknown>): Answer {
  const spec = p.spec;
  const raw = p.wire.map((w) => {
    const a = answers[w] as { type?: unknown } | undefined;
    if (!a || typeof a !== "object") throw new JevShapeError(`no answer for question "${w}"`);
    if (a.type !== spec.type) throw new JevShapeError(`answer "${w}" has type ${String(a.type)}, asked ${spec.type}`);
    return a as Record<string, unknown>;
  });
  const first = raw[0] as Record<string, unknown>;
  const at = p.wire[0] as string;
  switch (spec.type) {
    case "noul":
      return { type: "noul", p: prob(first.noul, `${at}.noul`) };
    case "choice": {
      const keys = spec.options;
      const dists = raw.map((a, o) => {
        const probs = a.probabilities as Record<string, unknown> | undefined;
        if (!probs || typeof probs !== "object") throw new JevShapeError(`${p.wire[o]}.probabilities missing`);
        const extra = Object.keys(probs).filter((k) => !Object.hasOwn(spec.criteria, k));
        if (extra.length > 0) throw new JevShapeError(`${p.wire[o]}.probabilities has unknown options ${extra.join(", ")}`);
        return keys.map((k) => prob(probs[k], `${p.wire[o]}.probabilities.${k}`));
      });
      const mean = keys.map((_, i) => dists.reduce((s, d) => s + (d[i] as number), 0) / dists.length);
      const best = argmax(mean);
      const spread =
        dists.length === 2 ? Math.max(...keys.map((_, i) => Math.abs((dists[0]?.[i] ?? 0) - (dists[1]?.[i] ?? 0)))) : 0;
      return {
        type: "choice",
        choice: keys[best] as string,
        p: mean[best] as number,
        probabilities: Object.fromEntries(keys.map((k, i) => [k, mean[i] as number])),
        orders: dists.length === 2 ? 2 : 1,
        orderSpread: spread,
      };
    }
    case "score": {
      const probs = first.probabilities as Record<string, unknown> | undefined;
      if (!probs || typeof probs !== "object") throw new JevShapeError(`${at}.probabilities missing`);
      const probabilities = spec.levels.map((_, i) => prob(probs[String(i)], `${at}.probabilities.${i}`));
      return {
        type: "score",
        score: finite(first.score, `${at}.score`),
        probabilities,
        mode: argmax(probabilities),
        confidence: prob(first.confidence, `${at}.confidence`),
      };
    }
    case "box": {
      const b = first.box as Record<string, unknown> | undefined;
      if (!b || typeof b !== "object") throw new JevShapeError(`${at}.box missing`);
      const c = first.confidence;
      return {
        type: "box",
        box: {
          top: prob(b.top, `${at}.box.top`),
          bottom: prob(b.bottom, `${at}.box.bottom`),
          left: prob(b.left, `${at}.box.left`),
          right: prob(b.right, `${at}.box.right`),
        },
        confidence: c === null || c === undefined ? null : prob(c, `${at}.confidence`),
      };
    }
  }
}

interface Posted {
  res: SystemOneResponse;
  ms: number;
  costUsd: number;
}

async function post(state: Content, questions: Record<string, WireQuestion>, opts: RequestOptions): Promise<Posted> {
  const body: SystemOneRequest = { model: opts.model ?? JEV_MODEL, state, questions };
  if (opts.images) body.assets = opts.images;
  const headers: Record<string, string> = {};
  if (opts.images || Object.values(questions).some((q) => q.type === "box")) headers["TypeSafe-Danger-Zone-Images"] = "true";
  if (opts.longContext) headers["TypeSafe-Danger-Zone-Long-Context"] = "true";
  const n = Object.keys(questions).length;
  const r = await call<unknown>(JEV_PROVIDER, "/v1/systemone", {
    method: "POST",
    json: body,
    headers,
    actor: opts.actor ?? "jev",
    label: opts.label ?? "jev systemone",
    timeoutMs: opts.timeoutMs ?? 30_000,
    retries: opts.retries ?? 3,
    cost: (d) => costOf(d),
    summarize: (d) => {
      const res = d as SystemOneResponse;
      return `${opts.label ?? "jev"}: ${res.model} · ${n} questions · ${res.usage.input_tokens} in-tok`;
    },
  });
  const res = parseSystemOneResponse(r.data);
  return { res, ms: r.ms, costUsd: costOf(res) };
}

function costOf(d: unknown): number {
  const t = (d as SystemOneResponse | null)?.usage?.input_tokens;
  return typeof t === "number" ? t * JEV_USD_PER_INPUT_TOKEN : 0;
}

function toUsage(res: SystemOneResponse): Usage {
  return { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
}

function isContextOverflow(err: unknown): boolean {
  return err instanceof GatewayError && err.status === 400 && /max_tokens_exceeded/.test(`${err.body ?? ""} ${err.message}`);
}

function runDecide(f: () => string | undefined): { decision?: string; decisionError?: { message: string; cause: unknown } } {
  try {
    const decision = f();
    return decision === undefined ? {} : { decision };
  } catch (cause) {
    return { decisionError: { message: (cause as Error)?.message ?? String(cause), cause } };
  }
}

function modelsOf(d: unknown): ModelMetadata[] {
  const models = (d as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) throw new JevShapeError("/v1/models: models[] missing");
  return models.map((m, i) => {
    const x = m as Partial<ModelMetadata>;
    if (typeof x.name !== "string") throw new JevShapeError(`/v1/models: models[${i}].name missing`);
    return { name: x.name, description: String(x.description ?? ""), release_date: String(x.release_date ?? "") };
  });
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

function compact(a: Answer): unknown {
  switch (a.type) {
    case "noul":
      return { type: "noul", p: r4(a.p) };
    case "choice":
      return {
        type: "choice",
        choice: a.choice,
        p: r4(a.p),
        probabilities: Object.fromEntries(Object.entries(a.probabilities).map(([k, v]) => [k, r4(v as number)])),
        orders: a.orders,
        orderSpread: r4(a.orderSpread),
      };
    case "score":
      return { type: "score", score: r4(a.score), mode: a.mode, confidence: r4(a.confidence), probabilities: a.probabilities.map(r4) };
    case "box":
      return a;
  }
}

function compactAll(answers: Record<string, Answer>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(answers).map(([k, a]) => [k, compact(a)]));
}

function describeAnswers(plan: readonly Planned[], answers: Record<string, Answer>): string {
  return plan
    .map(({ name }) => {
      const a = answers[name] as Answer;
      switch (a.type) {
        case "noul":
          return `${name} p=${a.p.toFixed(2)}`;
        case "choice":
          return `${name}=${a.choice} p=${a.p.toFixed(2)}`;
        case "score":
          return `${name}≈${a.score.toFixed(2)}`;
        case "box":
          return `${name} box`;
      }
    })
    .join(" · ");
}

function prob(x: unknown, path: string): number {
  const v = finite(x, path);
  if (v < -1e-6 || v > 1 + 1e-6) throw new JevShapeError(`${path} = ${v} is not a probability`);
  return Math.min(1, Math.max(0, v));
}

function finite(x: unknown, path: string): number {
  if (typeof x !== "number" || !Number.isFinite(x)) throw new JevShapeError(`${path} is not a finite number`);
  return x;
}

function argmax(xs: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < xs.length; i++) if ((xs[i] as number) > (xs[best] as number)) best = i;
  return best;
}

/**
 * Enforce the API's request rules client-side, because JSON.stringify would silently turn NaN/Infinity into null:
 * finite numbers only, at most 64 levels of nesting.
 */
function assertJson(value: unknown, path: string, depth = 0): void {
  if (depth > 64) throw new RangeError(`${path}: nested deeper than 64 levels`);
  if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError(`${path}: ${value} is not finite`);
  if (typeof value === "bigint") throw new TypeError(`${path}: bigint is not JSON; send it as a string`);
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertJson(v, `${path}.${k}`, depth + 1);
  }
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function mapLimit<T>(xs: readonly T[], limit: number, fn: (x: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      await fn(xs[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, xs.length)) }, worker));
}
