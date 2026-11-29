/**
 * The shelf builder that runs ON bg-door, inside `shelf build --prod`'s egress window (bundled as dist/shelf.js:
 * bg-door has no npm). It fetches the pinned Ollama CPU runtime and the pinned qwen3:4b-instruct manifest and blobs,
 * checks every size and sha256, lays them out the way the glass joins them (runtime/bin/ollama, runtime/lib/ollama/…,
 * models/manifests/…, models/blobs/sha256-…), writes manifest.json (V.shelfManifest, embed_model null) and only then
 * swaps the new shelf in. It writes its progress and result to a status file, which the laptop polls.
 *
 *   bun run shelf.js <shelf dir> <status file>
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createZstdDecompress } from "node:zlib";
import { chunkCount, V, type ShelfFile, type ShelfManifest } from "../shared/contracts.ts";
import { BLOB_URL, MANIFEST_ACCEPT, MODEL_ID, MODEL_MANIFEST, OLLAMA_VERSION, RUNTIME_RELEASE, RUNTIME_TAR_EXCLUDES } from "./shelf-pins.ts";

export interface Pinned {
  url: string;
  sha256: string;
  bytes?: number;
}
export interface ShelfSources {
  release: Pinned;
  manifest: Pinned & { path: string };
  blobUrl: (digest: string) => string;
  fetch?: typeof fetch;
}
export const PINNED_SOURCES: ShelfSources = { release: RUNTIME_RELEASE, manifest: MODEL_MANIFEST, blobUrl: BLOB_URL };

const hex = (digest: string) => digest.replace(/^sha256:/, "");

/** Stream `url` to `dest`, hashing as it goes. Throws (and removes `dest`) unless size and sha256 match the pin. */
export async function download(f: typeof fetch, pin: Pinned, dest: string, headers: Record<string, string> = {}): Promise<void> {
  const res = await f(pin.url, { redirect: "follow", headers });
  if (!res.ok || !res.body) throw new Error(`GET ${pin.url}: HTTP ${res.status}`);
  await mkdir(dirname(dest), { recursive: true });
  const hash = createHash("sha256");
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      bytes += chunk.byteLength;
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), tap, createWriteStream(dest));
  const sha = hash.digest("hex");
  if (sha !== pin.sha256 || (pin.bytes !== undefined && bytes !== pin.bytes)) {
    await rm(dest, { force: true });
    throw new Error(`${pin.url}: ${bytes} B sha256 ${sha}, pinned ${pin.bytes ?? "?"} B ${pin.sha256}`);
  }
}

/** Unpack a .tar.zst into `dest`, keeping bin/ollama and lib/ollama/<file> only (GNU or BSD tar reads the stream). */
export async function extractRuntime(archive: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  const tar = spawn("tar", ["-x", "-C", dest, ...RUNTIME_TAR_EXCLUDES.map((p) => `--exclude=${p}`), "-f", "-"], { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  tar.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number>((resolve) => tar.on("close", (code) => resolve(code ?? 1)));
  await pipeline(createReadStream(archive), createZstdDecompress(), tar.stdin);
  const code = await exited;
  if (code !== 0) throw new Error(`tar exited ${code}: ${err.trim().slice(0, 200)}`);
}

/** Every regular file and symlink under `dir`, relative to it. */
async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p, base)));
    else if (e.isFile() || e.isSymbolicLink()) out.push(relative(base, p));
  }
  return out;
}

/** fs/write can only push regular files, so each symlink becomes a copy of its target (a dangling one is dropped). */
export async function dereference(dir: string): Promise<void> {
  for (const rel of await walk(dir)) {
    const p = join(dir, rel);
    if (!(await lstat(p)).isSymbolicLink()) continue;
    const target = await realpath(p).catch(() => null);
    await rm(p, { force: true });
    if (target && (await stat(target)).isFile()) await copyFile(target, p);
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * The manifest's files. A runtime file keeps the archive's executable bit (bin/ollama, and lib/ollama/llama-server,
 * the runner Ollama 0.40.19 starts for every model: as 0644 every chat failed with "fork/exec … permission denied",
 * MEASURED by W2 at 14:40 UTC). Everything else is read only (0644). Known sha256s (the blobs) are not hashed again.
 */
export async function shelfFiles(dir: string, known: ReadonlyMap<string, string>): Promise<ShelfFile[]> {
  const files: ShelfFile[] = [];
  for (const path of await walk(dir)) {
    if (path === "manifest.json") continue;
    const st = await stat(join(dir, path));
    const bytes = st.size;
    const mode = path.startsWith("runtime/") && (st.mode & 0o111) !== 0 ? "0755" : "0644";
    files.push({ path, sha256: known.get(path) ?? (await sha256File(join(dir, path))), bytes, chunks: chunkCount(bytes), mode });
    await chmod(join(dir, path), Number.parseInt(mode, 8));
  }
  return files;
}

export function shelfManifest(files: ShelfFile[], now: Date): ShelfManifest {
  return V.shelfManifest.parse({ v: 1, model_id: MODEL_ID, embed_model: null, ollama_version: OLLAMA_VERSION, files, total_bytes: files.reduce((n, f) => n + f.bytes, 0), created_at: now.toISOString() });
}

/** Fetch, check and lay out the whole shelf in <shelf>.next, then swap it in. Returns the manifest written. */
export async function buildShelf(shelf: string, src: ShelfSources = PINNED_SOURCES, progress: (step: string) => Promise<void> = async () => {}): Promise<ShelfManifest> {
  const f = src.fetch ?? fetch;
  const next = `${shelf}.next`;
  await rm(next, { recursive: true, force: true });
  await progress("runtime: download");
  const archive = join(dirname(shelf), "ollama-runtime.tar.zst");
  await download(f, src.release, archive);
  await progress("runtime: unpack");
  await extractRuntime(archive, join(next, "runtime"));
  await rm(archive, { force: true });
  await dereference(join(next, "runtime"));
  await progress("model: manifest");
  const manifestPath = join(next, src.manifest.path);
  await download(f, src.manifest, manifestPath, { accept: MANIFEST_ACCEPT });
  const m = JSON.parse(await readFile(manifestPath, "utf8")) as { config?: { digest: string; size: number }; layers?: Array<{ digest: string; size: number }> };
  const blobs = [...(m.config ? [m.config] : []), ...(m.layers ?? [])];
  if (blobs.length === 0) throw new Error("the model manifest lists no blobs");
  const known = new Map<string, string>();
  for (const b of blobs) {
    const path = `models/blobs/sha256-${hex(b.digest)}`;
    await progress(`model: ${path} (${b.size} B)`);
    await download(f, { url: src.blobUrl(b.digest), sha256: hex(b.digest), bytes: b.size }, join(next, path));
    known.set(path, hex(b.digest));
  }
  await progress("manifest.json");
  const manifest = shelfManifest(await shelfFiles(next, known), new Date());
  await writeFile(join(next, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await rm(`${shelf}.prev`, { recursive: true, force: true });
  await rename(shelf, `${shelf}.prev`).catch(() => undefined);
  await rename(next, shelf);
  await rm(`${shelf}.prev`, { recursive: true, force: true });
  return manifest;
}

export interface ShelfStatus {
  state: "running" | "done" | "failed";
  step: string;
  at: string;
  ms: number;
  total_bytes?: number;
  files?: number;
  error?: string;
}

if (import.meta.main) {
  const [shelf, statusPath] = Bun.argv.slice(2);
  if (!shelf || !statusPath) {
    console.error("usage: bun run shelf.js <shelf dir> <status file>");
    process.exit(2);
  }
  const t0 = performance.now();
  const status = (s: Omit<ShelfStatus, "at" | "ms">) => writeFile(statusPath, `${JSON.stringify({ ...s, at: new Date().toISOString(), ms: Math.round(performance.now() - t0) })}\n`);
  try {
    const m = await buildShelf(shelf, PINNED_SOURCES, (step) => status({ state: "running", step }));
    await status({ state: "done", step: "done", total_bytes: m.total_bytes, files: m.files.length });
  } catch (e) {
    await status({ state: "failed", step: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    process.exit(1);
  }
}
