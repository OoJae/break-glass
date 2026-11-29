// Charts for the drill page, from GET /api/metrics (a MetricsReport). Pure: report in, view nodes out.
// Bars are SVG rects sized by attributes, because the door's CSP allows no inline style. A record computed from fixtures
// or synthetic data carries synthetic: true, and every chart that draws one says so.
import { bytes, h, nodes, s } from "./render.js";

/** The Pinecone records: runner-up score ÷ winner score, per index (the measured margin, not an accuracy claim). */
const MARGIN_RE = /^m8\.margin\./;

function unitValue(v, unit) {
  if (v === null) return "–";
  if (unit === "s") return `${v.toFixed(v < 10 ? 2 : 1)} s`;
  if (unit === "ms") return `${Math.round(v)} ms`;
  if (unit === "usd") return `$${v.toFixed(4)}`;
  if (unit === "bytes") return bytes(v);
  if (unit === "pct") return `${v.toFixed(1)} %`;
  if (unit === "ratio") return v.toFixed(3);
  return String(v);
}

function badge(records) {
  const synthetic = records.some((r) => r.synthetic);
  return h("span", { class: synthetic ? "badge synthetic" : "badge measured" }, synthetic ? "synthetic" : "measured");
}

/** One horizontal bar, 0..max, drawn in a 100 × 6 box that stretches to the row's width. */
function bar(value, max, className) {
  const w = max > 0 && value !== null ? Math.max(0.5, Math.min(100, (value / max) * 100)) : 0;
  return s(
    "svg",
    { class: cls("bar", className), viewBox: "0 0 100 6", preserveAspectRatio: "none", "aria-hidden": "true" },
    s("rect", { class: "track", x: 0, y: 0, width: 100, height: 6 }),
    s("rect", { class: "fill", x: 0, y: 0, width: w.toFixed(2), height: 6 }),
  );
}
const cls = (...names) => names.filter(Boolean).join(" ");

function chartCard(key, title, records, body, note) {
  return h(
    "figure",
    { class: "chart", "data-key": key },
    h("figcaption", {}, h("span", { class: "title" }, title), badge(records)),
    body,
    note && h("p", { class: "note" }, note),
  );
}

/** Seconds, whatever the record's unit, so timings in s and ms share one scale. */
const seconds = (v, unit) => (v === null ? null : unit === "ms" ? v / 1000 : v);

/** Timings with p50 and p95 on one scale (seconds). */
function timingChart(records) {
  const max = Math.max(...records.map((r) => seconds(r.p95 ?? r.p50 ?? r.value ?? 0, r.unit)));
  return chartCard(
    "timings",
    "How long things took",
    records,
    h(
      "ol",
      { class: "bars" },
      records.map((r) =>
        h(
          "li",
          { "data-key": r.key, class: r.synthetic ? "synthetic" : null },
          h("span", { class: "label" }, r.label),
          bar(seconds(r.p50 ?? r.value, r.unit), max, "p50"),
          r.p95 !== null && bar(seconds(r.p95, r.unit), max, "p95"),
          h("span", { class: "value" }, `p50 ${unitValue(r.p50 ?? r.value, r.unit)}${r.p95 !== null ? ` · p95 ${unitValue(r.p95, r.unit)}` : ""}${r.n !== null ? ` · n ${r.n}` : ""}`),
        ),
      ),
    ),
    "Nearest-rank percentiles: each p50 and p95 is a value that was observed.",
  );
}

/** The Pinecone margin: how far the winner stands out from the runner-up in each index (lower = clearer winner). */
function marginChart(records) {
  return chartCard(
    "margin",
    "City memory: runner-up ÷ winner score",
    records,
    h(
      "ol",
      { class: "bars" },
      records.map((r) =>
        h(
          "li",
          { "data-key": r.key, class: r.synthetic ? "synthetic" : null },
          h("span", { class: "label" }, r.label),
          bar(r.value, 1, "margin"),
          h("span", { class: "value" }, `${unitValue(r.value, r.unit)}${r.n !== null ? ` · n ${r.n}` : ""}`),
        ),
      ),
    ),
    "Lower means the best match stands out more. This is the measured margin, not an accuracy comparison: both indexes found the right place in the same tests.",
  );
}

/** Everything else as a short table of values. */
function valuesTable(records) {
  return chartCard(
    "values",
    "Other measurements",
    records,
    h(
      "table",
      { class: "values" },
      h(
        "tbody",
        {},
        records.map((r) => h("tr", { "data-key": r.key }, h("td", {}, `${r.id} · ${r.label}`), h("td", { class: "num" }, unitValue(r.value, r.unit)), h("td", { class: "num" }, r.synthetic ? "synthetic" : "measured"))),
      ),
    ),
    null,
  );
}

/** The charts panel. report: a MetricsReport, or null when the door has none yet. */
export function renderCharts(report) {
  if (!report || !report.records.length) return [h("p", { class: "muted", "data-key": "none" }, "No metrics report yet. `./break-glass report` writes one from the ledger.")];
  const margin = report.records.filter((r) => MARGIN_RE.test(r.key));
  const timings = report.records.filter((r) => !MARGIN_RE.test(r.key) && (r.unit === "s" || r.unit === "ms") && (r.p50 !== null || r.value !== null));
  const rest = report.records.filter((r) => !margin.includes(r) && !timings.includes(r));
  const synthetic = report.records.filter((r) => r.synthetic).length;
  return nodes(
    synthetic > 0 && h("p", { class: "note synthetic-note", "data-key": "synthetic" }, `${synthetic} of ${report.records.length} records are synthetic (fixtures or scripted data), not measurements.`),
    timings.length > 0 && timingChart(timings),
    margin.length > 0 && marginChart(margin),
    rest.length > 0 && valuesTable(rest),
    h("p", { class: "note", "data-key": "generated" }, `Report generated ${report.generated_at.slice(0, 16).replace("T", " ")} UTC${report.git_sha ? ` at ${report.git_sha.slice(0, 7)}` : ""}.`),
  );
}
