/**
 * The one airlock reader and writer (BUILD_SPEC §3.2). The door's courier (W1), the glass (W2) and the desk (W3) all use
 * this module instead of hand-rolled code, because three copies of a file protocol drift. Owner: the architect.
 *
 * Writer (createOutbox): validates every envelope before writing, allocates the next seq, writes "<name>.tmp", renames it,
 * and only then starts the next file. Writes are serialized per outbox, so a directory listing is always a gapless prefix
 * of the writer's sequence. The writer's epoch is time-ordered (newEpoch()), so after a restart, a redeploy or a golden
 * restore the new files sort after the old ones.
 *
 * Reader (createInbox): lists the directory, takes names after its cursor in (epoch, seq) order, stops at a gap inside an
 * epoch (a missing seq is skipped only after gapTimeoutMs, and reported), and returns each file's bytes, sha256 and
 * parseEnvelope() result. It never deletes. The caller persists cursor() (the door keeps it in ops.db).
 *
 * Filesystems: any SpriteFs. nodeFs() is the local disk (the glass's own /dev/shm/bg, the desk's own tree, tests);
 * W1's fleetFs() is a directory on another Sprite through the Sprites REST API; memFs() is for tests.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename as fsRename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CURSOR_START,
  DIRECTION_FROM,
  compareCursor,
  envelopeFileName,
  maxEnvelopeBytes,
  newEpoch,
  parseEnvelope,
  parseEnvelopeFileName,
  validateEnvelope,
  type AnyEnvelope,
  type BodiesByDirection,
  type Checked,
  type Cursor,
  type Direction,
  type FsEntry,
  type KindOf,
  type SpriteFs,
} from "./contracts.ts";

// ---------------------------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------------------------

/** A body that fails its envelope schema is never written. */
export class AirlockWriteError extends Error {
  readonly kind: string;
  readonly issues: readonly string[];
  constructor(kind: string, issues: readonly string[]) {
    super(`airlock: refusing to write ${kind}: ${issues.slice(0, 3).join("; ")}${issues.length > 3 ? ` (+${issues.length - 3} more)` : ""}`);
    this.name = "AirlockWriteError";
    this.kind = kind;
    this.issues = issues;
  }
}

export interface OutboxOptions<D extends Direction> {
  fs: SpriteFs;
  dir: string;
  direction: D;
  /** Default: newEpoch() when the outbox is created. Pass a fixed one only in tests. */
  epoch?: string;
  now?: () => Date;
}
export interface Outbox<D extends Direction> {
  readonly epoch: string;
  readonly direction: D;
  /** Files published by this outbox so far. */
  readonly written: number;
  /** The last seq published (0 before the first). */
  readonly seq: number;
  /** Validate, then write <name>.tmp and rename it. One at a time per outbox, in call order. */
  write<K extends KindOf<D>>(kind: K, incidentId: string | null, body: BodiesByDirection[D][K]): Promise<{ name: string; seq: number; bytes: number }>;
}

export async function createOutbox<D extends Direction>(opts: OutboxOptions<D>): Promise<Outbox<D>> {
  const epoch = opts.epoch ?? newEpoch();
  const now = opts.now ?? (() => new Date());
  const from = DIRECTION_FROM[opts.direction];
  // A writer restarted with the same epoch continues after the highest seq it already published.
  let seq = 0;
  for (const e of await opts.fs.list(opts.dir)) {
    const n = parseEnvelopeFileName(e.name);
    if (n && n.epoch === epoch && n.seq > seq) seq = n.seq;
  }
  let written = 0;
  let chain: Promise<unknown> = Promise.resolve();
  return {
    epoch,
    direction: opts.direction,
    get written() {
      return written;
    },
    get seq() {
      return seq;
    },
    write(kind, incidentId, body) {
      const run = async () => {
        const next = seq + 1;
        const env = { v: 1, epoch, seq: next, kind, incident_id: incidentId, from, at: now().toISOString(), body };
        const check = validateEnvelope(opts.direction, env);
        if (!check.ok) throw new AirlockWriteError(kind, check.issues);
        const data = JSON.stringify(env);
        const bytes = new TextEncoder().encode(data).byteLength;
        const limit = maxEnvelopeBytes(opts.direction, kind);
        if (bytes > limit) throw new AirlockWriteError(kind, [`envelope is ${bytes} bytes; the limit is ${limit}`]);
        const name = envelopeFileName(epoch, next, kind);
        const path = `${opts.dir}/${name}`;
        await opts.fs.write(`${path}.tmp`, data);
        await opts.fs.rename(`${path}.tmp`, path);
        seq = next;
        written++;
        return { name, seq: next, bytes };
      };
      const p = chain.then(run, run);
      chain = p.catch(() => undefined);
      return p;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------------------------

export interface InboxItem<D extends Direction> {
  name: string;
  epoch: string;
  seq: number;
  kind: string;
  bytes: number;
  /** sha256 of the file's bytes (the byte ledger's sha256 column). */
  sha256: string;
  /** parseEnvelope(): the courier forwards on ok, quarantines otherwise. */
  result: Checked<AnyEnvelope<D>>;
}
export interface InboxGap {
  epoch: string;
  seq: number;
  /** "timeout": the missing file never appeared within gapTimeoutMs. "vanished": it was listed but could not be read. */
  reason: "timeout" | "vanished";
}
export interface InboxOptions<D extends Direction> {
  fs: SpriteFs;
  dir: string;
  direction: D;
  /** Resume from here (persisted by the caller). Default: the start. */
  cursor?: Cursor;
  /** A missing seq inside an epoch is skipped after this long. Default 10 000 ms. */
  gapTimeoutMs?: number;
  /** At most this many files per poll. Default 50. */
  maxPerPoll?: number;
  nowMs?: () => number;
}
export interface Inbox<D extends Direction> {
  poll(): Promise<{ items: InboxItem<D>[]; gaps: InboxGap[] }>;
  cursor(): Cursor;
}

export function createInbox<D extends Direction>(opts: InboxOptions<D>): Inbox<D> {
  let cursor: Cursor = { ...(opts.cursor ?? CURSOR_START) };
  const gapTimeoutMs = opts.gapTimeoutMs ?? 10_000;
  const maxPerPoll = opts.maxPerPoll ?? 50;
  const nowMs = opts.nowMs ?? Date.now;
  const missingSince = new Map<string, number>();
  return {
    cursor: () => ({ ...cursor }),
    async poll() {
      const items: InboxItem<D>[] = [];
      const gaps: InboxGap[] = [];
      const files = (await opts.fs.list(opts.dir))
        .flatMap((e) => {
          const n = e.isDir ? null : parseEnvelopeFileName(e.name);
          return n ? [{ ...n, name: e.name }] : [];
        })
        .filter((f) => compareCursor(f, cursor) > 0)
        .sort((a, b) => compareCursor(a, b));
      for (const f of files) {
        if (items.length >= maxPerPoll) break;
        const expected = f.epoch === cursor.epoch ? cursor.seq + 1 : 1;
        if (f.seq > expected) {
          // A gap before f: wait for the missing file, then skip it (and any others up to f) once it is old enough.
          const key = `${f.epoch}:${expected}`;
          const since = missingSince.get(key) ?? nowMs();
          missingSince.set(key, since);
          if (nowMs() - since < gapTimeoutMs) break;
          for (let s = expected; s < f.seq; s++) gaps.push({ epoch: f.epoch, seq: s, reason: "timeout" });
          missingSince.delete(key);
        }
        const data = await opts.fs.read(`${opts.dir}/${f.name}`);
        cursor = { epoch: f.epoch, seq: f.seq };
        if (data === null) {
          gaps.push({ epoch: f.epoch, seq: f.seq, reason: "vanished" });
          continue;
        }
        items.push({
          name: f.name,
          epoch: f.epoch,
          seq: f.seq,
          kind: f.kind,
          bytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
          result: parseEnvelope(opts.direction, data, f.name),
        });
      }
      return { items, gaps };
    },
  };
}

/** Delete this writer's own published files older than keepMs (by modTime). Readers never delete. Returns how many. */
export async function pruneOutbox(fs: SpriteFs, dir: string, keepMs: number, nowMs: number = Date.now()): Promise<number> {
  let n = 0;
  for (const e of await fs.list(dir)) {
    if (e.isDir || !parseEnvelopeFileName(e.name)) continue;
    const t = Date.parse(e.modTime);
    if (Number.isFinite(t) && nowMs - t > keepMs) {
      await fs.remove(`${dir}/${e.name}`);
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// Filesystems
// ---------------------------------------------------------------------------------------------

const isMissing = (err: unknown) => (err as { code?: string } | null)?.code === "ENOENT";

/** The local disk (node:fs). W1's fleet.ts localFs() re-exports this. A missing directory lists as []. */
export function nodeFs(): SpriteFs {
  return {
    where: "local",
    async list(dir) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (err) {
        if (isMissing(err)) return [];
        throw err;
      }
      const out: FsEntry[] = [];
      for (const name of names.sort()) {
        const path = join(dir, name);
        try {
          const s = await stat(path);
          out.push({ name, path, size: s.size, isDir: s.isDirectory(), modTime: s.mtime.toISOString() });
        } catch (err) {
          if (!isMissing(err)) throw err; // renamed or removed between readdir and stat
        }
      }
      return out;
    },
    async read(path) {
      try {
        return new Uint8Array(await readFile(path));
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },
    async write(path, data, opts) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data, { mode: opts?.mode ? Number.parseInt(opts.mode, 8) : 0o644 });
    },
    async rename(from, to) {
      await fsRename(from, to);
    },
    async remove(path, opts) {
      await rm(path, { recursive: opts?.recursive ?? false, force: true });
    },
  };
}

/** An in-memory SpriteFs for tests. `files` is exposed so a test can drop, corrupt or reorder files. */
export function memFs(clock: () => Date = () => new Date()): SpriteFs & { files: Map<string, { data: Uint8Array; modTime: string }> } {
  const files = new Map<string, { data: Uint8Array; modTime: string }>();
  const enc = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : new Uint8Array(d));
  return {
    where: "memory",
    files,
    async list(dir) {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const out: FsEntry[] = [];
      for (const [path, f] of files) {
        if (!path.startsWith(prefix) || path.slice(prefix.length).includes("/")) continue;
        out.push({ name: path.slice(prefix.length), path, size: f.data.byteLength, isDir: false, modTime: f.modTime });
      }
      return out.sort((a, b) => (a.name < b.name ? -1 : 1));
    },
    async read(path) {
      const f = files.get(path);
      return f ? new Uint8Array(f.data) : null;
    },
    async write(path, data) {
      files.set(path, { data: enc(data), modTime: clock().toISOString() });
    },
    async rename(from, to) {
      const f = files.get(from);
      if (!f) throw Object.assign(new Error(`ENOENT: ${from}`), { code: "ENOENT" });
      files.delete(from);
      files.set(to, f);
    },
    async remove(path, opts) {
      files.delete(path);
      if (opts?.recursive) for (const p of [...files.keys()]) if (p.startsWith(`${path}/`)) files.delete(p);
    },
  };
}
