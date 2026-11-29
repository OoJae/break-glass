/**
 * The model shelf on the glass (BUILD_SPEC §4.5): off | push | registry-phase (demo only, I-30).
 *
 *   push            the door writes 16 MiB chunks to <root>/shelf/<path>.partNNNN, then sends shelf_ready with the
 *                   manifest. The glass joins each file into <root>/ollama/<path>, checks its size and sha256, chmods
 *                   it (an ELF program in the runtime always gets x: shelfMode), starts `ollama serve` and warms the
 *                   model with a 1-token chat.
 *   registry-phase  before the binder gate opens, while egress is still open: fetch the Ollama CPU runtime by plain
 *                   HTTPS (the pinned release archive, sha256-checked, only bin/ollama and the CPU libraries kept, with
 *                   no sudo and no install.sh), start `ollama serve`, pull the model from the registry. The door locks
 *                   egress once the status says loading|ready|failed, or after 150 s.
 *
 * `ollama serve` is a child of the glass on 127.0.0.1:11434, started through `setpriv --no-new-privs`, so it is hardened
 * even when the glass itself runs from an exec session; under the glass service it inherits NoNewPrivs 1 and CapEff 0.
 * Weights and the runtime are on disk (<root>/ollama); nothing here holds family text.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rm, symlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { createZstdDecompress } from "node:zlib";
import { chunkName, type GlassError, type ModelId, type ModelState, type ShelfBackend, type ShelfFile, type ShelfReady } from "../shared/contracts.ts";
import { localModel, warmModel, type GlassModel } from "./model.ts";

export const OLLAMA_HOST = "127.0.0.1:11434";
/** The registry-phase runtime: Ollama's own Linux release, pinned (MEASURED 2026-11-29: 1,649,689,331 B). */
export const OLLAMA_RELEASE = {
  version: "0.40.19",
  url: "https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst",
  sha256: "8eb99f9dd91c82f4c51a2c891415bfbdf07bd43f627d82514c47dfd613d2070f",
} as const;
const SERVER_START_MS = 30_000;
/** MEASURED 13.1 s on a fresh glass; the door locks egress at 150 s whatever happens, so nothing may wait longer. */
const RUNTIME_FETCH_MS = 120_000;
const PULL_MS = 150_000;

export interface Shelf {
  readonly state: ModelState;
  /** The model once it is ready, else null. */
  readonly model: GlassModel | null;
  /** registry-phase: runtime, server, pull. Resolves when the pull has settled (state loading or failed). */
  pull(): Promise<void>;
  /** push: shelf_ready arrived. Resolves when the files are joined and checked and the server is up (state loading or failed). */
  receive(ready: ShelfReady): Promise<void>;
  /** Load the model (1-token chat): state ready, or failed. */
  warm(): Promise<void>;
  stop(): Promise<void>;
}

/** What the shelf runs on (replaced in tests). */
export interface ShelfDeps {
  /** Start a long-running process; returns a handle to stop it. */
  spawn(argv: readonly string[], env: Record<string, string>): { kill(): void; exited: Promise<number> };
  fetch: typeof fetch;
  warm(id: ModelId): Promise<void>;
  model(id: ModelId): GlassModel;
}

export interface ShelfOptions {
  backend: ShelfBackend;
  modelId: ModelId;
  /** The disk root (PATHS.glass.root): chunks in <root>/shelf, the joined shelf in <root>/ollama. */
  root: string;
  /**
   * Called on every state change (the glass reports it in its status). With "failed" comes the status error:
   * model_sha_mismatch when a pushed file or the runtime archive failed its check, else model_failed.
   */
  onChange?: (state: ModelState, error?: GlassError) => void;
  /** The registry-phase runtime archive (default OLLAMA_RELEASE). */
  release?: { url: string; sha256: string };
  /** Progress and timings, one line each (no family text ever reaches the shelf). Default: stderr. */
  log?: (line: string) => void;
  deps?: Partial<ShelfDeps>;
}

export function createShelf(opts: ShelfOptions): Shelf {
  const deps: ShelfDeps = { spawn: spawnHardened, fetch: globalThis.fetch, warm: warmModel, model: (id) => localModel({ id }), ...opts.deps };
  const dirs = { shelf: join(opts.root, "shelf"), ollama: join(opts.root, "ollama") };
  let state: ModelState = opts.backend === "off" ? "off" : "waiting";
  let server: { kill(): void } | null = null;
  let model: GlassModel | null = null;
  const set = (s: ModelState, error?: GlassError) => {
    if (s === state) return;
    state = s;
    opts.onChange?.(s, error);
  };
  const log = opts.log ?? ((line: string) => console.error(`glass shelf: ${line}`));
  const failed = (err: unknown) => {
    log((err as Error).message);
    set("failed", err instanceof ShelfMismatchError ? "model_sha_mismatch" : "model_failed");
  };
  const timed = async <T>(what: string, f: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const v = await f();
    log(`${what} in ${Math.round(performance.now() - t0)} ms`);
    return v;
  };
  const serve = async (bin: string) => {
    const s = deps.spawn([bin, "serve"], serverEnv(dirs.ollama));
    server = s;
    await timed("ollama serve answered", () => waitForServer(deps.fetch, s.exited));
  };

  return {
    get state() {
      return state;
    },
    get model() {
      return state === "ready" ? model : null;
    },
    async pull() {
      if (opts.backend !== "registry-phase" || state !== "waiting") return;
      try {
        set("receiving");
        const bin = await timed("runtime fetched and checked", () => fetchRuntime(deps.fetch, join(dirs.ollama, "runtime"), opts.release));
        await serve(bin);
        await timed(`pulled ${opts.modelId}`, () => pullModel(deps.fetch, opts.modelId, () => set("verifying")));
        set("loading");
      } catch (err) {
        failed(err);
      }
    },
    async receive(ready) {
      if (opts.backend !== "push" || state !== "waiting" || ready.model_id !== opts.modelId) return;
      try {
        set("verifying");
        await timed(`joined and checked ${ready.files.length} shelf files`, () => joinShelf(ready.files, dirs.shelf, dirs.ollama));
        await serve(join(dirs.ollama, "runtime", "bin", "ollama"));
        set("loading");
      } catch (err) {
        failed(err);
      }
    },
    async warm() {
      if (state !== "loading") return;
      try {
        await timed(`warmed ${opts.modelId}`, () => deps.warm(opts.modelId));
        model = deps.model(opts.modelId);
        set("ready");
      } catch (err) {
        failed(err);
      }
    },
    async stop() {
      server?.kill();
      server = null;
    },
  };
}

/** OLLAMA_MODELS is the joined shelf's models/ directory; HOME is under the shelf too (ollama writes a key there). */
function serverEnv(ollamaDir: string): Record<string, string> {
  return {
    OLLAMA_HOST,
    OLLAMA_MODELS: join(ollamaDir, "models"),
    OLLAMA_KEEP_ALIVE: "5m",
    HOME: join(ollamaDir, "home"),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
}

function spawnHardened(argv: readonly string[], env: Record<string, string>) {
  const p = Bun.spawn(["setpriv", "--no-new-privs", ...argv], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return { kill: () => p.kill(), exited: p.exited };
}

async function waitForServer(f: typeof fetch, exited: Promise<number>): Promise<void> {
  let gone: number | null = null;
  void exited.then((code) => (gone = code));
  const until = performance.now() + SERVER_START_MS;
  while (performance.now() < until) {
    if (gone !== null) throw new Error(`ollama serve exited (${gone}) before it answered`);
    const ok = await f(`http://${OLLAMA_HOST}/api/version`).then((r) => r.ok, () => false);
    if (ok) return;
    await Bun.sleep(200);
  }
  throw new Error(`ollama serve did not answer within ${SERVER_START_MS} ms`);
}

/** POST /api/pull, streaming progress. `verifying` is called when Ollama checks the digest. */
export async function pullModel(f: typeof fetch, id: ModelId, verifying: () => void): Promise<void> {
  const res = await f(`http://${OLLAMA_HOST}/api/pull`, { method: "POST", body: JSON.stringify({ model: id, stream: true }), signal: AbortSignal.timeout(PULL_MS) });
  if (!res.ok || !res.body) throw new Error(`pull ${id}: HTTP ${res.status}`);
  let last = "";
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of webChunks(res.body)) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const p = JSON.parse(line) as { status?: string; error?: string };
      if (p.error) throw new Error(`pull ${id}: ${p.error}`);
      last = p.status ?? last;
      if (last.startsWith("verifying")) verifying();
    }
  }
  if (last !== "success") throw new Error(`pull ${id} ended with "${last}"`);
}

// ---------------------------------------------------------------------------------------------
// push: join, check, chmod
// ---------------------------------------------------------------------------------------------

/** Join each manifest file from its chunks, check bytes and sha256, chmod it (shelfMode), then delete its chunks. */
export async function joinShelf(files: readonly ShelfFile[], shelfDir: string, ollamaDir: string): Promise<void> {
  for (const file of files) {
    const dest = safeJoin(ollamaDir, file.path);
    await mkdir(dirname(dest), { recursive: true });
    const hash = createHash("sha256");
    let bytes = 0;
    let head: Uint8Array = new Uint8Array(0);
    const out = await open(dest, "w", 0o600);
    try {
      for (let i = 0; i < file.chunks; i++) {
        const chunk = await readFile(safeJoin(shelfDir, chunkName(file.path, i)));
        hash.update(chunk);
        bytes += chunk.byteLength;
        if (i === 0) head = chunk.subarray(0, ELF_HEAD_BYTES);
        await writeAll(out, chunk);
      }
    } finally {
      await out.close();
    }
    const sha = hash.digest("hex");
    if (bytes !== file.bytes || sha !== file.sha256) {
      await rm(dest, { force: true });
      throw new ShelfMismatchError(`${file.path}: ${bytes} B with sha256 ${sha}, expected ${file.bytes} B with ${file.sha256}`);
    }
    await chmod(dest, shelfMode(file, head));
    for (let i = 0; i < file.chunks; i++) await rm(safeJoin(shelfDir, chunkName(file.path, i)), { force: true });
  }
}

/** A write may be short: loop until the whole chunk is on disk (the sha256 is of the chunks read, so this must hold). */
async function writeAll(out: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let at = 0; at < chunk.byteLength; ) {
    const { bytesWritten } = await out.write(chunk, at, chunk.byteLength - at);
    if (bytesWritten <= 0) throw new Error(`a shelf write made no progress at byte ${at}`);
    at += bytesWritten;
  }
}

/** Enough of a file's start to read its ELF header and program headers. */
const ELF_HEAD_BYTES = 64 * 1024;

/**
 * The mode a joined file gets: the manifest's, except that an ELF program under runtime/ is always executable (x
 * wherever r is set). Ollama 0.40.19 runs every model in a separate runtime/lib/ollama/llama-server process. W5's
 * `shelf build` writes 0644 for every file but bin/ollama, and with that mode `ollama serve` still answers /api/version
 * but every chat fails: HTTP 500 "error starting llama-server: fork/exec …/llama-server: permission denied" (MEASURED on
 * hg-dev 14:40 UTC with the shelf's layout and modes; 0755 → 200). The content is already checked by its sha256, so
 * this only lets the runtime run what the door sent. A model blob is never made executable.
 */
export function shelfMode(file: Pick<ShelfFile, "path" | "mode">, head: Uint8Array): number {
  const mode = Number.parseInt(file.mode, 8);
  return file.path.startsWith("runtime/") && isElfProgram(head) ? mode | ((mode & 0o444) >> 2) : mode;
}

/** An ELF executable: type EXEC, or DYN with a PT_INTERP program header (a PIE program; a shared library has none). */
export function isElfProgram(b: Uint8Array): boolean {
  if (b.byteLength < 52 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) return false;
  const wide = b[4] === 2;
  const le = b[5] === 1;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = v.getUint16(16, le);
  if (type === 2) return true;
  if (type !== 3 || (wide && b.byteLength < 64)) return false;
  const phoff = wide ? Number(v.getBigUint64(32, le)) : v.getUint32(28, le);
  const size = v.getUint16(wide ? 54 : 42, le);
  const count = v.getUint16(wide ? 56 : 44, le);
  for (let i = 0; i < count; i++) {
    const at = phoff + i * size;
    if (at + 4 > b.byteLength) return false;
    if (v.getUint32(at, le) === 3) return true;
  }
  return false;
}

export class ShelfMismatchError extends Error {
  override name = "ShelfMismatchError";
}

/** A manifest path under a directory. The schema allows "." and ".." segments, so they are refused here. */
function safeJoin(dir: string, rel: string): string {
  if (rel.startsWith("/") || rel.split("/").some((s) => s === "" || s === "." || s === "..")) throw new ShelfMismatchError(`unsafe shelf path ${JSON.stringify(rel)}`);
  return join(dir, rel);
}

// ---------------------------------------------------------------------------------------------
// registry-phase: the CPU runtime with no sudo
// ---------------------------------------------------------------------------------------------

/** Archive members kept: the binary, and the libraries directly in lib/ollama/ (GPU backends live in subfolders). */
export function keepRuntimeMember(path: string): boolean {
  const p = path.replace(/^\.\//, "");
  return p === "bin/ollama" || /^lib\/ollama\/[^/]+$/.test(p);
}

/**
 * Download the pinned release archive, check its sha256 while streaming it through zstd and tar, and write only the
 * kept members under `dest`. Returns the path of bin/ollama. On any mismatch, nothing is left under `dest`.
 */
export async function fetchRuntime(f: typeof fetch, dest: string, release: { url: string; sha256: string } = OLLAMA_RELEASE): Promise<string> {
  const res = await f(release.url, { redirect: "follow", signal: AbortSignal.timeout(RUNTIME_FETCH_MS) });
  if (!res.ok || !res.body) throw new Error(`Ollama release: HTTP ${res.status}`);
  const hash = createHash("sha256");
  const tapped = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        hash.update(chunk);
        c.enqueue(chunk);
      },
    }),
  );
  await rm(dest, { recursive: true, force: true });
  const zstd = createZstdDecompress();
  const feed = (async () => {
    for await (const c of webChunks(tapped)) if (!zstd.write(c)) await once(zstd, "drain");
    zstd.end();
  })().catch((err: unknown) => zstd.destroy(err as Error));
  try {
    await extractTar(zstd, dest, keepRuntimeMember);
    await feed;
    const sha = hash.digest("hex");
    if (sha !== release.sha256) throw new ShelfMismatchError(`Ollama release sha256 ${sha}, expected ${release.sha256}`);
  } catch (err) {
    await rm(dest, { recursive: true, force: true });
    throw err;
  }
  return join(dest, "bin", "ollama");
}

/**
 * A streaming tar reader (ustar, GNU long names, pax path): regular files and symlinks for which `keep(path)` is true
 * are written under `dest`; everything else is skipped without being held in memory.
 */
export async function extractTar(input: AsyncIterable<Uint8Array>, dest: string, keep: (path: string) => boolean): Promise<string[]> {
  const written: string[] = [];
  let buf: Uint8Array = new Uint8Array(0);
  const it = input[Symbol.asyncIterator]();
  let ended = false;
  const fill = async (n: number): Promise<boolean> => {
    while (buf.byteLength < n && !ended) {
      const r = await it.next();
      if (r.done) ended = true;
      else buf = concat(buf, r.value);
    }
    return buf.byteLength >= n;
  };
  const take = (n: number): Uint8Array => {
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
  /** Stream `size` bytes to `sink` (or drop them), then the padding to 512. */
  const body = async (size: number, sink: ((b: Uint8Array) => Promise<void>) | null): Promise<void> => {
    let left = size;
    while (left > 0) {
      if (!(await fill(1))) throw new Error("tar: truncated archive");
      const part = take(Math.min(left, buf.byteLength));
      left -= part.byteLength;
      if (sink) await sink(part);
    }
    const pad = (512 - (size % 512)) % 512;
    if (!(await fill(pad))) throw new Error("tar: truncated archive");
    take(pad);
  };
  const text = (b: Uint8Array) => new TextDecoder().decode(b.subarray(0, b.indexOf(0) < 0 ? b.byteLength : b.indexOf(0)));
  let longName: string | null = null;
  for (;;) {
    if (!(await fill(512))) break;
    const h = take(512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h.subarray(124, 136));
    const type = String.fromCharCode(h[156]!);
    if (type === "L" || type === "x") {
      const chunks: Uint8Array[] = [];
      await body(size, async (b) => void chunks.push(b.slice()));
      const data = text(concat(...chunks));
      longName = type === "L" ? data : (/(?:^|\n)\d+ path=([^\n]*)\n/.exec(data)?.[1] ?? longName);
      continue;
    }
    const prefix = text(h.subarray(345, 500));
    const path = (longName ?? (prefix ? `${prefix}/${text(h.subarray(0, 100))}` : text(h.subarray(0, 100)))).replace(/^\.\//, "");
    longName = null;
    const wanted = (type === "0" || type === "\0" || type === "2") && keep(path) && !path.split("/").some((s) => s === ".." || s === "");
    if (!wanted) {
      await body(size, null);
      continue;
    }
    const target = join(dest, path);
    await mkdir(dirname(target), { recursive: true });
    if (type === "2") {
      const link = text(h.subarray(157, 257));
      if (link.startsWith("/") || link.includes("..")) throw new ShelfMismatchError(`tar: ${path} links outside the runtime (${link})`);
      await body(size, null);
      await symlink(link, target);
    } else {
      const out = await open(target, "w", octal(h.subarray(100, 108)) & 0o755);
      try {
        await body(size, async (b) => void (await out.write(b)));
      } finally {
        await out.close();
      }
    }
    written.push(path);
  }
  return written;
}

async function* webChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  for (;;) {
    const r = await reader.read();
    if (r.done) return;
    yield r.value;
  }
}

function octal(b: Uint8Array): number {
  const s = new TextDecoder().decode(b).replace(/\0.*$/s, "").trim();
  return s ? Number.parseInt(s, 8) : 0;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
