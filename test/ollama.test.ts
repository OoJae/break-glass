/**
 * Ollama partner module against fixtures: no network. fetch is mocked and routed by URL:
 * loopback → local `ollama serve`, gateway.test → the Ollama Cloud connector.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayError } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import {
  LOCAL_MODEL,
  LOCAL_NUM_PREDICT,
  OllamaCloudUnfundedError,
  OllamaFormatError,
  cloudChat,
  localChat,
  localEmbed,
  markPublic,
  privateChat,
  redact,
  splitThinking,
  unredact,
} from "../src/partners/ollama.ts";

process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "ollama-test-"));
process.env.GATEWAY_OLLAMA_BASE = "https://gateway.test/v1/gateway/ollama/conn";

interface Sent {
  url: string;
  body: Record<string, unknown>;
}
type Route = (url: URL, body: Record<string, unknown>) => Response;
const sent: Sent[] = [];
let route: Route = () => new Response("no fixture", { status: 599 });

const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  sent.push({ url: String(input), body });
  return route(new URL(String(input)), body);
}) as typeof fetch);
afterAll(() => fetchSpy.mockRestore());
beforeEach(() => {
  sent.length = 0;
});

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** A non-streaming /api/chat reply as ollama 0.40 returns it. */
const chatReply = (content: string, extra: Record<string, unknown> = {}) =>
  json({
    model: LOCAL_MODEL,
    message: { role: "assistant", content, ...extra },
    done: true,
    done_reason: "stop",
    load_duration: 1_200_000,
    prompt_eval_count: 42,
    eval_count: 17,
  });

/** The 402 body the connector returned on 2026-11-29 for an account with no credits. */
const UNFUNDED = {
  error: "Add usage credits or subscribe and save up to 66%: https://ollama.com/plans (ref: 2aef5e96-06ad-4a2b-9355-befaec504f0c)",
};

const isLocal = (u: URL) => u.hostname === "127.0.0.1";
const isNer = (body: Record<string, unknown>) => String((body.messages as Array<{ content: string }>)[0]?.content).includes("redaction");

describe("localChat", () => {
  test("structured output: sends the schema as format, defaults temperature to 0, parses JSON", async () => {
    route = () => chatReply('{"merchant":"Lyft","amount_usd":23.4}');
    const schema = { type: "object", properties: { merchant: { type: "string" }, amount_usd: { type: "number" } } };
    const r = await localChat<{ merchant: string; amount_usd: number }>({ prompt: "Lyft $23.40", format: schema });

    expect(sent[0]!.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(sent[0]!.body).toEqual({
      model: LOCAL_MODEL,
      messages: [{ role: "user", content: "Lyft $23.40" }],
      stream: false,
      format: schema,
      options: { num_predict: LOCAL_NUM_PREDICT, temperature: 0 },
    });
    expect(r.json).toEqual({ merchant: "Lyft", amount_usd: 23.4 });
    expect(r).toMatchObject({ evalCount: 17, promptEvalCount: 42, loadMs: 1.2 });

    const row = ledger().recent(1)[0]!;
    expect(row).toMatchObject({ provider: "ollama-local", bytesOut: 0, kind: "call" });
  });

  test("`think` is only sent when asked for", async () => {
    route = () => chatReply("OK", { thinking: "The user wants OK." });
    const r = await localChat({ prompt: "Say OK", think: true, system: "Be brief." });
    expect(sent[0]!.body.think).toBe(true);
    expect(sent[0]!.body.options).toEqual({ num_predict: LOCAL_NUM_PREDICT });
    expect(sent[0]!.body.messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Say OK" },
    ]);
    expect(r).toMatchObject({ text: "OK", thinking: "The user wants OK." });
  });

  test("a thinking-only model with think:false: reasoning before the stray </think> is split off", async () => {
    route = () => chatReply('Hmm, the user wants just "OK".\n</think>\n\nOK');
    const r = await localChat({ prompt: "Say OK", think: false });
    expect(r.text).toBe("OK");
    expect(r.thinking).toBe('Hmm, the user wants just "OK".');
  });

  test("invalid JSON under format is an OllamaFormatError that does not echo the content", async () => {
    route = () => chatReply('{"merchant": "Ly');
    const err = await localChat({ prompt: "x", format: "json" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OllamaFormatError);
    expect((err as Error).message).not.toContain("Ly");
  });
});

describe("splitThinking", () => {
  test("inline <think> blocks and plain content", () => {
    expect(splitThinking("<think>plan</think>\nAnswer")).toEqual({ text: "Answer", thinking: "plan" });
    expect(splitThinking("Answer")).toEqual({ text: "Answer" });
  });
});

describe("localEmbed", () => {
  test("one vector per text, nomic task prefix applied", async () => {
    route = () => json({ model: "nomic-embed-text", embeddings: [[0.1, 0.2], [0.3, 0.4]] });
    const v = await localEmbed(["lease renewal", "dentist"], undefined, { task: "search_document" });
    expect(v).toEqual([[0.1, 0.2], [0.3, 0.4]]);
    expect(sent[0]!.url).toBe("http://127.0.0.1:11434/api/embed");
    expect(sent[0]!.body).toEqual({
      model: "nomic-embed-text",
      input: ["search_document: lease renewal", "search_document: dentist"],
    });
  });

  test("no inputs, no call; a count mismatch throws", async () => {
    expect(await localEmbed([])).toEqual([]);
    expect(sent).toHaveLength(0);
    route = () => json({ embeddings: [[1]] });
    await expect(localEmbed(["a", "b"])).rejects.toThrow("returned 1 embeddings for 2 inputs");
  });
});

describe("cloudChat", () => {
  test("402 'Add usage credits' maps to OllamaCloudUnfundedError (still a GatewayError)", async () => {
    route = () => json(UNFUNDED, 402);
    const err = await cloudChat({ prompt: markPublic("Say OK") }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OllamaCloudUnfundedError);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as OllamaCloudUnfundedError).status).toBe(402);
    expect(sent[0]!.url).toBe("https://gateway.test/v1/gateway/ollama/conn/api/chat");
    expect(sent[0]!.body.stream).toBe(false);
  });

  test("other gateway errors pass through unchanged", async () => {
    route = () => json({ error: "model 'nope' not found" }, 404);
    const err = await cloudChat({ prompt: markPublic("hi"), model: "nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).not.toBeInstanceOf(OllamaCloudUnfundedError);
  });

  test("success is priced from the cloud price table", async () => {
    route = () =>
      json({ model: "gpt-oss:120b", message: { role: "assistant", content: "OK" }, prompt_eval_count: 1e6, eval_count: 1e6 });
    const r = await cloudChat({ prompt: markPublic("Say OK"), model: "gpt-oss:120b" });
    expect(r.text).toBe("OK");
    expect(r.costUsd).toBeCloseTo(0.75, 9);
  });

  test("raw strings do not type-check: cloud input must come from redact() or markPublic()", () => {
    const neverCalled = () =>
      // @ts-expect-error a plain string is not RedactedText
      cloudChat({ prompt: "Call Maria Gonzalez on +1 415 555 0132" });
    expect(typeof neverCalled).toBe("function");
  });
});

describe("redact", () => {
  const TEXT =
    "Email maria.g@example.com or call +1 (415) 555-0132. Card 4242 4242 4242 4242, not 4242 4242 4242 4241. " +
    "IBAN GB82 WEST 1234 5698 7654 32 (GB00 WEST 1234 5698 7654 32 is invalid). SSN 123-45-6789. " +
    "Ship to 77 Harbor Lane, Apt 5B on 2026-12-15. Again: maria.g@example.com";

  test("regex pass: emails, phones, Luhn cards, mod-97 IBANs, SSNs, street addresses; dates kept", async () => {
    const r = await redact(TEXT, { model: false });
    expect(r.model).toBeNull();
    expect(r.redacted as string).toBe(
      "Email ⟦EMAIL_1⟧ or call ⟦PHONE_1⟧. Card ⟦CARD_1⟧, not 4242 4242 4242 4241. " +
        "IBAN ⟦IBAN_1⟧ (GB00 WEST 1234 5698 7654 32 is invalid). SSN ⟦SSN_1⟧. " +
        "Ship to ⟦ADDRESS_1⟧ on 2026-12-15. Again: ⟦EMAIL_1⟧",
    );
    expect(r.map["⟦PHONE_1⟧"]).toBe("+1 (415) 555-0132");
    expect(r.map["⟦ADDRESS_1⟧"]).toBe("77 Harbor Lane, Apt 5B");
    expect(r.spans).toHaveLength(7);
    expect(sent).toHaveLength(0);
    expect(unredact(r.redacted, r.map)).toBe(TEXT);
  });

  test("model pass finds names; hallucinated spans are ignored; longest match wins", async () => {
    route = (u, body) => {
      if (isLocal(u) && isNer(body)) {
        return chatReply(
          JSON.stringify({
            people: ["Marcus", "Marcus Oyelaran", "Tomás Herrera", "Not In The Text"],
            addresses: ["9 Rue de Rivoli"],
          }),
        );
      }
      return new Response("unexpected", { status: 599 });
    };
    const text = "Marcus Oyelaran asked Tomás Herrera to meet at 9 Rue de Rivoli. Marcus will pay.";
    const r = await redact(text);
    expect(r.model).toBe(LOCAL_MODEL);
    expect(r.redacted as string).toBe("⟦PERSON_1⟧ asked ⟦PERSON_2⟧ to meet at ⟦ADDRESS_1⟧. ⟦PERSON_3⟧ will pay.");
    expect(sent[0]!.body.format).toBeDefined();
    expect(unredact(r.redacted, r.map)).toBe(text);

    const row = ledger().recent(1)[0]!;
    expect(row.kind).toBe("decision");
    expect(row.summary).toBe("Redacted 4 sensitive spans on this VM (3 PERSON, 1 ADDRESS); only placeholders may leave");
    expect(JSON.stringify(row)).not.toContain("Marcus");
  });

  test("kinds filters what is redacted (and skips the model when no model kind is asked for)", async () => {
    const r = await redact("Mail a@b.co or call 415-555-0132", { kinds: ["EMAIL"] });
    expect(r.redacted as string).toBe("Mail ⟦EMAIL_1⟧ or call 415-555-0132");
    expect(sent).toHaveLength(0);
  });

  test("a previous map keeps placeholders stable across a conversation", async () => {
    const first = await redact("Write to a@b.co", { model: false });
    const second = await redact("Cc c@d.co and a@b.co", { model: false, map: first.map });
    expect(second.redacted as string).toBe("Cc ⟦EMAIL_2⟧ and ⟦EMAIL_1⟧");
    expect(second.map).toEqual({ "⟦EMAIL_1⟧": "a@b.co", "⟦EMAIL_2⟧": "c@d.co" });
  });

  test("fails closed when the local model is unavailable", async () => {
    route = () => json({ error: `model "${LOCAL_MODEL}" not found` }, 404);
    await expect(redact("Ask Dana about it")).rejects.toBeInstanceOf(GatewayError);
  });
});

describe("unredact", () => {
  test("tolerates spaces inside the brackets and leaves unknown placeholders alone", () => {
    expect(unredact("Hi ⟦ PERSON_1 ⟧ and ⟦PERSON_9⟧", { "⟦PERSON_1⟧": "Dana" })).toBe("Hi Dana and ⟦PERSON_9⟧");
  });
});

describe("privateChat", () => {
  test("only placeholders reach the gateway; an unfunded cloud falls back to the local model", async () => {
    route = (u, body) => {
      if (!isLocal(u)) return json(UNFUNDED, 402);
      if (isNer(body)) return chatReply(JSON.stringify({ people: ["Dana Whitfield"], addresses: [] }));
      return chatReply("Sure: a reminder to Dana Whitfield is drafted.");
    };
    const r = await privateChat({ prompt: "Remind Dana Whitfield (dana@whitfield.io) about the lease." });

    expect(r.servedBy).toBe("local");
    expect(r.spansKept).toBe(2);
    const cloudBodies = sent.filter((s) => !s.url.startsWith("http://127.0.0.1")).map((s) => JSON.stringify(s.body));
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).toContain("⟦PERSON_1⟧");
    expect(cloudBodies[0]).not.toContain("Dana");
    expect(cloudBodies[0]).not.toContain("dana@whitfield.io");
    expect(ledger().recent(5).some((row) => row.kind === "decision" && row.summary.includes("unfunded"))).toBe(true);
  });
});
