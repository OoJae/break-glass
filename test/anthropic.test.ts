/**
 * Claude partner module against fixtures: no network. fetch is mocked, the gateway base comes from
 * GATEWAY_ANTHROPIC_BASE (so no discovery call), and the ledger writes to a temp AGENT_HOME.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import {
  ANTHROPIC_VERSION,
  ClaudeExtractError,
  ClaudeMaxTokensError,
  ClaudeRefusalError,
  DEFAULT_MAX_TOKENS,
  MODELS,
  complete,
  extract,
  priceOf,
  validate,
  type JsonSchema,
  type MessagesResponse,
} from "../src/partners/anthropic.ts";

process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "anthropic-test-"));
process.env.GATEWAY_ANTHROPIC_BASE = "https://gateway.test/v1/gateway/anthropic/conn";

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
const sent: Sent[] = [];
let reply: (body: Record<string, unknown>) => Response = () => new Response("no fixture", { status: 599 });

const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  sent.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) }, body });
  return reply(body);
}) as typeof fetch);
afterAll(() => fetchSpy.mockRestore());
beforeEach(() => {
  sent.length = 0;
});

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** Shape of a real claude-haiku-5-5 reply through the gateway: an empty thinking block, then text. */
function message(over: Partial<MessagesResponse> = {}): MessagesResponse {
  return {
    id: "msg_fixture",
    model: "claude-haiku-5-5",
    content: [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: "Sprites are persistent Linux VMs." },
    ],
    stop_reason: "end_turn",
    stop_details: null,
    usage: { input_tokens: 1_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ...over,
  };
}

describe("priceOf", () => {
  test("plain input and output on Haiku 5.5", () => {
    expect(priceOf("claude-haiku-5-5", { input_tokens: 1_000, output_tokens: 500 })).toBeCloseTo(0.00035, 12);
  });

  test("counts cache reads and 5-minute cache writes", () => {
    const usage = { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2_000 };
    // 100 × 0.10 + 10,000 × 0.01 + 2,000 × 0.125 + 200 × 0.50 = 460 µ$
    expect(priceOf("claude-haiku-5-5", usage)).toBeCloseTo(0.00046, 12);
  });

  test("prices 1-hour cache writes at 2x input", () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1_000_000,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 },
    };
    expect(priceOf("claude-sonnet-5-5", usage)).toBeCloseTo(4, 9);
  });

  test("Haiku 5.5 switches rate card above 100K prompt tokens", () => {
    expect(priceOf("claude-haiku-5-5", { input_tokens: 150_000, output_tokens: 1_000 })).toBeCloseTo(0.0775, 9);
  });

  test("Sonnet and Opus 5.5 cache reads are 0.05x input", () => {
    expect(priceOf("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1e6 })).toBeCloseTo(0.1, 9);
    expect(priceOf("claude-opus-5-5", { input_tokens: 1e6, output_tokens: 1e6 })).toBeCloseTo(24, 9);
  });

  test("unknown model costs 0; a date suffix falls back to the base card", () => {
    expect(priceOf("claude-unknown-9", { input_tokens: 1e6, output_tokens: 1e6 })).toBe(0);
    expect(priceOf("claude-haiku-5-5-20261101", { input_tokens: 50_000, output_tokens: 0 })).toBeCloseTo(0.005, 12);
  });
});

describe("complete", () => {
  test("sends a keyless, versioned request and returns only the text blocks", async () => {
    reply = () => json(message());
    const r = await complete({ prompt: "What is a Sprite?", actor: "test" });

    expect(sent).toHaveLength(1);
    const req = sent[0]!;
    expect(req.url).toBe("https://gateway.test/v1/gateway/anthropic/conn/v1/messages");
    expect(req.headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
    expect(Object.keys(req.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
    expect(Object.keys(req.headers).map((h) => h.toLowerCase())).not.toContain("x-api-key");
    expect(req.body).toEqual({
      model: MODELS.fast,
      max_tokens: DEFAULT_MAX_TOKENS,
      messages: [{ role: "user", content: "What is a Sprite?" }],
    });

    expect(r.text).toBe("Sprites are persistent Linux VMs.");
    expect(r.stopReason).toBe("end_turn");
    expect(r.costUsd).toBeCloseTo(0.00035, 12);

    const row = ledger().recent(1)[0]!;
    expect(row.provider).toBe("anthropic");
    expect(row.actor).toBe("test");
    expect(row.costUsd).toBeCloseTo(0.00035, 12);
    expect(row.summary).toContain("claude-haiku-5-5 1000 in / 500 out → end_turn");
  });

  test("the ledger line shows cache use and thinking tokens, never content", async () => {
    reply = () =>
      json(
        message({
          usage: {
            input_tokens: 13,
            output_tokens: 254,
            cache_read_input_tokens: 1_673,
            cache_creation_input_tokens: 0,
            output_tokens_details: { thinking_tokens: 142 },
          },
        }),
      );
    await complete({ prompt: "secret question", label: "probe" });
    const row = ledger().recent(1)[0]!;
    expect(row.summary).toBe("probe: claude-haiku-5-5 13 in (cache read 1673, write 0) / 254 out (142 thinking) → end_turn");
    expect(JSON.stringify(row)).not.toContain("secret");
  });

  test("Sonnet and Opus get the server-side refusal fallback; Haiku does not", async () => {
    reply = (b) => json(message({ model: String(b.model) }));
    await complete({ model: "smart", prompt: "hi" });
    expect(sent[0]!.body.fallbacks).toBe("default");
    expect(sent[0]!.headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");

    await complete({ model: "fast", prompt: "hi" });
    expect(sent[1]!.body.fallbacks).toBeUndefined();
    expect(sent[1]!.headers["anthropic-beta"]).toBeUndefined();
  });

  test("cacheSystem marks the system prompt with cache_control; effort goes in output_config", async () => {
    reply = () => json(message());
    await complete({ system: "Long, stable instructions.", cacheSystem: "1h", effort: "low", prompt: "hi", maxTokens: 300 });
    expect(sent[0]!.body.system).toEqual([
      { type: "text", text: "Long, stable instructions.", cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
    expect(sent[0]!.body.output_config).toEqual({ effort: "low" });
    expect(sent[0]!.body.max_tokens).toBe(300);
  });

  test("max_tokens with no text throws, and still reports what it cost", async () => {
    reply = () =>
      json(message({ content: [{ type: "thinking", thinking: "", signature: "s" }], stop_reason: "max_tokens" }));
    const err = await complete({ prompt: "hi", maxTokens: 50 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeMaxTokensError);
    const e = err as ClaudeMaxTokensError;
    expect(e.partialText).toBe("");
    expect(e.maxTokens).toBe(50);
    expect(e.costUsd).toBeCloseTo(0.00035, 12);
    expect(e.message).toContain("thinking used the budget");
  });

  test("allowTruncated returns the partial text instead", async () => {
    reply = () => json(message({ content: [{ type: "text", text: "Sprites are" }], stop_reason: "max_tokens" }));
    const r = await complete({ prompt: "hi", allowTruncated: true });
    expect(r).toMatchObject({ text: "Sprites are", stopReason: "max_tokens" });
  });

  test("refusal throws with the classifier category", async () => {
    reply = () =>
      json(
        message({
          content: [],
          stop_reason: "refusal",
          stop_details: { type: "refusal", category: "cyber", explanation: "exploit development" },
        }),
      );
    const err = await complete({ prompt: "…" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeRefusalError);
    expect((err as ClaudeRefusalError).category).toBe("cyber");
  });

  test("prices every attempt when a fallback model also ran", async () => {
    reply = () =>
      json(
        message({
          model: "claude-sonnet-5-5",
          usage: {
            input_tokens: 1_000,
            output_tokens: 100,
            iterations: [
              { type: "message", model: "claude-opus-5-5", input_tokens: 1_000, output_tokens: 0 },
              { type: "fallback_message", model: "claude-sonnet-5-5", input_tokens: 1_000, output_tokens: 100 },
            ],
          },
        }),
      );
    const r = await complete({ model: "best", prompt: "hi" });
    // Opus attempt: 1,000 × $4/M; Sonnet attempt: 1,000 × $2/M + 100 × $10/M
    expect(r.costUsd).toBeCloseTo(0.004 + 0.002 + 0.001, 12);
  });
});

describe("extract", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: {
      merchant: { type: "string" },
      total: { type: "number" },
      currency: { type: "string", enum: ["USD", "EUR"] },
    },
    required: ["merchant", "total", "currency"],
  };
  const toolReply = (input: unknown, model = "claude-haiku-5-5") =>
    json(
      message({
        model,
        content: [{ type: "tool_use", id: "toolu_1", name: "record_result", input }],
        stop_reason: "tool_use",
      }),
    );

  test("Haiku: forced tool call, typed result", async () => {
    reply = () => toolReply({ merchant: "Lyft", total: 23.4, currency: "USD" });
    const r = await extract<{ merchant: string; total: number; currency: string }>({ prompt: "Lyft $23.40", schema });
    expect(r.data).toEqual({ merchant: "Lyft", total: 23.4, currency: "USD" });
    expect(sent[0]!.body.tool_choice).toEqual({ type: "tool", name: "record_result" });
    expect(sent[0]!.body.tools).toEqual([
      { name: "record_result", description: expect.any(String), input_schema: schema },
    ]);
  });

  test("Sonnet 5.5 rejects forced tool_choice, so extract uses auto plus an instruction", async () => {
    reply = (b) => toolReply({ merchant: "Lyft", total: 23.4, currency: "USD" }, String(b.model));
    await extract({ model: "smart", system: "You read receipts.", prompt: "Lyft $23.40", schema });
    expect(sent[0]!.body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
    expect(String(sent[0]!.body.system)).toBe("You read receipts.\n\nAnswer only by calling the record_result tool exactly once.");
  });

  test("no tool call is a clear error", async () => {
    reply = () => json(message({ content: [{ type: "text", text: "It was Lyft." }] }));
    const err = await extract({ model: "best", prompt: "Lyft $23.40", schema }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeExtractError);
    expect((err as ClaudeExtractError).message).toContain("without calling record_result");
    expect((err as ClaudeExtractError).received).toBe("It was Lyft.");
  });

  test("schema violations are reported by path", async () => {
    reply = () => toolReply({ merchant: "Lyft", total: "23.40", currency: "GBP" });
    const err = (await extract({ prompt: "Lyft £23.40", schema }).catch((e: unknown) => e)) as ClaudeExtractError;
    expect(err).toBeInstanceOf(ClaudeExtractError);
    expect(err.issues).toEqual(["$.total: expected number, got string", '$.currency: expected one of ["USD","EUR"]']);
  });

  test("a tool call cut off at max_tokens throws ClaudeMaxTokensError", async () => {
    reply = () =>
      json(message({ content: [{ type: "tool_use", id: "t", name: "record_result", input: {} }], stop_reason: "max_tokens" }));
    await expect(extract({ prompt: "x", schema, maxTokens: 20 })).rejects.toBeInstanceOf(ClaudeMaxTokensError);
  });
});

describe("validate", () => {
  test("nested objects, arrays, integers, additionalProperties", () => {
    const s: JsonSchema = {
      type: "object",
      additionalProperties: false,
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: { type: "object", required: ["qty"], properties: { qty: { type: "integer" } } },
        },
        note: { type: ["string", "null"] },
      },
    };
    expect(validate(s, { items: [{ qty: 2 }], note: null })).toEqual([]);
    expect(validate(s, { items: [{ qty: 1.5 }, {}], extra: true })).toEqual([
      "$.items[0].qty: expected integer, got number",
      "$.items[1].qty: required",
      "$.extra: not allowed",
    ]);
    expect(validate(s, [])).toEqual(["$: expected object, got array"]);
  });
});
