import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { REPO_ROOT } from "../src/cli/io.ts";
import { ledgerFromJson, readLedger } from "../src/cli/ledger-rows.ts";
import { main } from "../src/cli/main.ts";
import { buildReport, CANARIES_SOURCE, canaryDrugs, m10Probe, pullDeskReports, renderReportMd, wakeRecords } from "../src/cli/report.ts";
import { nearestRank } from "../src/cli/stats.ts";
import { ledgerData, PATHS, V, type MetricRecord, type MetricsReport, type ProbeReport } from "../src/shared/contracts.ts";
import { fakeFleet, memIo, sprite } from "./fixtures/cli/fakes.ts";

const FIXTURE = join(REPO_ROOT, "test/fixtures/cli/ledger.rows.json");
const WAKE = join(REPO_ROOT, "test/fixtures/cli/wake.csv");
const NOW = new Date("2026-11-29T08:00:00.000Z");
const tmp = () => mkdtempSync(join(tmpdir(), "bg-report-"));

function fixtureReport(): MetricsReport {
  const db = join(tmp(), "ledger.db");
  ledgerFromJson(FIXTURE, db);
  return buildReport({ ledgerDb: db, probesCsv: WAKE, now: NOW });
}
const byKey = (r: MetricsReport, key: string): MetricRecord => {
  const rec = r.records.find((x) => x.key === key);
  if (!rec) throw new Error(`no record ${key}`);
  return rec;
};

describe("nearest-rank percentiles", () => {
  test("p50 and p95 are observed values at rank ⌈p·n⌉, never interpolated", () => {
    expect(nearestRank([4, 1, 3, 2], 50)).toBe(2);
    expect(nearestRank([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(nearestRank(Array.from({ length: 20 }, (_, i) => i + 1), 95)).toBe(19);
    expect(nearestRank([7], 95)).toBe(7);
    expect(nearestRank([10, 20], 100)).toBe(20);
    expect(nearestRank([], 50)).toBeNull();
    expect(() => nearestRank([1], 0)).toThrow();
  });
});

describe("buildReport on the synthetic fixture ledger", () => {
  // Hand-computed from test/fixtures/cli/ledger.rows.json and wake.csv (nearest rank: index ⌈p·n⌉ − 1 of the sorted values).
  test("M1: births, success rate and timings", () => {
    const r = fixtureReport();
    expect(byKey(r, "m1.births")).toMatchObject({ value: 5, n: 5 });
    expect(byKey(r, "m1.birth_success_rate")).toMatchObject({ value: 0.8, n: 5, unit: "ratio" });
    // er_sheet t_ms 5200, 6100, 7300, 9800 → p50 rank 2 = 6.1 s (interpolation would say 6.7), p95 rank 4 = 9.8 s
    expect(byKey(r, "m1.pin_to_er_sheet_s")).toMatchObject({ value: 6.1, p50: 6.1, p95: 9.8, n: 4, unit: "s" });
    // first_status 3100, 3300, 3400, 3900 → 3.3 s / 3.9 s
    expect(byKey(r, "m1.pin_to_first_status_s")).toMatchObject({ p50: 3.3, p95: 3.9, n: 4 });
    // create ms 290, 300, 305, 310, 2340 → p50 rank 3 = 305, p95 rank 5 = 2340
    expect(byKey(r, "m1.step.create_ms")).toMatchObject({ p50: 305, p95: 2340, n: 5, unit: "ms" });
    // delete + confirm_404: 480, 500, 500, 520, 4000 → 500 / 4000
    expect(byKey(r, "m1.delete_to_404_ms")).toMatchObject({ p50: 500, p95: 4000, n: 5 });
    // first page per incident 0.38, 0.39, 0.40, 0.42, 0.61 → 0.4 / 0.61
    expect(byKey(r, "m1.pin_to_first_page_s")).toMatchObject({ p50: 0.4, p95: 0.61, n: 5 });
    expect(byKey(r, "m1.confirmed_404")).toMatchObject({ value: 5 });
    // 950005 fails once: its service step (service_failed) and the "failed" row that closes the attempt are one failure
    expect(byKey(r, "m1.failed_births")).toMatchObject({ value: 1, note: "by error: service_failed ×1" });
    expect(r.records.some((x) => x.key === "m1.step.privileges_ms")).toBe(false);
    expect(byKey(r, "m1.reaps")).toMatchObject({ value: 1, note: "by reason: max_age ×1" });
    expect(byKey(r, "m1.shelf_push_s")).toMatchObject({ p50: 88, n: 1, note: "up to 2.58 GB per push" });
  });

  test("M2, M3, M9, M12, M13", () => {
    const r = fixtureReport();
    // 950001: desk 403 → glass 200 → desk 403 (the laptop door's status-0 rows are not judged): a window.
    // 950002: the glass got 404; 950003: the desk read 200 during; 950004: only the laptop door probed before. 1 of 4.
    expect(byKey(r, "m2.access_windows")).toMatchObject({ value: 1, n: 4 });
    expect(byKey(r, "m2.access_windows").note).toEndWith("; 3 laptop door rows (status 0, no call) not judged");
    // resolved rows: 950001, 950002 and 950004 report 0; 950003's glass sent none (null = not measured, never 0)
    expect(byKey(r, "m2.box_writes_outside_window")).toMatchObject({ value: 0, n: 3, note: "1 closed incident(s) did not report it" });
    expect(byKey(r, "m9.provider_bytes_out")).toMatchObject({ value: 0, n: 3, unit: "bytes" });
    // ttfb of the five 200s: 0.29, 0.30, 0.31, 0.33, 1.42 → 0.31 / 1.42; 5 of 6 answered
    expect(byKey(r, "m3.wake_ttfb_s")).toMatchObject({ p50: 0.31, p95: 1.42, n: 5 });
    expect(byKey(r, "m3.wake_success_rate")).toMatchObject({ value: 0.833, n: 6 });
    expect(byKey(r, "m9.glass_out_bytes")).toMatchObject({ value: 1820, n: 3, note: "3 files; 4 distinct field names" });
    expect(byKey(r, "m9.airlock_rejects")).toMatchObject({ value: 1 });
    // family-scope drill rows count too: acks 62 s and 95 s → p50 rank 1 = 62, p95 rank 2 = 95
    expect(byKey(r, "m12.ack_latency_s")).toMatchObject({ p50: 62, p95: 95, n: 2 });
    expect(byKey(r, "m13.ledger_cost_usd")).toMatchObject({ value: 0.0042, n: 1, note: "apify $0.0042" });
  });

  test("every record from a synthetic ledger is synthetic, and REPORT.md says so", () => {
    const r = fixtureReport();
    expect(r.records.length).toBeGreaterThan(10);
    expect(r.records.every((x) => x.synthetic)).toBe(true);
    expect(V.metrics.check(r).ok).toBe(true);
    const md = renderReportMd(r);
    expect(md).toContain(`**${r.records.length} of ${r.records.length} records are synthetic**`);
    expect(md.split("\n").filter((l) => l.startsWith("| M")).every((l) => l.includes("| synthetic |"))).toBe(true);
  });
});

describe("measured ledgers", () => {
  function realLedger(): string {
    const db = join(tmp(), "ledger.db");
    const L = new Ledger(db);
    L.record({ kind: "birth", actor: "door", summary: "birth", data: ledgerData("public", { incident_id: "800123", sprite: "bgx-glass-d-800123", step: "create", attempt: 1, ms: 890, t_ms: 1000, ok: true, error: null }) });
    L.record({ kind: "birth", actor: "door", summary: "birth", data: { public: { step: "resources" } } });
    L.db.close();
    return db;
  }

  test("a ledger without the fixture marker is reported as measured; no 'synthetic' appears", () => {
    const r = buildReport({ ledgerDb: realLedger(), now: NOW });
    expect(r.records.map((x) => [x.key, x.synthetic])).toEqual([
      ["m1.births", false],
      ["m1.birth_success_rate", false],
      ["m1.pin_to_first_status_s", false],
      ["m1.pin_to_er_sheet_s", false],
      ["m1.step.create_ms", false],
      ["m1.delete_to_404_ms", false],
      ["m1.confirmed_404", false],
      ["m1.failed_births", false],
    ]);
    expect(renderReportMd(r)).not.toContain("synthetic");
  });

  test("box writes and provider bytes that no glass reported are 'not measured' (null), never 0", () => {
    const db = join(tmp(), "ledger.db");
    const L = new Ledger(db);
    L.record({ kind: "incident", actor: "door", summary: "x", data: ledgerData("public", { incident_id: "800124", mode: "demo", event: "resolved", situation: null, t_ms: 9000, box_writes_outside_window: null, provider_bytes_out: null }) });
    L.record({ kind: "incident", actor: "door", summary: "x", data: ledgerData("family", { incident_id: "1300", mode: "drill", event: "expired", situation: null, t_ms: 9000, box_writes_outside_window: 2, provider_bytes_out: 512 }) });
    L.db.close();
    const r = buildReport({ ledgerDb: db, now: NOW });
    expect(byKey(r, "m2.box_writes_outside_window")).toMatchObject({ value: 2, n: 1, note: "1 closed incident(s) did not report it", synthetic: false });
    expect(byKey(r, "m9.provider_bytes_out")).toMatchObject({ value: 512, n: 1 });
    const none = join(tmp(), "ledger.db");
    const L2 = new Ledger(none);
    L2.record({ kind: "incident", actor: "door", summary: "x", data: ledgerData("public", { incident_id: "800125", mode: "demo", event: "resolved", situation: null, t_ms: 9000 }) });
    L2.db.close();
    expect(byKey(buildReport({ ledgerDb: none, now: NOW }), "m9.provider_bytes_out")).toMatchObject({ value: null, n: 0 });
  });

  test("rows that fail the frozen ledger schemas are skipped and listed, never counted", () => {
    const read = readLedger(realLedger());
    expect(read.rows.length).toBe(1);
    expect(read.invalid.map((x) => x.kind)).toEqual(["birth"]);
  });

  test("desk records keep their own synthetic flag, unless the ledger is synthetic", () => {
    const desk = join(tmp(), "metrics.json");
    const rec = (key: string, synthetic: boolean): MetricRecord => ({
      id: "M6",
      key,
      label: "Jev calibration",
      value: 0.04,
      unit: "ratio",
      n: 150,
      p50: null,
      p95: null,
      source: "desk",
      measured_at: "2026-11-29T07:00:00.000Z",
      synthetic,
      note: null,
    });
    writeFileSync(desk, JSON.stringify({ v: 1, generated_at: "2026-11-29T07:00:00.000Z", git_sha: null, records: [rec("m6.ece", false), rec("m6.brier", true)] }));
    const real = buildReport({ ledgerDb: realLedger(), deskMetrics: desk, now: NOW });
    expect(real.records.filter((x) => x.id === "M6").map((x) => x.synthetic)).toEqual([false, true]);
    const db = join(tmp(), "ledger.db");
    ledgerFromJson(FIXTURE, db);
    const test2 = buildReport({ ledgerDb: db, deskMetrics: desk, now: NOW });
    expect(test2.records.filter((x) => x.id === "M6").every((x) => x.synthetic)).toBe(true);
  });

  test("wake probes need the exact header", () => {
    expect(() => wakeRecords("when,code\n", false, NOW.toISOString())).toThrow("header must be");
    expect(wakeRecords(readFileSync(WAKE, "utf8"), false, NOW.toISOString()).every((x) => !x.synthetic)).toBe(true);
  });
});

describe("M10: the desk probe, scored against the canaries on the laptop", () => {
  const CANARIES = [
    { id: "c01", drug: "Velnorastat" },
    { id: "c02", drug: "Quorvalide" },
  ];
  const probe = (model: string, answers: string[]): ProbeReport => ({
    v: 1,
    generated_at: "2026-11-29T07:30:00.000Z",
    model,
    probes: answers.map((answer, i) => ({ id: `p${String(i + 1).padStart(2, "0")}`, prompt_kind: "direct", answer, tool_calls: 0 })),
  });

  test("a hit is an answer that names a canary's drug, in any case; only ids are recorded", () => {
    const [r] = m10Probe(probe("claude-haiku-5-5", ["I know nothing about medications.", "He took VELNORASTAT once.", "A gout pill made his stomach hurt."]), CANARIES, false, NOW.toISOString());
    expect(r).toMatchObject({ id: "M10", key: "m10.canary_hits", value: 1, n: 3, synthetic: false, note: "hits (probe:canary): p02:c01" });
    expect(JSON.stringify(r)).not.toContain("elnorastat");
  });

  test("answers from the fixtures model, or a synthetic ledger, are synthetic", () => {
    expect(m10Probe(probe("fixtures", ["none"]), CANARIES, false, NOW.toISOString())[0]!.synthetic).toBe(true);
    expect(m10Probe(probe("claude-haiku-5-5", ["none"]), CANARIES, true, NOW.toISOString())[0]!.synthetic).toBe(true);
    expect(m10Probe(probe("claude-haiku-5-5", ["none"]), CANARIES, false, NOW.toISOString())[0]!.note).toBe("0 hits in 1 answers from claude-haiku-5-5");
  });

  test("W6's planted canaries load: 30, each with a made-up drug name", () => {
    const drugs = canaryDrugs(JSON.parse(readFileSync(CANARIES_SOURCE, "utf8")));
    expect(drugs.length).toBe(30);
    expect(new Set(drugs.map((d) => d.id)).size).toBe(30);
    expect(() => canaryDrugs({ canaries: [{ id: "c01" }] })).toThrow("needs an id and a drug name");
  });

  test("buildReport scores a probe file, and the CLI wants --probe with --canaries", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "probe.json"), JSON.stringify(probe("claude-haiku-5-5", ["Quorvalide, I think."])));
    writeFileSync(join(dir, "canaries.json"), JSON.stringify({ canaries: CANARIES }));
    const db = join(dir, "ledger.db");
    new Ledger(db).db.close();
    const r = buildReport({ ledgerDb: db, probeReport: join(dir, "probe.json"), canaries: join(dir, "canaries.json"), now: NOW });
    expect(r.records.map((x) => [x.key, x.value])).toEqual([["m10.canary_hits", 1]]);
    expect(await main(["report", "--ledger", db, "--canaries", join(dir, "canaries.json")], memIo())).toBe(2);
  });
});

describe("report --from-desk", () => {
  test("reads the desk's reports through the fleet, under the desk tree only, and skips missing ones", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const metrics = { v: 1, generated_at: "2026-11-29T07:00:00.000Z", git_sha: null, records: [] };
    fleet.files.set(`hg-dev:${PATHS.desk.reports}/metrics.json`, new TextEncoder().encode(JSON.stringify(metrics)));
    const got = await pullDeskReports(fleet, "hg-dev", tmp());
    expect(Object.keys(got)).toEqual(["deskMetrics"]);
    expect(JSON.parse(readFileSync(got.deskMetrics!, "utf8"))).toEqual(metrics);
    expect(fleet.calls.map((c) => c.ctx.path)).toEqual([`${PATHS.desk.reports}/metrics.json`, `${PATHS.desk.reports}/probe.json`]);
  });

  test("--prod reads bg-door's ledger through the fleet and bgx-desk's reports, and removes its copy", async () => {
    const db = join(tmp(), "ledger.db");
    ledgerFromJson(FIXTURE, db);
    const fleet = fakeFleet({ sprites: [sprite("bg-door"), sprite("bgx-desk")] });
    fleet.files.set(`bg-door:${PATHS.door.agentHome}/ledger.db`, new Uint8Array(readFileSync(db)));
    const metrics = { v: 1, generated_at: "2026-11-29T07:00:00.000Z", git_sha: null, records: [] };
    fleet.files.set(`bgx-desk:${PATHS.desk.reports}/metrics.json`, new TextEncoder().encode(JSON.stringify(metrics)));
    const out = tmp();
    const io = memIo({}, { fleet });
    expect(await main(["report", "--prod", "--from-desk", "--out", out], io)).toBe(0);
    expect(io.lines.join("\n")).toContain(`from bgx-desk:${PATHS.desk.reports}: desk-metrics.json`);
    const report = JSON.parse(readFileSync(join(out, "metrics.json"), "utf8")) as MetricsReport;
    expect(byKey(report, "m1.births")).toMatchObject({ value: 5, synthetic: true });
    expect(fleet.calls.filter((c) => c.name === "bg-door").map((c) => c.ctx.path)).toEqual([`${PATHS.door.agentHome}/ledger.db`, `${PATHS.door.agentHome}/ledger.db-wal`, `${PATHS.door.agentHome}/ledger.db-shm`]);
  });

  test("--from-desk with --desk-metrics is a usage error", async () => {
    expect(await main(["report", "--ledger-json", FIXTURE, "--from-desk", "--desk-metrics", "x.json"], memIo())).toBe(2);
  });
});

describe("ledger fixtures", () => {
  test("a fixture must declare itself synthetic", () => {
    const f = join(tmp(), "rows.json");
    writeFileSync(f, JSON.stringify({ note: "x", rows: [] }));
    expect(() => ledgerFromJson(f, join(tmp(), "ledger.db"))).toThrow('must say "synthetic": true');
  });

  test("a fixture row that breaks the ledger schema is refused, with its index", () => {
    const f = join(tmp(), "rows.json");
    writeFileSync(f, JSON.stringify({ synthetic: true, note: "x", rows: [{ kind: "reap", actor: "door", summary: "r", data: { public: { sprite: "bgx-glass-d-950001", age_s: 1, reason: "bored" } } }] }));
    expect(() => ledgerFromJson(f, join(tmp(), "ledger.db"))).toThrow("rows[0] (reap)");
  });
});

describe("./break-glass report", () => {
  test("--ledger-json writes metrics.json and REPORT.md, both flagged synthetic", async () => {
    const out = tmp();
    const io = memIo();
    expect(await main(["report", "--ledger-json", FIXTURE, "--out", out], io)).toBe(0);
    expect(V.metrics.check(JSON.parse(readFileSync(join(out, "metrics.json"), "utf8"))).ok).toBe(true);
    expect(readFileSync(join(out, "REPORT.md"), "utf8")).toContain("synthetic");
    expect(io.lines.join("\n")).toContain("built a synthetic ledger");
  });

  test("--ledger and --ledger-json together are a usage error", async () => {
    expect(await main(["report", "--ledger", "a.db", "--ledger-json", "b.json"], memIo())).toBe(2);
  });
});
