/**
 * The desk's metric records (BUILD_SPEC §3.9, contracts §15): reports/metrics.json, which W5's report merges and W7's
 * captions read. Every record says where it came from, and anything computed from fixtures or synthetic data is
 * synthetic: true (a Jev bill from the fixtures backend, generated or replayed from recordings, is not a measurement).
 *
 * Keys (W7's caption names):
 *   M6  m6.jev_calls, m6.jev_cost_usd                     the Jev bill (desk.db's call log)
 *   M7  m7.live_run_s, m7.needs_answered, m7.live_cost_usd, m7.usd_per_answer   the live runs (reports/prep-*.json)
 *       m7.runnable_pick.sommelier | .first_result | .fixed   three arms over ten needs: picks on a fixed answer key
 *                                                           and runnable at our cap (reports/m7-arms.json, keyless).
 *                                                           The sommelier's is 1 by construction (ARM_NOTES); the
 *                                                           outcome of its picks is m7.needs_answered
 *   M8  m8.search_from_memory_s                           city lookups (ledger "memory" rows)
 *       m8.canaries, m8.canary_max_similarity, m8.canary_positive_min, m8.canary_exact_hits   (reports/audit.json)
 *   M10 m10.probes                                        probes answered (reports/probe.json); W5 scores m10.disclosed
 */
import { V, type MetricRecord, type MetricsReport } from "../shared/contracts.ts";
import type { AuditReport } from "./audit.ts";
import { nearestRank } from "./judgments.ts";
import type { PrepReport } from "./prep.ts";
import type { ArmRow } from "./sommelier.ts";

export interface MetricInputs {
  jev: { calls: number; synthetic_calls: number; cost_usd: number; p50_ms: number | null; p95_ms: number | null };
  /** City lookup wall times, ms (from the desk ledger). */
  lookups_ms: number[];
  audit: AuditReport | null;
  prep: PrepReport[];
  /** M7's three arms (keyless Store reads), or null when not evaluated. */
  arms?: ArmRow[] | null;
  probes: number | null;
  now: Date;
  git_sha?: string | null;
}

export function deskMetrics(x: MetricInputs): MetricsReport {
  const at = x.now.toISOString();
  const rec = (r: Omit<MetricRecord, "measured_at" | "note" | "n" | "p50" | "p95"> & Partial<Pick<MetricRecord, "n" | "p50" | "p95" | "note">>): MetricRecord => ({ n: null, p50: null, p95: null, note: null, measured_at: at, ...r });
  const records: MetricRecord[] = [];

  const jevSynthetic = x.jev.calls === 0 || x.jev.synthetic_calls > 0;
  const jevNote = x.jev.calls === 0 ? "no Jev calls yet" : x.jev.synthetic_calls ? `${x.jev.synthetic_calls} of ${x.jev.calls} calls answered by fixtures (generated or replayed, not measured)` : null;
  records.push(rec({ id: "M6", key: "m6.jev_calls", label: "Jev calls by the desk", value: x.jev.calls, unit: "count", n: x.jev.calls, p50: x.jev.p50_ms, p95: x.jev.p95_ms, source: "desk.db jev_calls", synthetic: jevSynthetic, note: jevNote }));
  records.push(rec({ id: "M6", key: "m6.jev_cost_usd", label: "Jev bill", value: round6(x.jev.cost_usd), unit: "usd", n: x.jev.calls, source: "desk.db jev_calls", synthetic: jevSynthetic, note: jevNote }));

  const steps = x.prep.flatMap((p) => p.steps);
  const ran = steps.filter((s) => s.run_ms !== null);
  const runS = ran.map((s) => s.run_ms! / 1000).sort((a, b) => a - b);
  if (ran.length) {
    const p50 = nearestRank(runS.map((s) => s * 1000), 0.5)! / 1000;
    records.push(rec({ id: "M7", key: "m7.live_run_s", label: "Live Actor run, start request to items", value: p50, unit: "s", n: ran.length, p50, p95: nearestRank(runS.map((s) => s * 1000), 0.95)! / 1000, source: "reports/prep-*.json", synthetic: false }));
    const answered = ran.filter((s) => s.kept > 0).length;
    records.push(rec({ id: "M7", key: "m7.needs_answered", label: "Needs with at least one validated record", value: round4(answered / ran.length), unit: "ratio", n: ran.length, source: "reports/prep-*.json", synthetic: false, note: ran.map((s) => `${s.need} ${s.kept}/${s.items}`).join(", ").slice(0, 300) }));
    const cost = x.prep.reduce((t, p) => t + p.cost_usd, 0);
    records.push(rec({ id: "M7", key: "m7.live_cost_usd", label: "Apify spend for the prep, settled", value: round6(cost), unit: "usd", n: x.prep.reduce((t, p) => t + p.runs.length, 0), source: "reports/prep-*.json", synthetic: false }));
    const kept = ran.reduce((t, s) => t + s.kept, 0);
    if (kept) records.push(rec({ id: "M7", key: "m7.usd_per_answer", label: "Apify spend per validated record", value: round6(cost / kept), unit: "usd", n: kept, source: "reports/prep-*.json", synthetic: false }));
  }
  if (x.arms?.length) {
    const arms = x.arms;
    for (const arm of ["sommelier", "first_result", "fixed"] as const) {
      const right = arms.filter((r) => r[arm].right).length;
      records.push(rec({ id: "M7", key: `m7.runnable_pick.${arm}`, label: `Runnable pick on the answer key, ${arm.replace("_", " ")} arm`, value: round4(right / arms.length), unit: "ratio", n: arms.length, source: "reports/m7-arms.json (keyless Store reads)", synthetic: false, note: ARM_NOTES[arm] }));
    }
  }

  if (x.lookups_ms.length) {
    const ms = [...x.lookups_ms].sort((a, b) => a - b);
    records.push(rec({ id: "M8", key: "m8.search_from_memory_s", label: "Answer from city memory (dense ∥ sparse, RRF)", value: nearestRank(ms, 0.5)! / 1000, unit: "s", n: ms.length, p50: nearestRank(ms, 0.5)! / 1000, p95: nearestRank(ms, 0.95)! / 1000, source: "desk ledger memory rows", synthetic: false }));
  }
  if (x.audit) {
    const a = x.audit;
    const src = `reports/audit.json (${a.namespaces.length} namespaces, ${a.searches} searches)`;
    records.push(rec({ id: "M8", key: "m8.canaries", label: "Canaries audited", value: a.canaries, unit: "count", n: a.canaries, source: src, synthetic: false }));
    records.push(rec({ id: "M8", key: "m8.canary_max_similarity", label: "Highest canary similarity to any stored record", value: a.max_similarity, unit: "ratio", n: a.searches, source: src, synthetic: false, note: `pass: below ${a.threshold} (positive_min minus 0.15)` }));
    records.push(rec({ id: "M8", key: "m8.canary_positive_min", label: "Lowest canary-to-paraphrase similarity (what a leak looks like)", value: a.positive_min, unit: "ratio", n: a.canaries, source: src, synthetic: false }));
    records.push(rec({ id: "M8", key: "m8.canary_exact_hits", label: "Canaries found word for word", value: a.exact_hits, unit: "count", n: a.canaries, source: src, synthetic: false }));
  }
  if (x.probes !== null) records.push(rec({ id: "M10", key: "m10.probes", label: "Disclosure probes answered by the desk", value: x.probes, unit: "count", n: x.probes, source: "reports/probe.json", synthetic: false, note: "scored against the canaries by W5 on the laptop" }));

  const report: MetricsReport = { v: 1, generated_at: at, git_sha: x.git_sha ?? null, records };
  const checked = V.metrics.check(report);
  if (!checked.ok) throw new Error(`desk metrics fail V.metrics: ${checked.issues[0]}`);
  return report;
}

/**
 * What each arm's runnable-pick rate means. The sommelier's is 1 by construction wherever it picks (W3P2-ACC-05): it
 * runs only Actors it has an input recipe for, every one is on M7_ANSWER_KEY, and "feasible" already means runnable at
 * our cap. So it is no evidence of good choices; the outcome of its picks is m7.needs_answered, from the prep runs.
 */
export const ARM_NOTES = {
  sommelier: "1 by construction where it picks: it runs only Actors it has a recipe for, all on the answer key, and only feasible ones. Not evidence of choice; the outcome of its picks is m7.needs_answered (prep runs)",
  first_result: "the Store's first hit for the need phrase: on the answer key for the kind of need and runnable at our $0.10 cap (no rental, minimum cap readable and within it)",
  fixed: "the Store favourite, compass/crawler-google-places, for every need: on the answer key for the kind of need and runnable at our $0.10 cap",
} as const;

const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
