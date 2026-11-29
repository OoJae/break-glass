/**
 * The caption generator (scripts/captions.ts): numbers come only from a MetricsReport, a missing or synthetic record is
 * refused, no caption variant makes a claim the spec forbids, and docs/submission/shots.md names exactly the captions
 * the generator has, at the same seconds, and only testids that src/ui/public/drill.html has.
 * The report below is test data made up for these unit tests; it is not a measurement and is never written to docs/.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPTIONS,
  NEVER_CLAIM,
  captionsMain,
  fillCaptions,
  formatValue,
  placeholders,
  readMetrics,
  textFor,
  type CaptionBox,
  type CaptionSetup,
  type CaptionSpec,
  type Variant,
} from "../scripts/captions.ts";
import type { MetricRecord, MetricsReport } from "../src/shared/contracts.ts";

const AT = "2026-11-29T20:00:00.000Z";
const rec = (key: string, unit: MetricRecord["unit"], value: number | null, extra: Partial<MetricRecord> = {}): MetricRecord => ({
  id: "M1", key, label: key, value, unit, n: 7, p50: value, p95: value, source: "test", measured_at: AT, synthetic: false, note: null, ...extra,
});
const unitOf = (key: string): MetricRecord["unit"] => (key.endsWith("_s") ? "s" : key.endsWith("_ms") ? "ms" : key.endsWith("_rate") ? "ratio" : key.endsWith("bytes_out") || key.endsWith("_bytes") ? "bytes" : "count");
const ALL: Variant[] = (["A", "B"] as CaptionSetup[]).flatMap((setup) => (["fake", "gateway"] as CaptionBox[]).flatMap((box) => [true, false].flatMap((shelf) => [true, false].map((family) => ({ setup, box, shelf, family })))));
const FULL: Variant = { setup: "A", box: "gateway", shelf: true, family: true };
const everyKey = [...new Set(CAPTIONS.flatMap((c) => ALL.flatMap((v) => placeholders(textFor(c, v) ?? "").map((p) => p.key))))];
const report = (records: MetricRecord[] = everyKey.map((k) => rec(k, unitOf(k), 3))): MetricsReport => ({ v: 1, generated_at: AT, git_sha: "abc1234", records });

describe("numbers", () => {
  test("each unit has one format, and pct needs a ratio", () => {
    expect(formatValue(rec("a", "s", 0.49), "p50")).toBe("0.49");
    expect(formatValue(rec("a", "s", 10.14), "value")).toBe("10.1");
    expect(formatValue(rec("a", "s", 0), "p50")).toBe("<0.01");
    expect(formatValue(rec("a", "ms", 312.6), "value")).toBe("313");
    expect(formatValue(rec("a", "bytes", 2_580_000), "value")).toBe("2,580,000");
    expect(formatValue(rec("a", "usd", 0.0042), "value")).toBe("$0.0042");
    expect(formatValue(rec("a", "usd", 3.5), "value")).toBe("$3.50");
    expect(formatValue(rec("a", "ratio", 0.967), "value")).toBe("0.967");
    expect(formatValue(rec("a", "ratio", 0.8), "pct")).toBe("80%");
    expect(formatValue(rec("a", "ratio", 0.9667), "pct")).toBe("96.7%");
    expect(formatValue(rec("a", "count", 4), "pct")).toBeNull();
    expect(formatValue(rec("a", "count", 4, { n: 1200 }), "n")).toBe("1,200");
    expect(formatValue(rec("a", "s", 1, { p95: null }), "p95")).toBeNull();
  });
});

describe("filling", () => {
  test("a complete, measured report fills every placeholder of every caption, and names the record behind each number", () => {
    const { captions, problems } = fillCaptions(report(), FULL, { allowSynthetic: false });
    expect(problems).toEqual([]);
    expect(captions.map((c) => c.id)).toEqual(CAPTIONS.map((c) => c.id));
    for (const c of captions) {
      expect(c.text).not.toMatch(/[{}⟨⟩]/);
      expect(c.sources.length).toBe(placeholders(textFor(CAPTIONS.find((x) => x.id === c.id)!, FULL)!).length);
    }
    expect(captions.find((c) => c.id === "er_sheet")!.text).toBe("PIN to ER sheet: 3.0 s (p50 of 7 births, nearest rank). Only a computer named bgx-glass-… can open the binder.");
    expect(captions.find((c) => c.id === "family_drills")!.text).toBe("Family drills: 3. Page to ack: 3.0 s (p50, nearest rank).");
    expect(captions.find((c) => c.id === "pages")!.text).toEndWith("PIN to first page: 3.0 s (p50 of 7 incidents, nearest rank).");
  });
  test("a missing key or a null field is a problem, and the text shows the gap", () => {
    const records = report().records.filter((r) => r.key !== "m7.live_run_s").map((r) => (r.key === "m1.pin_to_er_sheet_s" ? { ...r, p50: null } : r));
    const { captions, problems } = fillCaptions(report(records), FULL, { allowSynthetic: false });
    expect(problems.map((p) => [p.caption, p.why])).toEqual([
      ["er_sheet", "null field"],
      ["logistics", "missing key"],
    ]);
    expect(captions.find((c) => c.id === "logistics")!.text).toContain("⟨missing m7.live_run_s:p50⟩");
  });
  test("a synthetic record is refused, or with allowSynthetic the caption is marked SYNTHETIC", () => {
    const records = report().records.map((r) => (r.key === "m1.births" ? { ...r, synthetic: true } : r));
    expect(fillCaptions(report(records), FULL, { allowSynthetic: false }).problems.map((p) => [p.caption, p.why])).toEqual([
      ["numbers", "synthetic"],
      ["resolve", "synthetic"],
    ]);
    const marked = fillCaptions(report(records), FULL, { allowSynthetic: true });
    expect(marked.problems).toEqual([]);
    expect(marked.captions.filter((c) => c.synthetic).map((c) => c.id)).toEqual(["numbers", "resolve"]);
    expect(marked.captions.find((c) => c.id === "numbers")!.text.startsWith("SYNTHETIC · ")).toBe(true);
  });
  test("the take decides the text: setup, Box live or fake, shelf, and the family's consent", () => {
    const ids = (v: Variant) => fillCaptions(report(), v, { allowSynthetic: false }).captions;
    const b = ids({ setup: "B", box: "fake", shelf: false, family: false });
    expect(b.map((c) => c.id)).not.toContain("model_answer");
    expect(b.map((c) => c.id)).not.toContain("family_drills");
    expect(b.find((c) => c.id === "birth")!.text).toContain("laptop door");
    expect(b.find((c) => c.id === "access")!.text).toContain("answers 404 to every caller");
    expect(b.find((c) => c.id === "plan_edit")!.text).toEndWith("(simulated edit: fake Box)");
    expect(b.find((c) => c.id === "resolve")!.text).toEndWith("Box writes fell outside the access window. (simulated: fake Box)");
    expect(b.find((c) => c.id === "numbers")!.text).not.toContain("refused, 200, refused");
    const a = ids(FULL);
    expect(a.find((c) => c.id === "birth")!.text).toContain("bgx- names");
    expect(a.find((c) => c.id === "access")!.text).toContain("the glass gets 200");
    expect(a.find((c) => c.id === "er_sheet")!.text).not.toContain("simulated");
    expect(a.find((c) => c.id === "numbers")!.text).toContain("3 of 7 incidents read refused, 200, refused.");
  });
  test("with the fake Box, every caption that names Box says it is simulated, or that Box is not connected", () => {
    for (const v of ALL.filter((x) => x.box === "fake")) {
      for (const c of fillCaptions(report(), v, { allowSynthetic: false }).captions) {
        if (/\bBox\b/.test(c.text)) expect({ id: c.id, text: c.text }).toEqual({ id: c.id, text: expect.stringMatching(/simulated|Box is not connected/) });
      }
    }
  });
});

describe("claims", () => {
  test("no caption, in any take, makes a claim BUILD_SPEC §7 or §11 forbids", () => {
    for (const v of ALL) {
      for (const c of CAPTIONS) {
        const t = textFor(c, v);
        if (t !== null) for (const n of NEVER_CLAIM) expect({ id: c.id, match: n.re.test(t) }).toEqual({ id: c.id, match: false });
      }
    }
  });
  test("the forbidden claims are caught as written in the corrections", () => {
    for (const bad of ["memory caps keep it small", "Sprites usage agrees", "LB95 0.91 at n 34", "St. Mary's ER", "0.36 s vs about 41 s live", "noNewPrivileges on the glass", "8 vCPU, 15.6 GiB", "bgx-desk · asleep", "hybrid beats dense", "weights over the control plane", "no root"]) {
      expect({ bad, caught: NEVER_CLAIM.some((n) => n.re.test(bad)) }).toEqual({ bad, caught: true });
    }
  });
  test("a nearest-rank p50 is never called a median, and no caption names a Box version the free plans cannot show", () => {
    // SEC-18: with 2 births (14.9 and 21.6 s) the nearest-rank p50 is 14.9 s, the faster run; the true median is 18.3 s.
    // BOX-LIVE-CLAIMS-FREE: the free Box plans show who saved last and a badge that stops at V2, never a version history.
    for (const bad of ["PIN to ER sheet: 14.9 s (median of 2 births).", "Page to ack: 41 s (Median).", "plan.md v5 · Ben", "v6 · Ada", "Box version history agrees", "A new version appears"]) {
      expect({ bad, caught: NEVER_CLAIM.some((n) => n.re.test(bad)) }).toEqual({ bad, caught: true });
    }
  });
});

// ---- the shot list -------------------------------------------------------------------------------

const shots = readFileSync("docs/submission/shots.md", "utf8");
/** The timeline table's rows: time range, source and caption cells. */
const timelineRows = shots
  .split("## The timeline")[1]!
  .split("\n## ")[0]!
  .split("\n")
  .filter((l) => /^\| \d+–\d+ \|/.test(l))
  .map((l) => {
    const cells = l.split(" | ");
    const [from, to] = cells[0]!.replace("| ", "").split("–").map(Number);
    return { from: from!, to: to!, screen: cells[1]!, source: cells[2]!, caption: cells[3]! };
  });

describe("the shot list", () => {
  test("covers 0–120 s without gaps or overlaps", () => {
    expect(timelineRows[0]!.from).toBe(0);
    for (let i = 1; i < timelineRows.length; i++) expect(timelineRows[i]!.from).toBe(timelineRows[i - 1]!.to);
    expect(timelineRows.at(-1)!.to).toBe(120);
  });
  test("names exactly the generator's captions, each at its own seconds", () => {
    const named = timelineRows.flatMap((r) => [...r.caption.matchAll(/`([a-z_]+)`/g)].map((m) => ({ id: m[1]!, from: r.from, to: r.to })));
    expect(named.map((n) => n.id).sort()).toEqual(CAPTIONS.map((c) => c.id).sort());
    for (const n of named) {
      const c = CAPTIONS.find((x) => x.id === n.id)!;
      expect({ id: n.id, from: c.from_s, to: c.to_s }).toEqual(n);
    }
  });
  test("every shot that shows Box names what a take without Box shows, and its caption is labeled simulated with the fake Box", () => {
    const boxShots = timelineRows.filter((r) => /\bBox\b/.test(r.source));
    expect(boxShots.map((r) => r.from)).toEqual([13, 22, 44, 52, 90]);
    for (const r of boxShots) {
      expect({ from: r.from, source: r.source }).toEqual({ from: r.from, source: expect.stringMatching(/Without Box|With the fake Box/) });
      for (const id of [...r.caption.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!)) {
        const text = textFor(CAPTIONS.find((x) => x.id === id)!, { setup: "B", box: "fake", shelf: true, family: true });
        expect({ id, text }).toEqual({ id, text: expect.stringContaining("simulated") });
      }
    }
  });
  test("what each shot puts on screen makes no claim a caption may not make (a version number on the free Box plans, a median…)", () => {
    for (const r of timelineRows) for (const n of NEVER_CLAIM) expect({ from: r.from, match: n.re.test(r.screen) }).toEqual({ from: r.from, match: false });
  });
  test("cites only testids the /drill page has", () => {
    const page = readFileSync("src/ui/public/drill.html", "utf8");
    const have = new Set([...page.matchAll(/data-testid="([a-z_-]+)"/g)].map((m) => m[1]!));
    const cited = [...new Set(timelineRows.flatMap((r) => [...r.source.matchAll(/testids? `([a-z_-]+)`(?:, `([a-z_-]+)`)*/g)].flatMap((m) => [...m[0].matchAll(/`([a-z_-]+)`/g)].map((x) => x[1]!))))];
    expect(cited.length).toBeGreaterThan(8);
    expect(cited.filter((t) => !have.has(t))).toEqual([]);
  });
  test("the vertical cut is 30 s, taken from the 120 s timeline", () => {
    const rows = shots
      .split("## The 30-second vertical cut")[1]!
      .split("\n")
      .filter((l) => /^\| \d+–\d+ \| \d+–\d+ \|/.test(l))
      .map((l) => l.split(" | ").slice(0, 2).map((c) => c.replace("| ", "").split("–").map(Number)));
    expect(rows.reduce((s, [v]) => s + (v![1]! - v![0]!), 0)).toBe(30);
    for (const [v, src] of rows) expect(v![1]! - v![0]!).toBe(src![1]! - src![0]!);
  });
});

// ---- the command ---------------------------------------------------------------------------------

describe("the command", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "captions-"));
  const write = (d: string, r: unknown) => {
    const p = join(d, "metrics.json");
    writeFileSync(p, JSON.stringify(r));
    return p;
  };
  test("a complete report writes the JSON for the edit and the Markdown page, exit 0", () => {
    const d = dir();
    const metrics = write(d, report());
    expect(readMetrics(metrics).ok).toBe(true);
    const out = { json: join(d, "c.json"), md: join(d, "c.md") };
    expect(captionsMain(["--metrics", metrics, "--setup", "A", "--box", "gateway", "--shelf", "on", "--json", out.json, "--md", out.md], new Date(AT))).toBe(0);
    const f = JSON.parse(readFileSync(out.json, "utf8"));
    expect(f).toMatchObject({ v: 1, draft: false, synthetic: false, missing: [], metrics_git_sha: "abc1234", variant: { setup: "A", box: "gateway", shelf: true, family: false } });
    expect(readFileSync(out.md, "utf8")).toContain("Complete: every placeholder was filled from metrics.json.");
  });
  test("missing records: refused and nothing written, or with --draft a labeled draft and exit 1", () => {
    const d = dir();
    const metrics = write(d, report(report().records.filter((r) => !r.key.startsWith("m8."))));
    const out = { json: join(d, "c.json"), md: join(d, "c.md") };
    expect(captionsMain(["--metrics", metrics, "--json", out.json, "--md", out.md])).toBe(1);
    expect(existsSync(out.json)).toBe(false);
    expect(captionsMain(["--metrics", metrics, "--draft", "yes", "--json", out.json, "--md", out.md])).toBe(1);
    expect(JSON.parse(readFileSync(out.json, "utf8"))).toMatchObject({ draft: true, missing: [expect.stringContaining("m8.search_from_memory_s")] });
    expect(readFileSync(out.md, "utf8")).toContain("**DRAFT, not for the edit.**");
  });
  test("a caption that makes a forbidden claim is refused and nothing is written, even with --draft", () => {
    const d = dir();
    const metrics = write(d, report());
    const bad: CaptionSpec[] = [...CAPTIONS, { id: "bad", from_s: 0, to_s: 1, text: "Memory caps keep the glass small." }];
    expect(fillCaptions(report(), FULL, { allowSynthetic: false }, bad).problems).toEqual([{ caption: "bad", placeholder: "", why: "never claim", detail: "the memory policy is accepted but not enforced" }]);
    for (const draft of ["no", "yes"]) {
      const out = { json: join(d, `c-${draft}.json`), md: join(d, `c-${draft}.md`) };
      expect(captionsMain(["--metrics", metrics, "--draft", draft, "--json", out.json, "--md", out.md], new Date(AT), bad)).toBe(1);
      expect([existsSync(out.json), existsSync(out.md)]).toEqual([false, false]);
    }
  });
  test("bad arguments, a missing file or a file that is not a MetricsReport: exit 2", () => {
    const d = dir();
    expect(captionsMain(["--setup", "C"])).toBe(2);
    expect(captionsMain(["--metrics", join(d, "none.json")])).toBe(2);
    const bad = write(d, { v: 1, records: [] });
    expect(readMetrics(bad)).toMatchObject({ ok: false, error: expect.stringContaining("is not a MetricsReport") });
    expect(captionsMain(["--metrics", bad])).toBe(2);
  });
});
