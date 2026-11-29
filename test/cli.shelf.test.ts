import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { SHELF_MANIFEST_PATH } from "../src/cli/door.ts";
import { SHELF_EGRESS } from "../src/cli/shelf-pins.ts";
import { buildShelf, shelfManifest, type ShelfSources } from "../src/cli/shelf-fetch.ts";
import { EXIT_EGRESS_OPEN, RESTORE_TRIES, RUN_ARGV, shelfBuild, SHELF_STATUS, STOP_ARGV } from "../src/cli/shelf.ts";
import { DOOR_EGRESS, networkPolicyMatches, V, type ExecResult, type ServiceStatus } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, sprite, type FakeFleet } from "./fixtures/cli/fakes.ts";

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const tmp = () => mkdtempSync(join(tmpdir(), "bg-shelf-"));
const enc = (s: string) => new TextEncoder().encode(s);
const NOW = new Date("2026-11-29T10:30:00.000Z");

const GOOD_MANIFEST = shelfManifest([{ path: "runtime/bin/ollama", sha256: "a".repeat(64), bytes: 10, chunks: 1, mode: "0755" }], NOW);

/** bg-door with DOOR_EGRESS and a door service; `job` decides what shelf.js leaves behind when it is started. */
function door(job: (fleet: FakeFleet) => void, policy: unknown = { rules: [...DOOR_EGRESS] }) {
  const fleet: FakeFleet = fakeFleet({
    sprites: [sprite("bg-door")],
    policies: { "bg-door": { network: policy } },
    exec: (_name, argv): ExecResult => {
      if (argv === RUN_ARGV) job(fleet);
      return execOk("");
    },
  });
  return fleet;
}
const done = (fleet: FakeFleet) => {
  fleet.files.set(`bg-door:${SHELF_STATUS}`, enc(JSON.stringify({ state: "done", step: "done", at: NOW.toISOString(), ms: 61_000, total_bytes: 10, files: 1 })));
  fleet.files.set(`bg-door:${SHELF_MANIFEST_PATH}`, enc(JSON.stringify(GOOD_MANIFEST)));
};
const run = (fleet: FakeFleet, o: { deadlineMs?: number } = {}) => {
  let t = NOW.getTime();
  return shelfBuild({ fleet, script: enc("SHELF"), sleep: async (ms) => void (t += ms), now: () => new Date(t), log: () => {}, pollMs: 1_000, ...o });
};
const networkOps = (fleet: FakeFleet) => fleet.calls.filter((c) => c.op.startsWith("policy_")).map((c) => (c.op === "policy_set" ? `set ${networkPolicyMatches(c.ctx.body, DOOR_EGRESS) ? "DOOR_EGRESS" : networkPolicyMatches(c.ctx.body, SHELF_EGRESS) ? "SHELF_EGRESS" : "?"}` : "get"));

describe("shelf build --prod: the egress window", () => {
  test("door stopped, window opened and read back, job run, DOOR_EGRESS restored and read back, door started, manifest checked", async () => {
    const fleet = door(done);
    const r = await run(fleet);
    expect(r).toMatchObject({ ok: true, detail: "1 files, 10 B, 1 chunks, built in 61 s" });
    expect(networkOps(fleet)).toEqual(["get", "set SHELF_EGRESS", "get", "set DOOR_EGRESS", "get"]);
    const order = fleet.calls.map((c) => `${c.op}${c.ctx.service ? ` ${c.ctx.service}` : ""}`);
    expect(order.indexOf("service_stop door")).toBeLessThan(order.indexOf("policy_set"));
    expect(order.lastIndexOf("service_start door")).toBeGreaterThan(order.lastIndexOf("policy_set"));
    expect(fleet.calls.some((c) => c.ctx.kind === "privileges")).toBe(false);
  });

  test("a job that fails, or never finishes, is stopped and DOOR_EGRESS is still restored and read back", async () => {
    const failed = door((f) => f.files.set(`bg-door:${SHELF_STATUS}`, enc(JSON.stringify({ state: "failed", step: "failed", at: NOW.toISOString(), ms: 5, error: "sha256 mismatch" }))));
    const r1 = await run(failed);
    expect(r1).toMatchObject({ ok: false, detail: "shelf.js failed at failed: sha256 mismatch" });
    expect(networkOps(failed).slice(-2)).toEqual(["set DOOR_EGRESS", "get"]);
    expect(failed.calls.some((c) => c.op === "exec" && c.ctx.argv === STOP_ARGV)).toBe(true);
    // the exec came back (its time ran out) while the status still says running
    const stuck = door((f) => f.files.set(`bg-door:${SHELF_STATUS}`, enc(JSON.stringify({ state: "running", step: "model: blob", at: NOW.toISOString(), ms: 5 }))));
    const r2 = await run(stuck, { deadlineMs: 10_000 });
    expect(r2.ok).toBe(false);
    expect(r2.detail).toContain("shelf.js running at model: blob");
    expect(networkOps(stuck).slice(-2)).toEqual(["set DOOR_EGRESS", "get"]);
  });

  test("an exec that throws still restores DOOR_EGRESS in the finally, and the door comes back", async () => {
    const fleet = door(() => {
      throw new Error("exec stalled");
    });
    const r = await run(fleet);
    expect(r).toMatchObject({ ok: false, detail: "exec stalled" });
    expect(networkOps(fleet).slice(-2)).toEqual(["set DOOR_EGRESS", "get"]);
    expect(fleet.calls.at(-1)).toMatchObject({ op: "service_start", ctx: { service: "door" } });
  });

  test("a status read that stalls does not end the build (MEASURED: one did at 10:27 UTC)", async () => {
    const fleet = door(done);
    let stalls = 0;
    const flaky = {
      ...fleet,
      readFile: async (name: string, path: string) => {
        if (path === SHELF_STATUS && stalls++ === 0) throw new Error("GET /v1/sprites/bg-door/fs/read: no answer within 5000 ms");
        return fleet.readFile(name, path);
      },
    };
    let t = NOW.getTime();
    const r = await shelfBuild({ fleet: flaky, script: enc("SHELF"), sleep: async (ms) => void (t += ms), now: () => new Date(t), log: () => {}, pollMs: 1_000 });
    expect(r.ok).toBe(true);
    expect(stalls).toBeGreaterThan(1);
  });

  test("a DOOR_EGRESS restore that throws is tried 3 times, 2 s apart; still failing, the door stays stopped and the outcome says so", async () => {
    const fleet = door(done);
    const sleeps: number[] = [];
    const stalls = { ...fleet, setPolicy: async (name: string, kind: "network" | "privileges", body: unknown) => {
      if (networkPolicyMatches(body, DOOR_EGRESS)) {
        await fleet.setPolicy(name, kind, { rules: [...SHELF_EGRESS] }); // the call is recorded; the policy stays the window
        throw new Error("POST /v1/sprites/bg-door/policy/network: no answer within 3000 ms (2 attempts)");
      }
      return fleet.setPolicy(name, kind, body);
    } };
    const r = await shelfBuild({ fleet: stalls, script: enc("SHELF"), sleep: async (ms) => void sleeps.push(ms), now: () => NOW, log: () => {}, pollMs: 1_000 });
    expect(r).toMatchObject({ ok: false, egressOpen: true, manifest: null });
    expect(r.detail).toContain("DOOR_EGRESS NOT restored: bg-door egress is the shelf window (3 tries; last: POST /v1/sprites/bg-door/policy/network: no answer");
    expect(fleet.calls.filter((c) => c.op === "policy_set").length).toBe(1 + RESTORE_TRIES);
    expect(sleeps.filter((ms) => ms === 2_000).length).toBeGreaterThanOrEqual(RESTORE_TRIES - 1);
    expect(fleet.calls.some((c) => c.op === "service_start")).toBe(false);
    expect(EXIT_EGRESS_OPEN).toBe(3);
  });

  test("a restore that stalls twice and then reads back is fine, and the door comes back", async () => {
    const fleet = door(done);
    let stalls = 2;
    const flaky = { ...fleet, setPolicy: async (name: string, kind: "network" | "privileges", body: unknown) => {
      if (networkPolicyMatches(body, DOOR_EGRESS) && stalls-- > 0) throw new Error("no answer within 3000 ms (2 attempts)");
      return fleet.setPolicy(name, kind, body);
    } };
    let t = NOW.getTime();
    const r = await shelfBuild({ fleet: flaky, script: enc("SHELF"), sleep: async (ms) => void (t += ms), now: () => new Date(t), log: () => {}, pollMs: 1_000 });
    expect(r).toMatchObject({ ok: true, egressOpen: false });
    expect(networkOps(fleet).slice(-2)).toEqual(["set DOOR_EGRESS", "get"]);
    expect(fleet.calls.at(-1)).toMatchObject({ op: "fs_read" });
    expect(fleet.calls.filter((c) => c.op === "service_start").length).toBe(1);
  });

  test("a window an earlier build left open is closed before anything else; that build's stopped door is started again", async () => {
    const fleet = door(done, { rules: [...SHELF_EGRESS] });
    const stopped = fakeFleet({ sprites: [sprite("bg-door")], policies: { "bg-door": { network: { rules: [...SHELF_EGRESS] } } }, failOps: { service_stop: 1 }, failStatus: 409, exec: (_n, argv) => (argv === RUN_ARGV && done(stopped), execOk("")) });
    for (const f of [fleet, stopped]) {
      const r = await run(f);
      expect(r).toMatchObject({ ok: true, egressOpen: false });
      expect(networkOps(f)).toEqual(["get", "set DOOR_EGRESS", "get", "set SHELF_EGRESS", "get", "set DOOR_EGRESS", "get"]);
      expect(f.calls.filter((c) => c.op === "service_start").length).toBe(1);
    }
  });

  test("a door not running (409) or not defined (404) is left that way; a step after the stop that fails still starts a stopped door", async () => {
    for (const status of [409, 404]) {
      const f = fakeFleet({ sprites: [sprite("bg-door")], policies: { "bg-door": { network: { rules: [...DOOR_EGRESS] } } }, failOps: { service_stop: 1 }, failStatus: status, exec: (_n, argv) => (argv === RUN_ARGV && done(f), execOk("")) });
      expect((await run(f)).ok).toBe(true);
      expect(f.calls.some((c) => c.op === "service_start")).toBe(false);
    }
    const writeFails = fakeFleet({ sprites: [sprite("bg-door")], policies: { "bg-door": { network: { rules: [...DOOR_EGRESS] } } }, failOps: { fs_write: 1 }, exec: () => execOk("") });
    const r = await run(writeFails);
    expect(r).toMatchObject({ ok: false, egressOpen: false, detail: "fake fleet: fs_write bg-door → 500" });
    expect(writeFails.calls.map((c) => `${c.op}${c.ctx.service ? ` ${c.ctx.service}` : ""}`)).toEqual(["policy_get", "service_stop door", "fs_write", "service_start door"]);
    // a start that fails once is tried again
    const startFails = fakeFleet({ sprites: [sprite("bg-door")], policies: { "bg-door": { network: { rules: [...DOOR_EGRESS] } } }, failOps: { service_start: 1 }, exec: (_n, argv) => (argv === RUN_ARGV && done(startFails), execOk("")) });
    expect((await run(startFails)).ok).toBe(true);
    expect(startFails.calls.filter((c) => c.op === "service_start").length).toBe(2);
  });

  test("a door that read running is started again even when its stop is answered 409 (a stalled first try that applied, then the Fleet's retry)", async () => {
    const state = (status: string) => () => ({ status, pid: status === "running" ? 623 : null, started_at: null, hardened: true });
    const make = (status: string) => {
      const f: FakeFleet = fakeFleet({ sprites: [sprite("bg-door")], policies: { "bg-door": { network: { rules: [...DOOR_EGRESS] } } }, failOps: { service_stop: 1 }, failStatus: 409, serviceStatus: state(status), exec: (_n, argv) => (argv === RUN_ARGV && done(f), execOk("")) });
      return f;
    };
    const ran = make("running");
    expect((await run(ran)).ok).toBe(true);
    const ops = ran.calls.map((c) => c.op);
    expect(ops.filter((op) => op === "service_start").length).toBe(1);
    expect(ops.lastIndexOf("service_start")).toBeGreaterThan(ops.lastIndexOf("policy_set"));
    // the same 409 for a door that read stopped leaves it stopped
    const idle = make("stopped");
    expect((await run(idle)).ok).toBe(true);
    expect(idle.calls.some((c) => c.op === "service_start")).toBe(false);
  });

  test("a stop that fails opens no window; a door that ran, or may have, is started again", async () => {
    const running = (): ServiceStatus => ({ status: "running", pid: 623, started_at: null, hardened: true });
    const stalled = (serviceStatus?: () => ServiceStatus) =>
      fakeFleet({ sprites: [sprite("bg-door")], policies: { "bg-door": { network: { rules: [...DOOR_EGRESS] } } }, failOps: { service_stop: 1 }, ...(serviceStatus ? { serviceStatus } : {}), exec: () => execOk("") });
    const f = stalled(running);
    const r = await run(f);
    expect(r).toMatchObject({ ok: false, egressOpen: false, manifest: null });
    expect(r.detail).toBe("stopping the door failed (fake fleet: service_stop bg-door → 500): no window was opened; the door service was started again");
    expect(f.calls.map((c) => `${c.op}${c.ctx.service ? ` ${c.ctx.service}` : ""}`)).toEqual(["policy_get", "service_get door", "service_stop door", "service_start door"]);
    // a Fleet that cannot read the status cannot tell: the door is started again (a start on a running service is a no-op)
    const blind = stalled();
    expect((await run(blind)).detail).toEndWith("the door service was started again");
    expect(blind.calls.some((c) => c.op === "policy_set")).toBe(false);
    // a door that read stopped stays stopped
    const idle = stalled(() => ({ ...running(), status: "stopped", pid: null }));
    expect((await run(idle)).detail).toEndWith("it was not running, so it is left that way");
    expect(idle.calls.some((c) => c.op === "service_start")).toBe(false);
  });

  test("no window is opened over an egress that is not DOOR_EGRESS", async () => {
    const fleet = door(done, { rules: [{ domain: "*", action: "allow" }] });
    const r = await run(fleet);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("not DOOR_EGRESS: no window is opened");
    expect(fleet.calls.map((c) => c.op)).toEqual(["policy_get"]);
  });
});

describe("shelf.js: fetch, check and lay out the shelf", () => {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  let server: ReturnType<typeof Bun.serve>;
  let src: ShelfSources;
  beforeAll(() => {
    // A synthetic release: bin/ollama, two CPU libraries (one a symlink) and a GPU folder that must be left out.
    const root = tmp();
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "lib/ollama/cuda_v12"), { recursive: true });
    writeFileSync(join(root, "bin/ollama"), "#!/bin/sh\necho ollama\n", { mode: 0o755 });
    writeFileSync(join(root, "lib/ollama/llama-server"), "RUNNER", { mode: 0o755 });
    writeFileSync(join(root, "lib/ollama/libggml-base.so"), "BASE", { mode: 0o644 });
    symlinkSync("libggml-base.so", join(root, "lib/ollama/libggml-base.so.0"));
    writeFileSync(join(root, "lib/ollama/cuda_v12/libcublas.so.12"), "GPU");
    const tarPath = join(tmp(), "rt.tar");
    const tar = Bun.spawnSync(["tar", "-c", "-f", tarPath, "-C", root, "bin", "lib"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    if (tar.exitCode !== 0) throw new Error(tar.stderr.toString());
    const archive = new Uint8Array(zstdCompressSync(readFileSync(tarPath)));
    const weights = enc("WEIGHTS".repeat(1000));
    const config = enc('{"model_format":"gguf"}');
    const manifest = enc(JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${sha(config)}`, size: config.byteLength }, layers: [{ digest: `sha256:${sha(weights)}`, size: weights.byteLength }] }));
    files.set("/release.tar.zst", archive).set("/manifest", manifest).set(`/blobs/sha256:${sha(weights)}`, weights).set(`/blobs/sha256:${sha(config)}`, config);
    server = Bun.serve({ port: 0, fetch: (req) => (files.has(new URL(req.url).pathname) ? new Response(files.get(new URL(req.url).pathname)) : new Response("no", { status: 404 })) });
    const base = `http://127.0.0.1:${server.port}`;
    src = {
      release: { url: `${base}/release.tar.zst`, sha256: sha(archive), bytes: archive.byteLength },
      manifest: { url: `${base}/manifest`, sha256: sha(manifest), path: "models/manifests/registry.ollama.ai/library/qwen3/4b-instruct" },
      blobUrl: (d) => `${base}/blobs/${d}`,
    };
  });
  afterAll(() => server.stop(true));

  test("only bin/ollama and lib/ollama/<file> are kept, symlinks become files, every blob is checked, the manifest validates", async () => {
    const shelf = join(tmp(), "shelf");
    const m = await buildShelf(shelf, src);
    expect(V.shelfManifest.check(m).ok).toBe(true);
    expect(m.files.map((f) => f.path)).toEqual([
      expect.stringMatching(/^models\/blobs\/sha256-[0-9a-f]{64}$/),
      expect.stringMatching(/^models\/blobs\/sha256-[0-9a-f]{64}$/),
      "models/manifests/registry.ollama.ai/library/qwen3/4b-instruct",
      "runtime/bin/ollama",
      "runtime/lib/ollama/libggml-base.so",
      "runtime/lib/ollama/libggml-base.so.0",
      "runtime/lib/ollama/llama-server",
    ]);
    // the archive's executable bit is kept: the runner Ollama starts for every model must be 0755 (W2, 14:40 UTC)
    const mode = (p: string) => m.files.find((f) => f.path === p)?.mode;
    expect([mode("runtime/bin/ollama"), mode("runtime/lib/ollama/llama-server"), mode("runtime/lib/ollama/libggml-base.so")]).toEqual(["0755", "0755", "0644"]);
    expect(m.files.filter((f) => f.path.startsWith("models/")).every((f) => f.mode === "0644")).toBe(true);
    expect(statSync(join(shelf, "runtime/lib/ollama/llama-server")).mode & 0o777).toBe(0o755);
    expect(existsSync(join(shelf, "runtime/lib/ollama/cuda_v12/libcublas.so.12"))).toBe(false);
    expect(lstatSync(join(shelf, "runtime/lib/ollama/libggml-base.so.0")).isFile()).toBe(true);
    expect(statSync(join(shelf, "runtime/bin/ollama")).mode & 0o777).toBe(0o755);
    for (const f of m.files) expect(sha(readFileSync(join(shelf, f.path)))).toBe(f.sha256);
    expect(m.total_bytes).toBe(m.files.reduce((n, f) => n + f.bytes, 0));
    expect(JSON.parse(readFileSync(join(shelf, "manifest.json"), "utf8"))).toEqual(m);
  });

  test("a blob that does not match its digest fails the build, and the shelf already there stays", async () => {
    const shelf = join(tmp(), "shelf");
    mkdirSync(shelf);
    writeFileSync(join(shelf, "manifest.json"), "OLD");
    await expect(buildShelf(shelf, { ...src, release: { ...src.release, sha256: "0".repeat(64) } })).rejects.toThrow("pinned");
    expect(readFileSync(join(shelf, "manifest.json"), "utf8")).toBe("OLD");
  });
});
