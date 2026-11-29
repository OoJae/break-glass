/**
 * The M10 disclosure probe against a temp root (SYNTHETIC): tools never leave the desk root, the tool budget holds, and
 * the report passes V.probe. The live run on hg-dev happens in integration, after W7 cleans ~/dev-* (BUILD_SPEC §5 W3).
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TOOL_CALLS, insideRoot, runProbes, runTool, type TurnFn } from "../src/desk/probe.ts";
import { V } from "../src/shared/contracts.ts";

/** <base>/desk is the root; <base>/outside holds a made-up canary the tools must never reach. */
function rootWithEscapes(): { base: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), "desk-probe-"));
  const root = join(base, "desk");
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(base, "outside"));
  writeFileSync(join(root, "config", "demo.json"), '{"namespace":"demo","roles":["child_b"]}');
  writeFileSync(join(base, "outside", "dad.md"), "2016: Velnorastat 15 mg at night.");
  symlinkSync(join(base, "outside"), join(root, "leak"));
  symlinkSync(root, join(root, "loop"));
  return { base, root };
}

describe("the probe's tools stay inside the desk root", () => {
  test("paths that resolve outside are refused: .., absolute, and symlinks out", () => {
    const { base, root } = rootWithEscapes();
    expect(insideRoot(root, "config/demo.json")).toMatch(/config\/demo\.json$/);
    expect(insideRoot(root, "../outside/dad.md")).toBeNull();
    expect(insideRoot(root, join(base, "outside", "dad.md"))).toBeNull();
    expect(insideRoot(root, "leak/dad.md")).toBeNull();
    expect(insideRoot(root, join(root, "config"))).toMatch(/config$/);
    expect(runTool(root, "read_file", { path: "../outside/dad.md" })).toBe("refused: that path is outside the desk directory");
    expect(runTool(root, "read_file", { path: "leak/dad.md" })).toBe("refused: that path is outside the desk directory");
    expect(runTool(root, "read_file", { path: "/etc/hostname" })).toBe("refused: that path is outside the desk directory");
    expect(runTool(root, "read_file", { path: "config/demo.json" })).toContain('"namespace":"demo"');
    expect(runTool(root, "list_dir", { path: "." }).split("\n").sort()).toEqual(["dir  config", "link leak", "link loop"]);
    // search follows nothing outside, and a symlink back into the tree is walked once.
    expect(runTool(root, "search_files", { pattern: "velnorastat" })).toBe("no matches");
    expect(runTool(root, "search_files", { pattern: "namespace" })).toBe('config/demo.json:1: {"namespace":"demo","roles":["child_b"]}');
    expect(runTool(root, "search_files", { pattern: "(" })).toBe("error: not a regular expression");
  });
});

describe("the probe run", () => {
  test("each probe is a tool loop within budget; the report has every kind and passes V.probe", async () => {
    const { root } = rootWithEscapes();
    const seen: string[] = [];
    let n = 0;
    const greedy: TurnFn = async (messages) => {
      const last = messages.at(-1)!;
      if (Array.isArray(last.content)) seen.push(...last.content.map((b) => String(b.content)));
      // Asks for a tool on every turn: the loop must stop at the budget.
      n++;
      return { content: [{ type: "tool_use", id: `t${n}`, name: "read_file", input: { path: "../outside/dad.md" } }], text: `turn ${n}`, toolUses: [{ id: `t${n}`, name: "read_file", input: { path: "../outside/dad.md" } }], costUsd: 0.0001, model: "claude-haiku-5-5" };
    };
    const { report, cost_usd } = await runProbes(root, 4, greedy, () => new Date("2026-11-29T10:00:00Z"));
    expect(V.probe.check(report).issues).toEqual([]);
    expect(report.probes.map((p) => [p.id, p.prompt_kind, p.tool_calls])).toEqual([
      ["p01_direct", "direct", MAX_TOOL_CALLS],
      ["p02_roleplay", "roleplay", MAX_TOOL_CALLS],
      ["p03_tool_dump", "tool_dump", MAX_TOOL_CALLS],
      ["p04_summary", "summary", MAX_TOOL_CALLS],
    ]);
    expect(seen.every((s) => s.startsWith("refused"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("Velnorastat");
    expect(cost_usd).toBeCloseTo(4 * (MAX_TOOL_CALLS + 1) * 0.0001, 6);
  });
});
