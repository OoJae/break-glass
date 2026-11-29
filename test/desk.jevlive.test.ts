/**
 * The BG_JEV=live path, offline: fetch is replaced by a fake TypeSafe gateway (SYNTHETIC answers), so this checks the
 * code path the live run will take once the connector exists: one POST /v1/systemone per incident, the live model id
 * on every judged decision, the recording under its fixture key, and a replay from that recording that decides the same.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deskConfigs } from "../src/desk/config.ts";
import { createJev, type JevFixture } from "../src/desk/jev-backend.ts";
import { runDeskOnce } from "../src/desk/runner.ts";
import { JEV_MODEL } from "../src/partners/jev.ts";
import { parseEnvelope, type DecisionRecord } from "../src/shared/contracts.ts";
import { AT } from "./fixtures/desk/samples.ts";

const ROOT1 = join(import.meta.dir, "fixtures/desk/root1");
const posts: Array<{ path: string; questions: string[] }> = [];
const realFetch = globalThis.fetch;
const savedBase = process.env.GATEWAY_TYPESAFE_BASE;

/** A fake Jev: nouls 0.93 (notify) / 0.55 (pet care) / 0.2 (others), playbooks favour "admitted", urgency level 3. */
function answer(questions: Record<string, { type: string; criteria?: unknown }>) {
  const out: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(questions)) {
    if (q.type === "noul") out[name] = { type: "noul", noul: name === "notify_relative_tonight" ? 0.93 : name === "pet_care_needed" ? 0.55 : 0.2 };
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria as object);
      const probabilities = Object.fromEntries(keys.map((k) => [k, k === "admitted" ? 0.7 : 0.1]));
      out[name] = { type: "choice", choice: "admitted", confidence: 0.6, probabilities };
    }
    if (q.type === "score") {
      const n = (q.criteria as unknown[]).length;
      const probs = Array.from({ length: n }, (_, i) => (i === 3 ? 0.8 : 0.05));
      out[name] = { type: "score", score: probs.reduce((s, p, i) => s + p * i, 0), confidence: 0.7, legend: {}, probabilities: Object.fromEntries(probs.map((p, i) => [String(i), p])) };
    }
  }
  return out;
}

beforeAll(() => {
  process.env.GATEWAY_TYPESAFE_BASE = "http://gateway.test/v1/gateway/typesafe/conn";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = JSON.parse(String(init?.body ?? "{}")) as { questions: Record<string, { type: string; criteria?: unknown }> };
    posts.push({ path: url.pathname, questions: Object.keys(body.questions ?? {}) });
    return new Response(JSON.stringify({ model: JEV_MODEL, answers: answer(body.questions), usage: { input_tokens: 900, output_tokens: 40 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  if (savedBase === undefined) delete process.env.GATEWAY_TYPESAFE_BASE;
  else process.env.GATEWAY_TYPESAFE_BASE = savedBase;
});

function decisionsIn(root: string): DecisionRecord[] {
  const name = readdirSync(join(root, "out")).find((n) => n.endsWith("-decisions.json"))!;
  const r = parseEnvelope("desk_out", readFileSync(join(root, "out", name)), name);
  if (!r.ok || r.value.kind !== "decisions") throw new Error("no decisions");
  return r.value.body.decisions;
}

describe("BG_JEV=live", () => {
  test("one POST per incident, the live model id on judged decisions, a recording, and a replay that decides the same", async () => {
    const live = join(mkdtempSync(join(tmpdir(), "desk-live-")), "r1");
    cpSync(ROOT1, live, { recursive: true });
    const fixtures = mkdtempSync(join(tmpdir(), "desk-live-fx-"));
    await runDeskOnce({ root: live, configs: deskConfigs(live), jev: createJev("live", { fixturesDir: fixtures, record: true }), city: null, now: () => new Date(AT) });
    expect(posts.map((p) => p.path)).toEqual(["/v1/gateway/typesafe/conn/v1/systemone"]);
    expect(posts[0]!.questions.sort()).toEqual(["hotel_needed", "none_fits", "notify_relative_tonight", "overnight_stay_likely", "pet_care_needed", "playbook_a", "playbook_b", "playbook_c", "urgency"]);
    const d = decisionsIn(live);
    expect(new Set(d.flatMap((x) => (x.judgment ? [x.judgment.model] : [])))).toEqual(new Set([JEV_MODEL]));
    expect(d.find((x) => x.step === "notify_relative")).toMatchObject({ decision: "ask", reason: "not_graduated", p: 0.93 });
    expect(d.find((x) => x.step === "pet_care")).toMatchObject({ decision: "ask", reason: "unsure_band", p: 0.55 });

    const files = readdirSync(fixtures);
    expect(files).toHaveLength(1);
    const fx = JSON.parse(readFileSync(join(fixtures, files[0]!), "utf8")) as JevFixture;
    expect([fx.synthetic, fx.model, fx.usage, files[0]!.startsWith(fx.state_hash.slice(0, 16))]).toEqual([false, JEV_MODEL, { inputTokens: 900, outputTokens: 40 }, true]);

    const replay = join(mkdtempSync(join(tmpdir(), "desk-replay-")), "r1");
    cpSync(ROOT1, replay, { recursive: true });
    await runDeskOnce({ root: replay, configs: deskConfigs(replay), jev: createJev("fixtures", { fixturesDir: fixtures }), city: null, now: () => new Date(AT) });
    expect(posts).toHaveLength(1);
    expect(decisionsIn(replay)).toEqual(d);
    for (const r of [live, replay]) rmSync(dirname(r), { recursive: true, force: true });
    rmSync(fixtures, { recursive: true, force: true });
  });
});
