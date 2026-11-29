/**
 * Claude through the Sprites connector gateway (provider "anthropic").
 *
 * Every request goes through core `call()`: the VM holds no key (the gateway injects it) and each
 * request becomes one ledger row with its token cost. This is raw HTTP rather than the SDK because
 * the metered, keyless gateway client is the only path this agent allows off the box.
 *
 * Non-streaming only. The gateway has a 120 s hard timeout and resets streams at about 60 s, so
 * output caps stay modest. Behaviour measured through the gateway is in docs/facts/llm.md.
 */
import { call } from "../core/gateway.ts";

export const ANTHROPIC_VERSION = "2023-06-01";

/** Model tiers. IDs verified against `GET /v1/models` through the gateway (2026-11-29). */
export const MODELS = {
  fast: "claude-haiku-5-5",
  smart: "claude-sonnet-5-5",
  best: "claude-opus-5-5",
} as const;
export type Tier = keyof typeof MODELS;
/** A tier name or any model ID the connector serves. */
export type ModelRef = Tier | (string & {});

export function resolveModel(ref: ModelRef = "fast"): string {
  return Object.hasOwn(MODELS, ref) ? MODELS[ref as Tier] : ref;
}

/** Output cap when the caller sets none: enough for real answers, and finishes inside the gateway timeout. */
export const DEFAULT_MAX_TOKENS = 4096;

// ---------------------------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------------------------

/** USD per million tokens. */
export interface PriceCard {
  input: number;
  output: number;
  cacheRead: number;
  /** Cache write with the default 5-minute TTL (1.25x input). */
  cacheWrite5m: number;
  /** Cache write with `ttl: "1h"` (2x input). */
  cacheWrite1h: number;
}

const card = (input: number, output: number, cacheRead: number): PriceCard => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
});

/**
 * Anthropic first-party list prices (claude-api skill pricing table, cached 2026-11-03).
 * Cache reads cost 0.1x input on Haiku 5.5, 0.05x on Sonnet and Opus 5.5, and 0.025x on Fable 5.2.
 */
export const PRICES: Readonly<Record<string, PriceCard>> = {
  "claude-haiku-5-5": card(0.1, 0.5, 0.01),
  "claude-sonnet-5-5": card(2, 10, 0.1),
  "claude-opus-5-5": card(4, 20, 0.2),
  "claude-fable-5-2": card(8, 40, 0.2),
};

/** Haiku 5.5 switches to a second rate card when the whole prompt exceeds 100K tokens. */
const HAIKU_LONG_PROMPT = { model: "claude-haiku-5-5", threshold: 100_000, card: card(0.5, 2.5, 0.05) };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null;
  /** Thinking tokens, already included in output_tokens. */
  output_tokens_details?: { thinking_tokens?: number } | null;
  /**
   * Per-attempt usage, present when the fallback beta is on. Top-level usage covers only the final
   * attempt. `model` is null for an attempt on the requested model (measured).
   */
  iterations?: Array<Usage & { type?: string; model?: string | null }> | null;
}

/** Price card for a model ID (a date-suffixed ID falls back to its base ID). */
export function priceCard(model: string): PriceCard | undefined {
  return PRICES[model] ?? PRICES[model.replace(/-\d{8}$/, "")];
}

/**
 * Estimated USD for one response's usage, counting cache reads and both cache-write TTLs.
 * Returns 0 for a model with no price card. The ledger line then says "unpriced".
 */
export function priceOf(model: string, usage: Usage): number {
  let c = priceCard(model);
  if (!c) return 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write5m = usage.cache_creation?.ephemeral_5m_input_tokens ?? written - write1h;
  const promptTokens = usage.input_tokens + read + written;
  if (model.startsWith(HAIKU_LONG_PROMPT.model) && promptTokens > HAIKU_LONG_PROMPT.threshold) c = HAIKU_LONG_PROMPT.card;
  return (
    (usage.input_tokens * c.input +
      usage.output_tokens * c.output +
      read * c.cacheRead +
      write5m * c.cacheWrite5m +
      write1h * c.cacheWrite1h) /
    1e6
  );
}

/** Cost of a whole response: sums per-attempt usage when a fallback model also ran. */
function costOf(res: MessagesResponse): number {
  const attempts = res.usage.iterations;
  if (attempts?.length) return attempts.reduce((sum, a) => sum + priceOf(a.model ?? res.model, a), 0);
  return priceOf(res.model, res.usage);
}

// ---------------------------------------------------------------------------------------------
// Wire format (the subset this module reads)
// ---------------------------------------------------------------------------------------------

export type StopReason = "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | "pause_turn" | "refusal";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "fallback"; from: { model: string }; to: { model: string } };

export interface MessageParam {
  role: "user" | "assistant";
  content: string | Array<Record<string, unknown>>;
}

export interface MessagesResponse {
  id: string;
  model: string;
  content: ContentBlock[];
  stop_reason: StopReason | null;
  stop_details?: { type?: string; category?: string | null; explanation?: string | null } | null;
  usage: Usage;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** Base class. Carries what the failed response cost, because a refused or truncated call is still billed. */
export class ClaudeError extends Error {
  constructor(
    message: string,
    readonly model: string,
    readonly usage?: Usage,
    readonly costUsd = 0,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** `stop_reason: "max_tokens"`: output hit the cap. Thinking tokens count toward it. */
export class ClaudeMaxTokensError extends ClaudeError {
  constructor(
    model: string,
    readonly maxTokens: number,
    readonly partialText: string,
    usage: Usage,
    costUsd: number,
  ) {
    super(
      `${model} stopped at max_tokens=${maxTokens} after ${usage.output_tokens} output tokens ` +
        `(${partialText ? "partial text" : "no text yet; thinking used the budget"}). ` +
        `Raise maxTokens, lower effort, or pass allowTruncated.`,
      model,
      usage,
      costUsd,
    );
  }
}

/** `stop_reason: "refusal"`: a safety classifier declined the request. */
export class ClaudeRefusalError extends ClaudeError {
  constructor(
    model: string,
    readonly category: string | null,
    readonly explanation: string | null,
    usage: Usage,
    costUsd: number,
  ) {
    super(`${model} declined (category: ${category ?? "none"})${explanation ? `: ${explanation}` : ""}`, model, usage, costUsd);
  }
}

/** extract(): the model did not call the tool, or its input failed the schema. */
export class ClaudeExtractError extends ClaudeError {
  constructor(
    message: string,
    model: string,
    readonly issues: string[],
    readonly received: unknown,
    usage: Usage,
    costUsd: number,
  ) {
    super(message, model, usage, costUsd);
  }
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Either one user prompt or a full message list. */
export type Conversation = { prompt: string; messages?: never } | { messages: MessageParam[]; prompt?: never };

interface BaseOptions {
  /** Tier or model ID. Default: "fast" (Haiku). */
  model?: ModelRef;
  system?: string;
  /**
   * Mark the system prompt cacheable (5-minute TTL, or "1h"). Below 512 tokens the API skips the
   * write without an error, so this only pays off for long, stable system prompts.
   */
  cacheSystem?: boolean | "1h";
  /** Output cap. Thinking counts toward it. Default DEFAULT_MAX_TOKENS. */
  maxTokens?: number;
  /** Thinking depth. Haiku and Opus 5.5 default to "medium", Sonnet 5.5 to "high". */
  effort?: Effort;
  /**
   * Server-side refusal fallback (`fallbacks: "default"`). On by default for Sonnet and Opus 5.5.
   * Haiku 5.5 has no fallback models, so it stays off there.
   */
  fallback?: boolean;
  actor?: string;
  label?: string;
}

export type CompleteOptions = BaseOptions &
  Conversation & {
    /** Haiku, Sonnet and Opus 5.5 reject any value other than the default (1) with a 400. Kept for older IDs. */
    temperature?: number;
    /** Return text cut off at the cap instead of throwing ClaudeMaxTokensError. */
    allowTruncated?: boolean;
  };

export interface CompleteResult {
  text: string;
  usage: Usage;
  costUsd: number;
  model: string;
  stopReason: StopReason;
  ms: number;
}

export interface ExtractOptions extends BaseOptions {
  prompt: string;
  /** JSON Schema of the result: an object schema, used as the tool's input_schema. */
  schema: JsonSchema;
  toolName?: string;
  toolDescription?: string;
  /** Strict tool use: the API enforces the schema. Every object then needs `additionalProperties: false`. */
  strict?: boolean;
}

export interface ExtractResult<T> {
  data: T;
  usage: Usage;
  costUsd: number;
  model: string;
  stopReason: StopReason;
  ms: number;
}

/** Models that return a 400 on forced `tool_choice` (`any` / `tool`). extract() uses `auto` with them. */
const NO_FORCED_TOOL_CHOICE = /^claude-(sonnet-5-5|opus-5-5|fable-5-[12]|mythos-5-[12])\b/;
/** Models with server-side refusal fallback models. */
const SERVER_FALLBACK = /^claude-(sonnet-5-5|opus-5-5)\b/;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Plain text answer. Throws ClaudeRefusalError, and ClaudeMaxTokensError unless allowTruncated. */
export async function complete(opts: CompleteOptions): Promise<CompleteResult> {
  const model = resolveModel(opts.model);
  const body = buildBody(model, opts, {
    messages: toMessages(opts),
    ...(opts.temperature !== undefined && { temperature: opts.temperature }),
  });
  const { res, ms, costUsd } = await send(body, opts, "complete");
  const text = textOf(res);
  const stopReason = res.stop_reason ?? "end_turn";
  if (stopReason === "max_tokens" && !opts.allowTruncated) {
    throw new ClaudeMaxTokensError(res.model, Number(body.max_tokens), text, res.usage, costUsd);
  }
  return { text, usage: res.usage, costUsd, model: res.model, stopReason, ms };
}

/**
 * Structured output through a tool call, validated against `schema`.
 *
 * Haiku 5.5 accepts a forced `tool_choice`, which also skips thinking, so the call is quick.
 * Sonnet and Opus 5.5 reject forced tool choice with a 400. For them the request uses `auto`, adds
 * an instruction naming the tool, and checks that the call happened.
 */
export async function extract<T>(opts: ExtractOptions): Promise<ExtractResult<T>> {
  const model = resolveModel(opts.model);
  const name = opts.toolName ?? "record_result";
  const forced = !NO_FORCED_TOOL_CHOICE.test(model);
  const instruction = `Answer only by calling the ${name} tool exactly once.`;
  const system = forced ? opts.system : [opts.system, instruction].filter(Boolean).join("\n\n");
  const body = buildBody(
    model,
    { ...opts, system },
    {
      messages: [{ role: "user", content: opts.prompt }],
      tools: [
        {
          name,
          description: opts.toolDescription ?? "Record the structured result extracted from the user's message.",
          input_schema: opts.schema,
          ...(opts.strict && { strict: true }),
        },
      ],
      tool_choice: forced ? { type: "tool", name } : { type: "auto", disable_parallel_tool_use: true },
    },
  );
  const { res, ms, costUsd } = await send(body, opts, `extract ${name}`);
  const stopReason = res.stop_reason ?? "end_turn";
  if (stopReason === "max_tokens") {
    throw new ClaudeMaxTokensError(res.model, Number(body.max_tokens), textOf(res), res.usage, costUsd);
  }
  const use = res.content.find((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use" && b.name === name);
  if (!use) {
    throw new ClaudeExtractError(
      `${res.model} answered without calling ${name} (stop_reason ${stopReason})`,
      res.model,
      ["no tool call"],
      textOf(res),
      res.usage,
      costUsd,
    );
  }
  const issues = validate(opts.schema, use.input);
  if (issues.length) {
    throw new ClaudeExtractError(
      `${name} input failed the schema: ${issues.slice(0, 3).join("; ")}`,
      res.model,
      issues,
      use.input,
      res.usage,
      costUsd,
    );
  }
  return { data: use.input as T, usage: res.usage, costUsd, model: res.model, stopReason, ms };
}

function toMessages(c: Conversation): MessageParam[] {
  if (c.messages) return c.messages;
  if (c.prompt !== undefined) return [{ role: "user", content: c.prompt }];
  throw new TypeError("Pass either prompt or messages");
}

function buildBody(model: string, opts: BaseOptions, rest: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = { model, max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS, ...rest };
  if (opts.system) {
    body.system = opts.cacheSystem
      ? [
          {
            type: "text",
            text: opts.system,
            cache_control: opts.cacheSystem === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" },
          },
        ]
      : opts.system;
  }
  if (opts.effort) body.output_config = { effort: opts.effort };
  if (opts.fallback ?? SERVER_FALLBACK.test(model)) body.fallbacks = "default";
  return body;
}

async function send(
  body: Record<string, unknown>,
  opts: BaseOptions,
  what: string,
): Promise<{ res: MessagesResponse; ms: number; costUsd: number }> {
  const headers: Record<string, string> = { "anthropic-version": ANTHROPIC_VERSION };
  if (body.fallbacks !== undefined) headers["anthropic-beta"] = FALLBACK_BETA;
  const label = opts.label ?? what;
  const r = await call<MessagesResponse>("anthropic", "/v1/messages", {
    json: body,
    headers,
    actor: opts.actor ?? "claude",
    label,
    cost: (p) => costOf(p as MessagesResponse),
    summarize: (p) => describe(label, p as MessagesResponse),
  });
  const res = r.data;
  if (res.stop_reason === "refusal") {
    throw new ClaudeRefusalError(
      res.model,
      res.stop_details?.category ?? null,
      res.stop_details?.explanation ?? null,
      res.usage,
      r.costUsd,
    );
  }
  return { res, ms: r.ms, costUsd: r.costUsd };
}

/** Joined text blocks. Thinking blocks (empty by default on 5.5 models) are skipped. */
function textOf(res: MessagesResponse): string {
  return res.content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/** One ledger line: tokens, cache use and stop reason. Never content. */
function describe(label: string, m: MessagesResponse): string {
  const u = m.usage;
  const read = u.cache_read_input_tokens ?? 0;
  const written = u.cache_creation_input_tokens ?? 0;
  const cache = read || written ? ` (cache read ${read}, write ${written})` : "";
  const thinking = u.output_tokens_details?.thinking_tokens ? ` (${u.output_tokens_details.thinking_tokens} thinking)` : "";
  const unpriced = priceCard(m.model) ? "" : " · unpriced model";
  return `${label}: ${m.model} ${u.input_tokens} in${cache} / ${u.output_tokens} out${thinking} → ${m.stop_reason}${unpriced}`;
}

// ---------------------------------------------------------------------------------------------
// Minimal JSON Schema check ("validated-ish": type, enum, required, properties, items, additionalProperties)
// ---------------------------------------------------------------------------------------------

export type JsonType = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";

export interface JsonSchema {
  type?: JsonType | readonly JsonType[];
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  items?: JsonSchema;
  enum?: readonly unknown[];
  additionalProperties?: boolean | JsonSchema;
  description?: string;
  [keyword: string]: unknown;
}

/** Returns readable issues such as `$.items[0].qty: expected integer, got string`. Empty means valid. */
export function validate(schema: JsonSchema, value: unknown, path = "$"): string[] {
  const issues: string[] = [];
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    issues.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`);
  }
  const types: readonly JsonType[] = schema.type === undefined ? [] : typeof schema.type === "string" ? [schema.type] : schema.type;
  if (types.length && !types.some((t) => isType(t, value))) {
    issues.push(`${path}: expected ${types.join(" | ")}, got ${typeName(value)}`);
    return issues;
  }
  if (isRecord(value)) {
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!(key in value)) issues.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(props)) if (key in value) issues.push(...validate(sub, value[key], `${path}.${key}`));
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!(key in props)) issues.push(`${path}.${key}: not allowed`);
    }
  }
  const items = schema.items;
  if (Array.isArray(value) && items) value.forEach((v, i) => issues.push(...validate(items, v, `${path}[${i}]`)));
  return issues;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isType(t: JsonType, v: unknown): boolean {
  switch (t) {
    case "null":
      return v === null;
    case "array":
      return Array.isArray(v);
    case "object":
      return isRecord(v);
    case "integer":
      return Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    default:
      return typeof v === t;
  }
}

function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}
