/**
 * Bundles (BUILD_SPEC §5 W5): `bun build --target=bun --minify` of each process entry into dist/<name>.js, plus
 * dist/<name>.manifest.json {sha256, bytes, git_sha, built_at}. The door bundle also gets dist/public (the UI), because
 * src/ui/server.ts resolves ./public/ next to the running file. Bun's output for the same sources is byte-identical and
 * carries no absolute paths, so the sha256 depends on the commit and the Bun version only (both are in the manifest).
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEXT_PATTERNS } from "../shared/contracts.ts";
import { flagValue, UsageError } from "./args.ts";
import { REPO_ROOT, userPath, type Command } from "./io.ts";

export const BUNDLE_ENTRIES = {
  glass: "src/glass/main.ts",
  desk: "src/desk/main.ts",
  door: "src/door/main.ts",
  /** W5's shelf builder, run on bg-door by `shelf build --prod` (bg-door has no npm, so bundles only). */
  shelf: "src/cli/shelf-fetch.ts",
} as const;
export type BundleName = keyof typeof BUNDLE_ENTRIES;
export const BUNDLE_NAMES = Object.keys(BUNDLE_ENTRIES) as BundleName[];

/** §6 step 4.4: the glass bundle is pushed with one fs/write on every birth. */
export const GLASS_BUNDLE_MAX_BYTES = 1_048_576;
/** The UI the door serves (W4), copied next to dist/door.js. */
export const UI_PUBLIC_DIR = "src/ui/public";

export interface BundleResult {
  path: string;
  sha256: string;
  bytes: number;
}
export interface BundleManifest {
  v: 1;
  name: BundleName;
  sha256: string;
  bytes: number;
  git_sha: string | null;
  bun: string;
  built_at: string;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Bundle one entry file into `<outDir>/<name>.js`. Throws with Bun's own messages if the build fails. */
export async function bundleFile(entryPath: string, outDir: string, name: string): Promise<BundleResult> {
  if (!existsSync(entryPath)) throw new Error(`${name}: entry ${entryPath} does not exist yet`);
  mkdirSync(outDir, { recursive: true });
  const result = await Bun.build({ entrypoints: [entryPath], target: "bun", minify: true, outdir: outDir, naming: `${name}.js` });
  if (!result.success) {
    const why = result.logs.map((l) => String(l.message ?? l)).join("; ");
    throw new Error(`${name}: build failed: ${why || "unknown error"}`);
  }
  const out = result.outputs.find((o) => o.kind === "entry-point");
  if (!out) throw new Error(`${name}: Bun produced no entry-point output`);
  const bytes = new Uint8Array(await Bun.file(out.path).arrayBuffer());
  return { path: out.path, sha256: sha256Hex(bytes), bytes: bytes.byteLength };
}

/** The commit being bundled: $BG_GIT_SHA, else `git rev-parse HEAD`, else null (a tar copy on hg-dev has no .git). */
export function gitSha(env: Readonly<Record<string, string | undefined>> = process.env, root = REPO_ROOT): string | null {
  const re = new RegExp(TEXT_PATTERNS.gitSha);
  const fromEnv = env.BG_GIT_SHA;
  if (fromEnv) {
    if (!re.test(fromEnv)) throw new RangeError(`BG_GIT_SHA=${fromEnv} is not a git sha`);
    return fromEnv;
  }
  try {
    const r = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
    const sha = r.stdout.toString().trim();
    return r.exitCode === 0 && re.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** The glass bundle is pushed with one fs/write per birth, so it must stay ≤ 1 MiB; the others have no limit. */
export function bundleSizeIssue(name: BundleName, bytes: number): string | null {
  if (name !== "glass" || bytes <= GLASS_BUNDLE_MAX_BYTES) return null;
  return `glass bundle is ${bytes} B, over the ${GLASS_BUNDLE_MAX_BYTES} B limit (§6 step 4.4)`;
}

/**
 * Build dist/<entry>.js and its manifest. The bundle is built in a scratch directory next to `outDir` and moved in only
 * after the size rule passes, so an oversized glass.js never sits beside an older manifest. The door bundle carries
 * dist/public.
 */
export async function buildBundle(entry: BundleName, outDir: string = join(REPO_ROOT, "dist"), entryPath: string = join(REPO_ROOT, BUNDLE_ENTRIES[entry])): Promise<BundleResult> {
  mkdirSync(outDir, { recursive: true });
  const scratch = mkdtempSync(join(outDir, `.${entry}-`));
  let result: BundleResult;
  try {
    const built = await bundleFile(entryPath, scratch, entry);
    const tooBig = bundleSizeIssue(entry, built.bytes);
    if (tooBig) throw new Error(tooBig);
    result = { ...built, path: join(outDir, `${entry}.js`) };
    renameSync(built.path, result.path);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (entry === "door") copyPublic(join(REPO_ROOT, UI_PUBLIC_DIR), join(outDir, "public"));
  const manifest: BundleManifest = {
    v: 1,
    name: entry,
    sha256: result.sha256,
    bytes: result.bytes,
    git_sha: gitSha(),
    bun: Bun.version,
    built_at: new Date().toISOString(),
  };
  writeFileSync(join(outDir, `${entry}.manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  return result;
}

/** Replace `dest` with a copy of `src` (no stale UI files survive a rebuild). */
export function copyPublic(src: string, dest: string): void {
  if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`door bundle: ${src} does not exist yet (W4's UI)`);
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true });
}

export const bundleCommand: Command = {
  summary: "build dist/<name>.js and dist/<name>.manifest.json",
  usage: "bundle <glass|desk|door|shelf|all> [--out <dir>]",
  async run(args, io) {
    const which = args.positional[0];
    const names: BundleName[] = which === "all" ? BUNDLE_NAMES : BUNDLE_NAMES.filter((n) => n === which);
    if (names.length === 0) throw new UsageError(`bundle what? expected ${BUNDLE_NAMES.join(" | ")} | all`);
    const out = flagValue(args, "out");
    const outDir = out ? userPath(io, out) : join(REPO_ROOT, "dist");
    for (const name of names) {
      const r = await buildBundle(name, outDir);
      io.out(`${name}: ${r.path} ${r.bytes} B sha256 ${r.sha256}`);
    }
    return 0;
  },
};
