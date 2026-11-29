/** One desk tick end to end over test/fixtures/desk/root1 (SYNTHETIC), with a counting Jev and a fake city index. */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import type { CityIndex } from "../src/desk/city.ts";
import { deskConfigs } from "../src/desk/config.ts";
import { createJev } from "../src/desk/jev-backend.ts";
import { jevModelId, runDeskOnce, type DeskOptions } from "../src/desk/runner.ts";
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import { decisionIssues, newEpoch, parseEnvelope, type AnyEnvelope, type DecisionRecord, type JevPort, type NeedsBody } from "../src/shared/contracts.ts";
import { AT, NEEDS, SESSION } from "./fixtures/desk/samples.ts";

const ROOT1 = join(import.meta.dir, "fixtures/desk/root1");

function copyRoot(): string {
  const root = join(mkdtempSync(join(tmpdir(), "desk-run-")), "r1");
  cpSync(ROOT1, root, { recursive: true });
  return root;
}

function countingJev(dir: string): JevPort & { calls: number } {
  const inner = createJev("fixtures", { fixturesDir: dir });
  const port = {
    backend: inner.backend,
    calls: 0,
    judge: ((...a: Parameters<JevPort["judge"]>) => {
      port.calls++;
      return inner.judge(...a);
    }) as JevPort["judge"],
    fanout: inner.fanout,
  };
  return port;
}

const emptyCity = (): CityIndex & { searches: number } => {
  const c = {
    searches: 0,
    async search() {
      c.searches++;
      return { hits: [], usage: { readUnits: 0, embedTokens: 0, rerankUnits: 0 }, ms: 1 };
    },
    async rerank() {
      return { order: [], units: 0 };
    },
  };
  return c;
};

function outEnvelopes(root: string): Array<AnyEnvelope<"desk_out">> {
  return readdirSync(join(root, "out"))
    .sort()
    .map((name) => {
      const r = parseEnvelope("desk_out", readFileSync(join(root, "out", name)), name);
      if (!r.ok) throw new Error(`${name}: ${r.issues.join("; ")}`);
      return r.value;
    });
}

function options(root: string, jev: JevPort, city: CityIndex | null = emptyCity()): DeskOptions {
  return { root, configs: deskConfigs(root), jev, city, now: () => new Date(AT) };
}

describe("runDeskOnce over root1", () => {
  test("drops the bad file, makes one Jev call, and writes decisions that parse and pass decisionIssues", async () => {
    const root = copyRoot();
    const jev = countingJev(join(root, "fixtures/jev"));
    const city = emptyCity();
    const r = await runDeskOnce(options(root, jev, city));
    expect(r.processed).toEqual(["0mx1k37z4iii-000001-session.json", "0mx1k37z4iii-000003-needs.json"]);
    expect(r.dropped).toEqual(["0mx1k37z4iii-000002-needs.json"]);
    expect(jev.calls).toBe(1);
    const out = outEnvelopes(root);
    expect(out.map((e) => e.kind)).toEqual(["decisions", "logistics_answer", "logistics_answer", "desk_status"]);
    const decisions = (out[0]!.body as { decisions: DecisionRecord[] }).decisions;
    expect(decisions.every((d) => decisionIssues(d, { allowAuto: ["notify_relative", "pharmacy_lookup"], link: "off" }).length === 0)).toBe(true);
    expect(decisions.map((d) => `${d.step}:${d.decision}:${d.reason}`)).toEqual([
      "notify_relative:ask:not_graduated",
      "pharmacy_lookup:auto:plan_fact",
      "parking_info:ask:not_allowed_by_plan",
      "pet_care:ask:unsure_band",
      "school_pickup:skip:not_needed",
      "overnight_bag:skip:below_threshold",
      "tell_employer:ask:always_ask",
      "tell_school:skip:not_needed",
      "hotel_for_relative:ask:money",
    ]);
    // The curated synthetic fixture answered, so every judged decision says model "fixtures".
    expect(new Set(decisions.flatMap((d) => (d.judgment ? [d.judgment.model] : [])))).toEqual(new Set(["fixtures"]));
    expect(out.slice(1, 3).map((e) => (e.body as { query_id: string; source: string }).query_id)).toEqual(["l-930001-902", "l-930001-903"]);
    expect(out.slice(1, 3).every((e) => (e.body as { source: string }).source === "none")).toBe(true);
    expect(city.searches).toBe(4);
    expect(out[3]!.body).toMatchObject({ jev: { backend: "fixtures", calls: 1 }, pinecone: { searches: 4, rerank_units: 0 } });

    // A second pass over the same desk: nothing new, no second Jev call for the incident.
    const again = await runDeskOnce(options(root, jev));
    expect([again.processed, again.dropped, again.wrote, jev.calls]).toEqual([[], [], [], 1]);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("a verdict on one of its ASKs publishes dial_state; a verdict on a decision it never made is ignored", async () => {
    const root = copyRoot();
    const jev = countingJev(join(root, "fixtures/jev"));
    await runDeskOnce(options(root, jev, null));
    // A later door writer: its epoch sorts after root1's, as a restarted door's would.
    const door = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", epoch: newEpoch(Date.parse(AT) + 60_000), now: () => new Date(AT) });
    await door.write("verdict", "930001", { decision_id: "d-930001-004", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 40 });
    await door.write("verdict", "930001", { decision_id: "d-930001-099", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 40 });
    const r = await runDeskOnce(options(root, jev, null));
    expect(r.processed.length).toBe(2);
    const kinds = outEnvelopes(root).map((e) => [e.kind, e.incident_id]);
    expect(kinds.filter(([k]) => k === "dial_state")).toEqual([["dial_state", "930001"]]);
    const ds = outEnvelopes(root).find((e) => e.kind === "dial_state")!.body as { steps: Array<{ step: string; drill_n: number; drill_k: number }> };
    expect(ds.steps.find((s) => s.step === "pet_care")).toMatchObject({ drill_n: 1, drill_k: 1 });
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("plan facts never call Jev", () => {
  test("an incident whose needs are all plan facts is decided without a Jev call", async () => {
    const root = copyRoot();
    rmSync(join(root, "in"), { recursive: true, force: true });
    const factsOnly: NeedsBody = { ...NEEDS, notify: [], needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: true, parking: true, hotel_for: null } };
    const door = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", now: () => new Date(AT) });
    await door.write("session", "930002", SESSION);
    await door.write("needs", "930002", factsOnly);
    const jev = countingJev(join(root, "fixtures/jev"));
    await runDeskOnce(options(root, jev, null));
    expect(jev.calls).toBe(0);
    const d = (outEnvelopes(root)[0]!.body as { decisions: DecisionRecord[] }).decisions;
    expect(d.filter((x) => x.decision !== "skip").map((x) => `${x.step}:${x.reason}`)).toEqual(["pharmacy_lookup:plan_fact", "parking_info:not_allowed_by_plan", "tell_employer:always_ask"]);
    expect(d.every((x) => x.judgment === null && x.p === null)).toBe(true);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("with no config for the namespace, nothing is decided; with Jev down, judged steps ASK", async () => {
    const root = copyRoot();
    const jev = countingJev(join(root, "fixtures/jev"));
    expect((await runDeskOnce({ ...options(root, jev, null), configs: () => null })).wrote).toEqual([]);
    const down: JevPort = { backend: "live", judge: async () => Promise.reject(new Error("gateway 503")), fanout: jev.fanout };
    const r2 = copyRoot();
    await runDeskOnce(options(r2, down, null));
    const d = (outEnvelopes(r2)[0]!.body as { decisions: DecisionRecord[] }).decisions;
    expect(d.filter((x) => x.judgment !== null)).toEqual([]);
    expect(d.find((x) => x.step === "notify_relative")).toMatchObject({ decision: "ask", reason: "unsure_band", p: null });
    expect(d.find((x) => x.step === "hotel_for_relative")).toMatchObject({ decision: "ask", reason: "money", template_id: "money_ask" });
    for (const r of [root, r2]) rmSync(dirname(r), { recursive: true, force: true });
  });
});

describe("guards", () => {
  test("a live model id that the decision pattern refuses is normalized, never dropped", () => {
    expect(["jev-1.14.0", "fixtures", "Jev 1.14.0 (2026-11)", "JEV-LATEST", "1.14"].map(jevModelId)).toEqual(["jev-1.14.0", "fixtures", "jev-1.14.0-2026-11-", "jev-latest", "jev-1.14"]);
  });

  test("no src/desk file imports demo/ or src/demo, or names a demo/ path", () => {
    const root = normalize(join(import.meta.dir, ".."));
    const files = readdirSync(join(root, "src/desk"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"));
    const offending: string[] = [];
    for (const f of files) {
      const abs = join(root, "src/desk", f);
      const text = readFileSync(abs, "utf8");
      for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
        const rel = relative(root, normalize(join(dirname(abs), m[1]!)));
        if (m[1]!.startsWith(".") && (rel === "demo" || rel.startsWith("demo/") || rel.startsWith("src/demo"))) offending.push(`${f} imports ${m[1]}`);
      }
      if (/["'`][^"'`]*\bdemo\/[^"'`]*["'`]/.test(text)) offending.push(`${f} names a demo/ path`);
    }
    expect(offending).toEqual([]);
  });

  test("an in/ file the desk cannot parse is dropped even when it carries a valid name and a known kind", async () => {
    const root = copyRoot();
    writeFileSync(join(root, "in", "0mx1k37z4iii-000004-verdict.json"), JSON.stringify({ v: 1, epoch: "0mx1k37z4iii", seq: 4, kind: "verdict", incident_id: "930001", from: "glass", at: AT, body: {} }));
    const r = await runDeskOnce(options(root, countingJev(join(root, "fixtures/jev")), null));
    expect(r.dropped).toEqual(["0mx1k37z4iii-000002-needs.json", "0mx1k37z4iii-000004-verdict.json"]);
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("failures stay local", () => {
  test("a record whose handling throws is logged and the next record still runs", async () => {
    const root = copyRoot();
    rmSync(join(root, "in"), { recursive: true, force: true });
    const door = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", now: () => new Date(AT) });
    await door.write("logistics_query", null, { query_id: "l-930001-001", need: "parking", place: "hosp_02", live_ok: false });
    await door.write("verdict", "930001", { decision_id: "d-930001-004", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 40 });
    const boom = () => {
      throw new Error("config store unavailable");
    };
    const r = await runDeskOnce({ ...options(root, countingJev(join(root, "fixtures/jev"))), configs: boom });
    expect(r.processed.length).toBe(2);
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("the desk CLI", () => {
  const desk = join(import.meta.dir, "..", "src/desk/main.ts");
  const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync([process.execPath, "run", desk, ...args], { env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "desk-cli-")), ...env } });

  test("once --root runs one tick and prints {processed, dropped, wrote}; bad usage and unbuilt commands exit 2", () => {
    const root = copyRoot();
    const ok = run(["once", "--root", root, "--city", "off"]);
    expect(ok.exitCode).toBe(0);
    const line = JSON.parse(ok.stdout.toString()) as { processed: string[]; dropped: string[]; wrote: string[] };
    expect([line.processed.length, line.dropped.length, line.wrote.length]).toEqual([2, 1, 2]);
    expect(run(["once"]).exitCode).toBe(2);
    expect(run([]).exitCode).toBe(2);
    const audit = run(["audit"]);
    expect([audit.exitCode, audit.stderr.toString()]).toEqual([2, 'desk: "audit" is not built in this desk version\n']);
    expect(run(["once", "--root", root, "--jev", "psychic"]).exitCode).toBe(1);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("serve decides what arrives and stops cleanly on SIGTERM", async () => {
    const root = copyRoot();
    const decided = () => existsSync(join(root, "out")) && readdirSync(join(root, "out")).some((n) => n.endsWith("-decisions.json"));
    const proc = Bun.spawn([process.execPath, "run", desk, "serve", "--root", root, "--city", "off"], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "desk-cli-")) },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !decided()) await Bun.sleep(100);
      expect(decided()).toBe(true);
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
    } finally {
      proc.kill("SIGKILL");
      rmSync(dirname(root), { recursive: true, force: true });
    }
  }, 20_000);
});

