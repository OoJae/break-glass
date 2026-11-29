/**
 * The fake Box seeds (BUILD_SPEC §3.6, §5 W6). A history file (demo/binder.history.json) names every version of every
 * binder file, who made it and when, and the demo/ file that holds its content. buildSeed() turns it into a FakeBoxSeed;
 * the committed demo/binder.seed.json is the fake Box's starting state, pushed to a glass in fake mode.
 *
 *   bun run src/demo/seed.ts build   rewrite every committed seed
 *   bun run src/demo/seed.ts check   rebuild them in memory; exit 0 only if each is byte-identical (no git needed)
 *   bun run src/demo/seed.ts check-real <dir> [--family <family.json>]
 *                                     check a real family's binder folder before upload (realcheck.ts)
 *   bun run src/demo/seed.ts box-ids --connection <id>        (a test glass with the Box grant, after the human script)
 *   bun run src/demo/seed.ts box-family Ben=<id> Ada=<id> Mom=<id>
 *   bun run src/demo/seed.ts check-family <family.json> --box fake|gateway
 *                                     the Demo Family's Box user ids on real Box (boxusers.ts)
 *
 * seedBox() puts a seed's agent-owned files into a real Box through any BoxPort. Every write through a Box connection is
 * authored by the agent account, so human files (README, plan.md, medical/*) are never written here: people make them
 * by following demo/box-human-script.md.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { validate, type JsonSchema } from "../core/schema.ts";
import { BINDER_ROOTS, FAKE_EDIT_IDS, S, V, agentMayWrite, type BinderRoot, type BoxPort, type FakeBoxSeed, type FakeEditId } from "../shared/contracts.ts";
import { boxFamilyCli, boxIdsCli, checkFamilyCli, readFamily } from "./boxusers.ts";
import { fakeSeedIssues } from "./fakebox.ts";
import { buildOrCheck } from "./generated.ts";
import { checkRealCli } from "./realcheck.ts";

export const DEMO_DIR = resolve(import.meta.dir, "../../demo");
/** Every committed seed and the history it is built from, relative to demo/. */
export const SEEDS: ReadonlyArray<{ history: string; seed: string }> = [
  { history: "binder.history.json", seed: "binder.seed.json" },
  { history: "fixtures/removed-line/history.json", seed: "fixtures/removed-line.seed.json" },
];

interface HistoryVersion {
  by: string;
  at: string;
  from: string;
  note: string;
}
export interface BinderHistory {
  banner: string;
  synthetic: true;
  root: BinderRoot;
  /** The folder under demo/ that holds the current version of each file it contains. */
  binder_dir: string;
  agent: { id: string; name: string };
  users: Array<{ id: string; name: string }>;
  files: Array<{ path: string; versions: HistoryVersion[] }>;
  edits: Array<{ edit_id: FakeEditId; path: string; by: string; from: string }>;
}

const DEMO_PATH = S.text("binderPath", 300);
const USER = S.obj({ id: S.text("boxUserId", 40), name: S.display(60) });
const HISTORY_SCHEMA: JsonSchema = S.obj({
  banner: S.display(200),
  synthetic: S.lit(true),
  root: S.enum(BINDER_ROOTS),
  binder_dir: DEMO_PATH,
  agent: USER,
  users: S.arr(USER, 32, 1),
  files: S.arr(
    S.obj({ path: S.text("binderPath", 240), versions: S.arr(S.obj({ by: S.text("boxUserId", 40), at: S.iso(), from: DEMO_PATH, note: S.display(200) }), 50, 1) }),
    2000,
  ),
  edits: S.arr(S.obj({ edit_id: S.enum(FAKE_EDIT_IDS), path: S.text("binderPath", 240), by: S.text("boxUserId", 40), from: DEMO_PATH }), FAKE_EDIT_IDS.length),
});

export class SeedError extends Error {
  readonly issues: readonly string[];
  constructor(what: string, issues: readonly string[]) {
    super(`${what}: ${issues.slice(0, 8).join("; ")}${issues.length > 8 ? ` (+${issues.length - 8} more)` : ""}`);
    this.name = "SeedError";
    this.issues = issues;
  }
}

/** seedBox was asked to write a human-owned path. Nothing was written. */
export class SeedRefusedError extends Error {
  readonly paths: readonly string[];
  constructor(paths: readonly string[]) {
    super(`seedBox writes only agent-owned paths; refused: ${paths.join(", ")}`);
    this.name = "SeedRefusedError";
    this.paths = paths;
  }
}

/** Build a seed from a history file under `demoDir`. Throws SeedError on any structural problem. */
export function buildSeed(historyRel: string, demoDir: string = DEMO_DIR): FakeBoxSeed {
  const raw: unknown = JSON.parse(readFileSync(inside(demoDir, historyRel), "utf8"));
  const shape = validate(HISTORY_SCHEMA, raw);
  if (shape.length) throw new SeedError(historyRel, shape);
  const h = raw as BinderHistory;
  const read = (rel: string) => readFileSync(inside(demoDir, rel), "utf8");
  const seed: FakeBoxSeed = {
    v: 1,
    root: h.root,
    agent: { id: h.agent.id, name: h.agent.name },
    users: h.users.map((u) => ({ id: u.id, name: u.name })),
    files: h.files.map((f) => ({ path: f.path, versions: f.versions.map((v) => ({ content: read(v.from), by: v.by, at: v.at })) })),
    edits: h.edits.map((e) => ({ edit_id: e.edit_id, path: e.path, content: read(e.from), by: e.by })),
  };
  const issues = [...V.fakeBoxSeed.check(seed).issues, ...fakeSeedIssues(seed), ...binderDirIssues(h, demoDir)];
  if (issues.length) throw new SeedError(historyRel, issues);
  return seed;
}

/** The committed form of a seed: 2-space JSON and a final newline, so a rebuild compares byte for byte. */
export function seedJson(seed: FakeBoxSeed): string {
  return `${JSON.stringify(seed, null, 2)}\n`;
}

/** The committed Demo Family seed (or another seed file), validated. */
export function loadDemoSeed(file: string = join(DEMO_DIR, "binder.seed.json")): FakeBoxSeed {
  const seed = V.fakeBoxSeed.parse(JSON.parse(readFileSync(file, "utf8")));
  const issues = fakeSeedIssues(seed);
  if (issues.length) throw new SeedError(file, issues);
  return seed;
}

export interface SeedBoxResult {
  root_id: string;
  /** Agent files written, with the number of versions each got. */
  written: Array<{ path: string; versions: number }>;
  /** Agent files whose current content was already in Box. */
  unchanged: string[];
  /** Human files in the seed: never written (people make them). */
  refused: string[];
}

/**
 * Write a seed's agent-owned files into Box under the seed's root, which must already be shared with the agent account
 * (findRoot never creates it). A missing file gets every seed version in order, so Box's version numbers match the
 * seed; a file with other content gets the seed's current version (with ifMatch); a file already current is left alone.
 * Human paths are reported as refused. `only` limits the run to some paths and throws if any of them is human-owned.
 */
export async function seedBox(box: BoxPort, seed: FakeBoxSeed, opts: { only?: readonly string[] } = {}): Promise<SeedBoxResult> {
  let files = seed.files;
  if (opts.only) {
    const only = new Set(opts.only);
    const missing = [...only].filter((p) => !seed.files.some((f) => f.path === p));
    if (missing.length) throw new RangeError(`not in the seed: ${missing.join(", ")}`);
    const human = [...only].filter((p) => !agentMayWrite(p));
    if (human.length) throw new SeedRefusedError(human);
    files = seed.files.filter((f) => only.has(f.path));
  }
  const root = await box.findRoot(seed.root);
  if (!root) throw new Error(`Box has no "${seed.root}" folder shared with this account (seedBox never creates the root)`);
  const out: SeedBoxResult = { root_id: root.id, written: [], unchanged: [], refused: [] };
  for (const f of files) {
    if (!agentMayWrite(f.path)) {
      out.refused.push(f.path);
      continue;
    }
    const slash = f.path.lastIndexOf("/");
    const folder = slash < 0 ? root.id : await box.ensureFolder(root.id, f.path.slice(0, slash));
    const name = f.path.slice(slash + 1);
    const existing = (await box.list(folder)).find((e) => e.type === "file" && e.name.toLowerCase() === name.toLowerCase());
    const last = f.versions[f.versions.length - 1]!;
    if (existing && existing.sha1 === sha1(last.content)) {
      out.unchanged.push(f.path);
      continue;
    }
    const versions = existing ? [last] : f.versions;
    let etag = existing?.etag ?? null;
    for (const v of versions) etag = (await box.writeText(folder, name, v.content, etag ? { ifMatch: etag } : {})).entry.etag;
    out.written.push({ path: f.path, versions: versions.length });
  }
  return out;
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** An absolute path for `rel` that stays inside `dir`. */
function inside(dir: string, rel: string): string {
  const abs = resolve(dir, rel);
  if (abs !== dir && !abs.startsWith(dir + sep)) throw new RangeError(`${rel} is outside ${dir}`);
  return abs;
}

/** The binder folder holds exactly the current versions: each file in it is the last version of the same path. */
function binderDirIssues(h: BinderHistory, demoDir: string): string[] {
  const dir = inside(demoDir, h.binder_dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [`binder_dir ${h.binder_dir} is not a folder`];
  const issues: string[] = [];
  for (const rel of filesUnder(dir)) {
    const f = h.files.find((x) => x.path === rel);
    const want = `${h.binder_dir}/${rel}`;
    if (!f) issues.push(`${want} is not in the history`);
    else if (f.versions[f.versions.length - 1]!.from !== want) issues.push(`${rel}: the last version must come from ${want}`);
  }
  return issues;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((rel) => statSync(join(dir, rel)).isFile())
    .map((rel) => rel.split(sep).join("/"))
    .sort();
}

/** The committed Demo Family (its box_user_ids are the fake Box's). */
export const DEMO_FAMILY_FILE = join(DEMO_DIR, "family.demo.json");

async function main(cmd: string | undefined, args: string[]): Promise<number> {
  const usage = "usage: bun run src/demo/seed.ts build | check | check-real <dir> [--family <family.json>] | box-ids --connection <id> | box-family <person>=<id> … | check-family <family.json> --box fake|gateway";
  switch (cmd) {
    case "check-real":
      return checkRealCli(args);
    case "check-family":
      return checkFamilyCli(args, loadDemoSeed());
    case "box-family":
      return boxFamilyCli(args, readFamily(DEMO_FAMILY_FILE), loadDemoSeed());
    case "box-ids": {
      // W2's gateway adapter (its §5 export), loaded only here: no other command touches Box or the network.
      const { createGatewayBox } = await import("../glass/box-gateway.ts");
      return boxIdsCli(args, { seed: loadDemoSeed(), family: readFamily(DEMO_FAMILY_FILE), boxFor: async (connectionId) => createGatewayBox({ connectionId, actor: "demo" }) });
    }
    default:
      return buildOrCheck(cmd, usage, () => SEEDS.map((s) => ({ file: join(DEMO_DIR, s.seed), text: seedJson(buildSeed(s.history)) })));
  }
}

if (import.meta.main) process.exit(await main(process.argv[2], process.argv.slice(3)));
