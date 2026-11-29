/**
 * A small in-memory BoxPort for W2's tests, standing in for W6's createFakeBox until it lands. It keeps the §4.3
 * semantics the glass relies on: a same-named write makes a new version (version_number + 1, new etag); a stale
 * ifMatch throws an error named BoxStaleWriteError and writes nothing; findRoot never creates; tryDelete is refused;
 * modified_by is the agent for agent writes and the human for humanWrite. Every call is logged in `calls`.
 * SYNTHETIC: it only ever holds fixture data.
 */
import { createHash } from "node:crypto";
import type { BinderRoot, BoxEntry, BoxPort, BoxVersionInfo, FakeBoxSeed } from "../../../src/shared/contracts.ts";

interface Version {
  id: string;
  content: string;
  by: string;
  at: string;
}
interface Node {
  id: string;
  name: string;
  parent: string | null;
  type: "file" | "folder";
  versions: Version[];
}

export interface MemoryBox extends BoxPort {
  /** Method names in call order, e.g. "list", "readText". */
  readonly calls: string[];
  /** Binder-relative path of every folder listed, in order ("" is the root). */
  readonly listed: string[];
  /** The Box id of a binder-relative file path. */
  idOf(path: string): string | undefined;
  /** The folder id an item is in. */
  parentOf(id: string): string | undefined;
  humanWrite(path: string, content: string, byUserId: string): BoxEntry;
  /** Versions of a binder-relative path, oldest first (empty if absent). */
  versionsOf(path: string): Array<{ content: string; by: string }>;
  /** Every file path under the root. */
  paths(): string[];
  /** Make the next calls of `method` fail with this error. */
  failNext(method: string, err: Error): void;
}

export function memoryBox(seed: FakeBoxSeed, clock: () => Date = () => new Date("2026-11-29T02:07:05Z")): MemoryBox {
  const nodes = new Map<string, Node>();
  let nextId = 7000;
  const newId = () => String(nextId++);
  const users = new Map([seed.agent, ...seed.users].map((u) => [u.id, u]));
  const rootId = newId();
  nodes.set(rootId, { id: rootId, name: seed.root, parent: null, type: "folder", versions: [] });
  const calls: string[] = [];
  const listed: string[] = [];
  const failures = new Map<string, Error>();

  const child = (parent: string, name: string) => [...nodes.values()].find((n) => n.parent === parent && n.name === name);
  const folder = (parent: string, path: string): string => {
    let at = parent;
    for (const seg of path.split("/").filter(Boolean)) {
      const found = child(at, seg);
      if (found) at = found.id;
      else {
        const id = newId();
        nodes.set(id, { id, name: seg, parent: at, type: "folder", versions: [] });
        at = id;
      }
    }
    return at;
  };
  const entry = (n: Node): BoxEntry => {
    const last = n.versions[n.versions.length - 1];
    const by = last ? users.get(last.by) : undefined;
    return {
      type: n.type,
      id: n.id,
      name: n.name,
      etag: n.type === "file" ? String(n.versions.length) : null,
      sha1: last ? createHash("sha1").update(last.content).digest("hex") : null,
      size: last ? new TextEncoder().encode(last.content).byteLength : null,
      version_number: n.type === "file" ? n.versions.length : null,
      modified_at: last?.at ?? null,
      modified_by: by ? { id: by.id, name: by.name } : null,
    };
  };
  const put = (parent: string, name: string, content: string, by: string, at: string, ifMatch?: string) => {
    const existing = child(parent, name);
    if (existing && ifMatch !== undefined && ifMatch !== String(existing.versions.length)) {
      throw Object.assign(new Error(`stale etag ${ifMatch} for ${name}`), { name: "BoxStaleWriteError" });
    }
    const node = existing ?? { id: newId(), name, parent, type: "file" as const, versions: [] };
    node.versions.push({ id: newId(), content, by, at });
    nodes.set(node.id, node);
    return { entry: entry(node), created: !existing };
  };
  const pathOf = (n: Node): string => (n.parent === null || n.parent === rootId ? n.name : `${pathOf(nodes.get(n.parent)!)}/${n.name}`);
  const fileAt = (path: string) => [...nodes.values()].find((n) => n.type === "file" && pathOf(n) === path);
  const get = (id: string) => {
    const n = nodes.get(id);
    if (!n) throw Object.assign(new Error(`404 no item ${id}`), { status: 404 });
    return n;
  };
  const logged = <A extends unknown[], R>(method: string, f: (...a: A) => R) => async (...a: A): Promise<Awaited<R>> => {
    calls.push(method);
    const err = failures.get(method);
    if (err) throw err;
    return await f(...a);
  };

  for (const f of seed.files) {
    const cut = f.path.lastIndexOf("/");
    const parent = cut < 0 ? rootId : folder(rootId, f.path.slice(0, cut));
    for (const v of f.versions) put(parent, f.path.slice(cut + 1), v.content, v.by, v.at);
  }

  return {
    backend: "fake",
    calls,
    listed,
    idOf: (path) => fileAt(path)?.id,
    parentOf: (id) => nodes.get(id)?.parent ?? undefined,
    whoami: logged("whoami", () => ({ ...seed.agent })),
    findRoot: logged("findRoot", (root: BinderRoot) => (root === seed.root ? entry(nodes.get(rootId)!) : null)),
    list: logged("list", (id: string) => {
      const folderNode = get(id);
      listed.push(folderNode.id === rootId ? "" : pathOf(folderNode));
      return [...nodes.values()].filter((n) => n.parent === folderNode.id).map(entry);
    }),
    info: logged("info", (id: string) => entry(get(id))),
    readText: logged("readText", (id: string) => get(id).versions.at(-1)?.content ?? ""),
    ensureFolder: logged("ensureFolder", (parent: string, path: string) => folder(get(parent).id, path)),
    writeText: logged("writeText", (folderId: string, name: string, content: string, opts?: { ifMatch?: string }) =>
      put(get(folderId).id, name, content, seed.agent.id, clock().toISOString(), opts?.ifMatch),
    ),
    versions: logged("versions", (id: string) => {
      const n = get(id);
      const list: BoxVersionInfo[] = n.versions.map((v, i) => ({
        id: v.id,
        sha1: createHash("sha1").update(v.content).digest("hex"),
        size: new TextEncoder().encode(v.content).byteLength,
        modified_at: v.at,
        modified_by: users.has(v.by) ? { id: v.by, name: users.get(v.by)!.name } : null,
        current: i === n.versions.length - 1,
      }));
      return { versions: list.reverse(), history_available: true };
    }),
    tryDelete: logged("tryDelete", () => ({ status: 403, refused: true })),
    humanWrite(path, content, byUserId) {
      const cut = path.lastIndexOf("/");
      const parent = cut < 0 ? rootId : folder(rootId, path.slice(0, cut));
      return put(parent, path.slice(cut + 1), content, byUserId, clock().toISOString()).entry;
    },
    versionsOf: (path) => (fileAt(path)?.versions ?? []).map((v) => ({ content: v.content, by: v.by })),
    paths: () => [...nodes.values()].filter((n) => n.type === "file").map(pathOf).sort(),
    failNext(method, err) {
      failures.set(method, err);
    },
  };
}
