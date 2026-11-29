/**
 * Live end-to-end check of src/partners/{pinecone,jev}.ts from inside the Sprite (no keys on the box).
 *   AGENT_HOME=~/dev-jp/.agent bun run scripts/smoke-jev-pinecone.ts
 *
 * Pinecone: ensure the scratch index `hg-scratch`, upsert 10 records, time how long until they are searchable and
 *   fetchable, measure search/embed latency, rerank once, then delete this run's records.
 *   SMOKE_SEARCH_RERANK=1 also runs one search with integrated rerank (a second rerank request; Starter has 500/month).
 * Jev: only when the typesafe connector is visible. Lists models, measures the gateway floor and 10 small judgments
 *   (p50/p95), checks the raw response shape against the documented formulas, and compares billed input tokens for
 *   1 vs 10 questions on the same state.
 * Percentiles are nearest-rank (with n = 10, p95 is the maximum). Ends with one JSON line of measurements.
 */
import { call, discover } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import * as jev from "../src/partners/jev.ts";
import * as pine from "../src/partners/pinecone.ts";

const INDEX = "hg-scratch";
const NS = "smoke";
const ACTOR = "smoke";
const out: Record<string, unknown> = { at: new Date().toISOString() };
const firstRow = ledger().recent(1)[0]?.id ?? 0;

const pct = (xs: readonly number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.max(0, Math.ceil(q * s.length) - 1)] ?? Number.NaN);
};
const stats = (xs: readonly number[]) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), min: Math.round(Math.min(...xs)) });
const log = (k: string, v: unknown) => {
  out[k] = v;
  console.log(`· ${k}: ${JSON.stringify(v)}`);
};
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? "✓" : "✗"} ${what}`);
  if (!ok) process.exitCode = 1;
}

/** Latency of requests the gateway rejects itself (403, never forwarded): the cost of the hop alone. */
async function gatewayFloor(provider: string, path: string, n = 5): Promise<{ status: number; stats: ReturnType<typeof stats> }> {
  const ms: number[] = [];
  let status = 0;
  for (let i = 0; i < n; i++) {
    const r = await call(provider, path, {
      actor: ACTOR,
      label: "gateway floor probe",
      allowStatus: [403, 404],
      retries: 0,
      cost: () => 0,
      summarize: (_d, s) => `gateway floor probe → ${s}`,
    });
    status = r.status;
    ms.push(r.ms);
  }
  return { status, stats: stats(ms) };
}

const conns = (await discover(true)).connections.map((c) => c.provider);
log("connectors", conns);

// ------------------------------------------------------------------ Pinecone
{
  console.log("\nPinecone");
  log("pinecone_gateway_floor_403", await gatewayFloor("pinecone", "/collections"));

  const idx = await pine.ensureIndex(INDEX, { model: "llama-text-embed-v2", fieldMap: { text: "text" }, tags: { owner: "hacksgiving", purpose: "scratch" } }, { actor: ACTOR });
  log("ensureIndex", { created: idx.created, waitedMs: Math.round(idx.waitedMs), state: idx.state, dimension: idx.dimension, embed: idx.embed });

  const run = `r${Date.now().toString(36)}`;
  const texts = [
    "Grandma prefers pecan pie over pumpkin pie.",
    "The turkey goes in the oven at 6am on Thursday.",
    "Uncle Bob is allergic to walnuts.",
    "We need two extra folding chairs from the garage.",
    "Cranberry sauce: buy the canned kind, it is tradition.",
    "The gravy boat is in the top cabinet above the fridge.",
    "Flight lands at 3:40pm; someone has to pick up Aunt May.",
    "Kids table seats six; add the bench if cousins come.",
    "Leftover containers are in the drawer under the oven.",
    "Football starts at 4:30pm, dinner should be served by 4.",
  ];
  const records: pine.PineconeRecord[] = texts.map((text, i) => ({
    _id: `${run}-${i}`,
    text,
    run,
    i,
    pinned: i === 0,
    tags: i === 0 ? ["food", "family"] : ["prep"],
  }));
  const ids = records.map((r) => r._id);

  const up = await pine.upsertRecords(INDEX, NS, records, { actor: ACTOR });
  const tAck = performance.now();
  log("upsert", { records: up.upserted, requests: up.requests, ms: Math.round(up.ms) });

  // Freshness: poll search (filtered to this run) and fetch-by-id back to back until all 10 are visible.
  const searchMs: number[] = [];
  const fresh = { searchFirstMs: -1, searchAllMs: -1, searchPolls: 0, fetchAllMs: -1, fetchPolls: 0 };
  await Promise.all([
    (async () => {
      while (performance.now() - tAck < 60_000) {
        const r = await pine.search(INDEX, NS, { text: "what pie does grandma like", topK: 10, filter: { run: { $eq: run } }, fields: ["text"] }, { actor: ACTOR });
        const dt = Math.round(performance.now() - tAck);
        searchMs.push(r.ms);
        fresh.searchPolls++;
        if (r.hits.length > 0 && fresh.searchFirstMs < 0) fresh.searchFirstMs = dt;
        if (r.hits.length >= ids.length) {
          fresh.searchAllMs = dt;
          return;
        }
      }
    })(),
    (async () => {
      while (performance.now() - tAck < 60_000) {
        const r = await pine.fetchRecords(INDEX, NS, ids, { actor: ACTOR });
        fresh.fetchPolls++;
        if (r.records.size >= ids.length) {
          fresh.fetchAllMs = Math.round(performance.now() - tAck);
          return;
        }
      }
    })(),
  ]);
  log("freshness_after_upsert_ack", fresh);
  check(fresh.searchAllMs >= 0 && fresh.fetchAllMs >= 0, "all 10 records became searchable and fetchable within 60 s");

  // Search latency and a relevance sanity check, filtered to this run.
  const queries: Array<[string, number]> = [
    ["what pie does grandma like", 0],
    ["when does the turkey go in", 1],
    ["who has a nut allergy", 2],
    ["where is the gravy boat", 5],
    ["who picks up Aunt May from the airport", 6],
  ];
  let top1 = 0;
  for (let k = 0; k < 2; k++) {
    for (const [q, want] of queries) {
      const r = await pine.search(INDEX, NS, { text: q, topK: 3, filter: { run: { $eq: run } }, fields: ["text"] }, { actor: ACTOR });
      searchMs.push(r.ms);
      if (k === 0 && r.hits[0]?.id === `${run}-${want}`) top1++;
    }
  }
  log("search_latency_ms", stats(searchMs));
  log("search_top1", `${top1}/${queries.length}`);
  check(top1 >= 4, "dense search puts the right note first for at least 4 of 5 queries");

  // Metadata round trip (flat types preserved).
  const f = await pine.fetchRecords(INDEX, NS, [ids[0] as string], { actor: ACTOR });
  const meta = f.records.get(ids[0] as string);
  check(
    meta?.run === run && meta.i === 0 && meta.pinned === true && JSON.stringify(meta.tags) === '["food","family"]',
    "flat metadata round-trips (string, number, boolean, string[])",
  );

  // Standalone inference.
  const embedMs: number[] = [];
  let dim = 0;
  for (let k = 0; k < 3; k++) {
    const e = await pine.embed(["pecan pie", "folding chairs", "airport pickup"], { inputType: "query", actor: ACTOR });
    embedMs.push(e.ms);
    dim = e.dimension;
  }
  log("embed_latency_ms", { ...stats(embedMs), dimension: dim });

  const rr = await pine.rerank("what pie does grandma like", texts, { topN: 3, actor: ACTOR });
  log("rerank", { ms: Math.round(rr.ms), units: rr.rerankUnits, top: rr.results.map((x) => ({ index: x.index, score: Number(x.score.toFixed(4)) })) });
  check(rr.results[0]?.index === 0, "rerank puts the pecan-pie note first");

  if (process.env.SMOKE_SEARCH_RERANK === "1") {
    const sr = await pine.search(
      INDEX,
      NS,
      { text: "what dessert does grandma want", topK: 10, filter: { run: { $eq: run } }, fields: ["text"], rerank: { model: "bge-reranker-v2-m3", rankFields: ["text"], topN: 3 } },
      { actor: ACTOR },
    );
    log("search_with_rerank", { ms: Math.round(sr.ms), usage: sr.usage, top: sr.hits.map((h) => ({ id: h.id.slice(-2), score: Number(h.score.toFixed(4)) })) });
    check(sr.hits[0]?.id === `${run}-0`, "integrated rerank puts the pecan-pie note first");
  }

  await pine.deleteRecords(INDEX, NS, ids, { actor: ACTOR });
  const stats1 = await pine.indexStats(INDEX, { actor: ACTOR });
  log("index_stats_after_cleanup", { total: stats1.totalVectorCount, namespaces: stats1.namespaces });
}

// ------------------------------------------------------------------ Jev
if (!conns.includes(jev.JEV_PROVIDER)) {
  console.log("\nJev: typesafe connector not visible to this Sprite. Skipped (spec-verified only).");
  log("jev", "not connected");
} else {
  console.log("\nJev");
  const models = await jev.listModels({ actor: ACTOR });
  log("jev_models", models.map((m) => m.name));
  check(models.some((m) => m.name === jev.JEV_MODEL), `${jev.JEV_MODEL} is listed`);
  log("jev_gateway_floor_403", await gatewayFloor("typesafe", "/v1/not-forwarded"));

  const STATE = "Hi, my Stripe connection has failed for 3 days. Please help ASAP.";
  const qs = {
    urgent: jev.noul("Does this message express urgency?"),
    team: jev.choice("Which team should own this ticket?", {
      billing: "Payments, charges, refunds and invoices",
      integrations: "Connections to third-party services such as Stripe or Slack",
      account: "Login, profile and account settings",
    }),
  };
  const ms: number[] = [];
  let last: jev.Judgment<typeof qs> | undefined;
  for (let i = 0; i < 10; i++) {
    last = await jev.judge(STATE, qs, {
      actor: ACTOR,
      label: `smoke ${i + 1}/10`,
      orders: 2,
      decide: (a) => (jev.band(a.urgent.p) === "yes" && a.team.p > 0.67 ? `route:${a.team.choice}` : "ask-human"),
    });
    ms.push(last.ms);
  }
  log("jev_latency_ms", stats(ms));
  if (last) {
    log("jev_sample", {
      model: last.model,
      urgent: last.answers.urgent.p,
      team: last.answers.team.probabilities,
      orderSpread: last.answers.team.orderSpread,
      usage: last.usage,
      costUsd: last.costUsd,
      decision: last.decision,
    });
    check(last.model === jev.JEV_MODEL, "response.model is the pinned version");
  }

  // Raw shape check: required fields, and vendor confidence equals the published formulas.
  const raw = await call<unknown>("typesafe", "/v1/systemone", {
    method: "POST",
    json: {
      model: jev.JEV_MODEL,
      state: STATE,
      questions: {
        urgent: { type: "noul", instructions: "Does this message express urgency?" },
        team: { type: "choice", instructions: "Which team should own this ticket?", criteria: { billing: null, integrations: null, account: null } },
        severity: { type: "score", instructions: "How severe is the problem?", criteria: ["Cosmetic", "Degraded", "Down"] },
      },
    },
    actor: ACTOR,
    label: "raw shape check",
    cost: (d) => ((d as jev.SystemOneResponse).usage?.input_tokens ?? 0) * jev.JEV_USD_PER_INPUT_TOKEN,
  });
  const res = jev.parseSystemOneResponse(raw.data);
  const team = res.answers.team;
  const sev = res.answers.severity;
  if (team?.type === "choice" && sev?.type === "score") {
    const tp = Object.values(team.probabilities);
    const sp = ["0", "1", "2"].map((k) => sev.probabilities[k] ?? Number.NaN);
    check(Math.abs(team.confidence - jev.choiceConfidence(tp)) < 0.01, `choice confidence ${team.confidence} = (p_max−1/n)/(1−1/n)`);
    check(Math.abs(sev.confidence - jev.scoreConfidence(sp)) < 0.01, `score confidence ${sev.confidence} = published ordinal formula`);
    check(Math.abs(sev.score - sp.reduce((s, p, i) => s + p * i, 0)) < 0.01, `score ${sev.score} = Σ i·p_i`);
    log("jev_raw_answer_keys", Object.fromEntries(Object.entries(res.answers).map(([k, v]) => [k, Object.keys(v).sort()])));
  } else {
    check(false, "raw response has a choice answer and a score answer");
  }

  // Is the state billed once? Same state, 1 vs 10 questions.
  const big = `Ticket log:\n${Array.from({ length: 60 }, (_, i) => `#${i} customer reports intermittent sync failures with the calendar integration.`).join("\n")}`;
  const one = await jev.judge(big, { q0: jev.noul("Does the log mention a calendar integration?") }, { actor: ACTOR, label: "billing check 1q" });
  const ten = await jev.judge(
    big,
    Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`q${i}`, jev.noul(`Does the log mention problem number ${i}?`)])),
    { actor: ACTOR, label: "billing check 10q" },
  );
  log("jev_state_billing", {
    stateTokensEstimate: jev.estimateTokens(JSON.stringify(big)),
    inputTokens1q: one.usage.inputTokens,
    inputTokens10q: ten.usage.inputTokens,
    ms1q: Math.round(one.ms),
    ms10q: Math.round(ten.ms),
  });
  check(ten.usage.inputTokens < 2 * one.usage.inputTokens, "10 questions cost well under 10× one question (state counted once)");
}

const rows = ledger().recent(1000).filter((r) => r.id > firstRow);
log("ledger", { rowsThisRun: rows.length, byKind: rows.reduce<Record<string, number>>((m, r) => ((m[r.kind] = (m[r.kind] ?? 0) + 1), m), {}), chain: ledger().verifyChain() });
console.log(`\nSMOKE_JSON ${JSON.stringify(out)}`);
