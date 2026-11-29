/**
 * doctor: prove the substrate works from inside the Sprite.
 *   bun run scripts/doctor.ts
 * Discovers connectors, makes one cheap call per connected provider, checks local Ollama,
 * lists checkpoints, and verifies the ledger hash chain.
 */
import { discover, call, callUrl, GatewayError } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import { listCheckpoints } from "../src/core/sprite.ts";

const probes: Record<string, () => Promise<string>> = {
  anthropic: async () => {
    const r = await call<{ data: Array<{ id: string }> }>("anthropic", "/v1/models", {
      headers: { "anthropic-version": "2023-06-01" },
      label: "list models",
    });
    return `${r.data.data.length} models (${r.data.data.slice(0, 3).map((m) => m.id).join(", ")}…) in ${Math.round(r.ms)} ms`;
  },
  typesafe: async () => {
    const r = await call<{ data?: Array<{ id: string }> }>("typesafe", "/v1/models", { label: "list jev models" });
    return `models: ${(r.data.data ?? []).map((m) => m.id).join(", ")} in ${Math.round(r.ms)} ms`;
  },
  pinecone: async () => {
    const r = await call<{ indexes: Array<{ name: string }> }>("pinecone", "/indexes", { label: "list indexes" });
    return `${r.data.indexes.length} indexes in ${Math.round(r.ms)} ms`;
  },
  apify: async () => {
    const r = await call<{ data: { total: number } }>("apify", "/v2/actors", { query: { limit: 1 }, label: "list actors" });
    return `actors visible: ${r.data.data.total} in ${Math.round(r.ms)} ms`;
  },
  ollama: async () => {
    const r = await call<{ models: unknown[] }>("ollama", "/api/tags", { label: "cloud tags" });
    return `${r.data.models.length} cloud models listed in ${Math.round(r.ms)} ms (chat needs funded account)`;
  },
  box: async () => {
    const r = await call<{ name: string; login?: string }>("box", "/2.0/users/me", { label: "box whoami" });
    return `Box user ok in ${Math.round(r.ms)} ms`;
  },
  link: async () => "connected (spend requests require human approval in the Link app)",
};

const d = await discover(true);
console.log(`Connectors visible to this Sprite: ${d.connections.map((c) => c.provider).join(", ") || "none"}`);
for (const c of d.connections) {
  const probe = probes[c.provider];
  if (!probe) {
    console.log(`  · ${c.provider.padEnd(10)} (no probe)`);
    continue;
  }
  try {
    console.log(`  ✓ ${c.provider.padEnd(10)} ${await probe()}`);
  } catch (e) {
    const g = e as GatewayError;
    console.log(`  ✗ ${c.provider.padEnd(10)} ${g.status ?? ""} ${g.message.slice(0, 160)}`);
  }
}

try {
  const r = await callUrl<{ models: Array<{ name: string }> }>("ollama-local", "http://127.0.0.1:11434/api/tags", {
    label: "local tags",
    retries: 0,
    timeoutMs: 5000,
  });
  console.log(`  ✓ ollama-local ${r.data.models.map((m) => m.name).join(", ")} (0 bytes leave the VM)`);
} catch (e) {
  console.log(`  ✗ ollama-local ${(e as Error).message.slice(0, 120)}`);
}

try {
  const cps = await listCheckpoints();
  console.log(`Checkpoints: ${cps.map((c) => `${c.id}${c.comment ? ` "${c.comment.slice(0, 40)}"` : ""}`).join(" · ")}`);
} catch (e) {
  console.log(`Checkpoints: unavailable (${(e as Error).message.slice(0, 80)})`);
}

const totals = ledger().totals();
console.log("Ledger totals:", totals.map((t) => `${t.provider}:${t.calls} calls/$${t.costUsd.toFixed(6)}/${t.bytesOut}B out`).join("  "));
console.log("Ledger chain:", ledger().verifyChain());
