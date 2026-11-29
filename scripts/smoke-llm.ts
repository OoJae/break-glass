/**
 * smoke-llm: prove the LLM partners work from inside the Sprite.
 *   AGENT_HOME=~/dev-llm/.agent bun run scripts/smoke-llm.ts [--cold]
 *
 * Two Claude Haiku calls (max_tokens 300, about $0.0004 in total). Everything else is local, or
 * the free 402 from the unfunded Ollama Cloud account. `--cold` unloads LOCAL_MODEL first to measure
 * a real cold start. Don't use it while other agents are using that model.
 */
import { callUrl } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import { complete, extract } from "../src/partners/anthropic.ts";
import {
  LOCAL_EMBED_DIMS,
  LOCAL_MODEL,
  OLLAMA_LOCAL_URL,
  OllamaCloudUnfundedError,
  cloudChat,
  localChat,
  localEmbed,
  markPublic,
  redact,
  unredact,
} from "../src/partners/ollama.ts";

const actor = "smoke-llm";
let failures = 0;

async function step(name: string, run: () => Promise<string>): Promise<void> {
  try {
    console.log(`  ✓ ${name.padEnd(26)} ${await run()}`);
  } catch (err) {
    failures++;
    console.log(`  ✗ ${name.padEnd(26)} ${(err as Error).name}: ${(err as Error).message.slice(0, 220)}`);
  }
}

const usd = (n: number) => `$${n.toFixed(6)}`;
const ms = (n: number) => `${Math.round(n)} ms`;

console.log("Claude via the connector gateway");
await step("complete (haiku, low)", async () => {
  const r = await complete({
    prompt: "In one sentence: what is a Fly.io Sprite?",
    maxTokens: 300,
    effort: "low",
    actor,
    label: "smoke complete",
  });
  return `${r.model} ${r.usage.input_tokens} in / ${r.usage.output_tokens} out, ${usd(r.costUsd)}, ${ms(r.ms)}, ${r.stopReason}: "${r.text.slice(0, 90)}"`;
});

await step("extract (haiku, forced tool)", async () => {
  const r = await extract<{ merchant: string; date: string; total: number; currency: string }>({
    prompt: "Receipt: Blue Bottle Coffee, 27 Nov 2026. 2 x latte at $5.50, tip $2.00. Card ending 4242.",
    schema: {
      type: "object",
      properties: {
        merchant: { type: "string" },
        date: { type: "string", description: "ISO 8601 date" },
        total: { type: "number", description: "Total paid, tip included" },
        currency: { type: "string", enum: ["USD", "EUR", "GBP"] },
      },
      required: ["merchant", "date", "total", "currency"],
    },
    toolName: "record_receipt",
    maxTokens: 300,
    actor,
    label: "smoke extract",
  });
  return `${JSON.stringify(r.data)} ${r.usage.input_tokens} in / ${r.usage.output_tokens} out, ${usd(r.costUsd)}, ${ms(r.ms)}`;
});

console.log(`Local Ollama (${OLLAMA_LOCAL_URL}, 0 bytes leave the VM)`);
if (process.argv.includes("--cold")) {
  await callUrl("ollama-local", `${OLLAMA_LOCAL_URL}/api/generate`, {
    json: { model: LOCAL_MODEL, keep_alive: 0 },
    actor,
    label: `unload ${LOCAL_MODEL} for a cold start`,
  });
}
for (const phase of ["first call", "warm"] as const) {
  await step(`chat, ${phase}`, async () => {
    const r = await localChat({ prompt: "Reply with the single word OK.", actor, label: `smoke chat (${phase})` });
    const cold = r.loadMs > 1_000 ? `cold: load ${ms(r.loadMs)}` : "model already loaded";
    return `${r.model} ${ms(r.ms)} (${cold}), ${r.evalCount} tokens: "${r.text}"`;
  });
}

await step("structured output", async () => {
  const r = await localChat<{ merchant: string; amount_usd: number; date: string }>({
    system: "Extract the receipt fields from the user's text.",
    prompt: "Your Lyft ride on Nov 22 with driver Sam cost $23.40 including a $4 tip.",
    format: {
      type: "object",
      properties: { merchant: { type: "string" }, amount_usd: { type: "number" }, date: { type: "string" } },
      required: ["merchant", "amount_usd", "date"],
    },
    actor,
    label: "smoke structured",
  });
  return `${JSON.stringify(r.json)} in ${ms(r.ms)}, ${r.evalCount} tokens`;
});

await step("embed", async () => {
  const t0 = performance.now();
  const v = await localEmbed(["Lease renewal for the flat on Harbor Lane", "Dentist appointment moved to Friday"], undefined, {
    task: "search_document",
    actor,
  });
  const dims = v[0]?.length ?? 0;
  if (dims !== LOCAL_EMBED_DIMS) throw new Error(`expected ${LOCAL_EMBED_DIMS} dims, got ${dims}`);
  return `${v.length} × ${dims} dims in ${ms(performance.now() - t0)}`;
});

await step("redact round-trip", async () => {
  const text =
    "Hi, it's Marcus Oyelaran (marcus@oyelaran.dev, +44 20 7946 0958). Please refund card 4242 4242 4242 4242 " +
    "and post the lease to 77 Harbor Lane, Apt 5B. My sister Priya can sign for it.";
  const t0 = performance.now();
  const r = await redact(text, { actor });
  const back = unredact(r.redacted, r.map);
  if (back !== text) throw new Error("unredact did not restore the original");
  const leaked = ["Marcus", "Oyelaran", "marcus@", "7946", "4242", "Harbor", "Priya"].filter((s) => r.redacted.includes(s));
  if (leaked.length) throw new Error(`still visible after redaction: ${leaked.join(", ")}`);
  return `${r.spans.length} spans stayed on the VM (${ms(performance.now() - t0)}, ${r.model}): "${r.redacted}"`;
});

console.log("Ollama Cloud via the connector gateway");
await step("cloud chat → typed error", async () => {
  try {
    const r = await cloudChat({ prompt: markPublic("Reply with the single word OK."), actor });
    return `cloud answered (account is funded now): ${r.model} "${r.text}" ${usd(r.costUsd)}`;
  } catch (err) {
    if (err instanceof OllamaCloudUnfundedError) return `OllamaCloudUnfundedError, HTTP ${err.status}: fall back to local`;
    throw err;
  }
});

console.log("Ledger");
for (const t of ledger().totals()) {
  console.log(`  ${t.provider.padEnd(13)} ${t.calls} calls, ${usd(t.costUsd)}, ${t.bytesOut} B out, avg ${t.avgMs} ms`);
}
const decision = ledger().recent(50, "decision").at(-1);
if (decision) console.log(`  last decision: ${decision.summary}`);
console.log("  chain:", ledger().verifyChain());
process.exit(failures ? 1 : 0);
