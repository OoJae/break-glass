/**
 * The fake Box (BUILD_SPEC §4.3): a Box with folders, versions, etags and user attribution, loaded from a FakeBoxSeed
 * and optionally persisted under a directory (on a glass: PATHS.glass.fakebox, in RAM). It passes the same semantics
 * table as W2's gateway adapter:
 *   - a same-named write makes a new version: version_number + 1 and a new etag;
 *   - a stale ifMatch throws BoxStaleWriteError and writes nothing;
 *   - tryDelete answers {status: 403, refused: true} (the proof labels it "simulated");
 *   - findRoot returns only the shared root and never creates it;
 *   - modified_by is the agent for agent writes, and the human for humanWrite and applyEdit;
 *   - history is kept, and state persists under persistDir.
 * Like box.ts, names match case-insensitively, ifMatch guards only an existing file, and ids are numeric strings.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validate, type JsonSchema } from "../core/schema.ts";
import {
  S,
  V,
  type BinderRoot,
  type BoxEntry,
  type BoxUserRef,
  type BoxVersionInfo,
  type CreateFakeBox,
  type FakeBoxOptions,
  type FakeBoxPort,
  type FakeBoxSeed,
  type FakeEditId,
} from "../shared/contracts.ts";

/** Versions kept per file (the seed schema's limit). Older ones drop off; version_number keeps counting. */
export const FAKE_VERSION_CAP = 50;
/** Largest file the fake accepts, in characters (the seed schema's limit; the glass mounts at most 1 MiB per file). */
export const FAKE_FILE_MAX_CHARS = 1_048_576;
export const FAKE_STATE_FILE = "state.json";
const FIRST_ID = 1_000_000_000_001;

/** ifMatch was given and the file has a newer etag (most likely a human edit). Nothing was written. */
export class BoxStaleWriteError extends Error {
  readonly status = 412;
  readonly fileId: string;
  readonly expectedEtag: string;
  readonly currentEtag: string;
  constructor(fileId: string, expectedEtag: string, currentEtag: string) {
    super(`Box file ${fileId} changed since etag ${expectedEtag} (it is now ${currentEtag}); nothing was written`);
    this.name = "BoxStaleWriteError";
    this.fileId = fileId;
    this.expectedEtag = expectedEtag;
    this.currentEtag = currentEtag;
  }
}
export class BoxNotFoundError extends Error {
  readonly status = 404;
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "BoxNotFoundError";
  }
}
/** A name is taken by an item of the other type (Box's 409 item_name_in_use). */
export class BoxConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "BoxConflictError";
  }
}
export class BoxLimitError extends Error {
  readonly status = 413;
  constructor(message: string) {
    super(message);
    this.name = "BoxLimitError";
  }
}

interface Version {
  id: string;
  content: string;
  by: string;
  at: string;
  sha1: string;
  size: number;
}
interface FileNode {
  id: string;
  name: string;
  parent: string;
  /** Box's version_number: versions ever written, including any that dropped off the cap. */
  number: number;
  versions: Version[];
}
interface FolderNode {
  id: string;
  name: string;
  parent: string | null;
  by: string;
  at: string;
}
interface FakeState {
  v: 1;
  root: BinderRoot;
  next_id: number;
  root_id: string;
  folders: FolderNode[];
  files: FileNode[];
}

const ID = S.pat("boxFileId", 20);
const NAME: JsonSchema = { type: "string", minLength: 1, maxLength: 255 };
const STATE_SCHEMA: JsonSchema = S.obj({
  v: S.lit(1),
  root: S.enum(["Family Binder", "Demo Family"]),
  next_id: S.int(FIRST_ID, 99_999_999_999_999),
  root_id: ID,
  folders: S.arr(S.obj({ id: ID, name: NAME, parent: S.nullable(ID), by: S.text("boxUserId", 40), at: S.iso() }), 10_000),
  files: S.arr(
    S.obj({
      id: ID,
      name: NAME,
      parent: ID,
      number: S.int(1, 1_000_000),
      versions: S.arr(
        S.obj({
          id: ID,
          content: { type: "string", maxLength: FAKE_FILE_MAX_CHARS },
          by: S.text("boxUserId", 40),
          at: S.iso(),
          sha1: { type: "string", pattern: "^[0-9a-f]{40}$" },
          size: S.int(0, 4 * FAKE_FILE_MAX_CHARS),
        }),
        FAKE_VERSION_CAP,
        1,
      ),
    }),
    20_000,
  ),
});

/** Rules a seed must meet beyond V.fakeBoxSeed: clean unique paths, known authors, one edit per id, ordered dates. */
export function fakeSeedIssues(seed: FakeBoxSeed): string[] {
  const issues: string[] = [];
  const humans = new Set(seed.users.map((u) => u.id));
  if (humans.size !== seed.users.length) issues.push("users: an id is listed twice");
  if (humans.has(seed.agent.id)) issues.push(`users: the agent ${seed.agent.id} is also listed as a human`);
  const known = (id: string) => id === seed.agent.id || humans.has(id);
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const f of seed.files) {
    const bad = pathIssue(f.path);
    if (bad) issues.push(`${f.path}: ${bad}`);
    const key = f.path.toLowerCase();
    if (files.has(key)) issues.push(`${f.path}: listed twice`);
    files.add(key);
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    f.versions.forEach((v, i) => {
      if (!known(v.by)) issues.push(`${f.path} v${i + 1}: unknown author ${v.by}`);
      if (i > 0 && v.at < f.versions[i - 1]!.at) issues.push(`${f.path} v${i + 1}: dated before v${i}`);
    });
  }
  for (const d of dirs) if (files.has(d)) issues.push(`${d}: is both a file and a folder`);
  const edits = new Set<FakeEditId>();
  for (const e of seed.edits) {
    if (edits.has(e.edit_id)) issues.push(`edits: ${e.edit_id} is listed twice`);
    edits.add(e.edit_id);
    const bad = pathIssue(e.path);
    if (bad) issues.push(`edit ${e.edit_id}: ${e.path}: ${bad}`);
    if (!humans.has(e.by)) issues.push(`edit ${e.edit_id}: ${e.by} is not a human user`);
  }
  return issues;
}

export const createFakeBox: CreateFakeBox = (opts: FakeBoxOptions): FakeBoxPort => {
  const seed = V.fakeBoxSeed.parse(opts.seed);
  const issues = fakeSeedIssues(seed);
  if (issues.length) throw new RangeError(`fake Box seed: ${issues.join("; ")}`);
  const clock = opts.clock ?? (() => new Date());
  const latencyMs = opts.latencyMs ?? 0;
  const persistDir = opts.persistDir ?? null;
  const users = new Map([seed.agent, ...seed.users].map((u): [string, BoxUserRef] => [u.id, { id: u.id, name: u.name }]));
  const agentId = seed.agent.id;
  const state = persistDir ? loadOrInit(persistDir, seed) : initState(seed);
  const folders = new Map(state.folders.map((f): [string, FolderNode] => [f.id, f]));
  const files = new Map(state.files.map((f): [string, FileNode] => [f.id, f]));

  const stamp = () => clock().toISOString().replace(/\.[0-9]{3}Z$/, "Z");
  const delay = () => (latencyMs > 0 ? new Promise<void>((r) => setTimeout(r, latencyMs)) : Promise.resolve());
  const nextId = () => String(state.next_id++);
  const persist = () => {
    if (!persistDir) return;
    state.folders = [...folders.values()];
    state.files = [...files.values()];
    writeState(persistDir, state);
  };
  const user = (id: string): BoxUserRef => {
    const u = users.get(id);
    if (!u) throw new RangeError(`unknown Box user ${id}`);
    return { ...u };
  };
  const folderById = (id: string): FolderNode => {
    const f = folders.get(id);
    if (!f) throw new BoxNotFoundError(`Box folder ${id}`);
    return f;
  };
  const itemById = (id: string): BoxEntry => {
    const file = files.get(id);
    if (file) return fileEntry(file);
    const folder = folders.get(id);
    if (folder) return folderEntry(folder);
    throw new BoxNotFoundError(`Box item ${id}`);
  };
  const fileById = (id: string): FileNode => {
    const f = files.get(id);
    if (!f) throw new BoxNotFoundError(`Box file ${id}`);
    return f;
  };
  const children = (parent: string): Array<FolderNode | FileNode> => [
    ...[...folders.values()].filter((f) => f.parent === parent),
    ...[...files.values()].filter((f) => f.parent === parent),
  ];
  const childNamed = (parent: string, name: string): { folder: FolderNode } | { file: FileNode } | null => {
    const all = children(parent);
    const hit = all.find((c) => c.name === name) ?? all.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!hit) return null;
    return folders.has(hit.id) ? { folder: hit as FolderNode } : { file: hit as FileNode };
  };
  const current = (f: FileNode): Version => f.versions[f.versions.length - 1]!;
  const etagOf = (f: FileNode) => String(f.number - 1);
  const fileEntry = (f: FileNode): BoxEntry => {
    const v = current(f);
    return { type: "file", id: f.id, name: f.name, etag: etagOf(f), sha1: v.sha1, size: v.size, version_number: f.number, modified_at: v.at, modified_by: user(v.by) };
  };
  const folderEntry = (f: FolderNode): BoxEntry => ({
    type: "folder",
    id: f.id,
    name: f.name,
    etag: "0",
    sha1: null,
    size: null,
    version_number: null,
    modified_at: f.at,
    modified_by: user(f.by),
  });
  const ensurePath = (parentId: string, path: string, by: string): string => {
    let parent = folderById(parentId).id;
    for (const name of path.split("/").map((s) => s.trim()).filter(Boolean)) {
      checkName(name);
      const hit = childNamed(parent, name);
      if (hit && "file" in hit) throw new BoxConflictError(`"${name}" in Box folder ${parent} is a file, not a folder`);
      if (hit) parent = hit.folder.id;
      else {
        const folder: FolderNode = { id: nextId(), name, parent, by, at: stamp() };
        folders.set(folder.id, folder);
        parent = folder.id;
      }
    }
    return parent;
  };
  const write = (folderId: string, name: string, content: string, by: string, ifMatch?: string): { entry: BoxEntry; created: boolean } => {
    checkName(name);
    if (content.length > FAKE_FILE_MAX_CHARS) throw new BoxLimitError(`"${name}" is ${content.length} characters; the fake Box keeps files up to ${FAKE_FILE_MAX_CHARS}`);
    const parent = folderById(folderId).id;
    const hit = childNamed(parent, name);
    if (hit && "folder" in hit) throw new BoxConflictError(`"${name}" in Box folder ${parent} is a folder, not a file`);
    const at = stamp();
    if (hit) {
      const file = hit.file;
      if (ifMatch && ifMatch !== etagOf(file)) throw new BoxStaleWriteError(file.id, ifMatch, etagOf(file));
      file.versions.push(version(nextId(), content, by, at));
      file.number += 1;
      if (file.versions.length > FAKE_VERSION_CAP) file.versions.splice(0, file.versions.length - FAKE_VERSION_CAP);
      persist();
      return { entry: fileEntry(file), created: false };
    }
    const file: FileNode = { id: nextId(), name, parent, number: 1, versions: [] };
    file.versions.push(version(nextId(), content, by, at));
    files.set(file.id, file);
    persist();
    return { entry: fileEntry(file), created: true };
  };
  const pathOf = (f: FileNode): string => {
    const names = [f.name];
    for (let p = folderById(f.parent); p.id !== state.root_id; p = folderById(p.parent!)) names.unshift(p.name);
    return names.join("/");
  };
  const humanWriteNow = (path: string, content: string, by: string): BoxEntry => {
    if (by === agentId || !users.has(by)) throw new RangeError(`${by} is not a human user of this binder`);
    const bad = pathIssue(path);
    if (bad) throw new RangeError(`${path}: ${bad}`);
    const slash = path.lastIndexOf("/");
    const folderId = ensurePath(state.root_id, slash < 0 ? "" : path.slice(0, slash), by);
    return write(folderId, path.slice(slash + 1), content, by).entry;
  };
  const findPath = (path: string): FileNode | null => {
    const parts = path.split("/");
    let parent = state.root_id;
    for (const name of parts.slice(0, -1)) {
      const hit = childNamed(parent, name);
      if (!hit || !("folder" in hit)) return null;
      parent = hit.folder.id;
    }
    const hit = childNamed(parent, parts[parts.length - 1]!);
    return hit && "file" in hit ? hit.file : null;
  };

  return {
    backend: "fake",
    async whoami() {
      await delay();
      return user(agentId);
    },
    async findRoot(root) {
      await delay();
      return root === state.root ? folderEntry(folderById(state.root_id)) : null;
    },
    async list(folderId) {
      await delay();
      const items = children(folderById(folderId).id);
      const sorted = items.sort((a, b) => Number(files.has(a.id)) - Number(files.has(b.id)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return sorted.map((c) => (files.has(c.id) ? fileEntry(c as FileNode) : folderEntry(c as FolderNode)));
    },
    async info(id) {
      await delay();
      return itemById(id);
    },
    async readText(fileId) {
      await delay();
      return current(fileById(fileId)).content;
    },
    async ensureFolder(parentId, path) {
      await delay();
      const before = folders.size;
      const id = ensurePath(parentId, path, agentId);
      if (folders.size !== before) persist();
      return id;
    },
    async writeText(folderId, name, content, wopts = {}) {
      await delay();
      return write(folderId, name, content, agentId, wopts.ifMatch);
    },
    async versions(fileId) {
      await delay();
      const f = fileById(fileId);
      const last = f.versions.length - 1;
      const out: BoxVersionInfo[] = f.versions.map((v, i) => ({ id: v.id, sha1: v.sha1, size: v.size, modified_at: v.at, modified_by: user(v.by), current: i === last }));
      return { versions: out.reverse(), history_available: true };
    },
    async tryDelete() {
      await delay();
      return { status: 403, refused: true };
    },
    async applyEdit(editId) {
      await delay();
      const edit = seed.edits.find((e) => e.edit_id === editId);
      if (!edit) throw new RangeError(`the seed has no scripted edit ${editId}`);
      const existing = findPath(edit.path);
      // Idempotent: pressing the demo button twice does not make a second version.
      if (existing && current(existing).content === edit.content) return fileEntry(existing);
      return humanWriteNow(edit.path, edit.content, edit.by);
    },
    async humanWrite(path, content, byUserId) {
      await delay();
      return humanWriteNow(path, content, byUserId);
    },
    snapshot() {
      const out = [...files.values()].map((f) => ({ path: pathOf(f), versions: f.versions.map((v) => ({ content: v.content, by: v.by, at: v.at })) }));
      out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { v: 1, root: state.root, agent: { ...seed.agent }, users: seed.users.map((u) => ({ ...u })), files: out, edits: seed.edits.map((e) => ({ ...e })) };
    },
  };
};

function version(id: string, content: string, by: string, at: string): Version {
  return { id, content, by, at, sha1: createHash("sha1").update(content).digest("hex"), size: Buffer.byteLength(content) };
}

function checkName(name: string): void {
  if (!name || name.length > 255 || name !== name.trim() || /[/\\]/.test(name) || name === "." || name === "..") {
    throw new RangeError(`not a valid Box item name: "${name}"`);
  }
}

function pathIssue(path: string): string | null {
  const parts = path.split("/");
  if (parts.some((p) => !p || p !== p.trim() || p === "." || p === ".." || p.length > 255 || p.includes("\\"))) return "not a clean relative path";
  return null;
}

/** A fresh state from the seed: the root folder, then each file's folders and versions in seed order (stable ids). */
function initState(seed: FakeBoxSeed): FakeState {
  let next = FIRST_ID;
  const id = () => String(next++);
  const owner = seed.users[0]!.id;
  const earliest = seed.files.flatMap((f) => f.versions.map((v) => v.at)).sort()[0] ?? "2026-11-01T00:00:00Z";
  const root: FolderNode = { id: id(), name: seed.root, parent: null, by: owner, at: earliest };
  const folders: FolderNode[] = [root];
  const files: FileNode[] = [];
  for (const f of seed.files) {
    const parts = f.path.split("/");
    let parent = root.id;
    for (const name of parts.slice(0, -1)) {
      const hit = folders.find((d) => d.parent === parent && d.name.toLowerCase() === name.toLowerCase());
      if (hit) parent = hit.id;
      else {
        const d: FolderNode = { id: id(), name, parent, by: f.versions[0]!.by, at: f.versions[0]!.at };
        folders.push(d);
        parent = d.id;
      }
    }
    const fileId = id();
    files.push({ id: fileId, name: parts[parts.length - 1]!, parent, number: f.versions.length, versions: f.versions.map((v) => version(id(), v.content, v.by, v.at)) });
  }
  return { v: 1, root: seed.root, next_id: next, root_id: root.id, folders, files };
}

function loadOrInit(dir: string, seed: FakeBoxSeed): FakeState {
  const path = join(dir, FAKE_STATE_FILE);
  if (!existsSync(path)) {
    const state = initState(seed);
    writeState(dir, state);
    return state;
  }
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const issues = validate(STATE_SCHEMA, raw);
  if (issues.length) throw new RangeError(`fake Box state ${path}: ${issues.slice(0, 5).join("; ")}`);
  const state = raw as FakeState;
  if (state.root !== seed.root) throw new RangeError(`fake Box state ${path} is for "${state.root}", not "${seed.root}"`);
  return state;
}

function writeState(dir: string, state: FakeState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, FAKE_STATE_FILE);
  writeFileSync(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
