import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, BUNDLE_ENTRIES, bundleFile, bundleSizeIssue, copyPublic, GLASS_BUNDLE_MAX_BYTES, gitSha } from "../src/cli/bundle.ts";
import { REPO_ROOT } from "../src/cli/io.ts";
import { main } from "../src/cli/main.ts";
import { memIo } from "./fixtures/cli/fakes.ts";

const ENTRY = join(REPO_ROOT, "test/fixtures/cli/bundle-entry.ts");
const tmp = () => mkdtempSync(join(tmpdir(), "bg-bundle-"));

describe("bundles", () => {
  test("the same sources give byte-identical bundles in different output directories", async () => {
    const a = await bundleFile(ENTRY, tmp(), "fixture");
    const b = await bundleFile(ENTRY, tmp(), "fixture");
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b.sha256).toBe(a.sha256);
    expect(b.bytes).toBe(a.bytes);
  });

  test("a bundle carries no absolute path of the machine that built it", async () => {
    const r = await bundleFile(ENTRY, tmp(), "fixture");
    const text = readFileSync(r.path, "utf8");
    expect(text.includes(REPO_ROOT)).toBe(false);
    expect(text.includes(tmpdir())).toBe(false);
  });

  test("a missing entry fails with its path", async () => {
    await expect(bundleFile(join(REPO_ROOT, "src/nowhere/main.ts"), tmp(), "x")).rejects.toThrow("does not exist yet");
  });

  test("the glass bundle limit is 1 MiB, inclusive; other bundles have none", () => {
    expect(bundleSizeIssue("glass", GLASS_BUNDLE_MAX_BYTES)).toBeNull();
    expect(bundleSizeIssue("glass", GLASS_BUNDLE_MAX_BYTES + 1)).toContain("over the 1048576 B limit");
    expect(bundleSizeIssue("door", 50 * GLASS_BUNDLE_MAX_BYTES)).toBeNull();
  });

  test("copyPublic replaces the destination, so no stale UI file survives", () => {
    const src = tmp();
    const dest = tmp();
    mkdirSync(join(src, "js"));
    writeFileSync(join(src, "js/render.js"), "export {}");
    writeFileSync(join(dest, "stale.html"), "old");
    copyPublic(src, dest);
    expect(existsSync(join(dest, "js/render.js"))).toBe(true);
    expect(existsSync(join(dest, "stale.html"))).toBe(false);
    expect(() => copyPublic(join(src, "missing"), dest)).toThrow("does not exist yet");
  });

  test("gitSha takes a valid BG_GIT_SHA, refuses a bad one, and is null outside a checkout", () => {
    expect(gitSha({ BG_GIT_SHA: "c0b6407" })).toBe("c0b6407");
    expect(() => gitSha({ BG_GIT_SHA: "not-a-sha" })).toThrow("is not a git sha");
    expect(gitSha({}, tmp())).toBeNull();
  });

  test.skipIf(!existsSync(join(REPO_ROOT, BUNDLE_ENTRIES.glass)))("glass: ≤ 1 MiB, deterministic, with a manifest", async () => {
    const dirA = tmp();
    const a = await buildBundle("glass", dirA);
    const b = await buildBundle("glass", tmp());
    expect(a.bytes).toBeLessThanOrEqual(GLASS_BUNDLE_MAX_BYTES);
    expect(b.sha256).toBe(a.sha256);
    const manifest = JSON.parse(readFileSync(join(dirA, "glass.manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ v: 1, name: "glass", sha256: a.sha256, bytes: a.bytes, bun: Bun.version });
    expect(manifest.built_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  test("a glass bundle over 1 MiB never reaches dist/: the previous glass.js and its manifest stay a matching pair", async () => {
    const src = tmp();
    const big = join(src, "big.ts");
    writeFileSync(big, `export const blob = ${JSON.stringify(Array.from({ length: 200_000 }, (_, i) => `x${i}`).join(""))};\nconsole.log(blob.length);\n`);
    const out = tmp();
    writeFileSync(join(out, "glass.js"), "PREVIOUS");
    writeFileSync(join(out, "glass.manifest.json"), '{"sha256":"PREVIOUS"}');
    await expect(buildBundle("glass", out, big)).rejects.toThrow("over the 1048576 B limit");
    expect(readFileSync(join(out, "glass.js"), "utf8")).toBe("PREVIOUS");
    expect(readFileSync(join(out, "glass.manifest.json"), "utf8")).toBe('{"sha256":"PREVIOUS"}');
    expect(readdirSync(out).sort()).toEqual(["glass.js", "glass.manifest.json"]);
  });

  test("the bundle command refuses an unknown name with a usage error", async () => {
    const io = memIo();
    expect(await main(["bundle", "kitchen"], io)).toBe(2);
    expect(io.errors.join("\n")).toContain("expected glass | desk | door | shelf | all");
  });
});
