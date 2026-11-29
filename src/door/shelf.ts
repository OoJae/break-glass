/**
 * The shelf push (BUILD_SPEC §4.5 "push", D34): the door copies the model shelf that W5's `shelf build` left in
 * PATHS.door.shelf to a glass, in exact CHUNK_BYTES chunks at <PATHS.glass.shelf>/<path>.partNNNN, with
 * SHELF_PUSH_STREAMS writes in flight (MEASURED from bg-door: 8 streams 38.6 MB/s, 4 streams 19.9 MB/s), then hands
 * the glass the manifest as glass_in.shelf_ready. The glass joins the chunks and checks every sha256; the door only
 * reports progress. A chunk read from disk is never held for more than one write.
 */
import { join } from "node:path";
import { CHUNK_BYTES, PATHS, SHELF_PUSH_STREAMS, V, chunkCount, chunkName, type Fleet, type ShelfManifest, type ShelfReady } from "../shared/contracts.ts";

export interface ShelfProgress {
  chunks_done: number;
  chunks_total: number;
  bytes: number;
}

export interface PushResult extends ShelfProgress {
  ms: number;
  ready: ShelfReady;
}

/** manifest.json of a shelf directory, checked with V.shelfManifest. */
export async function readManifest(shelfDir: string): Promise<ShelfManifest> {
  const checked = V.shelfManifest.check(JSON.parse(await Bun.file(join(shelfDir, "manifest.json")).text()));
  if (!checked.ok) throw new Error(`${shelfDir}/manifest.json: ${checked.issues.slice(0, 3).join("; ")}`);
  return checked.value;
}

/** Run `tasks` with at most `limit` in flight; the first failure stops new starts and is thrown. */
async function pool<T>(tasks: readonly T[], limit: number, run: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && next < tasks.length) {
      const t = tasks[next++]!;
      try {
        await run(t);
      } catch (err) {
        failed ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  if (failed !== null) throw failed;
}

export async function pushShelf(o: {
  fleet: Fleet;
  sprite: string;
  shelfDir: string;
  manifest: ShelfManifest;
  streams?: number;
  /** Tests use small chunks; the glass and the real shelf use CHUNK_BYTES. */
  chunkBytes?: number;
  onProgress?: (p: ShelfProgress) => void;
  now?: () => number;
}): Promise<PushResult> {
  const size = o.chunkBytes ?? CHUNK_BYTES;
  const count = (bytes: number) => (size === CHUNK_BYTES ? chunkCount(bytes) : bytes === 0 ? 0 : Math.ceil(bytes / size));
  const tasks = o.manifest.files.flatMap((f) => Array.from({ length: count(f.bytes) }, (_, i) => ({ file: f, i })));
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  const progress: ShelfProgress = { chunks_done: 0, chunks_total: tasks.length, bytes: 0 };
  await pool(tasks, o.streams ?? SHELF_PUSH_STREAMS, async ({ file, i }) => {
    const bytes = new Uint8Array(await Bun.file(join(o.shelfDir, file.path)).slice(i * size, (i + 1) * size).arrayBuffer());
    await o.fleet.writeFile(o.sprite, `${PATHS.glass.shelf}/${chunkName(file.path, i)}`, bytes, { mode: "0644" });
    progress.chunks_done++;
    progress.bytes += bytes.byteLength;
    o.onProgress?.({ ...progress });
  });
  const ready: ShelfReady = { backend: "push", model_id: o.manifest.model_id, embed_model: o.manifest.embed_model, files: o.manifest.files.map((f) => ({ ...f })) };
  return { ...progress, ms: Math.round(now() - t0), ready };
}
