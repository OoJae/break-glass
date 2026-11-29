/**
 * Ollama two ways: `ollama serve` on this Sprite (provider "ollama-local"; loopback, so 0 bytes
 * leave the VM) and Ollama Cloud through the connector gateway (provider "ollama", no key on the box).
 *
 * The privacy split is enforced in types. Personal text is read and redacted locally with
 * `redact()`. `cloudChat()` only accepts `RedactedText`, so sending raw personal data to a cloud
 * model is a compile error, not a code-review catch. Measured behaviour: docs/facts/llm.md.
 */
import { call, callUrl, GatewayError } from "../core/gateway.ts";
import { ledger } from "../core/ledger.ts";

export const OLLAMA_LOCAL_URL = (process.env.OLLAMA_LOCAL_URL ?? "http://127.0.0.1:11434").replace(/\/$/, "");
/**
 * Default local model: the non-thinking Qwen3-4B-Instruct-2507. In the eval it found 12/12 names
 * and addresses and returned valid JSON every time, at 1.7–2.5 s per warm extraction on 8 vCPUs.
 * The installed `qwen3:4b` is the Thinking-2507 build: with `format` it used all 600 tokens on
 * reasoning and returned nothing. Numbers: docs/facts/llm.md.
 */
export const LOCAL_MODEL = process.env.LOCAL_MODEL ?? "qwen3:4b-instruct";
export const LOCAL_EMBED_MODEL = "nomic-embed-text";
/** Vector size of nomic-embed-text (measured). */
export const LOCAL_EMBED_DIMS = 768;
/** Default Ollama Cloud model: open weights, cheap, listed by the connector's `/api/tags`. */
export const CLOUD_MODEL = "gpt-oss:120b";

/** Local calls skip the gateway, so its 120 s limit doesn't apply. A cold 4B load on CPU takes about 10 s. */
const LOCAL_TIMEOUT_MS = 180_000;
/**
 * Output cap unless the caller sets `options.num_predict`. Ollama's default is unlimited, and a
 * small model that loops would hold the CPU until the timeout. 1024 tokens is about 55 s at 19 tok/s.
 */
export const LOCAL_NUM_PREDICT = 1024;

// ---------------------------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------------------------

export interface ChatMessage<S extends string = string> {
  role: "system" | "user" | "assistant";
  content: S;
}

/** Either one user prompt or a full message list. */
export type ChatInput<S extends string = string> =
  | { prompt: S; messages?: never }
  | { messages: Array<ChatMessage<S>>; prompt?: never };

/** `think` as Ollama takes it: on/off, or a level for models that support levels (gpt-oss). */
export type Think = boolean | "low" | "medium" | "high";

interface OllamaChatResponse {
  model?: string;
  message?: { role: string; content: string; thinking?: string };
  done_reason?: string;
  load_duration?: number; // ns
  prompt_eval_count?: number;
  eval_count?: number;
}

declare const redactedBrand: unique symbol;
/** Text that came out of `redact()` or was declared free of personal data with `markPublic()`. */
export type RedactedText = string & { readonly [redactedBrand]: true };

/** Declare text with no personal data (agent instructions, public web pages) safe to send to the cloud. */
export function markPublic(text: string): RedactedText {
  return text as RedactedText;
}

// ---------------------------------------------------------------------------------------------
// Local chat + embeddings
// ---------------------------------------------------------------------------------------------

export type LocalChatOptions = ChatInput & {
  model?: string;
  system?: string;
  /** JSON Schema for Ollama structured outputs (grammar-constrained decoding), or "json" for any JSON. */
  format?: Record<string, unknown> | "json";
  /**
   * Sent only when set. Do not pass `false` to the installed `qwen3:4b`: it is a thinking-only
   * build, so Ollama stops splitting the reasoning out and it lands in `content`.
   */
  think?: Think;
  /** Ollama runtime options. Defaults: `num_predict` LOCAL_NUM_PREDICT, and `temperature` 0 when `format` is set. */
  options?: Record<string, unknown>;
  /** How long Ollama keeps the model loaded after this call (e.g. "10m", 0 to unload). */
  keepAlive?: string | number;
  actor?: string;
  label?: string;
};

export interface LocalChatResult<T = unknown> {
  text: string;
  /** Parsed `text` when `format` was set. */
  json?: T;
  thinking?: string;
  ms: number;
  evalCount: number;
  promptEvalCount: number;
  /** Model load time inside this call. Seconds here means a cold start. */
  loadMs: number;
  model: string;
}

/** Thrown when `format` was requested but the reply is not JSON, typically cut off by `num_predict`. */
export class OllamaFormatError extends Error {
  override name = "OllamaFormatError";
}

export async function localChat<T = unknown>(opts: LocalChatOptions): Promise<LocalChatResult<T>> {
  const model = opts.model ?? LOCAL_MODEL;
  const label = opts.label ?? (opts.format ? "local structured chat" : "local chat");
  const options = { num_predict: LOCAL_NUM_PREDICT, ...(opts.format !== undefined && { temperature: 0 }), ...opts.options };
  const r = await callUrl<OllamaChatResponse>("ollama-local", `${OLLAMA_LOCAL_URL}/api/chat`, {
    json: {
      model,
      messages: withSystem(opts.system, toMessages(opts)),
      stream: false,
      ...(opts.format !== undefined && { format: opts.format }),
      ...(opts.think !== undefined && { think: opts.think }),
      ...(opts.keepAlive !== undefined && { keep_alive: opts.keepAlive }),
      options,
    },
    actor: opts.actor ?? "local-llm",
    label,
    retries: 1,
    timeoutMs: LOCAL_TIMEOUT_MS,
    summarize: (p) => describeChat(label, model, p as OllamaChatResponse),
  });
  const d = r.data;
  const { text, thinking } = splitThinking(d.message?.content ?? "", d.message?.thinking);
  const result: LocalChatResult<T> = {
    text,
    ms: r.ms,
    evalCount: d.eval_count ?? 0,
    promptEvalCount: d.prompt_eval_count ?? 0,
    loadMs: (d.load_duration ?? 0) / 1e6,
    model: d.model ?? model,
    ...(thinking && { thinking }),
  };
  if (opts.format !== undefined) {
    try {
      result.json = JSON.parse(text) as T;
    } catch {
      throw new OllamaFormatError(
        `${model} returned ${text.length} chars that are not JSON (done_reason ${d.done_reason ?? "?"}); ` +
          `raise options.num_predict if it was cut off`,
      );
    }
  }
  return result;
}

/**
 * Separate reasoning from the answer. When `think` is on, Ollama returns reasoning in
 * `message.thinking`. With `think:false`, a thinking-only model leaves it inline in `content`,
 * either as `<think>…</think>` or as text that ends in a stray `</think>`.
 */
export function splitThinking(content: string, thinking?: string): { text: string; thinking?: string } {
  const parts = thinking?.trim() ? [thinking.trim()] : [];
  let text = content.replace(/<think>([\s\S]*?)<\/think>/g, (_, t: string) => {
    parts.push(t.trim());
    return "";
  });
  const stray = text.lastIndexOf("</think>");
  if (stray !== -1) {
    parts.push(text.slice(0, stray).trim());
    text = text.slice(stray + "</think>".length);
  }
  const reasoning = parts.filter(Boolean).join("\n");
  return { text: text.trim(), ...(reasoning && { thinking: reasoning }) };
}

/** nomic-embed-text was trained with task prefixes. Retrieval works best with documents and queries marked. */
export type EmbedTask = "search_document" | "search_query" | "clustering" | "classification";

export interface EmbedOptions {
  /** Adds the nomic task prefix (`search_query: …`). Ignored for other models. */
  task?: EmbedTask;
  actor?: string;
  label?: string;
}

/** One vector per input text, computed on the VM. */
export async function localEmbed(texts: string[], model = LOCAL_EMBED_MODEL, opts: EmbedOptions = {}): Promise<number[][]> {
  if (texts.length === 0) return [];
  const input = opts.task && model.startsWith("nomic-embed-text") ? texts.map((t) => `${opts.task}: ${t}`) : texts;
  const label = opts.label ?? `local embed ×${texts.length}`;
  const r = await callUrl<{ embeddings?: number[][] }>("ollama-local", `${OLLAMA_LOCAL_URL}/api/embed`, {
    json: { model, input },
    actor: opts.actor ?? "local-llm",
    label,
    retries: 1,
    timeoutMs: LOCAL_TIMEOUT_MS,
    summarize: (p) => {
      const e = (p as { embeddings?: number[][] }).embeddings ?? [];
      return `${label}: ${model} → ${e.length} × ${e[0]?.length ?? 0} dims`;
    },
  });
  const vectors = r.data.embeddings;
  if (!vectors || vectors.length !== texts.length) {
    throw new Error(`${model} returned ${vectors?.length ?? 0} embeddings for ${texts.length} inputs`);
  }
  return vectors;
}

// ---------------------------------------------------------------------------------------------
// Ollama Cloud (through the gateway)
// ---------------------------------------------------------------------------------------------

/**
 * List prices in USD per million tokens, from ollama.com/pricing (read 2026-11-28). None has been
 * checked against a bill, because the account is unfunded. Off-peak discounts are not modelled.
 */
export const CLOUD_PRICES: Readonly<Record<string, { input: number; output: number }>> = {
  "gpt-oss:20b": { input: 0.07, output: 0.3 },
  "gpt-oss:120b": { input: 0.15, output: 0.6 },
  "glm-5.3-flash": { input: 0.15, output: 0.5 },
  "deepseek-v4.1-flash": { input: 0.3, output: 1.2 },
  "kimi-k3": { input: 3, output: 15 },
};

export type CloudChatOptions = ChatInput<RedactedText> & {
  model?: string;
  system?: RedactedText;
  think?: Think;
  actor?: string;
  label?: string;
};

export interface CloudChatResult {
  text: string;
  thinking?: string;
  ms: number;
  evalCount: number;
  promptEvalCount: number;
  model: string;
  costUsd: number;
}

/** The cloud account has no credits: the gateway returns 402 "Add usage credits or subscribe…". Fall back to local. */
export class OllamaCloudUnfundedError extends GatewayError {
  constructor(status: number, body?: string) {
    super(
      "Ollama Cloud account has no usage credits (HTTP 402). Use localChat, or add credits at https://ollama.com/plans",
      status,
      "ollama",
      body,
    );
    this.name = "OllamaCloudUnfundedError";
  }
}

/** Chat with an Ollama Cloud model. Every string must be RedactedText. Cloud has no structured outputs. */
export async function cloudChat(opts: CloudChatOptions): Promise<CloudChatResult> {
  const model = opts.model ?? CLOUD_MODEL;
  const label = opts.label ?? "cloud chat";
  try {
    const r = await call<OllamaChatResponse>("ollama", "/api/chat", {
      json: {
        model,
        messages: withSystem(opts.system, toMessages(opts)),
        stream: false, // the gateway buffers NDJSON streams
        ...(opts.think !== undefined && { think: opts.think }),
      },
      actor: opts.actor ?? "cloud-llm",
      label,
      cost: (p) => cloudCost(model, p as OllamaChatResponse),
      summarize: (p) => describeChat(label, model, p as OllamaChatResponse),
    });
    const d = r.data;
    const { text, thinking } = splitThinking(d.message?.content ?? "", d.message?.thinking);
    return {
      text,
      ms: r.ms,
      evalCount: d.eval_count ?? 0,
      promptEvalCount: d.prompt_eval_count ?? 0,
      model: d.model ?? model,
      costUsd: r.costUsd,
      ...(thinking && { thinking }),
    };
  } catch (err) {
    if (err instanceof GatewayError && (err.status === 402 || /add usage credits/i.test(err.body ?? err.message))) {
      throw new OllamaCloudUnfundedError(err.status, err.body);
    }
    throw err;
  }
}

function cloudCost(model: string, d: OllamaChatResponse): number {
  const p = CLOUD_PRICES[model];
  return p ? ((d.prompt_eval_count ?? 0) * p.input + (d.eval_count ?? 0) * p.output) / 1e6 : 0;
}

export interface PrivateChatOptions {
  prompt: string;
  system?: string;
  cloudModel?: string;
  localModel?: string;
  actor?: string;
}

export interface PrivateChatResult {
  text: string;
  servedBy: "cloud" | "local";
  model: string;
  /** Sensitive spans that never left the VM. */
  spansKept: number;
  ms: number;
}

/**
 * Hybrid inference with the privacy split built in: redact on the VM, send only placeholders to
 * the cloud model, restore the originals locally. If the cloud account is unfunded, the local
 * model answers from the original text, which never leaves the VM either way.
 */
export async function privateChat(opts: PrivateChatOptions): Promise<PrivateChatResult> {
  const t0 = performance.now();
  const actor = opts.actor ?? "privacy";
  const r = await redact(opts.prompt, { actor });
  try {
    const c = await cloudChat({
      prompt: r.redacted,
      ...(opts.system !== undefined && { system: markPublic(opts.system) }),
      ...(opts.cloudModel !== undefined && { model: opts.cloudModel }),
      actor,
    });
    const text = unredact(c.text, r.map);
    return { text, servedBy: "cloud", model: c.model, spansKept: r.spans.length, ms: performance.now() - t0 };
  } catch (err) {
    if (!(err instanceof OllamaCloudUnfundedError)) throw err;
    ledger().record({
      kind: "decision",
      actor,
      provider: "ollama-local",
      summary: "Ollama Cloud is unfunded (402), so the local model answers instead",
    });
    const l = await localChat({
      prompt: opts.prompt,
      ...(opts.system !== undefined && { system: opts.system }),
      ...(opts.localModel !== undefined && { model: opts.localModel }),
      actor,
    });
    return { text: l.text, servedBy: "local", model: l.model, spansKept: r.spans.length, ms: performance.now() - t0 };
  }
}

// ---------------------------------------------------------------------------------------------
// Redaction: deterministic detectors + the local model, nothing leaves the VM
// ---------------------------------------------------------------------------------------------

export type SensitiveKind = "PERSON" | "ADDRESS" | "EMAIL" | "PHONE" | "CARD" | "IBAN" | "SSN";
export const SENSITIVE_KINDS: readonly SensitiveKind[] = ["PERSON", "ADDRESS", "EMAIL", "PHONE", "CARD", "IBAN", "SSN"];
/** Kinds only the local model can find. Street addresses are found by both the regex and the model. */
const MODEL_KINDS: readonly SensitiveKind[] = ["PERSON", "ADDRESS"];

export interface RedactSpan {
  /** Offsets into the original text. */
  start: number;
  end: number;
  kind: SensitiveKind;
  placeholder: string;
  source: "regex" | "model";
}

export interface RedactResult {
  redacted: RedactedText;
  /** placeholder → original value. Keep it on the VM. */
  map: Record<string, string>;
  spans: RedactSpan[];
  /** Local model that looked for names and addresses, or null for a regex-only pass. */
  model: string | null;
}

export interface RedactOptions {
  /** Kinds to redact. Default: all. */
  kinds?: readonly SensitiveKind[];
  /** Local model for names and addresses, or `false` for a regex-only pass. Default LOCAL_MODEL. */
  model?: string | false;
  /** Extend an earlier map, so a whole conversation keeps one placeholder per value. */
  map?: Readonly<Record<string, string>>;
  actor?: string;
}

interface Detector {
  kind: SensitiveKind;
  re: RegExp;
  accept?: (match: string) => boolean;
}

const STREET_TYPES =
  "Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace|Parkway|Pkwy|Highway|Hwy|Circle|Square|Close|Crescent";

/** Ordered by precedence: an IBAN contains digit runs that could pass for a card or phone number. */
const DETECTORS: readonly Detector[] = [
  { kind: "EMAIL", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  { kind: "IBAN", re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, accept: isIban },
  { kind: "CARD", re: /\b\d(?:[ -]?\d){12,18}\b/g, accept: isLuhn },
  { kind: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { kind: "PHONE", re: /(?<![\w+])(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,4}\)[ .-]?)?\d{2,4}(?:[ .-]?\d{2,4}){1,4}(?!\w)/g, accept: isPhone },
  {
    kind: "ADDRESS",
    re: new RegExp(
      String.raw`\b\d{1,5}[A-Za-z]?(?:\s+[A-Z][A-Za-z'.-]*){1,4}\s+(?:${STREET_TYPES})\b\.?` +
        String.raw`(?:,?\s+(?:Apt|Apartment|Suite|Ste|Unit|Flat|#)\.?\s*[\w-]+)?`,
      "g",
    ),
  },
];

/**
 * Flat string lists, not an array of {text, kind} objects. On qwen3:4b-instruct the flat form found
 * 12/12 names and addresses in the eval texts; the nested form found 6/12 (docs/facts/llm.md).
 */
const NER_SCHEMA = {
  type: "object",
  properties: {
    people: { type: "array", items: { type: "string" } },
    addresses: { type: "array", items: { type: "string" } },
  },
  required: ["people", "addresses"],
} as const;

const NER_SYSTEM =
  "You find personal data for redaction. From the user's text, list every person's name in `people` " +
  "(full names, first names on their own, and names after titles such as Dr. or Grandma) and every street address in `addresses`. " +
  "Copy each one exactly as it appears. Do not list companies, products, usernames, cities on their own, dates or numbers.";

/** About 1K tokens per chunk keeps each model pass well inside the default 4K context. */
const NER_CHUNK_CHARS = 3_000;

/**
 * Replace personal data with stable placeholders such as `⟦PERSON_1⟧`. The same value always gets
 * the same placeholder. Regexes catch emails, IBANs (mod-97), cards (Luhn), SSNs, phones and
 * street addresses. The local model finds names and other addresses. Fails closed: if the model
 * pass cannot run, this throws rather than returning a partial redaction. Writes one "decision"
 * ledger row with counts only, never values.
 */
export async function redact(text: string, opts: RedactOptions = {}): Promise<RedactResult> {
  const t0 = performance.now();
  const kinds = new Set(opts.kinds ?? SENSITIVE_KINDS);
  const taken: Array<Omit<RedactSpan, "placeholder">> = [];
  const free = (start: number, end: number) => taken.every((s) => end <= s.start || start >= s.end);

  for (const d of DETECTORS) {
    if (!kinds.has(d.kind)) continue;
    for (const m of text.matchAll(d.re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if ((!d.accept || d.accept(m[0])) && free(start, end)) taken.push({ start, end, kind: d.kind, source: "regex" });
    }
  }

  const modelKinds = MODEL_KINDS.filter((k) => kinds.has(k));
  const model = opts.model === false || modelKinds.length === 0 ? null : (opts.model ?? LOCAL_MODEL);
  if (model) {
    const found = await findEntities(text, model, opts.actor);
    // Longest first, so "Marcus Oyelaran" claims its span before a bare "Marcus" elsewhere.
    for (const e of found.filter((f) => modelKinds.includes(f.kind)).sort((a, b) => b.text.length - a.text.length)) {
      for (const [start, end] of occurrences(text, e.text)) {
        if (free(start, end)) taken.push({ start, end, kind: e.kind, source: "model" });
      }
    }
  }

  // Number placeholders in reading order, reusing one placeholder per distinct value.
  const map: Record<string, string> = { ...opts.map };
  const byValue = new Map<string, string>(Object.entries(map).map(([ph, value]) => [`${kindOf(ph)}\u0000${value}`, ph]));
  const counters = new Map<string, number>();
  for (const ph of Object.keys(map)) counters.set(kindOf(ph), Math.max(counters.get(kindOf(ph)) ?? 0, numberOf(ph)));
  const spans: RedactSpan[] = taken
    .sort((a, b) => a.start - b.start)
    .map((s) => {
      const value = text.slice(s.start, s.end);
      const key = `${s.kind}\u0000${value}`;
      let placeholder = byValue.get(key);
      if (!placeholder) {
        const n = (counters.get(s.kind) ?? 0) + 1;
        counters.set(s.kind, n);
        placeholder = `⟦${s.kind}_${n}⟧`;
        byValue.set(key, placeholder);
        map[placeholder] = value;
      }
      return { ...s, placeholder };
    });

  let redacted = "";
  let cursor = 0;
  for (const s of spans) {
    redacted += text.slice(cursor, s.start) + s.placeholder;
    cursor = s.end;
  }
  redacted += text.slice(cursor);

  const counts: Partial<Record<SensitiveKind, number>> = {};
  for (const s of spans) counts[s.kind] = (counts[s.kind] ?? 0) + 1;
  const breakdown = Object.entries(counts)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
  ledger().record({
    kind: "decision",
    actor: opts.actor ?? "privacy",
    provider: "ollama-local",
    ms: performance.now() - t0,
    summary: spans.length
      ? `Redacted ${spans.length} sensitive span${spans.length === 1 ? "" : "s"} on this VM (${breakdown}); only placeholders may leave`
      : `Redaction found no sensitive spans in ${text.length} chars`,
    data: { counts, model, chars: text.length, regexOnly: model === null },
  });
  return { redacted: redacted as RedactedText, map, spans, model };
}

/** Put the original values back. Tolerates whitespace a model may add inside the brackets. */
export function unredact(text: string, map: Readonly<Record<string, string>>): string {
  return text.replace(/⟦\s*([A-Z]+_\d+)\s*⟧/g, (m, id: string) => map[`⟦${id}⟧`] ?? m);
}

async function findEntities(text: string, model: string, actor?: string): Promise<Array<{ text: string; kind: SensitiveKind }>> {
  const out: Array<{ text: string; kind: SensitiveKind }> = [];
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
  for (const chunk of chunks(text, NER_CHUNK_CHARS)) {
    const r = await localChat<{ people?: unknown; addresses?: unknown }>({
      model,
      system: NER_SYSTEM,
      prompt: chunk,
      format: NER_SCHEMA,
      actor: actor ?? "privacy",
      label: "redact: find names and addresses",
    });
    const found = [
      ...strings(r.json?.people).map((t) => ({ text: t.trim(), kind: "PERSON" as const })),
      ...strings(r.json?.addresses).map((t) => ({ text: t.trim(), kind: "ADDRESS" as const })),
    ];
    out.push(...found.filter((e) => e.text.length >= 2));
  }
  return out;
}

/** Every [start, end) of `needle` in `hay`. Falls back to a case-insensitive search if there is no exact hit. */
function occurrences(hay: string, needle: string): Array<[number, number]> {
  const find = (h: string, n: string) => {
    const hits: Array<[number, number]> = [];
    for (let i = h.indexOf(n); i !== -1; i = h.indexOf(n, i + n.length)) hits.push([i, i + n.length]);
    return hits;
  };
  const exact = find(hay, needle);
  // Lower-casing can change length for a few characters (e.g. "İ"); offsets are only safe when it doesn't.
  const lower = hay.toLowerCase();
  return exact.length || lower.length !== hay.length ? exact : find(lower, needle.toLowerCase());
}

/** Split on sentence ends, keeping each chunk under `max` chars (a single longer sentence is hard-split). */
function chunks(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = "";
  for (const sentence of text.split(/(?<=[.!?\n])\s+/)) {
    if (cur && cur.length + sentence.length + 1 > max) {
      out.push(cur);
      cur = "";
    }
    for (let s = sentence; s.length; s = s.slice(max)) {
      const piece = s.slice(0, max);
      if (cur && cur.length + piece.length + 1 > max) {
        out.push(cur);
        cur = "";
      }
      cur = cur ? `${cur} ${piece}` : piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

const kindOf = (placeholder: string) => placeholder.replace(/^⟦|_\d+⟧$/g, "");
const numberOf = (placeholder: string) => Number(/_(\d+)⟧$/.exec(placeholder)?.[1] ?? 0);

function isLuhn(s: string): boolean {
  const digits = s.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

function isIban(s: string): boolean {
  const iban = s.replace(/ /g, "");
  if (iban.length < 15 || iban.length > 34) return false;
  let rem = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const v = ch >= "A" ? ch.charCodeAt(0) - 55 : Number(ch);
    rem = (rem * (v > 9 ? 100 : 10) + v) % 97;
  }
  return rem === 1;
}

/** International (+CC, 8–15 digits), national (10–11 digits) or local 3-4 numbers. Longer digit runs are account numbers. */
function isPhone(s: string): boolean {
  const digits = s.replace(/\D/g, "").length;
  if (s.startsWith("+")) return digits >= 8 && digits <= 15;
  return (digits >= 10 && digits <= 11) || /^\d{3}[ .-]\d{4}$/.test(s);
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function toMessages<S extends string>(c: ChatInput<S>): Array<ChatMessage<S>> {
  if (c.messages) return c.messages;
  if (c.prompt !== undefined) return [{ role: "user", content: c.prompt }];
  throw new TypeError("Pass either prompt or messages");
}

function withSystem<S extends string>(system: S | undefined, messages: Array<ChatMessage<S>>): Array<ChatMessage<S>> {
  return system ? [{ role: "system", content: system }, ...messages] : messages;
}

function describeChat(label: string, model: string, d: OllamaChatResponse): string {
  const loadMs = (d.load_duration ?? 0) / 1e6;
  const cold = loadMs > 1_000 ? `, cold load ${(loadMs / 1_000).toFixed(1)} s` : "";
  return `${label}: ${d.model ?? model} ${d.prompt_eval_count ?? 0} in / ${d.eval_count ?? 0} out${cold}`;
}
