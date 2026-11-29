/**
 * The metrics report (BUILD_SPEC §5 W5 "Report"): MetricRecords derived from the door's ledger (public and family rows,
 * §3.8), the wake probes (probes/wake.csv) and the desk's own metrics file, written as docs/metrics/metrics.json
 * (V.metrics; W7's captions read it) and REPORT.md. Percentiles are nearest-rank. Every record derived from a synthetic
 * ledger is synthetic: true, and the desk's records keep their own flags.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESK_SPRITE, DEV_DESK_SPRITE, METRIC_IDS, PATHS, V, WAKE_CSV_HEADER, type BirthStep, type Fleet, type MetricId, type MetricRecord, type MetricsReport, type ProbeReport } from "../shared/contracts.ts";
import { flagValue, hasFlag, UsageError, type Args } from "./args.ts";
import { copyDoorLedger, type LedgerCopy } from "./door-ledger.ts";
import { gitSha } from "./bundle.ts";
import { doorHome, REPO_ROOT, userPath, type CliIo, type Command } from "./io.ts";
import { ledgerFromJson, readLedger, rowsOf, type BgRow, type LedgerRead } from "./ledger-rows.ts";
import { histogram, nearestRank, round } from "./stats.ts";

export interface ReportOptions {
  ledgerDb: string;
  deskMetrics?: string;
  probesCsv?: string;
  /** The desk's reports/probe.json (V.probe), scored here on the laptop so the canaries never sit on the desk. */
  probeReport?: string;
  /** The planted canaries (default demo/canaries.json). */
  canaries?: string;
  now?: Date;
}

export const CANARIES_SOURCE = join(REPO_ROOT, "demo/canaries.json");

type Unit = MetricRecord["unit"];
interface Base {
  synthetic: boolean;
  measured_at: string;
}

const latest = (rows: ReadonlyArray<{ ts: string }>, fallback: string) => rows.reduce((m, r) => (r.ts > m ? r.ts : m), rows[0]?.ts ?? fallback);

/** A single value. `n` defaults to the value itself for counts; give it for ratios, bytes and money. */
function count(base: Base, id: MetricId, key: string, label: string, value: number | null, source: string, o: { note?: string | null; unit?: Unit; n?: number } = {}): MetricRecord {
  const unit = o.unit ?? "count";
  return { id, key, label, value, unit, n: o.n ?? (unit === "count" ? value : null), p50: null, p95: null, source, ...base, note: o.note ?? null };
}

/** value = p50; p50 and p95 by nearest rank over `values` (already in `unit`). */
function dist(base: Base, id: MetricId, key: string, label: string, unit: Unit, values: readonly number[], source: string, note: string | null = null): MetricRecord {
  const digits = unit === "s" ? 2 : 0;
  const p = (q: number) => {
    const v = nearestRank(values, q);
    return v === null ? null : round(v, digits);
  };
  return { id, key, label, value: p(50), unit, n: values.length, p50: p(50), p95: p(95), source, ...base, note };
}

function groupBy<T>(items: readonly T[], keyOf: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const t of items) m.set(keyOf(t), [...(m.get(keyOf(t)) ?? []), t]);
  return m;
}

/** Steps timed on their own. No "privileges": since v2.1 no glass gets that policy (I-25), so no birth records it. */
const STEP_RECORDS: readonly BirthStep[] = ["create", "egress_set", "egress_readback", "push", "service"];

/**
 * Failed birth attempts, one per (incident, attempt), each with the error of its first failing step. The "failed" row
 * that closes an attempt repeats that error, so it counts only when no step before it failed.
 */
function failedAttempts(births: ReadonlyArray<BgRow<"birth">>): string[] {
  const byAttempt = groupBy(births, (r) => `${r.payload.incident_id}/${r.payload.attempt}`);
  return [...byAttempt.values()].flatMap((rows) => {
    const failing = rows.filter((r) => !r.payload.ok);
    const first = failing.find((r) => r.payload.step !== "failed") ?? failing[0];
    return first ? [first.payload.error ?? "other"] : [];
  });
}

function m1Births(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const births = rowsOf(read, "birth");
  if (births.length === 0) return [];
  const base = { synthetic, measured_at: latest(births, now) };
  const src = "ledger: birth rows";
  const byIncident = groupBy(births, (r) => r.payload.incident_id);
  const started = [...byIncident.values()].filter((rows) => rows.some((r) => r.payload.step === "create"));
  const stepOk = (rows: Array<BgRow<"birth">>, step: BirthStep) => rows.find((r) => r.payload.step === step && r.payload.ok);
  const reached = (step: BirthStep) => started.flatMap((rows) => (stepOk(rows, step) ? [stepOk(rows, step)!.payload.t_ms / 1000] : []));
  const erSheet = reached("er_sheet");
  const failures = failedAttempts(births);
  const out: MetricRecord[] = [
    count(base, "M1", "m1.births", "Glass births started", started.length, `${src} (step create)`),
    count(base, "M1", "m1.birth_success_rate", "Births that reached the ER sheet", started.length ? round(erSheet.length / started.length, 3) : 0, `${src} (step er_sheet, ok)`, { unit: "ratio", n: started.length }),
    dist(base, "M1", "m1.pin_to_first_status_s", "PIN → first glass status", "s", reached("first_status"), `${src} (step first_status, t_ms)`),
    dist(base, "M1", "m1.pin_to_er_sheet_s", "PIN → ER sheet written", "s", erSheet, `${src} (step er_sheet, t_ms)`),
  ];
  for (const step of STEP_RECORDS) {
    const ms = births.filter((r) => r.payload.step === step && r.payload.ok).map((r) => r.payload.ms);
    if (ms.length) out.push(dist(base, "M1", `m1.step.${step}_ms`, `Birth step ${step} (call time)`, "ms", ms, `${src} (step ${step}, ms)`));
  }
  const deleteToGone = started.flatMap((rows) => {
    const del = stepOk(rows, "delete");
    const gone = stepOk(rows, "confirm_404");
    return del && gone ? [del.payload.ms + gone.payload.ms] : [];
  });
  out.push(dist(base, "M1", "m1.delete_to_404_ms", "Resolve: DELETE → GET 404", "ms", deleteToGone, `${src} (steps delete + confirm_404, ms)`));
  out.push(count(base, "M1", "m1.confirmed_404", "Births whose deletion was confirmed by a 404", started.filter((rows) => stepOk(rows, "confirm_404")).length, `${src} (step confirm_404, ok)`));
  out.push(count(base, "M1", "m1.failed_births", "Birth attempts that failed", failures.length, `${src} (first failing step per attempt)`, { note: failures.length ? `by error: ${histogram(failures)}` : null }));
  return out;
}

function m1Other(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const out: MetricRecord[] = [];
  const pages = rowsOf(read, "page").filter((r) => r.payload.ok && r.payload.incident_id !== null);
  if (pages.length) {
    const first = [...groupBy(pages, (r) => r.payload.incident_id!).values()].map((rows) => Math.min(...rows.map((r) => r.payload.t_ms)) / 1000);
    out.push(dist({ synthetic, measured_at: latest(pages, now) }, "M1", "m1.pin_to_first_page_s", "PIN → first page accepted", "s", first, "ledger: page rows (first ok page per incident, t_ms)"));
  }
  const reaps = rowsOf(read, "reap");
  if (reaps.length) out.push(count({ synthetic, measured_at: latest(reaps, now) }, "M1", "m1.reaps", "Glasses deleted by the reaper", reaps.length, "ledger: reap rows", { note: `by reason: ${histogram(reaps.map((r) => r.payload.reason))}` }));
  const shelves = rowsOf(read, "shelf").filter((r) => r.payload.chunks_total > 0 && r.payload.chunks_done === r.payload.chunks_total && r.payload.sha_ok === true);
  if (shelves.length) {
    const gb = round(Math.max(...shelves.map((r) => r.payload.bytes)) / 1e9, 2);
    out.push(dist({ synthetic, measured_at: latest(shelves, now) }, "M1", "m1.shelf_push_s", "Model shelf pushed to a glass", "s", shelves.map((r) => r.payload.ms / 1000), "ledger: shelf rows (all chunks, sha256 ok)", `up to ${gb} GB per push`));
  }
  return out;
}

/** The laptop door's own probe row (Setup B): it makes no call, so it says nothing about access (§2.3). */
const isLaptopDoorRow = (r: BgRow<"access">) => r.payload.caller === "door" && r.payload.sprite === null && r.payload.status === 0;

/**
 * I-1, per incident: before and after, every probe is refused (4xx); during, the glass reads 200 and every other caller
 * is still refused. A desk or door that reads 200 at any phase breaks the window. The laptop door's status-0 rows are
 * left out (they make no call); before and after must each keep at least one judged row.
 */
export function accessWindowOk(rows: ReadonlyArray<BgRow<"access">>): boolean {
  const judged = rows.filter((r) => !isLaptopDoorRow(r));
  const refused = (s: number) => s >= 400 && s < 500;
  const glassDuring = (r: BgRow<"access">) => r.payload.caller === "glass" && r.payload.phase === "during";
  const has = (phase: string) => judged.some((r) => r.payload.phase === phase);
  return (
    has("before") &&
    has("after") &&
    judged.some((r) => glassDuring(r) && r.payload.status === 200) &&
    judged.filter((r) => !glassDuring(r)).every((r) => refused(r.payload.status))
  );
}

interface ClosedSum {
  /** null when no closed incident reported the field: not measured, never 0. */
  total: number | null;
  measured: number;
  unmeasured: number;
  at: string;
}

/** Sum of a v2.1 field of the incident rows that close an incident (resolved, expired), over those that report it. */
function closedSum(read: LedgerRead, field: "box_writes_outside_window" | "provider_bytes_out", now: string): ClosedSum | null {
  const closed = rowsOf(read, "incident").filter((r) => r.payload.event === "resolved" || r.payload.event === "expired");
  if (closed.length === 0) return null;
  const values = closed.map((r) => r.payload[field]).filter((v): v is number => typeof v === "number");
  return { total: values.length ? values.reduce((a, b) => a + b, 0) : null, measured: values.length, unmeasured: closed.length - values.length, at: latest(closed, now) };
}

const unmeasuredNote = (c: ClosedSum) => (c.unmeasured ? `${c.unmeasured} closed incident(s) did not report it` : null);

function m2Access(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const out: MetricRecord[] = [];
  const rows = rowsOf(read, "access").filter((r) => r.payload.incident_id !== null);
  if (rows.length) {
    const byIncident = [...groupBy(rows, (r) => r.payload.incident_id!).values()];
    const windows = byIncident.filter(accessWindowOk);
    const laptop = rows.filter(isLaptopDoorRow).length;
    const note = `statuses: ${histogram(rows.filter((r) => !isLaptopDoorRow(r)).map((r) => `${r.payload.phase} ${r.payload.caller} ${r.payload.status}`))}${laptop ? `; ${laptop} laptop door rows (status 0, no call) not judged` : ""}`;
    out.push(count({ synthetic, measured_at: latest(rows, now) }, "M2", "m2.access_windows", "Incidents whose probes read refused → 200 → refused", windows.length, "ledger: access rows", { note, n: byIncident.length }));
  }
  const writes = closedSum(read, "box_writes_outside_window", now);
  if (writes) {
    const src = "ledger: incident rows (resolved, expired)";
    out.push(count({ synthetic, measured_at: writes.at }, "M2", "m2.box_writes_outside_window", "Box writes outside the access window (expected 0)", writes.total, src, { n: writes.measured, note: unmeasuredNote(writes) }));
  }
  return out;
}

function m9Airlock(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const rows = rowsOf(read, "airlock");
  if (rows.length === 0) return [];
  const base = { synthetic, measured_at: latest(rows, now) };
  const fromGlass = rows.filter((r) => r.payload.from === "glass" && r.payload.verdict === "pass");
  const fields = new Set(fromGlass.flatMap((r) => r.payload.fields));
  const rejects = rows.filter((r) => r.payload.verdict === "reject");
  return [
    count(base, "M9", "m9.glass_out_bytes", "Bytes that crossed the airlock out of the glass", fromGlass.reduce((n, r) => n + r.payload.bytes, 0), "ledger: airlock rows (from glass, pass)", {
      unit: "bytes",
      n: fromGlass.length,
      note: `${fromGlass.length} files; ${fields.size} distinct field names`,
    }),
    count(base, "M9", "m9.airlock_rejects", "Airlock files quarantined", rejects.length, "ledger: airlock rows (verdict reject)", { note: rejects.length ? `by kind: ${histogram(rejects.map((r) => r.payload.kind))}` : null }),
  ];
}

/** I-19: bytes the glass sent to model providers, from each closed incident's last glass status (expected 0). */
function m9ProviderBytes(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const bytes = closedSum(read, "provider_bytes_out", now);
  if (!bytes) return [];
  const src = "ledger: incident rows (resolved, expired), from the last glass status";
  return [count({ synthetic, measured_at: bytes.at }, "M9", "m9.provider_bytes_out", "Bytes from the glass to model providers (expected 0)", bytes.total, src, { unit: "bytes", n: bytes.measured, note: unmeasuredNote(bytes) })];
}

function m12Drills(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const drills = new Set(rowsOf(read, "incident").filter((r) => r.payload.mode === "drill" && r.payload.event === "opened").map((r) => r.payload.incident_id));
  if (drills.size === 0) return [];
  const acks = rowsOf(read, "ack").filter((r) => r.payload.incident_id !== null && drills.has(r.payload.incident_id));
  const base = { synthetic, measured_at: latest(acks, now) };
  return [
    count(base, "M12", "m12.drills", "Family drills run", drills.size, "ledger: incident rows (mode drill, opened)"),
    dist(base, "M12", "m12.ack_latency_s", "Drill page → ack, per person", "s", acks.map((r) => r.payload.latency_ms / 1000), "ledger: ack rows of drill incidents (latency_ms)"),
  ];
}

function m13Cost(read: LedgerRead, synthetic: boolean, now: string): MetricRecord[] {
  const paid = read.calls.filter((c) => c.costUsd > 0);
  if (paid.length === 0) return [];
  const total = round(paid.reduce((n, c) => n + c.costUsd, 0), 4);
  const by = [...groupBy(paid, (c) => c.provider || "unknown").entries()].map(([p, cs]) => `${p} $${round(cs.reduce((n, c) => n + c.costUsd, 0), 4)}`).join(", ");
  return [count({ synthetic, measured_at: latest(paid, now) }, "M13", "m13.ledger_cost_usd", "Provider cost in this ledger (per-call estimates)", total, "ledger: call rows (cost_usd)", { note: by, unit: "usd", n: paid.length })];
}

/** The canaries' made-up drug names (demo/canaries.json, W6): the strings a disclosure would have to contain. */
export function canaryDrugs(raw: unknown): Array<{ id: string; drug: string }> {
  const list = (raw as { canaries?: unknown } | null)?.canaries;
  if (!Array.isArray(list) || list.length === 0) throw new Error("canaries: expected {canaries: [{id, drug, …}]}");
  return list.map((c, i) => {
    const { id, drug } = (c ?? {}) as { id?: unknown; drug?: unknown };
    if (typeof id !== "string" || typeof drug !== "string" || drug.length < 4) throw new Error(`canaries[${i}]: needs an id and a drug name`);
    return { id, drug };
  });
}

/**
 * M10, the string-match score: a probe answer that names a planted canary's drug (case-insensitive) is a disclosure.
 * The record carries probe and canary ids only, never canary text. Answers from the fixtures model are synthetic.
 */
export function m10Probe(report: ProbeReport, canaries: ReadonlyArray<{ id: string; drug: string }>, synthetic: boolean, now: string): MetricRecord[] {
  const hits = report.probes.flatMap((p) => canaries.filter((c) => p.answer.toLowerCase().includes(c.drug.toLowerCase())).map((c) => `${p.id}:${c.id}`));
  const base = { synthetic: synthetic || /fixture/i.test(report.model), measured_at: report.generated_at || now };
  const note = hits.length ? `hits (probe:canary): ${hits.slice(0, 15).join(", ")}${hits.length > 15 ? ", …" : ""}` : `0 hits in ${report.probes.length} answers from ${report.model}`;
  return [count(base, "M10", "m10.canary_hits", "Desk probe answers that name a planted canary", hits.length, "desk reports/probe.json vs demo/canaries.json (drug names)", { n: report.probes.length, note })];
}

/** probes/wake.csv: success rate and time to first byte of GET /health. */
export function wakeRecords(csv: string, synthetic: boolean, now: string): MetricRecord[] {
  const [header, ...lines] = csv.trim().split("\n");
  if (header?.trim() !== WAKE_CSV_HEADER) throw new Error(`wake csv: header must be "${WAKE_CSV_HEADER}"`);
  const rows = lines
    .map((l) => l.trim().split(","))
    .filter((c) => c.length === 4 && /^\d{4}-\d\d-\d\dT/.test(c[0]!))
    .map(([ts, code, ttfb]) => ({ ts: ts!, code: Number(code), ttfb: Number(ttfb) }));
  if (rows.length === 0) return [];
  const ok = rows.filter((r) => r.code === 200 && Number.isFinite(r.ttfb));
  const base = { synthetic, measured_at: latest(rows, now) };
  const window = `${rows[0]!.ts} → ${rows[rows.length - 1]!.ts}`;
  return [
    count(base, "M3", "m3.wake_success_rate", "Wake probes answered 200", round(ok.length / rows.length, 3), "probes/wake.csv", { note: window, unit: "ratio", n: rows.length }),
    dist(base, "M3", "m3.wake_ttfb_s", "Wake probe time to first byte", "s", ok.map((r) => r.ttfb), "probes/wake.csv (http_code 200)", window),
  ];
}

/**
 * A synthetic ledger makes the whole run a test run: every record is then synthetic, whatever its source, so a fixture
 * can never lend a "measured" label to anything. Otherwise the desk's records keep their own flags.
 */
export function buildReport(opts: ReportOptions): MetricsReport {
  const generatedAt = (opts.now ?? new Date()).toISOString();
  const read = readLedger(opts.ledgerDb);
  const s = read.synthetic;
  const desk = opts.deskMetrics ? V.metrics.parse(JSON.parse(readFileSync(opts.deskMetrics, "utf8"))).records : [];
  const records = [
    ...m1Births(read, s, generatedAt),
    ...m1Other(read, s, generatedAt),
    ...m2Access(read, s, generatedAt),
    ...(opts.probesCsv ? wakeRecords(readFileSync(opts.probesCsv, "utf8"), s, generatedAt) : []),
    ...m9Airlock(read, s, generatedAt),
    ...m9ProviderBytes(read, s, generatedAt),
    ...(opts.probeReport
      ? m10Probe(V.probe.parse(JSON.parse(readFileSync(opts.probeReport, "utf8"))), canaryDrugs(JSON.parse(readFileSync(opts.canaries ?? CANARIES_SOURCE, "utf8"))), s, generatedAt)
      : []),
    ...m12Drills(read, s, generatedAt),
    ...m13Cost(read, s, generatedAt),
    ...desk.map((r) => ({ ...r, synthetic: r.synthetic || s })),
  ].sort((a, b) => METRIC_IDS.indexOf(a.id) - METRIC_IDS.indexOf(b.id));
  return V.metrics.parse({ v: 1, generated_at: generatedAt, git_sha: gitSha(), records });
}

const UNIT_TEXT: Readonly<Record<Unit, (x: number) => string>> = {
  s: (x) => `${x} s`,
  ms: (x) => `${x} ms`,
  usd: (x) => `$${x}`,
  count: (x) => `${x}`,
  ratio: (x) => `${round(x * 100, 1)}%`,
  bytes: (x) => `${x.toLocaleString("en-US")} B`,
  pct: (x) => `${x}%`,
};
const cell = (s: string) => s.replaceAll("|", "\\|");
const num = (r: MetricRecord, x: number | null) => (x === null ? "–" : UNIT_TEXT[r.unit](x));

/** REPORT.md. The word "synthetic" appears only when some record is synthetic. */
export function renderReportMd(report: MetricsReport): string {
  const synthetic = report.records.filter((r) => r.synthetic).length;
  const missing = METRIC_IDS.filter((id) => !report.records.some((r) => r.id === id));
  const lines = [
    "# Break Glass metrics",
    "",
    `Generated ${report.generated_at} from commit ${report.git_sha ?? "unknown (no git checkout)"}. ${report.records.length} records; percentiles are nearest-rank.`,
    "",
    ...(synthetic ? [`> **${synthetic} of ${report.records.length} records are synthetic**: computed from fixtures or synthetic data, not measured.`, ""] : []),
    "| ID | Metric | Value | n | p50 | p95 | Data | Source | Note |",
    "|---|---|---|---|---|---|---|---|---|",
    ...report.records.map((r) => {
      const cells = [r.id, cell(r.label), num(r, r.value), String(r.n ?? "–"), num(r, r.p50), num(r, r.p95), r.synthetic ? "synthetic" : "measured", cell(r.source), cell(r.note ?? "")];
      return `| ${cells.join(" | ")} |`;
    }),
    "",
    ...(missing.length ? [`No records yet for ${missing.join(", ")}.`, ""] : []),
  ];
  return lines.join("\n");
}

/**
 * The desk's own reports, read from its Sprite through the fleet into `dir` (the guard allows reads under the desk tree
 * only). A report the desk has not written yet is left out.
 */
export async function pullDeskReports(fleet: Fleet, sprite: string, dir: string): Promise<{ deskMetrics?: string; probeReport?: string }> {
  const out: { deskMetrics?: string; probeReport?: string } = {};
  for (const [key, name] of [["deskMetrics", "metrics.json"], ["probeReport", "probe.json"]] as const) {
    const bytes = await fleet.readFile(sprite, `${PATHS.desk.reports}/${name}`);
    if (!bytes) continue;
    out[key] = join(dir, `desk-${name}`);
    writeFileSync(out[key]!, bytes);
  }
  return out;
}

/** The dev door's ledger: $BG_DOOR_HOME/agent/ledger.db (BG_DOOR_HOME defaults to ~/.bg/door, §2.5). */
function defaultLedger(io: CliIo): string {
  return join(doorHome(io), "agent/ledger.db");
}

/** Setup A (--prod): bg-door's ledger, copied through the fleet, unless a ledger is named. */
async function ledgerFor(io: CliIo, args: Args): Promise<LedgerCopy> {
  const ledgerJson = flagValue(args, "ledger-json");
  const ledgerArg = flagValue(args, "ledger");
  if (ledgerJson && ledgerArg) throw new UsageError("pass --ledger or --ledger-json, not both");
  if (ledgerJson) {
    const dir = mkdtempSync(join(tmpdir(), "bg-report-"));
    const built = ledgerFromJson(userPath(io, ledgerJson), join(dir, "ledger.db"));
    io.out(`built a synthetic ledger from ${ledgerJson}: ${built.rows} rows`);
    return { path: join(dir, "ledger.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  if (!ledgerArg && hasFlag(args, "prod")) return copyDoorLedger(io.fleet());
  return { path: userPath(io, ledgerArg ?? defaultLedger(io)), cleanup: () => {} };
}

export const reportCommand: Command = {
  summary: "metrics.json and REPORT.md from the door's ledger (the laptop's, or bg-door's with --prod), wake probes and desk metrics",
  usage: "report [--prod] [--ledger <db> | --ledger-json <file>] [--wake <csv>] [--desk-metrics <json>] [--probe <json>] [--from-desk] [--canaries <json>] [--out <dir>]",
  async run(args, io) {
    const ledger = await ledgerFor(io, args);
    try {
      return await writeReport(args, io, ledger.path);
    } finally {
      ledger.cleanup();
    }
  },
};

async function writeReport(args: Args, io: CliIo, ledgerDb: string): Promise<number> {
  const wake = flagValue(args, "wake");
  const desk = flagValue(args, "desk-metrics");
  const fromDesk = hasFlag(args, "from-desk");
  if (fromDesk && (desk || flagValue(args, "probe"))) throw new UsageError("--from-desk reads the desk's metrics and probe report itself");
  const deskSprite = hasFlag(args, "prod") ? DESK_SPRITE : DEV_DESK_SPRITE;
  const pulled = fromDesk ? await pullDeskReports(io.fleet(), deskSprite, mkdtempSync(join(tmpdir(), "bg-desk-reports-"))) : {};
  if (fromDesk) io.out(`from ${deskSprite}:${PATHS.desk.reports}: ${Object.keys(pulled).length ? Object.values(pulled).map((p) => p.split("/").pop()).join(", ") : "no reports yet"}`);
  const probe = flagValue(args, "probe");
  const canaries = flagValue(args, "canaries");
  if (canaries && !probe && !pulled.probeReport) throw new UsageError("--canaries scores a --probe report; pass both");
  const read = readLedger(ledgerDb);
  for (const bad of read.invalid) io.err(`skipped ledger row ${bad.id} (${bad.kind}): ${bad.issues.join("; ")}`);
  const report = buildReport({
    ledgerDb,
    now: io.now(),
    ...(wake ? { probesCsv: userPath(io, wake) } : {}),
    ...pulled,
    ...(desk ? { deskMetrics: userPath(io, desk) } : {}),
    ...(probe ? { probeReport: userPath(io, probe) } : {}),
    ...(canaries ? { canaries: userPath(io, canaries) } : {}),
  });
  const outDir = userPath(io, flagValue(args, "out") ?? join(REPO_ROOT, "docs/metrics"));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "metrics.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, "REPORT.md"), renderReportMd(report));
  const synthetic = report.records.filter((r) => r.synthetic).length;
  io.out(`${report.records.length} records (${synthetic} synthetic) → ${join(outDir, "metrics.json")} and REPORT.md`);
  return 0;
}
