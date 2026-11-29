/**
 * boxmount (I-16): copy the binder files the glass reads into RAM, /dev/shm/bg/binder. Include-list only: README.md,
 * plan.md, medical/*, records/*, records/sources/*, Proposals/* (binderPathMounted()). Incidents/** and Drills/** are
 * never listed, so past incidents (about 37 files each) never count against the budget. Each file is text of at most
 * MIRROR_FILE_MAX_BYTES; the whole mount stays within incident.limits.shm_budget_bytes.
 *
 * A file that does not fit is skipped and counted, except the files the ER sheet stands on (plan.md and the subject's
 * medical file, record and verified copy): if one of those does not fit, the mount fails with binder_too_large rather
 * than render a sheet that silently lacks it.
 *
 * remountBinder() is the 5 s re-poll (BUILD_SPEC §3.6): it lists the same folders again, reuses the text of every file
 * whose id, etag, version and sha1 are unchanged, downloads only the rest, and removes mirror files that are gone.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mapLimit } from "../core/util.ts";
import { MIRROR_FILE_MAX_BYTES, binderPathMounted, type BinderRoot, type BoxEntry, type BoxPort, type FakeBoxSeed, type GlassError } from "../shared/contracts.ts";

/** Folders that can hold mounted files. The walk never opens any other folder. */
export const MOUNT_DIRS: readonly string[] = ["medical", "records", "records/sources", "Proposals"];
/** Parallel downloads (BUILD_SPEC §6 step 7). */
const DOWNLOADS_IN_PARALLEL = 8;

export interface MountedFile {
  entry: BoxEntry;
  text: string;
}

export interface MountedBinder {
  rootId: string;
  /** Binder-relative path → current entry and text. */
  files: Map<string, MountedFile>;
  /** Paths left out because they did not fit. */
  skipped: string[];
  bytes: number;
}

export class MountError extends Error {
  readonly code: GlassError;
  constructor(code: GlassError, message: string) {
    super(message);
    this.name = "MountError";
    this.code = code;
  }
}

export interface MountOptions {
  /** The binder root to find (the first mount). A re-poll passes `previous` and reuses its root id. */
  root: BinderRoot;
  /** The RAM directory the mirror goes to (PATHS.glass.binder). */
  dir: string;
  budgetBytes: number;
  /** Paths that must be mounted if they exist (they are mounted first). */
  essential: readonly string[];
  /** Aborted when the glass expires (or a re-poll is past its deadline): no mirror file is written or removed after that. */
  signal?: AbortSignal;
}

/** The files the ER sheet stands on, for a subject. */
export function essentialPaths(person: string): string[] {
  return ["plan.md", `medical/${person}.md`, `records/${person}.record.md`, `records/sources/${person}.source.md`];
}

export async function mountBinder(box: BoxPort, opts: MountOptions): Promise<MountedBinder> {
  const root = await box.findRoot(opts.root);
  if (!root) throw new MountError("binder_root_missing", `the Box folder "${opts.root}" is not shared with this glass`);
  return (await mountFrom(box, root.id, opts, null)).binder;
}

/** A re-poll of a mounted binder: what is there now, and the paths whose content changed (added, edited or gone). */
export async function remountBinder(box: BoxPort, previous: MountedBinder, opts: MountOptions): Promise<{ binder: MountedBinder; changed: string[] }> {
  const { binder, reused } = await mountFrom(box, previous.rootId, opts, previous);
  opts.signal?.throwIfAborted();
  for (const path of previous.files.keys()) if (!binder.files.has(path)) await rm(join(opts.dir, path), { force: true });
  const changed = [...new Set([...binder.files.keys(), ...previous.files.keys()])].filter((p) => !reused.has(p)).sort();
  return { binder, changed };
}

async function mountFrom(box: BoxPort, rootId: string, opts: MountOptions, previous: MountedBinder | null): Promise<{ binder: MountedBinder; reused: Set<string> }> {
  const root = { id: rootId };
  const listed = await listMountable(box, root.id);
  const order = [...listed.keys()].sort((a, b) => rank(a, opts.essential) - rank(b, opts.essential) || (a < b ? -1 : a > b ? 1 : 0));

  const skipped: string[] = [];
  let planned = 0;
  const wanted = order.filter((path) => {
    const size = listed.get(path)!.size ?? 0;
    if (size <= MIRROR_FILE_MAX_BYTES && planned + size <= opts.budgetBytes) {
      planned += size;
      return true;
    }
    return skip(path, skipped, opts.essential);
  });

  const files = new Map<string, MountedFile>();
  const reused = new Set<string>();
  let bytes = 0;
  const unchanged = (path: string) => {
    const before = previous?.files.get(path);
    return before && sameVersion(before.entry, listed.get(path)!) ? before : null;
  };
  const texts = await mapLimit(wanted, DOWNLOADS_IN_PARALLEL, async (path) => unchanged(path)?.text ?? box.readText(listed.get(path)!.id));
  for (const [i, path] of wanted.entries()) {
    opts.signal?.throwIfAborted();
    const text = texts[i]!;
    const n = new TextEncoder().encode(text).byteLength;
    if (n > MIRROR_FILE_MAX_BYTES || bytes + n > opts.budgetBytes) {
      skip(path, skipped, opts.essential);
      continue;
    }
    if (unchanged(path)) reused.add(path);
    else await writeMirror(opts.dir, path, text);
    files.set(path, { entry: listed.get(path)!, text });
    bytes += n;
  }
  return { binder: { rootId: root.id, files, skipped: skipped.sort(), bytes }, reused };
}

/** The same file at the same version: nothing to download again. */
function sameVersion(a: BoxEntry, b: BoxEntry): boolean {
  return a.id === b.id && a.etag === b.etag && a.version_number === b.version_number && a.sha1 === b.sha1 && a.size === b.size;
}

/** Every mounted-kind file under the root, walking only MOUNT_DIRS. */
async function listMountable(box: BoxPort, rootId: string): Promise<Map<string, BoxEntry>> {
  const found = new Map<string, BoxEntry>();
  const walk = async (folderId: string, prefix: string): Promise<void> => {
    for (const e of await box.list(folderId)) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.type === "file" && binderPathMounted(rel)) found.set(rel, e);
      else if (e.type === "folder" && MOUNT_DIRS.includes(rel)) await walk(e.id, rel);
    }
  };
  await walk(rootId, "");
  return found;
}

/**
 * The mount a fake-Box seed describes (the `render` command): the current version of every mounted file, with the
 * fake Box's version numbers (one per seed version) and authors, so `render` and a glass on the same seed agree.
 */
export function binderFromSeed(seed: FakeBoxSeed): Map<string, MountedFile> {
  const names = new Map([seed.agent, ...seed.users].map((u) => [u.id, u.name]));
  const files = new Map<string, MountedFile>();
  seed.files.forEach((f, i) => {
    const last = f.versions[f.versions.length - 1];
    if (!last || !binderPathMounted(f.path)) return;
    const entry: BoxEntry = {
      type: "file",
      id: String(i + 1),
      name: f.path.slice(f.path.lastIndexOf("/") + 1),
      etag: String(f.versions.length),
      sha1: null,
      size: new TextEncoder().encode(last.content).byteLength,
      version_number: f.versions.length,
      modified_at: last.at,
      modified_by: { id: last.by, name: names.get(last.by) ?? last.by },
    };
    files.set(f.path, { entry, text: last.content });
  });
  return files;
}

function rank(path: string, essential: readonly string[]): number {
  const i = essential.indexOf(path);
  return i < 0 ? essential.length : i;
}

/** Record a skipped path; an essential one fails the mount. Returns false (for filter). */
function skip(path: string, skipped: string[], essential: readonly string[]): false {
  if (essential.includes(path)) throw new MountError("binder_too_large", `${path} does not fit the binder budget, so the ER sheet cannot be trusted`);
  skipped.push(path);
  return false;
}

/** The RAM copy: owner-only, because it holds family text. Mounted paths are fixed slugs (classifyBinderPath), never "..". */
async function writeMirror(dir: string, rel: string, text: string): Promise<void> {
  const path = join(dir, rel);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, text, { mode: 0o600 });
}
