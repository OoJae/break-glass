/**
 * Every Box write the glass makes goes through this guard (I-17): only agent-owned paths (agentMayWrite()), and only
 * this incident's own Incidents/<id>/ and Drills/<id>/ folders. Human files (README, plan.md, medical/**, anything
 * else) are refused before any Box call, so they keep exactly the versions the family made.
 *
 * meteredBox() counts what the glass reads and writes, for the status record (GlassStatus.box).
 */
import { classifyBinderPath, type BoxEntry, type BoxPort } from "../shared/contracts.ts";

export class WriteRefusedError extends Error {
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`refusing to write ${JSON.stringify(path)}: ${reason}`);
    this.name = "WriteRefusedError";
    this.path = path;
  }
}

/** Why the glass of `incidentId` may not write `rel` (binder-relative), or null when it may. */
export function writeRefusal(rel: string, incidentId: string): string | null {
  if (rel.startsWith("/") || rel.split("/").some((s) => s === "" || s === "." || s === "..")) return "not a plain binder-relative path";
  const info = classifyBinderPath(rel);
  if (info.owner !== "agent") return `${info.kind} files belong to the family`;
  if (info.incident_id !== undefined && info.incident_id !== incidentId) return `it belongs to incident ${info.incident_id}, not ${incidentId}`;
  return null;
}

export interface BoxMeter {
  readonly reads: number;
  readonly writes: number;
  readonly bytesOut: number;
}

/** A BoxPort that counts calls: reads (every lookup and download) and writes (with the bytes uploaded). */
export function meteredBox(box: BoxPort): { box: BoxPort; meter: BoxMeter } {
  const m = { reads: 0, writes: 0, bytesOut: 0 };
  const read = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => (...a: A) => {
    m.reads++;
    return f(...a);
  };
  const metered: BoxPort = {
    backend: box.backend,
    whoami: read(() => box.whoami()),
    findRoot: read((root) => box.findRoot(root)),
    list: read((id) => box.list(id)),
    info: read((id) => box.info(id)),
    readText: read((id) => box.readText(id)),
    versions: read((id) => box.versions(id)),
    ensureFolder: (parentId, path) => box.ensureFolder(parentId, path),
    async writeText(folderId, name, content, opts) {
      const r = await box.writeText(folderId, name, content, opts);
      m.writes++;
      m.bytesOut += new TextEncoder().encode(content).byteLength;
      return r;
    },
    tryDelete: (id) => box.tryDelete(id),
  };
  return { box: metered, meter: m };
}

export interface GuardedWriter {
  /** Write an agent-owned file (a new version if it exists). Throws WriteRefusedError for any other path. */
  write(rel: string, content: string): Promise<BoxEntry>;
  /** Binder-relative paths written so far, in order. */
  readonly written: readonly string[];
  /** Box ids of the files written so far (a new version keeps its file's id). */
  readonly writtenIds: ReadonlySet<string>;
}

export function guardedWriter(box: BoxPort, opts: { rootId: string; incidentId: string }): GuardedWriter {
  const folders = new Map<string, Promise<string>>();
  const written: string[] = [];
  const writtenIds = new Set<string>();
  const folderId = (dir: string): Promise<string> => {
    let id = folders.get(dir);
    if (!id) {
      id = box.ensureFolder(opts.rootId, dir);
      folders.set(dir, id);
      id.catch(() => folders.delete(dir));
    }
    return id;
  };
  return {
    written,
    writtenIds,
    async write(rel, content) {
      const why = writeRefusal(rel, opts.incidentId);
      if (why) throw new WriteRefusedError(rel, why);
      const cut = rel.lastIndexOf("/");
      const parent = cut < 0 ? opts.rootId : await folderId(rel.slice(0, cut));
      const { entry } = await box.writeText(parent, rel.slice(cut + 1), content);
      written.push(rel);
      writtenIds.add(entry.id);
      return entry;
    },
  };
}
