/**
 * Unit tests for src/partners/jev.ts. No network: `fetch` is replaced by a fake gateway that serves
 * fixtures built from the response examples in https://api.typesafe.ai/openapi.json (0.2.0).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import {
  JEV_MODEL,
  JEV_USD_PER_INPUT_TOKEN,
  JevShapeError,
  band,
  box,
  choice,
  choiceConfidence,
  estimateTokens,
  fanout,
  judge,
  listModels,
  noul,
  parseSystemOneResponse,
  score,
  scoreConfidence,
  seededShuffle,
  type SystemOneRequest,
  type SystemOneResponse,
  type WireAnswer,
  type WireQuestion,
} from "../src/partners/jev.ts";

// ---------- fixtures: OpenAPI response examples (model id pinned to the version we request) ----------
const OPENAPI_EXAMPLES = {
  noul: {
    model: JEV_MODEL,
    answers: { billing: { type: "noul", noul: 0.98 } },
    usage: { input_tokens: 120, output_tokens: 12 },
  },
  choice: {
    model: JEV_MODEL,
    answers: {
      tone: { type: "choice", choice: "calm", confidence: 0.7, probabilities: { angry: 0.15, calm: 0.8, excited: 0.05 } },
    },
    usage: { input_tokens: 120, output_tokens: 12 },
  },
  score: {
    model: JEV_MODEL,
    answers: {
      urgency: {
        type: "score",
        score: 1.7,
        confidence: 0.55,
        legend: { "0": "Can wait", "1": "Needs attention this week", "2": "Needs attention today" },
        probabilities: { "0": 0.1, "1": 0.1, "2": 0.8 },
      },
    },
    usage: { input_tokens: 120, output_tokens: 12 },
  },
  box: {
    model: JEV_MODEL,
    answers: { red_rectangle: { type: "box", box: { top: 0.2, bottom: 0.66, left: 0.19, right: 0.68 }, confidence: null } },
    usage: { input_tokens: 285, output_tokens: 20 },
  },
} satisfies Record<string, SystemOneResponse>;

const MODELS_EXAMPLE = { models: [{ name: "jev-latest", description: "General-purpose system one model.", release_date: "2026-09-15" }] };

// ---------- fake gateway ----------
interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body: SystemOneRequest;
}
let seen: Seen[] = [];
let respond: (req: Seen) => Response = () => json(500, { detail: "no handler" });
const realFetch = globalThis.fetch;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * A fake Jev with a deliberate first-option bias: the option listed first gets 0.6, the rest share 0.4.
 * Nouls answer 0.9 when the instruction mentions "urgent", else 0.1. Scores put 0.7 on the top level.
 */
function biasedJev(req: Seen): Response {
  const answers: Record<string, WireAnswer> = {};
  for (const [name, q] of Object.entries(req.body.questions) as Array<[string, WireQuestion]>) {
    if (q.type === "noul") answers[name] = { type: "noul", noul: /urgent/i.test(JSON.stringify(q.instructions)) ? 0.9 : 0.1 };
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      const rest = keys.length > 1 ? 0.4 / (keys.length - 1) : 0;
      const probabilities = Object.fromEntries(keys.map((k, i) => [k, keys.length === 1 ? 1 : i === 0 ? 0.6 : rest]));
      answers[name] = { type: "choice", choice: keys[0] as string, confidence: choiceConfidence(Object.values(probabilities)), probabilities };
    }
    if (q.type === "score") {
      const n = q.criteria.length;
      const probs = q.criteria.map((_, i) => (n === 1 ? 1 : i === n - 1 ? 0.7 : 0.3 / (n - 1)));
      answers[name] = {
        type: "score",
        score: probs.reduce((s, p, i) => s + p * i, 0),
        confidence: scoreConfidence(probs),
        legend: Object.fromEntries(q.criteria.map((c, i) => [String(i), c])),
        probabilities: Object.fromEntries(probs.map((p, i) => [String(i), p])),
      };
    }
    if (q.type === "box") answers[name] = { type: "box", box: { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 }, confidence: null };
  }
  const input = estimateTokens(JSON.stringify(req.body));
  return json(200, { model: JEV_MODEL, answers, usage: { input_tokens: input, output_tokens: Object.keys(answers).length } });
}

beforeAll(() => {
  process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "jev-test-"));
  process.env.GATEWAY_TYPESAFE_BASE = "http://gateway.test/v1/gateway/typesafe/conn";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const raw = typeof init?.body === "string" ? init.body : "";
    const req: Seen = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: raw ? JSON.parse(raw) : null };
    seen.push(req);
    return respond(req);
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  seen = [];
  respond = biasedJev;
});

const TICKET = "I was charged twice for my subscription this month. Please refund the extra charge.";

// ---------- builders, band, formulas ----------
describe("builders", () => {
  test("choice validates option count and rejects integer-like names", () => {
    expect(() => choice("x", {})).toThrow(RangeError);
    expect(() => choice("x", Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`o${i}`, null])))).toThrow(RangeError);
    expect(() => choice("x", { "1": "one", two: "two" })).toThrow(TypeError);
    expect(choice("x", { a: "A", b: null }).options).toEqual(["a", "b"]);
  });
  test("score takes 1–10 levels", () => {
    expect(() => score("x", [])).toThrow(RangeError);
    expect(() => score("x", Array.from({ length: 11 }, (_, i) => `l${i}`))).toThrow(RangeError);
    expect(score("x", ["low", "high"]).levels).toHaveLength(2);
  });
});

describe("band", () => {
  test("strict thresholds; the middle band is its own outcome", () => {
    expect(band(0.71)).toBe("yes");
    expect(band(0.7)).toBe("unsure");
    expect(band(0.5)).toBe("unsure");
    expect(band(0.3)).toBe("unsure");
    expect(band(0.29)).toBe("no");
    expect(band(0.95, 0.1, 0.9)).toBe("yes");
    expect(band(0.85, 0.1, 0.9)).toBe("unsure");
  });
  test("rejects non-probabilities and inverted bands", () => {
    expect(() => band(1.2)).toThrow(RangeError);
    expect(() => band(Number.NaN)).toThrow(RangeError);
    expect(() => band(0.5, 0.8, 0.2)).toThrow(RangeError);
  });
});

describe("published confidence formulas reproduce the OpenAPI examples", () => {
  test("choice: (p_max − 1/n)/(1 − 1/n)", () => {
    expect(choiceConfidence([0.15, 0.8, 0.05])).toBeCloseTo(0.7, 6); // OpenAPI choice example
    expect(choiceConfidence([0.6, 0.3, 0.1])).toBeCloseTo(0.4, 6); // docs: same as (0.6, 0.2, 0.2)
  });
  test("score: ordinal spread around the mode", () => {
    expect(scoreConfidence([0.1, 0.1, 0.8])).toBeCloseTo(0.55, 6); // OpenAPI score example
    expect(scoreConfidence([0, 0.52, 0.48])).toBeCloseTo(0.28, 6); // docs worked example
    expect(scoreConfidence([0, 0.5, 0.5])).toBeCloseTo(0.25, 6);
    expect(scoreConfidence([0.5, 0, 0.5])).toBe(0);
  });
});

describe("seededShuffle", () => {
  const xs = Array.from({ length: 10 }, (_, i) => `o${i}`);
  test("is a deterministic permutation", () => {
    const a = seededShuffle(xs, "seed-1");
    expect(seededShuffle(xs, "seed-1")).toEqual(a);
    expect([...a].sort()).toEqual([...xs].sort());
  });
  test("different seeds give different orders", () => {
    const orders = new Set(["a", "b", "c", "d"].map((s) => seededShuffle(xs, s).join(",")));
    expect(orders.size).toBeGreaterThan(1);
  });
});

// ---------- judge ----------
describe("judge", () => {
  test("decodes the OpenAPI examples into typed answers with usage, cost and model", async () => {
    respond = () =>
      json(200, {
        model: JEV_MODEL,
        answers: { ...OPENAPI_EXAMPLES.noul.answers, ...OPENAPI_EXAMPLES.choice.answers, ...OPENAPI_EXAMPLES.score.answers },
        usage: { input_tokens: 120, output_tokens: 12 },
      });
    const j = await judge(TICKET, {
      billing: noul("Is this message about billing?"),
      tone: choice("What is the tone of this message?", {
        angry: "An upset or hostile message",
        calm: "A neutral or polite message",
        excited: "An enthusiastic or eager message",
      }),
      urgency: score("How urgent is this message?", ["Can wait", "Needs attention this week", "Needs attention today"]),
    });
    expect(j.answers.billing.p).toBe(0.98);
    const tone: "angry" | "calm" | "excited" = j.answers.tone.choice; // typed by the builder
    expect(tone).toBe("calm");
    expect(j.answers.tone.p).toBe(0.8);
    expect(j.answers.tone.probabilities).toEqual({ angry: 0.15, calm: 0.8, excited: 0.05 });
    expect(j.answers.urgency).toEqual({ type: "score", score: 1.7, probabilities: [0.1, 0.1, 0.8], mode: 2, confidence: 0.55 });
    expect(j.model).toBe(JEV_MODEL);
    expect(j.usage).toEqual({ inputTokens: 120, outputTokens: 12 });
    expect(j.costUsd).toBeCloseTo(120 * JEV_USD_PER_INPUT_TOKEN, 15);
    // @ts-expect-error: no such question
    expect(j.answers.nope).toBeUndefined();
  });

  test("sends one POST /v1/systemone with the pinned model, shuffled criteria and no Authorization", async () => {
    const options = { a: "first", b: "second", c: "third", d: "fourth", e: "fifth" };
    await judge(TICKET, { pick: choice("Pick one", options) }, { seed: 7 });
    expect(seen).toHaveLength(1);
    const req = seen[0] as Seen;
    expect(req.method).toBe("POST");
    expect(req.url.pathname).toBe("/v1/gateway/typesafe/conn/v1/systemone");
    expect(req.headers.get("authorization")).toBeNull();
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.body.model).toBe("jev-1.14.0");
    expect(req.body.state).toBe(TICKET);
    const sent = criteriaOrder(req, "pick");
    expect([...sent].sort()).toEqual(Object.keys(options));
  });

  test("the shuffle is reproducible, varies with the seed, and can be turned off", async () => {
    const q = { pick: choice("Pick one", { a: "A", b: "B", c: "C", d: "D", e: "E", f: "F" }) };
    await judge(TICKET, q, { seed: "s" });
    await judge(TICKET, q, { seed: "s" });
    for (const seed of ["t", "u", "v", "w"]) await judge(TICKET, q, { seed });
    await judge(TICKET, q, { shuffle: false });
    const orders = seen.map((s) => criteriaOrder(s, "pick").join(""));
    expect(orders[0]).toBe(orders[1] as string);
    expect(new Set(orders.slice(0, 6)).size).toBeGreaterThan(1);
    expect(orders[6]).toBe("abcdef");
    // The decoded answer is keyed by option name, so it does not depend on the order sent.
    expect(seen).toHaveLength(7);
  });

  test("orders=2 asks the reverse order in the same request and averages out first-option bias", async () => {
    const j = await judge(TICKET, { side: choice("Which side?", { left: "Left", right: "Right" }) }, { orders: 2 });
    expect(seen).toHaveLength(1);
    const req = seen[0] as Seen;
    expect(Object.keys(req.body.questions)).toEqual(["side", "side__rev"]);
    expect(criteriaOrder(req, "side__rev")).toEqual(criteriaOrder(req, "side").reverse());
    // The fake gives 0.6 to whichever option is listed first; two opposite orders cancel it.
    expect(j.answers.side.probabilities.left).toBeCloseTo(0.5, 9);
    expect(j.answers.side.probabilities.right).toBeCloseTo(0.5, 9);
    expect(j.answers.side.orders).toBe(2);
    expect(j.answers.side.orderSpread).toBeCloseTo(0.2, 9);
  });

  test("box questions send the Danger-Zone images header", async () => {
    const j = await judge("photo", { r: box("Locate the red rectangle.") }, { images: { photo: { type: "image", format: "png", data_base64: "AA==" } } });
    expect(seen[0]?.headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(seen[0]?.body.assets?.photo?.format).toBe("png");
    expect(j.answers.r.box).toEqual({ top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 });
  });

  test("writes a judgment ledger row with probabilities and the decision code made", async () => {
    const j = await judge(
      "URGENT: production is down",
      { urgent: noul("Is this urgent?") },
      { label: "triage", decide: (a) => (band(a.urgent.p) === "yes" ? "page" : "queue") },
    );
    expect(j.decision).toBe("page");
    const row = ledger().recent(1, "judgment")[0];
    expect(row?.id).toBe(j.ledgerId);
    expect(row?.provider).toBe("typesafe");
    expect(row?.data).toMatchObject({ model: JEV_MODEL, decision: "page", answers: { urgent: { type: "noul", p: 0.9 } } });
    const callRow = ledger().recent(1, "call")[0];
    expect(callRow?.endpoint).toBe("/v1/systemone");
    expect(callRow?.costUsd).toBeCloseTo(j.costUsd, 15);
  });

  test("a throwing decide still logs the judgment, then rethrows", async () => {
    const boom = new Error("policy bug");
    await expect(
      judge(TICKET, { urgent: noul("Is this urgent?") }, { decide: () => { throw boom; } }),
    ).rejects.toBe(boom);
    expect(ledger().recent(1, "judgment")[0]?.data).toMatchObject({ decisionError: "policy bug" });
  });

  test("rejects responses that do not match the schema", async () => {
    respond = () => json(200, { model: JEV_MODEL, answers: {}, usage: { input_tokens: 1, output_tokens: 1 } });
    await expect(judge(TICKET, { billing: noul("billing?") })).rejects.toThrow(JevShapeError);
    respond = () => json(200, { model: JEV_MODEL, answers: { billing: { type: "noul", noul: 1.5 } }, usage: { input_tokens: 1, output_tokens: 1 } });
    await expect(judge(TICKET, { billing: noul("billing?") })).rejects.toThrow(JevShapeError);
    respond = () =>
      json(200, {
        model: JEV_MODEL,
        answers: { tone: { type: "choice", choice: "calm", confidence: 0.5, probabilities: { calm: 0.5, sarcastic: 0.5 } } },
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    await expect(judge(TICKET, { tone: choice("tone?", { calm: null, angry: null }) })).rejects.toThrow(JevShapeError);
    expect(() => parseSystemOneResponse({ model: JEV_MODEL, answers: {} })).toThrow(JevShapeError);
  });

  test("enforces the API's finite-number rule before sending", async () => {
    await expect(judge({ amount: Number.NaN }, { q: noul("q?") })).rejects.toThrow(RangeError);
    expect(seen).toHaveLength(0);
  });
});

// ---------- fanout ----------
describe("fanout", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, text: i % 2 ? "urgent: card declined" : "thanks!" }));
  // The fake answers a Noul with 0.9 when its instructions contain "urgent", so only the odd tickets say yes.
  const qsFor = (t: (typeof items)[number]) => ({
    urgent: noul({ question: "Does this ticket need a fast response?", ticket: t.text }),
    team: choice({ question: "Which team owns this ticket?", ticket: t.text }, { billing: "Payments", support: "Everything else" }),
  });

  test("packs items into few requests by question count, sending the shared state once per request", async () => {
    const r = await fanout("Shared policy: refunds within 30 days.", items, qsFor, { maxQuestions: 5, label: "tickets" });
    expect(r.requests).toBe(5); // 2 items × 2 questions per request
    expect(seen).toHaveLength(5);
    for (const s of seen) {
      expect(s.body.state).toBe("Shared policy: refunds within 30 days.");
      expect(Object.keys(s.body.questions)).toHaveLength(4);
    }
    expect(r.items.map((x) => x.item.id)).toEqual(items.map((x) => x.id));
    expect(r.items[1]?.answers.urgent.p).toBe(0.9);
    expect(r.items[0]?.answers.urgent.p).toBe(0.1);
    const billed = seen.reduce((n, s) => n + estimateTokens(JSON.stringify(s.body)), 0);
    expect(r.usage.inputTokens).toBe(billed);
    expect(r.costUsd).toBeCloseTo(billed * JEV_USD_PER_INPUT_TOKEN, 15);
    expect(r.models).toEqual([JEV_MODEL]);
    expect(ledger().recent(5, "judgment").every((row) => row.summary.startsWith("tickets"))).toBe(true);
  });

  test("respects the token budget", async () => {
    const state = "x".repeat(3_000);
    const r = await fanout(state, items, qsFor, { maxTokens: 2_200 });
    expect(r.requests).toBeGreaterThan(1);
    for (const s of seen) expect(estimateTokens(JSON.stringify(s.body))).toBeLessThanOrEqual(2_200);
    expect(r.items).toHaveLength(items.length);
  });

  test("splits a chunk in half when Jev answers 400 max_tokens_exceeded", async () => {
    respond = (req) =>
      Object.keys(req.body.questions).length > 4 ? json(400, { detail: "max_tokens_exceeded: request is longer than 64000 tokens" }) : biasedJev(req);
    const r = await fanout("state", items.slice(0, 4), qsFor, { maxQuestions: 8 });
    expect(seen.map((s) => Object.keys(s.body.questions).length)).toEqual([8, 4, 4]);
    expect(r.requests).toBe(2);
    expect(r.items.every((x) => x.answers.team.choice === "billing" || x.answers.team.choice === "support")).toBe(true);
  });

  test("records each item's decision in the chunk's judgment row", async () => {
    const r = await fanout("state", items.slice(0, 2), qsFor, {
      decide: (a, item) => `${item.id}:${band(a.urgent.p)}`,
    });
    expect(r.items.map((x) => x.decision)).toEqual(["t0:no", "t1:yes"]);
    expect(ledger().recent(1, "judgment")[0]?.data).toMatchObject({ items: [{ index: 0, decision: "t0:no" }, { index: 1, decision: "t1:yes" }] });
  });

  test("refuses an item that cannot fit in one request", async () => {
    await expect(fanout("state", items, qsFor, { maxQuestions: 1 })).rejects.toThrow(RangeError);
    expect(seen).toHaveLength(0);
  });
});

test("listModels parses the OpenAPI example", async () => {
  respond = () => json(200, MODELS_EXAMPLE);
  expect(await listModels()).toEqual(MODELS_EXAMPLE.models);
  expect(seen[0]?.method).toBe("GET");
  expect(seen[0]?.url.pathname).toEndWith("/v1/models");
});

function criteriaOrder(req: Seen, name: string): string[] {
  const q = req.body.questions[name];
  if (q?.type !== "choice") throw new Error(`${name} is not a choice question`);
  return Object.keys(q.criteria);
}
