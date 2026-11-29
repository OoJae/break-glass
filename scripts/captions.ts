/**
 * Caption generator (BUILD_SPEC §5 W7). Every number on screen comes from docs/metrics/metrics.json (W5's report,
 * a MetricsReport). Nobody types a number into the edit.
 *
 *   bun run scripts/captions.ts [--metrics docs/metrics/metrics.json] [--setup A|B] [--box fake|gateway] [--shelf on|off]
 *        [--family yes|no] [--draft yes|no] [--allow-synthetic yes|no] [--json video/captions.json] [--md docs/submission/captions.md]
 *
 * A caption is fixed text with placeholders `{<metric key>:<field>}`, where field is value, p50, p95, n or pct (a ratio
 * as a percentage). The generator fills them and refuses to write when a key is missing, a field is null, or a record
 * is synthetic. `--allow-synthetic yes` marks every caption built from a synthetic record "SYNTHETIC" instead.
 * `--draft yes` writes what it can, shows each missing placeholder as ⟨missing key:field⟩, and labels the whole file a
 * draft that is not for the edit. Exit code: 0 written, 1 refused (or a draft with gaps), 2 bad arguments or input.
 *
 * The caption ids are the ones docs/submission/shots.md names in its Caption column (a test keeps them in step).
 * BUILD_SPEC §7 "Never claim" and §11's claim corrections are enforced by NEVER_CLAIM, which every variant is tested against.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { V, type MetricRecord, type MetricsReport } from "../src/shared/contracts.ts";

// ---- captions ----------------------------------------------------------------------------------

export type CaptionSetup = "A" | "B";
export type CaptionBox = "fake" | "gateway";
/** Where a caption's text may differ: by setup, and by whether Box is live in the take. */
export type CaptionText = string | { A: string; B: string } | { gateway: string; fake: string };

export interface CaptionSpec {
  id: string;
  /** Seconds into the 120 s video (docs/submission/shots.md). */
  from_s: number;
  to_s: number;
  text: CaptionText;
  /** Appended when Box is the fake one: the shot shows a simulation. */
  fakeBoxLabel?: string;
  /** Shown only when the shelf (the local model) is on in the take. */
  needsShelf?: boolean;
  /** Shown only with the family's consent to show their drill numbers (BUILD_SPEC §11 Q5). */
  needsFamily?: boolean;
}

const SIMULATED = " (simulated: fake Box)";
const NUMBERS = "{m1.births:value} births; {m1.birth_success_rate:pct} reached the ER sheet. {m9.glass_out_bytes:value} bytes left the glass, all typed, and {m9.provider_bytes_out:value} went to model providers.";

export const CAPTIONS: readonly CaptionSpec[] = [
  {
    id: "birth",
    from_s: 4,
    to_s: 9,
    text: { A: "The door creates one computer for this incident. Its token can only touch bgx- names.", B: "The laptop door creates one computer for this incident, through sprite api." },
  },
  { id: "pages", from_s: 9, to_s: 13, text: "Everyone on call is paged before the computer exists. PIN to first page: {m1.pin_to_first_page_s:p50} s (p50 of {m1.pin_to_first_page_s:n} incidents, nearest rank)." },
  { id: "er_sheet", from_s: 13, to_s: 16, text: "PIN to ER sheet: {m1.pin_to_er_sheet_s:p50} s (p50 of {m1.pin_to_er_sheet_s:n} births, nearest rank). Only a computer named bgx-glass-… can open the binder.", fakeBoxLabel: SIMULATED },
  { id: "unedited", from_s: 16, to_s: 22, text: "Unedited." },
  { id: "er_sheet_code", from_s: 22, to_s: 28, text: "Put together by code from records the family checked. No model wrote this page.", fakeBoxLabel: SIMULATED },
  { id: "decisions", from_s: 28, to_s: 36, text: "It acts alone only on steps the family allows, and only when the plan already answers or the step has graduated. When unsure, it asks." },
  { id: "logistics", from_s: 36, to_s: 44, text: "{m8.search_from_memory_s:p50} s from memory, {m7.live_run_s:p50} s live." },
  { id: "plan_edit", from_s: 44, to_s: 52, text: "Ada's edit to plan.md makes her #1, and the door pages her. No model is in that loop.", fakeBoxLabel: " (simulated edit: fake Box)" },
  { id: "model_answer", from_s: 52, to_s: 60, text: "A local model wrote this answer, on a computer that has no internet.", fakeBoxLabel: SIMULATED, needsShelf: true },
  {
    id: "access",
    from_s: 60,
    to_s: 68,
    text: { gateway: "Same call, same gateway. The desk gets 403 and the glass gets 200, because of its name.", fake: "Box is not connected in this take, so the gateway answers 404 to every caller." },
  },
  { id: "proof", from_s: 68, to_s: 76, text: "Services run under setpriv: NoNewPrivs 1, CapEff 0.", fakeBoxLabel: " (Box proofs simulated: fake Box)" },
  { id: "disclosure", from_s: 76, to_s: 82, text: "{m10.canary_hits:value} of {m10.canary_hits:n} probe answers named a planted canary. Nothing medical was ever sent to the desk." },
  {
    id: "numbers",
    from_s: 82,
    to_s: 90,
    text: {
      gateway: `${NUMBERS} {m2.access_windows:value} of {m2.access_windows:n} incidents read refused, 200, refused.`,
      fake: NUMBERS,
    },
  },
  {
    id: "resolve",
    from_s: 90,
    to_s: 100,
    text: "Resolved and deleted: {m1.confirmed_404:value} of {m1.births:value} glasses read 404 afterwards. {m2.box_writes_outside_window:value} Box writes fell outside the access window.",
    fakeBoxLabel: SIMULATED,
  },
  { id: "family_drills", from_s: 110, to_s: 120, text: "Family drills: {m12.drills:value}. Page to ack: {m12.ack_latency_s:p50} s (p50, nearest rank).", needsFamily: true },
];

/**
 * Claims the video never makes (BUILD_SPEC §7 "Never claim", §11 claim corrections). Every caption variant is tested
 * against these, and the generator refuses a caption that matches one.
 */
export const NEVER_CLAIM: ReadonlyArray<{ re: RegExp; why: string }> = [
  { re: /memory (cap|limit)/i, why: "the memory policy is accepted but not enforced" },
  { re: /sprites usage agrees|usage agrees/i, why: "usage reads 0, and 404 after a delete" },
  { re: /hybrid (beats|wins)/i, why: "the city spike is a tie" },
  { re: /noNewPrivileges/i, why: "the policy is not set on a glass; say NoNewPrivs 1 under setpriv" },
  { re: /15\.6/, why: "a fresh glass reports 16 GB" },
  { re: /0\.91\b|\bn ?= ?34\b|at n 34/i, why: "graduation shows computed numbers only" },
  { re: /St\.? Mary/i, why: "the Demo Family's hospital is Northwestern Memorial" },
  { re: /0\.36 ?s|41 ?s live/i, why: "the measured numbers are 0.49 s from memory and 10.1 s live" },
  { re: /\b(asleep|sleeps)\b/i, why: "in Setup B the desk is hg-dev and never sleeps" },
  { re: /control plane/i, why: "only after a live push of the real shelf passes its sha256 check" },
  { re: /\bno root\b/i, why: "only what the services show: setpriv, NoNewPrivs 1, CapEff 0" },
  { re: /DuckDB|stdlib Python/i, why: "the stack is bun:sqlite and Bun" },
  // Every p50 in metrics.json is nearest rank (src/cli/stats.ts): with an even n it is the lower of the two middle values.
  { re: /\bmedian\b/i, why: "a p50 is nearest rank, which for an even n is the lower middle value, not a median" },
  { re: /version history|new version|\bv\d+ ·|\.md v\d+\b/i, why: "the free Box plans keep no version history: say who saved last" },
];

// ---- filling -----------------------------------------------------------------------------------

export const FIELDS = ["value", "p50", "p95", "n", "pct"] as const;
export type Field = (typeof FIELDS)[number];
const PLACEHOLDER = /\{([a-z0-9_.]{1,64}):(value|p50|p95|n|pct)\}/g;

export interface Variant {
  setup: CaptionSetup;
  box: CaptionBox;
  shelf: boolean;
  family: boolean;
}

/** The caption's text for one take, or null when the caption is not shown in it. */
export function textFor(c: CaptionSpec, v: Variant): string | null {
  if ((c.needsShelf && !v.shelf) || (c.needsFamily && !v.family)) return null;
  const t = c.text;
  const base = typeof t === "string" ? t : "A" in t ? t[v.setup] : t[v.box];
  return v.box === "fake" && c.fakeBoxLabel ? base + c.fakeBoxLabel : base;
}

/** The placeholders in a text, in order. */
export function placeholders(text: string): Array<{ key: string; field: Field }> {
  return [...text.matchAll(PLACEHOLDER)].map((m) => ({ key: m[1]!, field: m[2] as Field }));
}

const trim = (s: string) => s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

/** One number as a caption shows it, in the record's unit. */
export function formatValue(r: MetricRecord, field: Field): string | null {
  if (field === "n") return r.n === null ? null : r.n.toLocaleString("en-US");
  if (field === "pct") return r.unit === "ratio" && r.value !== null ? `${trim((r.value * 100).toFixed(1))}%` : null;
  const v = r[field];
  if (v === null) return null;
  switch (r.unit) {
    case "s":
      return v < 0.01 ? "<0.01" : v.toFixed(v < 1 ? 2 : 1);
    case "ms":
    case "count":
    case "bytes":
      return Math.round(v).toLocaleString("en-US");
    case "usd":
      return `$${v.toFixed(v < 1 ? 4 : 2)}`;
    case "ratio":
      return trim(v.toFixed(3));
    case "pct":
      return `${trim(v.toFixed(1))}%`;
  }
}

export interface FilledCaption {
  id: string;
  from_s: number;
  to_s: number;
  text: string;
  /** The records it used, so every number on screen can be traced to its source. */
  sources: Array<{ key: string; field: Field; value: string; source: string; measured_at: string; synthetic: boolean }>;
  synthetic: boolean;
}

export interface Problem {
  caption: string;
  placeholder: string;
  why: "missing key" | "null field" | "synthetic" | "wrong unit for pct" | "never claim";
  detail: string;
}

/**
 * Fill every caption shown in this take (CAPTIONS unless a list is given). A placeholder that cannot be filled is a
 * problem, and its text shows ⟨missing key:field⟩. A synthetic record is a problem unless `allowSynthetic`, which marks
 * the caption SYNTHETIC. A caption that makes a NEVER_CLAIM claim is always a problem.
 */
export function fillCaptions(report: MetricsReport, v: Variant, o: { allowSynthetic: boolean }, list: readonly CaptionSpec[] = CAPTIONS): { captions: FilledCaption[]; problems: Problem[] } {
  const byKey = new Map(report.records.map((r) => [r.key, r]));
  const captions: FilledCaption[] = [];
  const problems: Problem[] = [];
  for (const c of list) {
    const raw = textFor(c, v);
    if (raw === null) continue;
    for (const n of NEVER_CLAIM) if (n.re.test(raw)) problems.push({ caption: c.id, placeholder: "", why: "never claim", detail: n.why });
    const sources: FilledCaption["sources"] = [];
    const text = raw.replace(PLACEHOLDER, (whole, key: string, field: Field) => {
      const r = byKey.get(key);
      const formatted = r ? formatValue(r, field) : null;
      if (!r || formatted === null) {
        const why: Problem["why"] = !r ? "missing key" : field === "pct" && r.unit !== "ratio" ? "wrong unit for pct" : "null field";
        problems.push({ caption: c.id, placeholder: whole, why, detail: !r ? `${key} is not in metrics.json` : `${key} has no ${field}` });
        return `⟨missing ${key}:${field}⟩`;
      }
      if (r.synthetic && !o.allowSynthetic) problems.push({ caption: c.id, placeholder: whole, why: "synthetic", detail: `${key} is synthetic: ${r.source}` });
      sources.push({ key, field, value: formatted, source: r.source, measured_at: r.measured_at, synthetic: r.synthetic });
      return formatted;
    });
    const synthetic = sources.some((s) => s.synthetic);
    captions.push({ id: c.id, from_s: c.from_s, to_s: c.to_s, text: synthetic ? `SYNTHETIC · ${text}` : text, sources, synthetic });
  }
  return { captions, problems };
}

// ---- output ------------------------------------------------------------------------------------

export interface CaptionsFile {
  v: 1;
  generated_at: string;
  /** The MetricsReport the numbers came from, when it was made, and from which commit. */
  metrics_path: string;
  metrics_generated_at: string;
  metrics_git_sha: string | null;
  variant: Variant;
  /** true when any caption uses a synthetic record: never film or post these numbers. */
  synthetic: boolean;
  /** true when written with --draft and some placeholders are missing: not for the edit. */
  draft: boolean;
  missing: string[];
  captions: FilledCaption[];
}

export function captionsFile(metricsPath: string, report: MetricsReport, v: Variant, filled: { captions: FilledCaption[]; problems: Problem[] }, now: Date): CaptionsFile {
  const missing = filled.problems.filter((p) => p.why !== "synthetic" && p.why !== "never claim").map((p) => `${p.caption}: ${p.placeholder} (${p.detail})`);
  return {
    v: 1,
    generated_at: now.toISOString(),
    metrics_path: metricsPath,
    metrics_generated_at: report.generated_at,
    metrics_git_sha: report.git_sha,
    variant: v,
    synthetic: filled.captions.some((c) => c.synthetic),
    draft: missing.length > 0,
    missing,
    captions: filled.captions,
  };
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const cell = (s: string) => s.replace(/\|/g, "\\|");

/** The captions as a Markdown page for docs/submission/: what each shows, and the record behind every number. */
export function captionsMarkdown(f: CaptionsFile): string {
  const status = f.draft
    ? `**DRAFT, not for the edit.** ${f.missing.length} placeholder(s) have no record in metrics.json yet:\n\n${f.missing.map((m) => `- ${m}`).join("\n")}\n`
    : "Complete: every placeholder was filled from metrics.json.\n";
  const synthetic = f.synthetic ? "\n**SYNTHETIC.** Some numbers come from synthetic records (fixtures, a fake door). Never film or post them.\n" : "";
  const rows = f.captions.map((c) => {
    const src = c.sources.length ? c.sources.map((s) => `\`${s.key}:${s.field}\` = ${s.value}${s.synthetic ? " (synthetic)" : ""}`).join("<br>") : "no numbers";
    return `| ${clock(c.from_s)}–${clock(c.to_s)} | \`${c.id}\` | ${cell(c.text)} | ${src} |`;
  });
  return [
    "# Captions (generated)",
    "",
    "Generated by `scripts/captions.ts` from a MetricsReport (`./break-glass report`, normally `docs/metrics/metrics.json`).",
    "Do not edit this file by hand: change the caption text in `scripts/captions.ts`, or the numbers by re-running the",
    "report, then generate again.",
    "",
    `- Take: Setup ${f.variant.setup}, ${f.variant.box} Box, shelf ${f.variant.shelf ? "on" : "off"}, family numbers ${f.variant.family ? "shown" : "not shown"}.`,
    `- Numbers from \`${f.metrics_path}\`, generated ${f.metrics_generated_at}${f.metrics_git_sha ? ` at ${f.metrics_git_sha.slice(0, 12)}` : ""}; captions generated ${f.generated_at}.`,
    "",
    status + synthetic,
    "| Time | Caption | Text | Numbers from |",
    "|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

// ---- command -----------------------------------------------------------------------------------

export interface CaptionArgs {
  metrics: string;
  variant: Variant;
  draft: boolean;
  allowSynthetic: boolean;
  json: string;
  md: string;
}

const CAPTION_FLAGS = ["metrics", "setup", "box", "shelf", "family", "draft", "allow-synthetic", "json", "md"] as const;
export const CAPTIONS_USAGE = `usage: bun run scripts/captions.ts [--metrics docs/metrics/metrics.json] [--setup A|B] [--box fake|gateway] [--shelf on|off]
       [--family yes|no] [--draft yes|no] [--allow-synthetic yes|no] [--json video/captions.json] [--md docs/submission/captions.md]`;

export function parseCaptionArgs(argv: readonly string[]): { ok: true; args: CaptionArgs } | { ok: false; error: string } {
  const f = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]!;
    const v = argv[i + 1];
    if (!k.startsWith("--") || v === undefined || v.startsWith("--")) return { ok: false, error: `expected "--flag value" pairs, got ${JSON.stringify(k)}` };
    if (!(CAPTION_FLAGS as readonly string[]).includes(k.slice(2))) return { ok: false, error: `unknown flag ${k}` };
    f.set(k.slice(2), v);
  }
  const pick = <T extends string>(flag: string, allowed: readonly T[], fallback: T): T | null => {
    const v = f.get(flag) ?? fallback;
    return (allowed as readonly string[]).includes(v) ? (v as T) : null;
  };
  const setup = pick("setup", ["A", "B"] as const, "B");
  const box = pick("box", ["fake", "gateway"] as const, "fake");
  const shelf = pick("shelf", ["on", "off"] as const, "off");
  const yn = (flag: string) => pick(flag, ["yes", "no"] as const, "no");
  const family = yn("family");
  const draft = yn("draft");
  const synthetic = yn("allow-synthetic");
  if (!setup || !box || !shelf || !family || !draft || !synthetic) return { ok: false, error: "--setup A|B, --box fake|gateway, --shelf on|off, and yes|no for --family, --draft, --allow-synthetic" };
  return {
    ok: true,
    args: {
      metrics: f.get("metrics") ?? "docs/metrics/metrics.json",
      variant: { setup, box, shelf: shelf === "on", family: family === "yes" },
      draft: draft === "yes",
      allowSynthetic: synthetic === "yes",
      json: f.get("json") ?? "video/captions.json",
      md: f.get("md") ?? "docs/submission/captions.md",
    },
  };
}

/** Read and validate metrics.json (V.metrics), or say why not. */
export function readMetrics(path: string): { ok: true; report: MetricsReport } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { ok: false, error: `cannot read ${path}: ${(e as Error).message}` };
  }
  const checked = V.metrics.check(raw);
  return checked.ok ? { ok: true, report: checked.value } : { ok: false, error: `${path} is not a MetricsReport: ${checked.issues.slice(0, 3).join("; ")}` };
}

/** The command. `list` is the caption list, so a test can show that a forbidden caption is never written. */
export function captionsMain(argv: readonly string[], now = new Date(), list: readonly CaptionSpec[] = CAPTIONS): number {
  const parsed = parseCaptionArgs(argv);
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${CAPTIONS_USAGE}`);
    return 2;
  }
  const a = parsed.args;
  const read = readMetrics(a.metrics);
  if (!read.ok) {
    console.error(read.error);
    return 2;
  }
  const filled = fillCaptions(read.report, a.variant, { allowSynthetic: a.allowSynthetic }, list);
  const blocking = filled.problems.filter((p) => !(a.draft && (p.why === "missing key" || p.why === "null field")));
  for (const p of filled.problems) console.error(`${blocking.includes(p) ? "refused" : "draft gap"} · ${p.caption}: ${p.placeholder || "text"} · ${p.why}: ${p.detail}`);
  if (blocking.length) {
    console.error(`${blocking.length} problem(s): nothing written`);
    return 1;
  }
  const file = captionsFile(a.metrics, read.report, a.variant, filled, now);
  for (const [path, body] of [
    [a.json, `${JSON.stringify(file, null, 2)}\n`],
    [a.md, captionsMarkdown(file)],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  console.log(`${file.captions.length} caption(s) written to ${a.json} and ${a.md}${file.draft ? ` (DRAFT: ${file.missing.length} missing)` : ""}${file.synthetic ? " (SYNTHETIC)" : ""}`);
  return file.draft ? 1 : 0;
}

if (import.meta.main) process.exit(captionsMain(process.argv.slice(2)));
