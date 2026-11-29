/** One desk tick end to end over test/fixtures/desk/root1 (SYNTHETIC), with a counting Jev and a fake city index. */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { ledger, type LedgerRow } from "../src/core/ledger.ts";
import type { CityIndex } from "../src/desk/city.ts";
import { deskConfigs } from "../src/desk/config.ts";
import { createJev } from "../src/desk/jev-backend.ts";
import { DeskStore } from "../src/desk/judgments.ts";
import type { LessonIndex } from "../src/desk/lessons.ts";
import { jevModelId, openDesk, runDeskOnce, sessionNamespaceIssue, type DeskOptions } from "../src/desk/runner.ts";
import type { MetadataValue, PineconeRecord } from "../src/partners/pinecone.ts";
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import {
  decisionIssues,
  deskConfigFromFamily,
  newEpoch,
  parseEnvelope,
  type AnyEnvelope,
  type DecisionRecord,
  type DeckBody,
  type JevPort,
  type LessonsStored,
  type NeedsBody,
} from "../src/shared/contracts.ts";
import { item, runs, store } from "./fixtures/desk/apify.ts";
import { AT, DEMO_CONFIG, NEEDS, SESSION } from "./fixtures/desk/samples.ts";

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

/** bg-lessons in memory: namespace → id → record. */
function memLessons(): LessonIndex & { data: Map<string, Map<string, PineconeRecord>> } {
  const data = new Map<string, Map<string, PineconeRecord>>();
  const ns = (n: string) => data.get(n) ?? data.set(n, new Map()).get(n)!;
  return {
    data,
    async existing(n, ids) {
      return new Set(ids.filter((id) => ns(n).has(id)));
    },
    async upsert(n, records) {
      for (const r of records) ns(n).set(r._id, r);
    },
    async find(n, steps) {
      return [...ns(n).values()].filter((r) => steps.includes(r.step as never)).map((r) => ({ ...r }) as Readonly<Record<string, MetadataValue>>);
    },
  };
}

/** Ledger rows recorded while `f` runs. */
async function rowsDuring<T>(f: () => Promise<T>): Promise<{ value: T; rows: LedgerRow[] }> {
  const rows: LedgerRow[] = [];
  const on = (r: LedgerRow) => rows.push(r);
  ledger().on("row", on);
  try {
    return { value: await f(), rows };
  } finally {
    ledger().off("row", on);
  }
}

async function doorWriter(root: string, minutes = 1) {
  return createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", epoch: newEpoch(Date.parse(AT) + minutes * 60_000), now: () => new Date(AT) });
}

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
    // The logistics answers the decisions' logistics_ready pages link to are written first (lower seq).
    expect(out.map((e) => e.kind)).toEqual(["logistics_answer", "logistics_answer", "decisions", "desk_status"]);
    expect(out.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    const decisions = (out[2]!.body as { decisions: DecisionRecord[] }).decisions;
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
    expect(out.slice(0, 2).map((e) => (e.body as { query_id: string; source: string }).query_id)).toEqual(["l-930001-902", "l-930001-903"]);
    expect(out.slice(0, 2).every((e) => (e.body as { source: string }).source === "none")).toBe(true);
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
      // The one run-time read of a repo checkout's demo data: the audit command's default canaries file (main.ts).
      if (f !== "main.ts" && /["']demo["']\s*,/.test(text)) offending.push(`${f} builds a demo path`);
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
    const jev = countingJev(join(root, "fixtures/jev"));
    await runDeskOnce(options(root, jev, null));
    const door = await doorWriter(root);
    await door.write("logistics_query", null, { query_id: "l-930001-001", need: "parking", place: "hosp_02", live_ok: false });
    await door.write("verdict", "930001", { decision_id: "d-930001-004", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 40 });
    const boom = () => {
      throw new Error("config store unavailable");
    };
    const { value: r, rows } = await rowsDuring(() => runDeskOnce({ ...options(root, jev), configs: boom }));
    expect(r.processed.length).toBe(2);
    expect(rows.some((row) => row.summary.includes("logistics_query failed: config store unavailable"))).toBe(true);
    // The verdict after the failing query was applied: its dial_state went out.
    expect(outEnvelopes(root).filter((e) => e.kind === "dial_state").map((e) => e.incident_id)).toEqual(["930001"]);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("a demo session that names a family namespace is refused, so judges' taps never reach family stats", async () => {
    expect(sessionNamespaceIssue({ ...SESSION, mode: "demo", namespace: "fam-abcd" })).toMatch(/demo namespace/);
    expect(sessionNamespaceIssue({ ...SESSION, mode: "drill", namespace: "demo" })).toMatch(/cannot use the demo namespace/);
    expect(sessionNamespaceIssue({ ...SESSION, mode: "real", namespace: "fam-abcd" })).toBeNull();
    const root = copyRoot();
    rmSync(join(root, "in"), { recursive: true, force: true });
    const door = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", now: () => new Date(AT) });
    await door.write("session", "930003", { ...SESSION, namespace: "fam-abcd" });
    await door.write("needs", "930003", NEEDS);
    const r = await runDeskOnce(options(root, countingJev(join(root, "fixtures/jev")), null));
    expect([r.processed.length, r.wrote]).toEqual([2, []]);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("a Jev reply that fails its shape is still billed in desk_status", async () => {
    const root = copyRoot();
    const inner = createJev("fixtures", { fixturesDir: join(root, "fixtures/jev") });
    const shapeless: JevPort = {
      backend: "live",
      judge: (async (...a: Parameters<JevPort["judge"]>) => {
        const j = await inner.judge(...a);
        const { urgency: _u, ...answers } = j.answers as Record<string, unknown>;
        return { ...j, answers, costUsd: 0.00004 } as never;
      }) as JevPort["judge"],
      fanout: inner.fanout,
    };
    await runDeskOnce(options(root, shapeless, null));
    const status = outEnvelopes(root).find((e) => e.kind === "desk_status")!.body as { jev: { calls: number; cost_usd: number } };
    expect(status.jev).toMatchObject({ calls: 1, cost_usd: 0.00004 });
    const d = (outEnvelopes(root).find((e) => e.kind === "decisions")!.body as { decisions: DecisionRecord[] }).decisions;
    expect(d.find((x) => x.step === "notify_relative")).toMatchObject({ decision: "ask", reason: "unsure_band", p: null });
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("restarts never ask Jev twice or send decisions twice", () => {
  test("a crash after out/decisions but before the store recorded them: the envelope is adopted, Jev is not asked", async () => {
    const root = copyRoot();
    const jev = countingJev(join(root, "fixtures/jev"));
    await runDeskOnce(options(root, jev, null));
    // The state a crash between write() and putDecisions() leaves: decided_at unset and no decision rows.
    const db = new DeskStore(join(root, "state", "desk.db"));
    db.db.exec("UPDATE incidents SET decided_at = NULL; DELETE FROM decisions;");
    db.close();
    const r = await runDeskOnce(options(root, jev, null));
    expect([jev.calls, r.wrote]).toEqual([1, []]);
    expect(outEnvelopes(root).filter((e) => e.kind === "decisions").length).toBe(1);
    // The adopted decisions are known again: a verdict on one of them counts.
    const door = await doorWriter(root);
    await door.write("verdict", "930001", { decision_id: "d-930001-004", step: "pet_care", verdict: "yes", by: "child_b", latency_s: 40 });
    expect((await runDeskOnce(options(root, jev, null))).wrote.some((n) => n.endsWith("-dial_state.json"))).toBe(true);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("a crash before out/decisions: the stored reading is decided again without a Jev call", async () => {
    const root = copyRoot();
    const jev = countingJev(join(root, "fixtures/jev"));
    await runDeskOnce(options(root, jev, null));
    const first = outEnvelopes(root).find((e) => e.kind === "decisions")!.body;
    const db = new DeskStore(join(root, "state", "desk.db"));
    db.db.exec("UPDATE incidents SET decided_at = NULL; DELETE FROM decisions;");
    db.close();
    for (const n of readdirSync(join(root, "out"))) rmSync(join(root, "out", n));
    await runDeskOnce(options(root, jev, null));
    expect(jev.calls).toBe(1);
    expect(outEnvelopes(root).find((e) => e.kind === "decisions")!.body).toEqual(first);
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("parallel lookups", () => {
  test("the plan-fact searches start before Jev answers, and their answers are written before the decisions", async () => {
    const root = copyRoot();
    const inner = countingJev(join(root, "fixtures/jev"));
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowJev: JevPort = {
      backend: inner.backend,
      judge: (async (...a: Parameters<JevPort["judge"]>) => {
        events.push("jev start");
        await gate;
        events.push("jev done");
        return inner.judge(...a);
      }) as JevPort["judge"],
      fanout: inner.fanout,
    };
    const city: CityIndex = {
      async search() {
        events.push("search");
        if (events.filter((e) => e === "search").length === 4) release();
        return { hits: [], usage: { readUnits: 1, embedTokens: 0, rerankUnits: 0 }, ms: 1 };
      },
      async rerank() {
        return { order: [], units: 0 };
      },
    };
    await runDeskOnce(options(root, slowJev, city));
    expect(events.indexOf("jev done")).toBeGreaterThan(events.lastIndexOf("search"));
    const out = outEnvelopes(root);
    const seqOf = (kind: string) => out.filter((e) => e.kind === kind).map((e) => e.seq);
    expect(Math.max(...seqOf("logistics_answer"))).toBeLessThan(Math.min(...seqOf("decisions")));
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("a serving desk", () => {
  test("prunes out/ files older than 24 h every hour, not only when it opens", async () => {
    const root = copyRoot();
    let now = Date.parse(AT);
    const desk = await openDesk({ ...options(root, countingJev(join(root, "fixtures/jev")), null), now: () => new Date(now) });
    await desk.tick();
    const out = join(root, "out");
    const old = readdirSync(out)[0]!;
    utimesSync(join(out, old), new Date(now - 25 * 3600_000), new Date(now - 25 * 3600_000));
    now += 30 * 60_000;
    await desk.tick();
    expect(readdirSync(out)).toContain(old);
    now += 31 * 60_000;
    await desk.tick();
    expect(readdirSync(out)).not.toContain(old);
    desk.close();
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("live answers", () => {
  test("a live_ok query memory cannot answer runs the sommelier once, keeps the records, and settles the cost 15 s later", async () => {
    const root = copyRoot();
    rmSync(join(root, "in"), { recursive: true, force: true });
    const door = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", now: () => new Date(AT) });
    await door.write("logistics_query", null, { query_id: "l-800001-001", need: "pharmacy_24h", place: "hosp_02", live_ok: true });
    await door.write("logistics_query", null, { query_id: "l-800001-002", need: "pharmacy_24h", place: "hosp_02", live_ok: true });
    await door.write("logistics_query", null, { query_id: "l-800001-003", need: "visiting_hours", place: "hosp_02", live_ok: true });
    const apifyRuns = runs({ scraperlink: [item(), item({ placeId: "far", location: { lat: 41.87, lng: -87.65 } })] });
    const kept: Array<[string, string, number]> = [];
    const live = { store: store(), runs: apifyRuns, upsert: async (index: string, ns: string, recs: readonly unknown[]) => void kept.push([index, ns, recs.length]) };
    let now = Date.parse(AT);
    const opts = { ...options(root, countingJev(join(root, "fixtures/jev"))), live, now: () => new Date(now) };
    await runDeskOnce(opts);
    const answers = outEnvelopes(root).filter((e) => e.kind === "logistics_answer").map((e) => e.body as { query_id: string; source: string; actor: string | null; candidates: unknown[]; cost_usd: number; answer: { name: string } | null });
    expect(answers.map((a) => [a.query_id, a.source])).toEqual([
      ["l-800001-001", "live"],
      ["l-800001-002", "none"], // one live run per 10 minutes
      ["l-800001-003", "none"], // page facts come from the prep, never live here
    ]);
    expect([answers[0]!.actor, answers[0]!.answer!.name, answers[0]!.candidates.length, answers[0]!.cost_usd]).toEqual(["scraperlink/google-maps-scraper", "Night Owl Pharmacy", 3, 0.00005]);
    expect(kept).toEqual([
      ["bg-city-dense", "demo", 1],
      ["bg-city-sparse", "demo", 1],
    ]);
    expect(apifyRuns.settled).toEqual([]);
    now += 20_000;
    await runDeskOnce(opts);
    expect(apifyRuns.settled.length).toBe(1);
    // The first writer's epoch came from the real clock, so a restarted door's must sort after it.
    const door2 = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", epoch: newEpoch(Date.now() + 60_000), now: () => new Date(AT) });
    await door2.write("logistics_query", null, { query_id: "l-800001-004", need: "parking", place: "hosp_02", live_ok: false });
    await runDeskOnce(opts);
    const status = outEnvelopes(root).filter((e) => e.kind === "desk_status").at(-1)!.body as { apify: { runs: number; cost_usd: number } };
    expect(status.apify).toEqual({ runs: 1, cost_usd: 0.00305 });
    rmSync(dirname(root), { recursive: true, force: true });
  });
});

describe("decks, lessons and dial_state replays", () => {
  test("decks in <root>/decks are registered and published once; labels count only on a jev deck", async () => {
    const root = copyRoot();
    const state = { situation: "er_visit" as const, local_time: "02:07", weekday: "Sun" as const, on_call: ["child_b" as const], notify: ["aunt" as const], place: "hosp_02", needs: NEEDS.needs };
    const items = Array.from({ length: 35 }, (_, i) => ({ item_id: `i-01-${String(i + 1).padStart(3, "0")}`, step: "notify_relative" as const, p: 0.9, source: "tabletop" as const, state }));
    const jevDeck: DeckBody = { deck_id: "deck-01", purpose: "graduation", namespace: "demo", p_source: "jev", items };
    const synth: DeckBody = { deck_id: "deck-02", purpose: "graduation", items: items.map((it) => ({ ...it, item_id: it.item_id.replace("i-01", "i-02") })) };
    mkdirSync(join(root, "decks"));
    writeFileSync(join(root, "decks", "deck-01.json"), JSON.stringify(jevDeck));
    writeFileSync(join(root, "decks", "deck-02.json"), JSON.stringify(synth));
    writeFileSync(join(root, "decks", "deck-03.json"), "{}");
    const jev = countingJev(join(root, "fixtures/jev"));
    const { value: r, rows } = await rowsDuring(() => runDeskOnce(options(root, jev, null)));
    expect(r.wrote.filter((n) => n.endsWith("-deck.json")).length).toBe(2);
    expect(rows.some((row) => row.summary.startsWith("deck deck-03.json not registered"))).toBe(true);
    expect((await runDeskOnce(options(root, jev, null))).wrote).toEqual([]);
    const door = await doorWriter(root);
    await door.write("labels", null, { deck_id: "deck-01", by: "child_b", labels: items.map((it) => ({ item_id: it.item_id, label: "yes" as const })) });
    await door.write("labels", null, { deck_id: "deck-02", by: "child_b", labels: items.map((it) => ({ item_id: it.item_id.replace("i-01", "i-02"), label: "yes" as const })) });
    await runDeskOnce(options(root, jev, null));
    const states = outEnvelopes(root).filter((e) => e.kind === "dial_state");
    const last = states.at(-1)!.body as { namespace: string; steps: Array<{ step: string; n: number; graduated_at: string | null }> };
    expect(last.namespace).toBe("demo");
    expect(last.steps.find((s) => s.step === "notify_relative")).toMatchObject({ n: 35, graduated_at: AT });
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("ops_lessons are kept in the session's namespace, superseded on the second run, and change the next decision", async () => {
    const root = copyRoot();
    const jev = countingJev(join(root, "fixtures/jev"));
    const lessons = memLessons();
    await runDeskOnce({ ...options(root, jev, null), lessons });
    const noAck = { step: "notify_relative" as const, role: "aunt" as const, issue: "no_ack" as const, fix: "add_backup" as const, ack_s: null, escalations: 1, strength: 0.6 };
    const stranger = { ...noAck, role: "child_c" as const };
    const door = await doorWriter(root);
    await door.write("ops_lessons", "930001", { lessons: [noAck, stranger] });
    await runDeskOnce({ ...options(root, jev, null), lessons });
    await door.write("ops_lessons", "930001", { lessons: [noAck] });
    await runDeskOnce({ ...options(root, jev, null), lessons });
    const stored = outEnvelopes(root).filter((e) => e.kind === "lessons_stored");
    expect(stored.map((e) => [e.incident_id, (e.body as LessonsStored).kept, (e.body as LessonsStored).superseded, (e.body as LessonsStored).rejected])).toEqual([
      ["930001", 1, 0, 1],
      ["930001", 1, 1, 0],
    ]);
    expect([...lessons.data.get("demo")!.keys()]).toEqual(["lesson:notify_relative:aunt:no_ack"]);
    // The next demo incident retrieves the lesson before deciding: the notify ASK's on_yes gains a backup, cited.
    await door.write("session", "930004", SESSION);
    await door.write("needs", "930004", NEEDS);
    await runDeskOnce({ ...options(root, jev, null), lessons });
    const d = (outEnvelopes(root).filter((e) => e.kind === "decisions" && e.incident_id === "930004")[0]!.body as { decisions: DecisionRecord[] }).decisions;
    expect(d.find((x) => x.step === "notify_relative")).toMatchObject({ on_yes: { to: ["aunt", "child_a"] }, lesson_ids: ["lesson:notify_relative:aunt:no_ack"] });
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("a dial_state replay is applied only when it names its namespace", async () => {
    const root = copyRoot();
    rmSync(join(root, "in"), { recursive: true, force: true });
    const door = await createOutbox({ fs: nodeFs(), dir: join(root, "in"), direction: "desk_in", now: () => new Date(AT) });
    const steps = [{ step: "notify_relative" as const, n: 70, k: 68, drill_n: 0, drill_k: 0, graduated_at: AT }];
    await door.write("dial_state", null, { steps });
    await door.write("dial_state", null, { namespace: "demo", steps });
    const r = await runDeskOnce(options(root, countingJev(join(root, "fixtures/jev")), null));
    const states = outEnvelopes(root).filter((e) => e.kind === "dial_state");
    expect([r.processed.length, states.length]).toEqual([2, 1]);
    expect((states[0]!.body as { steps: Array<{ step: string; n: number; k: number }> }).steps[0]).toMatchObject({ step: "notify_relative", n: 70, k: 68 });
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("root1's desk config is exactly what deskConfigFromFamily() makes of the demo family (no drift)", () => {
    const family = JSON.parse(readFileSync(join(import.meta.dir, "..", "demo", "family.demo.json"), "utf8"));
    expect(JSON.parse(readFileSync(join(ROOT1, "config", "demo.json"), "utf8"))).toEqual(deskConfigFromFamily(family));
    expect(DEMO_CONFIG).toEqual(deskConfigFromFamily(family));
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
    const unknown = run(["teleport"]);
    expect([unknown.exitCode, unknown.stderr.toString().startsWith("usage: desk once --root <dir>")]).toEqual([2, true]);
    expect(run(["once", "--root", root, "--jev", "psychic"]).exitCode).toBe(1);
    rmSync(dirname(root), { recursive: true, force: true });
  });

  test("serve decides what arrives and stops cleanly on SIGTERM", async () => {
    // Every wait is bounded and the child is always reaped, so a slow or stuck child can fail this test but never
    // outlive it (an orphan would hold a remote `sprite exec … bun test` open).
    const root = copyRoot();
    const decided = () => existsSync(join(root, "out")) && readdirSync(join(root, "out")).some((n) => n.endsWith("-decisions.json"));
    const proc = Bun.spawn([process.execPath, "run", desk, "serve", "--root", root, "--city", "off"], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "desk-cli-")) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline && !decided()) await Bun.sleep(100);
      expect(decided()).toBe(true);
      proc.kill("SIGTERM");
      expect(await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "still running")])).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
      rmSync(dirname(root), { recursive: true, force: true });
    }
  }, 30_000);
});
