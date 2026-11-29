/**
 * The shelf push (src/door/shelf.ts, §4.5, D34): exact chunks at <PATHS.glass.shelf>/<path>.partNNNN, at most
 * SHELF_PUSH_STREAMS writes in flight, then the manifest as shelf_ready. Small chunks stand in for CHUNK_BYTES here.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushShelf, readManifest } from "../src/door/shelf.ts";
import { BODY_SCHEMAS, PATHS, SHELF_PUSH_STREAMS, type ShelfManifest } from "../src/shared/contracts.ts";
import { validate } from "../src/core/schema.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";

const GLASS = "bgx-glass-d-910101";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function shelf() {
  const dir = mkdtempSync(join(tmpdir(), "bg-shelf-"));
  const files = { "runtime/bin/ollama": new Uint8Array(Array.from({ length: 23 }, (_, i) => i)), "models/blobs/sha256-ab": new Uint8Array(Array.from({ length: 41 }, (_, i) => 255 - i)) };
  for (const [p, b] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), b);
  }
  const manifest: ShelfManifest = {
    v: 1,
    model_id: "qwen3:4b-instruct",
    embed_model: null,
    ollama_version: "0.13.0",
    files: Object.entries(files).map(([path, b]) => ({ path, sha256: sha(b), bytes: b.byteLength, chunks: 1, mode: path.includes("bin") ? "0755" : "0644" })),
    total_bytes: 64,
    created_at: "2026-11-29T09:00:00Z",
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return { dir, files, manifest };
}

describe("pushShelf", () => {
  test("every chunk lands byte for byte under its partNNNN name, with at most SHELF_PUSH_STREAMS (8) in flight", async () => {
    const s = shelf();
    const fake = fakeFleet();
    await fake.fleet.create(GLASS);
    let inFlight = 0;
    let peak = 0;
    const write = fake.fleet.writeFile.bind(fake.fleet);
    fake.fleet.writeFile = async (name, path, data, o) => {
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(5);
      await write(name, path, data, o);
      inFlight--;
    };
    const progress: number[] = [];
    const r = await pushShelf({ fleet: fake.fleet, sprite: GLASS, shelfDir: s.dir, manifest: await readManifest(s.dir), chunkBytes: 4, onProgress: (p) => void progress.push(p.chunks_done) });
    expect(SHELF_PUSH_STREAMS).toBe(8);
    expect(peak).toBe(8);
    expect(r).toMatchObject({ chunks_done: 17, chunks_total: 17, bytes: 64 });
    expect(progress.at(-1)).toBe(17);
    for (const [path, bytes] of Object.entries(s.files)) {
      const parts = Math.ceil(bytes.byteLength / 4);
      const joined = Array.from({ length: parts }, (_, i) => fake.sprites.get(GLASS)!.files.get(`${PATHS.glass.shelf}/${path}.part${String(i).padStart(4, "0")}`)!.data);
      expect(sha(new Uint8Array(joined.flatMap((b) => [...b])))).toBe(sha(bytes));
    }
    expect(validate(BODY_SCHEMAS.glass_in.shelf_ready, r.ready)).toEqual([]);
    expect(r.ready).toMatchObject({ backend: "push", model_id: "qwen3:4b-instruct", files: s.manifest.files });
  });

  test("a failed write stops the push and is thrown", async () => {
    const s = shelf();
    const fake = fakeFleet();
    await fake.fleet.create(GLASS);
    let n = 0;
    fake.on((c) => (c.op === "fs_write" && ++n === 3 ? (() => { throw new Error("HTTP 502"); })() : undefined));
    await expect(pushShelf({ fleet: fake.fleet, sprite: GLASS, shelfDir: s.dir, manifest: s.manifest, chunkBytes: 4, streams: 2 })).rejects.toThrow("HTTP 502");
  });
});
