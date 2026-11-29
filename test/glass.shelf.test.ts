/**
 * The model shelf (src/glass/shelf.ts) and the model settings (src/glass/model.ts), offline: push (join the chunks,
 * check size and sha256, chmod, delete the chunks), registry-phase (the pinned Ollama archive streamed through zstd and
 * tar with only the CPU runtime kept, no sudo; then the pull's states), the hardened server start, and localChat's
 * settings (JSON-schema format with alphabetical keys, num_predict per task, short keep_alive, the 2 GiB memory guard).
 * Archives here are tiny synthetic ones built in the test; nothing is downloaded.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_NUM_PREDICT, KEEP_ALIVE, localModel, MEDICAL_NUM_PREDICT, MEM_FLOOR_BYTES, PLAN_NOTES_MAX_CHARS, PLAN_NUM_PREDICT, answerSchema, planNotesSchema } from "../src/glass/model.ts";
import { REGISTRY_LOCK_WAIT_MS } from "../src/glass/selfcheck.ts";
import { OLLAMA_HOST, OLLAMA_RELEASE, ShelfMismatchError, createShelf, extractTar, fetchRuntime, isElfProgram, joinShelf, keepRuntimeMember, shelfMode } from "../src/glass/shelf.ts";
import { chunkName, type GlassError, type ModelState, type ShelfFile } from "../src/shared/contracts.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** A ustar archive (with a GNU long name when a path is over 100 bytes). */
function tar(entries: Array<{ path: string; data?: string; type?: "0" | "2" | "5"; link?: string; mode?: number }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const header = (name: string, size: number, type: string, mode: number, link = "") => {
    const h = new Uint8Array(512);
    const put = (s: string, at: number) => h.set(new TextEncoder().encode(s), at);
    put(name.slice(0, 100), 0);
    put(`${mode.toString(8).padStart(7, "0")}\0`, 100);
    put("0000000\0", 108);
    put("0000000\0", 116);
    put(`${size.toString(8).padStart(11, "0")}\0`, 124);
    put("00000000000\0", 136);
    put("        ", 148);
    put(type, 156);
    put(link, 157);
    put("ustar\0", 257);
    put("00", 263);
    const sum = h.reduce((n, b) => n + b, 0);
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return h;
  };
  const data = (s: string) => {
    const b = new TextEncoder().encode(s);
    const padded = new Uint8Array(Math.ceil(b.byteLength / 512) * 512);
    padded.set(b);
    return padded;
  };
  for (const e of entries) {
    const body = e.data ?? "";
    if (e.path.length > 100) {
      blocks.push(header("././@LongLink", e.path.length + 1, "L", 0o644), data(`${e.path}\0`));
    }
    blocks.push(header(e.path, e.type === "2" || e.type === "5" ? 0 : new TextEncoder().encode(body).byteLength, e.type ?? "0", e.mode ?? 0o644, e.link));
    if (body && e.type !== "2") blocks.push(data(body));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.byteLength, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.byteLength;
  }
  return out;
}

const LONG_LIB = `lib/ollama/libggml-cpu-${"x".repeat(90)}.so`;
const archive = () =>
  Bun.zstdCompressSync(
    tar([
      { path: "bin/", type: "5", mode: 0o755 },
      { path: "bin/ollama", data: "#!/bin/sh\necho ollama\n", mode: 0o755 },
      { path: "lib/ollama/libggml-base.so.0.0.1", data: "base" },
      { path: "lib/ollama/libggml-base.so", type: "2", link: "libggml-base.so.0.0.1" },
      { path: "lib/ollama/libggml-cpu-zen4.so", data: "zen4" },
      { path: LONG_LIB, data: "long" },
      { path: "lib/ollama/cuda_v12/libggml-cuda.so", data: "x".repeat(5_000) },
      { path: "lib/ollama/vulkan/libggml-vulkan.so", data: "vk" },
      { path: "lib/ollama/evil", type: "2", link: "../../../../etc/passwd" },
    ]),
  );

/** fetch for the shelf: the release archive, the local server's /api/version and /api/pull. */
function shelfFetch(opts: { archive?: Uint8Array; pull?: string[]; versionOk?: () => boolean } = {}): { f: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(`${req.method} ${req.url}`);
    if (req.url === OLLAMA_RELEASE.url) return new Response(new Uint8Array(opts.archive ?? archive()), { status: 200 });
    if (req.url === `http://${OLLAMA_HOST}/api/version`) return opts.versionOk?.() === false ? new Response("", { status: 503 }) : Response.json({ version: OLLAMA_RELEASE.version });
    if (req.url === `http://${OLLAMA_HOST}/api/pull`) return new Response((opts.pull ?? ['{"status":"pulling manifest"}', '{"status":"downloading","completed":1,"total":2}', '{"status":"verifying sha256 digest"}', '{"status":"writing manifest"}', '{"status":"success"}']).join("\n") + "\n");
    return new Response("not here", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

describe("push: join the chunks, check, chmod", () => {
  const chunked = (shelfDir: string, path: string, parts: string[], mode: ShelfFile["mode"] = "0644"): ShelfFile => {
    parts.forEach((p, i) => {
      const at = join(shelfDir, chunkName(path, i));
      mkdirSync(join(at, ".."), { recursive: true });
      writeFileSync(at, p);
    });
    const whole = parts.join("");
    return { path, sha256: sha(whole), bytes: whole.length, chunks: parts.length, mode };
  };

  test("each file is joined in chunk order, checked, chmodded, and its chunks are deleted", async () => {
    const root = tmp("glass-shelf-");
    const files = [chunked(join(root, "shelf"), "runtime/bin/ollama", ["#!/bin/", "sh\n", "echo hi\n"], "0755"), chunked(join(root, "shelf"), "models/blobs/sha256-abc", ["weights"])];
    await joinShelf(files, join(root, "shelf"), join(root, "ollama"));
    expect(readFileSync(join(root, "ollama", "runtime/bin/ollama"), "utf8")).toBe("#!/bin/sh\necho hi\n");
    expect(statSync(join(root, "ollama", "runtime/bin/ollama")).mode & 0o777).toBe(0o755);
    expect(statSync(join(root, "ollama", "models/blobs/sha256-abc")).mode & 0o777).toBe(0o644);
    expect(readdirSync(join(root, "shelf"), { recursive: true }).filter((p) => String(p).includes(".part"))).toEqual([]);
  });

  test("a wrong sha256 or size fails with ShelfMismatchError and leaves no joined file", async () => {
    const root = tmp("glass-shelf-");
    const good = chunked(join(root, "shelf"), "models/blobs/sha256-abc", ["weights"]);
    for (const bad of [{ ...good, sha256: "0".repeat(64) }, { ...good, bytes: good.bytes + 1 }]) {
      await expect(joinShelf([bad], join(root, "shelf"), join(root, "ollama"))).rejects.toBeInstanceOf(ShelfMismatchError);
      expect(existsSync(join(root, "ollama", "models/blobs/sha256-abc"))).toBe(false);
    }
  });

  test("a manifest path with a '..' segment is refused (the schema's pattern allows it)", async () => {
    const root = tmp("glass-shelf-");
    await expect(joinShelf([{ path: "runtime/../../escape", sha256: "0".repeat(64), bytes: 0, chunks: 0, mode: "0644" }], join(root, "shelf"), join(root, "ollama"))).rejects.toThrow("unsafe shelf path");
  });

  test("createShelf(push): shelf_ready → verifying → loading with a hardened local server; warm → ready with a model", async () => {
    const root = tmp("glass-shelf-");
    const file = chunked(join(root, "shelf"), "runtime/bin/ollama", ["bin"], "0755");
    const states: ModelState[] = [];
    const spawned: Array<{ argv: readonly string[]; env: Record<string, string> }> = [];
    const { f } = shelfFetch();
    const shelf = createShelf({
      backend: "push",
      modelId: "qwen3:4b-instruct",
      root,
      onChange: (s) => states.push(s),
      deps: {
        fetch: f,
        spawn: (argv, env) => {
          spawned.push({ argv, env });
          return { kill: () => {}, exited: new Promise(() => {}) };
        },
        warm: async () => {},
      },
    });
    expect(shelf.state).toBe("waiting");
    await shelf.receive({ backend: "push", model_id: "qwen3:4b-instruct", embed_model: null, files: [file] });
    expect(states).toEqual(["verifying", "loading"]);
    expect(spawned[0]!.argv).toEqual([join(root, "ollama", "runtime", "bin", "ollama"), "serve"]);
    expect(spawned[0]!.env).toMatchObject({ OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_MODELS: join(root, "ollama", "models"), OLLAMA_KEEP_ALIVE: KEEP_ALIVE });
    expect(shelf.model).toBeNull();
    await shelf.warm();
    expect(shelf.state).toBe("ready");
    expect(shelf.model?.id).toBe("qwen3:4b-instruct");
  });

  test("createShelf(push): a mismatch → failed, and the server is never started", async () => {
    const root = tmp("glass-shelf-");
    const file = { ...chunked(join(root, "shelf"), "models/blobs/sha256-abc", ["w"]), sha256: "1".repeat(64) };
    let spawned = 0;
    const shelf = createShelf({ backend: "push", modelId: "qwen3:4b-instruct", root, deps: { fetch: shelfFetch().f, spawn: () => (spawned++, { kill: () => {}, exited: new Promise(() => {}) }) } });
    await shelf.receive({ backend: "push", model_id: "qwen3:4b-instruct", embed_model: null, files: [file] });
    expect([shelf.state, spawned]).toEqual(["failed", 0]);
  });

  /** The start of an ELF file: 64-bit little-endian, e_type 2 (EXEC) or 3 (DYN), and program headers of these p_types. */
  const elf = (type: 2 | 3, phdrs: number[] = []): Uint8Array => {
    const b = new Uint8Array(64 + phdrs.length * 56 + 16);
    const v = new DataView(b.buffer);
    b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
    v.setUint16(16, type, true);
    v.setBigUint64(32, 64n, true);
    v.setUint16(54, 56, true);
    v.setUint16(56, phdrs.length, true);
    phdrs.forEach((t, i) => v.setUint32(64 + i * 56, t, true));
    return b;
  };
  const PT = { LOAD: 1, DYNAMIC: 2, INTERP: 3, PHDR: 6 } as const;
  const one = (shelfDir: string, path: string, bytes: Uint8Array, mode: ShelfFile["mode"]): ShelfFile => {
    const at = join(shelfDir, chunkName(path, 0));
    mkdirSync(join(at, ".."), { recursive: true });
    writeFileSync(at, bytes);
    return { path, sha256: sha(bytes), bytes: bytes.byteLength, chunks: 1, mode };
  };

  test("W2-WARMUP: llama-server, 0644 in W5's manifest, is joined executable, so the warm-up reaches ready", async () => {
    // Live, 11:07 UTC: every file passed its sha256, `ollama serve` answered, and the 1-token chat failed 5.5 s later.
    // Ollama 0.40.19 starts runtime/lib/ollama/llama-server for each model; with mode 0644 it answers HTTP 500
    // "error starting llama-server: fork/exec …: permission denied" (MEASURED on hg-dev, 14:40 UTC). The warm stub does
    // what Ollama does: it refuses to start a runner that is not executable.
    const root = tmp("glass-shelf-");
    const shelfDir = join(root, "shelf");
    const files = [
      one(shelfDir, "runtime/bin/ollama", elf(2), "0755"),
      one(shelfDir, "runtime/lib/ollama/llama-server", elf(2), "0644"),
      one(shelfDir, "runtime/lib/ollama/libllama.so.1.0.0", elf(3, [PT.LOAD, PT.DYNAMIC]), "0644"),
      one(shelfDir, "models/blobs/sha256-abc", new TextEncoder().encode("GGUF weights"), "0644"),
    ];
    const runner = join(root, "ollama", "runtime", "lib", "ollama", "llama-server");
    const seen: Array<[ModelState, GlassError | null]> = [];
    const shelf = createShelf({
      backend: "push",
      modelId: "qwen3:4b-instruct",
      root,
      onChange: (s, e) => seen.push([s, e ?? null]),
      log: () => {},
      deps: {
        fetch: shelfFetch().f,
        spawn: () => ({ kill: () => {}, exited: new Promise(() => {}) }),
        warm: async () => {
          if ((statSync(runner).mode & 0o111) === 0) throw new Error(`ollama-local POST /api/chat → 500: error starting llama-server: fork/exec ${runner}: permission denied`);
        },
      },
    });
    await shelf.receive({ backend: "push", model_id: "qwen3:4b-instruct", embed_model: null, files });
    await shelf.warm();
    expect(seen).toEqual([["verifying", null], ["loading", null], ["ready", null]]);
    const mode = (p: string) => (statSync(join(root, "ollama", p)).mode & 0o777).toString(8);
    expect(files.map((f) => mode(f.path))).toEqual(["755", "755", "644", "644"]);
  });

  test("shelfMode: only an ELF program under runtime/ gains x (EXEC, or DYN with PT_INTERP); libraries, text and blobs keep the manifest's mode", () => {
    const m = (path: string, head: Uint8Array, mode: ShelfFile["mode"] = "0644") => shelfMode({ path, mode }, head).toString(8);
    expect(m("runtime/lib/ollama/llama-server", elf(2))).toBe("755");
    expect(m("runtime/lib/ollama/a-pie-program", elf(3, [PT.PHDR, PT.INTERP, PT.LOAD]))).toBe("755");
    expect(m("runtime/bin/ollama", elf(2), "0755")).toBe("755");
    expect(m("runtime/lib/ollama/libggml-base.so.1", elf(3, [PT.LOAD, PT.DYNAMIC]))).toBe("644");
    expect(m("runtime/lib/ollama/LLAMA_CPP_LICENSE", new TextEncoder().encode("MIT License\n".repeat(8)))).toBe("644");
    expect(m("models/blobs/sha256-abc", elf(2))).toBe("644");
    expect(m("runtime/lib/ollama/short", elf(2).subarray(0, 20))).toBe("644");
    // Real bytes: this Bun is an ELF program on Linux (hg-dev, the glass) and a Mach-O file on macOS.
    const head = new Uint8Array(64 * 1024);
    const fd = openSync(process.execPath, "r");
    const n = readSync(fd, head, 0, head.byteLength, 0);
    closeSync(fd);
    expect(isElfProgram(head.subarray(0, n))).toBe(process.platform === "linux");
  });

  test("a failed shelf says why: model_sha_mismatch for a file that fails its check, model_failed for a failed warm-up", async () => {
    const run = async (bad: "sha" | "warm") => {
      const root = tmp("glass-shelf-");
      const file = one(join(root, "shelf"), "runtime/bin/ollama", elf(2), "0755");
      const seen: Array<[ModelState, GlassError | null]> = [];
      const shelf = createShelf({
        backend: "push",
        modelId: "qwen3:4b-instruct",
        root,
        onChange: (s, e) => seen.push([s, e ?? null]),
        log: () => {},
        deps: { fetch: shelfFetch().f, spawn: () => ({ kill: () => {}, exited: new Promise(() => {}) }), warm: async () => Promise.reject(new Error("HTTP 500")) },
      });
      await shelf.receive({ backend: "push", model_id: "qwen3:4b-instruct", embed_model: null, files: [bad === "sha" ? { ...file, sha256: "1".repeat(64) } : file] });
      await shelf.warm();
      return seen.at(-1);
    };
    expect(await run("sha")).toEqual(["failed", "model_sha_mismatch"]);
    expect(await run("warm")).toEqual(["failed", "model_failed"]);
  });

  test("off: no server, no model, and shelf_ready is ignored", async () => {
    const shelf = createShelf({ backend: "off", modelId: "qwen3:4b-instruct", root: tmp("glass-shelf-") });
    await shelf.receive({ backend: "push", model_id: "qwen3:4b-instruct", embed_model: null, files: [{ path: "runtime/bin/ollama", sha256: "0".repeat(64), bytes: 0, chunks: 0, mode: "0755" }] });
    expect([shelf.state, shelf.model]).toEqual(["off", null]);
  });
});

describe("registry-phase: the CPU runtime with no sudo, then the pull", () => {
  test("only bin/ollama and the libraries directly in lib/ollama/ are kept (symlinks too); GPU folders and escaping links are not", () => {
    expect(["bin/ollama", "./bin/ollama", "lib/ollama/libggml-base.so", "lib/ollama/libggml-cpu-zen4.so"].every(keepRuntimeMember)).toBe(true);
    expect(["lib/ollama/cuda_v12/libggml-cuda.so", "lib/ollama/vulkan/x.so", "bin/other", "lib/ollama/"].some(keepRuntimeMember)).toBe(false);
  });

  test("an archive member that links outside the runtime fails the fetch, and nothing is left", async () => {
    const bytes = archive();
    const dest = join(tmp("glass-runtime-"), "runtime");
    await expect(fetchRuntime(shelfFetch({ archive: bytes }).f, dest, { url: OLLAMA_RELEASE.url, sha256: sha(bytes) })).rejects.toThrow("links outside the runtime");
    expect(existsSync(dest)).toBe(false);
  });

  test("a clean archive: the kept files, modes and links land under dest; a wrong sha256 leaves nothing", async () => {
    const clean = Bun.zstdCompressSync(
      tar([
        { path: "bin/ollama", data: "#!/bin/sh\n", mode: 0o755 },
        { path: "lib/ollama/libggml-base.so.0.0.1", data: "base" },
        { path: "lib/ollama/libggml-base.so", type: "2", link: "libggml-base.so.0.0.1" },
        { path: LONG_LIB, data: "long" },
        { path: "lib/ollama/cuda_v12/libggml-cuda.so", data: "x".repeat(5_000) },
      ]),
    );
    const dest = join(tmp("glass-runtime-"), "runtime");
    const bin = await fetchRuntime(shelfFetch({ archive: clean }).f, dest, { url: OLLAMA_RELEASE.url, sha256: sha(clean) });
    expect(bin).toBe(join(dest, "bin", "ollama"));
    expect(statSync(bin).mode & 0o777).toBe(0o755);
    expect(readdirSync(join(dest, "lib", "ollama")).sort()).toEqual([LONG_LIB.slice("lib/ollama/".length), "libggml-base.so", "libggml-base.so.0.0.1"].sort());
    expect(lstatSync(join(dest, "lib/ollama/libggml-base.so")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dest, "lib/ollama/libggml-base.so"))).toBe("libggml-base.so.0.0.1");
    const dest2 = join(tmp("glass-runtime-"), "runtime");
    await expect(fetchRuntime(shelfFetch({ archive: clean }).f, dest2, { url: OLLAMA_RELEASE.url, sha256: "0".repeat(64) })).rejects.toBeInstanceOf(ShelfMismatchError);
    expect(existsSync(dest2)).toBe(false);
  });

  test("extractTar skips what it does not keep without buffering it, and stops at the end marker", async () => {
    const dest = tmp("glass-tar-");
    async function* chunks() {
      const t = tar([{ path: "bin/ollama", data: "o" }, { path: "lib/ollama/cuda_v12/big.so", data: "z".repeat(200_000) }, { path: "README", data: "r" }]);
      for (let i = 0; i < t.byteLength; i += 777) yield t.subarray(i, i + 777);
    }
    expect(await extractTar(chunks(), dest, keepRuntimeMember)).toEqual(["bin/ollama"]);
  });

  const clean = () => Bun.zstdCompressSync(tar([{ path: "bin/ollama", data: "#!/bin/sh\n", mode: 0o755 }]));
  const registry = (pull?: string[], over: { archive?: Uint8Array; sha256?: string } = {}) => {
    const root = tmp("glass-shelf-");
    const states: ModelState[] = [];
    const spawned: string[][] = [];
    const bytes = over.archive ?? clean();
    const { f, calls } = shelfFetch({ archive: bytes, ...(pull ? { pull } : {}) });
    const shelf = createShelf({
      backend: "registry-phase",
      modelId: "qwen3:4b-instruct",
      root,
      onChange: (s) => states.push(s),
      release: { url: OLLAMA_RELEASE.url, sha256: over.sha256 ?? sha(bytes) },
      log: () => {},
      deps: { fetch: f, spawn: (argv) => (spawned.push([...argv]), { kill: () => {}, exited: new Promise(() => {}) }), warm: async () => {} },
    });
    return { root, shelf, states, spawned, calls };
  };

  test("createShelf(registry-phase): runtime, hardened server, pull: receiving → verifying → loading", async () => {
    const r = registry();
    await r.shelf.pull();
    expect(r.states).toEqual(["receiving", "verifying", "loading"]);
    expect(r.spawned).toEqual([[join(r.root, "ollama", "runtime", "bin", "ollama"), "serve"]]);
    expect(r.calls).toEqual([`GET ${OLLAMA_RELEASE.url}`, `GET http://${OLLAMA_HOST}/api/version`, `POST http://${OLLAMA_HOST}/api/pull`]);
    await r.shelf.warm();
    expect(r.shelf.state).toBe("ready");
  });

  test("the pinned default is the real release: a synthetic archive fails its sha256 and no server starts", async () => {
    const r = registry(undefined, { sha256: OLLAMA_RELEASE.sha256 });
    await r.shelf.pull();
    expect([r.shelf.state, r.spawned.length]).toEqual(["failed", 0]);
    expect(OLLAMA_RELEASE.url).toBe("https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst");
  });

  test("the pull's NDJSON: an error line, or a stream that never says success → failed", async () => {
    for (const pull of [['{"status":"pulling manifest"}', '{"error":"pull model manifest: file does not exist"}'], ['{"status":"pulling manifest"}', '{"status":"downloading"}']]) {
      const r = registry(pull);
      await r.shelf.pull();
      expect(r.shelf.state).toBe("failed");
      expect(r.spawned.length).toBe(1);
    }
  });
});

describe("model settings (docs/facts/model-bench.md)", () => {
  test("V2P2-04: the measured settings as literals: num_predict 2048/1024/512, notes ≤ 1200, keep_alive 5m, 2 GiB floor, 180 s lock wait", () => {
    expect({ plan: PLAN_NUM_PREDICT, answer: ANSWER_NUM_PREDICT, medical: MEDICAL_NUM_PREDICT }).toEqual({ plan: 2048, answer: 1024, medical: 512 });
    expect(PLAN_NOTES_MAX_CHARS).toBe(1200);
    expect(KEEP_ALIVE).toBe("5m");
    expect(MEM_FLOOR_BYTES).toBe(2_147_483_648);
    expect(REGISTRY_LOCK_WAIT_MS).toBe(180_000);
  });

  test("V2P2-04: a shelf_ready for another model (qwen3:1.7b) leaves the shelf waiting, and no server is spawned", async () => {
    const root = tmp("glass-shelf-");
    let spawned = 0;
    const shelf = createShelf({ backend: "push", modelId: "qwen3:4b-instruct", root, log: () => {}, deps: { fetch: shelfFetch().f, spawn: () => (spawned++, { kill: () => {}, exited: new Promise(() => {}) }) } });
    await shelf.receive({ backend: "push", model_id: "qwen3:1.7b", embed_model: null, files: [{ path: "runtime/bin/ollama", sha256: "0".repeat(64), bytes: 0, chunks: 0, mode: "0755" }] });
    await shelf.warm();
    expect([shelf.state, shelf.model, spawned]).toEqual(["waiting", null, 0]);
  });

  test("schemas declare their keys alphabetically; notes are bounded at 1200", () => {
    const plan = planNotesSchema(["Ben", "Ada"]) as { properties: Record<string, { maxLength?: number; items?: { enum?: string[] } }> };
    expect(Object.keys(plan.properties)).toEqual(["notes", "weekday", "weekend"]);
    expect(plan.properties.notes!.maxLength).toBe(PLAN_NOTES_MAX_CHARS);
    expect(plan.properties.weekday!.items!.enum).toEqual(["Ben", "Ada"]);
    const ans = answerSchema(["plan.md"]) as { properties: Record<string, unknown> };
    expect(Object.keys(ans.properties)).toEqual(["answer", "cites"]);
    expect([...Object.keys(plan.properties)].sort()).toEqual(Object.keys(plan.properties));
  });

  test("localChat gets the JSON-schema format, num_predict per task and the short keep_alive; the runner restarts under 2 GiB", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      bodies.push({ url: req.url, ...body });
      if (req.url.endsWith("/api/generate")) return Response.json({ done: true });
      const content = JSON.stringify(body.format && (body.format as { properties: Record<string, unknown> }).properties.answer ? { answer: "yes", cites: [] } : { notes: "n", weekday: ["Ben"], weekend: ["Ada"] });
      return Response.json({ model: body.model, message: { role: "assistant", content }, done_reason: "stop", eval_count: 3, prompt_eval_count: 9 });
    }) as typeof fetch;
    let free = MEM_FLOOR_BYTES + 1;
    const m = localModel({ id: "qwen3:4b-instruct", memAvailable: () => free });
    expect(await m.compilePlan("## On call\n1. Ben — child_b\n", ["Ben", "Ada"])).toEqual({ notes: "n", weekday: ["Ben"], weekend: ["Ada"] });
    await m.answer("Does he take a blood thinner?", [{ path: "plan.md", text: "x" }]);
    free = MEM_FLOOR_BYTES - 1;
    await m.draft("system", "File: medical/dad.md", { type: "object", properties: { allergies: { type: "array" } } });
    const chats = bodies.filter((b) => String(b.url).endsWith("/api/chat"));
    expect(chats.map((b) => (b.options as { num_predict: number }).num_predict)).toEqual([PLAN_NUM_PREDICT, ANSWER_NUM_PREDICT, MEDICAL_NUM_PREDICT]);
    expect(chats.every((b) => b.keep_alive === KEEP_ALIVE && b.stream === false && typeof b.format === "object" && (b.options as { temperature: number }).temperature === 0)).toBe(true);
    expect(chats.every((b) => String(b.url).startsWith("http://127.0.0.1:11434/"))).toBe(true);
    // The memory guard ran before the third call only: keep_alive 0 on /api/generate frees the runner and its cache.
    expect(bodies.map((b) => String(b.url).split("/api/")[1])).toEqual(["chat", "chat", "generate", "chat"]);
    expect(bodies[2]).toMatchObject({ model: "qwen3:4b-instruct", keep_alive: 0 });
  });
});
