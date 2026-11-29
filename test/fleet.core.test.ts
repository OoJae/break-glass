/**
 * src/core/fleet.ts over a scripted transport: the guards refuse before any request, idempotent calls get 3 s and one
 * retry, create and rename are sent once and settled by reading back, restore fails on a stream error at HTTP 200,
 * services must be hardened, delete is confirmed by a 404, exec frames decode as measured, and ledger rows about a
 * -r- glass stay under data.family.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import {
  FLEET_TIMING,
  FleetError,
  FleetRefusedError,
  GATEWAY_ONLY_POLICY,
  TransportError,
  createFleet,
  localFs,
  parseExecFrames,
} from "../src/core/fleet.ts";
import { nodeFs } from "../src/shared/airlock-io.ts";
import {
  FIXED_COMMANDS,
  GLASS_EGRESS,
  PRIVILEGES,
  hardenedService,
  type Fleet,
  type SpritesRequest,
  type SpritesResponse,
  type SpritesTransport,
} from "../src/shared/contracts.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-fleet-ledger-"));

const GLASS = "bgx-glass-d-910001";
const RGLASS = "bgx-glass-r-910001";
const enc = (s: string) => new TextEncoder().encode(s);

function reply(status: number, body: unknown = ""): SpritesResponse {
  const bytes = body instanceof Uint8Array ? body : enc(typeof body === "string" ? body : JSON.stringify(body));
  return { status, headers: {}, body: bytes };
}
const stall = () => new TransportError("no answer within 3000 ms", true);

type Step = SpritesResponse | TransportError | ((req: SpritesRequest) => SpritesResponse);
/** A transport that answers from a script, in order (then `fallback`), and records every request. */
function scripted(steps: Step[], fallback?: Step) {
  const seen: SpritesRequest[] = [];
  const transport: SpritesTransport = {
    kind: "token",
    async request(req) {
      seen.push(req);
      const step = steps.shift() ?? fallback;
      if (step === undefined) throw new Error(`unscripted request ${req.method} ${req.path}`);
      const r = typeof step === "function" ? step(req) : step;
      if (r instanceof TransportError) throw r;
      return r;
    },
  };
  return { transport, seen };
}
const fleetOf = (steps: Step[], fallback?: Step, actor: "door" | "cli" = "door") => {
  const s = scripted(steps, fallback);
  return { fleet: createFleet(s.transport, actor, { timing: { confirm404Ms: 40, confirmPollMs: 5 } }), seen: s.seen };
};

describe("exec framing", () => {
  test("the measured bytes 02 'err-line\\n' 01 'out-line\\n' 03 03 decode to stderr, stdout and exit 3", () => {
    const body = new Uint8Array([0x02, ...enc("err-line\n"), 0x01, ...enc("out-line\n"), 0x03, 0x03]);
    expect(parseExecFrames(body)).toEqual({ stdout: "out-line\n", stderr: "err-line\n", exitCode: 3 });
  });

  test("a character split across two frames decodes whole; a body cut before its exit byte has exitCode null", () => {
    const e = enc("é"); // two bytes
    const body = new Uint8Array([0x01, e[0]!, 0x01, e[1]!, 0x02, ...enc("w"), 0x03]);
    expect(parseExecFrames(body)).toEqual({ stdout: "é", stderr: "w", exitCode: null });
    expect(parseExecFrames(new Uint8Array([]))).toEqual({ stdout: "", stderr: "", exitCode: null });
  });
});

describe("the guards refuse before any request", () => {
  const hardened = hardenedService("bun", ["/home/sprite/bg/app/glass.js", "serve"]);
  const refused: Array<[string, "door" | "cli", (f: Fleet) => Promise<unknown>]> = [
    ["hg-dev: a command that is not fixed", "door", (f) => f.exec("hg-dev", ["bash", "-c", "cat ~/dev-w6/demo/canaries.json"])],
    ["hg-dev: a glass-only fixed command", "door", (f) => f.exec("hg-dev", [...FIXED_COMMANDS.dns_example.argv])],
    ["hg-dev: destroy", "cli", (f) => f.destroy("hg-dev")],
    ["hg-dev: restore", "cli", (f) => f.restore("hg-dev", "v4")],
    ["hg-dev: policy_set", "cli", (f) => f.setPolicy("hg-dev", "network", { rules: GLASS_EGRESS })],
    ["hg-dev: the ollama service", "door", (f) => f.stopService("hg-dev", "ollama")],
    ["hg-dev: a file outside the desk tree", "door", (f) => f.readFile("hg-dev", "/home/sprite/dev-w6/demo/canaries.json")],
    ["glass: a file outside its roots", "door", (f) => f.writeFile(GLASS, "/etc/passwd", "x")],
    ["glass: a path that climbs out", "door", (f) => f.readFile(GLASS, "/dev/shm/bg/../../etc/shadow")],
    ["glass: a rename out of its roots", "door", (f) => f.rename(GLASS, "/dev/shm/bg/out/a", "/tmp/a")],
    ["glass: a command that is not fixed", "door", (f) => f.exec(GLASS, ["bash", "-c", "cat /dev/shm/bg/binder/medical/dad.md"])],
    ["glass: box_access without its env", "door", (f) => f.exec(GLASS, [...FIXED_COMMANDS.box_access.argv])],
    ["-r- glass: registry-phase install (I-30)", "door", (f) => f.exec(RGLASS, [...FIXED_COMMANDS.install_ollama.argv], { timeoutMs: 180_000 })],
    ["glass: checkpoint (I-9)", "cli", (f) => f.checkpoint(GLASS, "never")],
    ["glass: restore (I-9)", "door", (f) => f.restore(GLASS, "v1")],
    ["a stray under bgx-glass-: anything but get or destroy", "door", (f) => f.writeFile("bgx-glass-spike9", "/home/sprite/bg/x", "x")],
    ["bg-door from the door itself", "door", (f) => f.get("bg-door")],
    ["bg-door's privileges policy, even from the CLI", "cli", (f) => f.setPolicy("bg-door", "privileges", PRIVILEGES)],
    ["a privileges policy on a glass (I-25)", "door", (f) => f.setPolicy(GLASS, "privileges", PRIVILEGES)],
    ["a privileges policy on a glass, even from the CLI (I-25)", "cli", (f) => f.setPolicy(RGLASS, "privileges", PRIVILEGES)],
    ["a name that is not a Sprite name", "door", (f) => f.get("bgx-glass-d-1/../../tokens")],
    ["an uppercase name", "door", (f) => f.create("bgx-glass-D-1207")],
    ["a service that is not hardened (I-24)", "door", (f) => f.putService(GLASS, "glass", { cmd: "bun", args: ["/home/sprite/bg/app/glass.js"], needs: [] })],
    ["a hardened service with a bad name", "door", (f) => f.putService(GLASS, "Glass Svc", hardened)],
    ["outside the bgx- prefix", "door", (f) => f.create("my-sprite")],
  ];
  for (const [what, actor, call] of refused) {
    test(what, async () => {
      const { fleet, seen } = fleetOf([], undefined, actor);
      await expect(call(fleet)).rejects.toBeInstanceOf(FleetRefusedError);
      expect(seen).toEqual([]);
    });
  }

  test("an allowed fixed command goes out as repeated cmd= and env= query values", async () => {
    const { fleet, seen } = fleetOf([reply(200, new Uint8Array([0x01, ...enc("status=404\n"), 0x03, 0]))]);
    const r = await fleet.exec("hg-dev", [...FIXED_COMMANDS.box_access.argv], { env: { BG_BOX_CONN: "V9HAat9BknmilMzSnvtzPA" } });
    expect(r).toMatchObject({ stdout: "status=404\n", stderr: "", exitCode: 0 });
    expect(seen[0]).toMatchObject({ method: "POST", path: "/v1/sprites/hg-dev/exec", query: { cmd: [...FIXED_COMMANDS.box_access.argv], env: ["BG_BOX_CONN=V9HAat9BknmilMzSnvtzPA"] } });
  });
});

describe("stalls: idempotent calls get 3 s and one retry", () => {
  test("a stalled policy read is retried once and its answer returned; both attempts had 3 s", async () => {
    const { fleet, seen } = fleetOf([stall(), reply(200, { rules: GLASS_EGRESS })]);
    expect(await fleet.getPolicy(GLASS, "network")).toEqual({ rules: GLASS_EGRESS });
    expect(seen.map((r) => [r.method, r.path, r.timeoutMs])).toEqual([
      ["GET", `/v1/sprites/${GLASS}/policy/network`, 3_000],
      ["GET", `/v1/sprites/${GLASS}/policy/network`, 3_000],
    ]);
    expect(FLEET_TIMING.stallMs).toBe(3_000);
  });

  test("a stall that ends in a 502 is retryable", async () => {
    const { fleet, seen } = fleetOf([reply(502, "bad gateway"), reply(204)]);
    await fleet.setPolicy(GLASS, "network", { rules: GLASS_EGRESS });
    expect(seen.map((r) => r.json)).toEqual([{ rules: GLASS_EGRESS }, { rules: GLASS_EGRESS }]);
  });

  test("two stalls fail after exactly two attempts; a 4xx is never retried", async () => {
    const a = fleetOf([stall(), stall()]);
    await expect(a.fleet.getPolicy(GLASS, "network")).rejects.toBeInstanceOf(TransportError);
    expect(a.seen).toHaveLength(2);
    const b = fleetOf([reply(409, { error: "conflict" })]);
    await expect(b.fleet.setPolicy(GLASS, "network", { rules: GLASS_EGRESS })).rejects.toMatchObject({ name: "FleetError", status: 409, detail: "conflict" });
    expect(b.seen).toHaveLength(1);
  });

  test("a body adds time at the floor rate: 1 MB → 3 s + 4 s", async () => {
    const { fleet, seen } = fleetOf([reply(200, { path: "/home/sprite/bg/app/glass.js", size: 1_000_000, mode: "0644" })]);
    await fleet.writeFile(GLASS, "/home/sprite/bg/app/glass.js", new Uint8Array(1_000_000));
    expect(seen[0]!.timeoutMs).toBe(7_000);
  });

  test("a read-only fixed command is retried; box_delete, which changes state, is not", async () => {
    const ro = fleetOf([stall(), reply(200, new Uint8Array([0x01, ...enc("usage_usec 1\n"), 0x03, 0]))]);
    expect((await ro.fleet.exec(GLASS, [...FIXED_COMMANDS.cpu_stat.argv])).stdout).toBe("usage_usec 1\n");
    expect(ro.seen).toHaveLength(2);
    const rw = fleetOf([stall()]);
    await expect(rw.fleet.exec(GLASS, [...FIXED_COMMANDS.box_delete.argv])).rejects.toBeInstanceOf(TransportError);
    expect(rw.seen).toHaveLength(1);
  });
});

describe("create is sent once (retries: 0) and settled by GET", () => {
  const info = { name: GLASS, status: "cold", created_at: "2026-11-29T08:00:00Z", url: "https://x.sprites.app" };

  test("201: the body, with url auth sprite by default", async () => {
    const { fleet, seen } = fleetOf([reply(201, info)]);
    expect(await fleet.create(GLASS)).toEqual(info);
    expect(seen.map((r) => [r.method, r.path, r.json, r.timeoutMs])).toEqual([["POST", "/v1/sprites", { name: GLASS, url_settings: { auth: "sprite" } }, 15_000]]);
  });

  test("a timeout → GET by name finds it: it is ours, and the POST is not repeated", async () => {
    const { fleet, seen } = fleetOf([stall(), reply(200, info)]);
    expect(await fleet.create(GLASS)).toEqual(info);
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /v1/sprites", `GET /v1/sprites/${GLASS}`]);
  });

  test("a 5xx → GET by name finds nothing: the error keeps the status and says it was not sent again", async () => {
    const { fleet, seen } = fleetOf([reply(503, { error: "busy" }), reply(404, { error: "sprite not found" })]);
    const err = await fleet.create(GLASS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FleetError);
    expect(err).toMatchObject({ status: 503 });
    expect(String((err as Error).message)).toContain("not sent again");
    expect(seen.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  test("a 409 is someone else's Sprite: thrown at once, no GET, no second POST", async () => {
    const { fleet, seen } = fleetOf([reply(409, { error: "A sprite named 'x' already exists." })]);
    await expect(fleet.create(GLASS)).rejects.toMatchObject({ status: 409 });
    expect(seen).toHaveLength(1);
  });
});

describe("streams and services", () => {
  test("restore: an error event inside an HTTP 200 stream is a failure (MEASURED for a missing checkpoint id)", async () => {
    const stream = [
      JSON.stringify({ type: "info", data: "Restoring to checkpoint v99...", time: "2026-11-29T08:00:00Z" }),
      JSON.stringify({ type: "error", error: "SBD checkpoint not found: v99", time: "2026-11-29T08:00:00Z" }),
    ].join("\n");
    const bad = fleetOf([reply(200, stream)], undefined, "door");
    await expect(bad.fleet.restore("bgx-desk", "v99")).rejects.toMatchObject({ name: "FleetError", status: 200, detail: "SBD checkpoint not found: v99" });
    expect(bad.seen).toHaveLength(1); // never retried
    const ok = fleetOf([reply(200, `${JSON.stringify({ type: "complete", data: "Restored to v5" })}\n`)]);
    expect(await ok.fleet.restore("bgx-desk", "v5")).toEqual({ ms: expect.any(Number) });
  });

  test("checkpoint returns the id the stream names", async () => {
    const { fleet } = fleetOf([reply(200, `${JSON.stringify({ type: "info", data: "Saving..." })}\n${JSON.stringify({ type: "complete", data: "Checkpoint v8 created" })}\n`)], undefined, "cli");
    expect(await fleet.checkpoint("bgx-desk", "golden")).toEqual({ id: "v8", ms: expect.any(Number) });
  });

  test("putService: PUT ?duration=1ms with the hardened body; 'already running' is success; an error event is not", async () => {
    const def = hardenedService("bun", ["/home/sprite/bg/app/glass.js", "serve"]);
    const ok = fleetOf([reply(200, `${JSON.stringify({ type: "started" })}\n`)]);
    await ok.fleet.putService(GLASS, "glass", def);
    expect(ok.seen[0]).toMatchObject({ method: "PUT", path: `/v1/sprites/${GLASS}/services/glass`, query: { duration: "1ms" }, json: def, timeoutMs: 3_000 });
    const again = fleetOf([reply(400, { message: "Service already running with that command, use POST /v1/sprites/x/services/glass/restart" })]);
    await again.fleet.putService(GLASS, "glass", def);
    const broken = fleetOf([reply(200, `${JSON.stringify({ type: "error", data: "Failed to start service: command not found" })}\n`)]);
    await expect(broken.fleet.putService(GLASS, "glass", def)).rejects.toMatchObject({ detail: "Failed to start service: command not found" });
  });
});

describe("serviceStatus (GET …/services/{svc}, MEASURED on hg-dev 09:25 UTC)", () => {
  const measured = (cmd: string, args: string[]) => ({
    name: "bg-desk",
    cmd,
    args,
    env: { AGENT_HOME: "/home/sprite/bg-desk/agent" },
    dir: "/home/sprite/bg-desk",
    needs: null,
    state: { name: "bg-desk", status: "running", pid: 2693, started_at: "2026-11-29T08:00:48.693355575Z", next_restart_at: "0001-01-01T00:00:00Z" },
  });

  test("a running hardened service: status, pid, started_at and hardened; the env never comes back", async () => {
    const def = hardenedService("/.sprite/bin/bun", ["run", "/home/sprite/bg-desk/app/desk.js", "serve"]);
    const { fleet, seen } = fleetOf([reply(200, measured(def.cmd, def.args))]);
    const st = await fleet.serviceStatus!("hg-dev", "bg-desk");
    expect(st).toEqual({ status: "running", pid: 2693, started_at: "2026-11-29T08:00:48.693355575Z", hardened: true });
    expect(JSON.stringify(st)).not.toContain("AGENT_HOME");
    expect(seen[0]).toMatchObject({ method: "GET", path: "/v1/sprites/hg-dev/services/bg-desk", timeoutMs: 3_000 });
  });

  test("a service started without setpriv reads hardened: false; 404 is null; a stall is retried once", async () => {
    const plain = fleetOf([reply(200, measured("/.sprite/bin/bun", ["run", "desk.js"]))]);
    expect((await plain.fleet.serviceStatus!("hg-dev", "bg-desk"))?.hardened).toBe(false);
    const missing = fleetOf([reply(404, "service not found: bg-desk")]);
    expect(await missing.fleet.serviceStatus!("hg-dev", "bg-desk")).toBeNull();
    const stalled = fleetOf([stall(), reply(404, "service not found: glass")]);
    expect(await stalled.fleet.serviceStatus!(GLASS, "glass")).toBeNull();
    expect(stalled.seen).toHaveLength(2);
  });

  test("the guard applies: hg-dev's ollama service is refused before any request", async () => {
    const { fleet, seen } = fleetOf([]);
    await expect(fleet.serviceStatus!("hg-dev", "ollama")).rejects.toBeInstanceOf(FleetRefusedError);
    expect(seen).toHaveLength(0);
  });
});

describe("destroy is confirmed by a 404", () => {
  test("DELETE 204, then GET until 404", async () => {
    const { fleet, seen } = fleetOf([reply(204), reply(200, { name: GLASS, status: "running" }), reply(404, { error: "sprite not found" })]);
    expect(await fleet.destroy(GLASS)).toEqual({ status: 204, confirmed404: true, ms: expect.any(Number) });
    expect(seen.map((r) => r.method)).toEqual(["DELETE", "GET", "GET"]);
  });

  test("a Sprite that is still there when the window closes is reported, not claimed gone", async () => {
    const { fleet } = fleetOf([reply(204)], reply(200, { name: GLASS, status: "running" }));
    expect(await fleet.destroy(GLASS)).toMatchObject({ status: 204, confirmed404: false });
  });

  test("a stray name may be deleted (cleanup)", async () => {
    const { fleet } = fleetOf([reply(204), reply(404)]);
    expect((await fleet.destroy("bgx-glass-spike9")).confirmed404).toBe(true);
  });
});

describe("fs routes carry workingDir=/", () => {
  test("write: path, workingDir, mkdir and mode in the query, raw bytes in the body", async () => {
    const { fleet, seen } = fleetOf([reply(200, { path: "/dev/shm/bg/in/incident.json", size: 2, mode: "0644" })]);
    await fleet.writeFile(GLASS, "/dev/shm/bg/in/incident.json", "{}", { mode: "0644" });
    expect(seen[0]).toMatchObject({
      method: "PUT",
      path: `/v1/sprites/${GLASS}/fs/write`,
      query: { path: "/dev/shm/bg/in/incident.json", workingDir: "/", mkdir: true, mode: "0644" },
      headers: { "content-type": "application/octet-stream" },
    });
    expect(new TextDecoder().decode(seen[0]!.body as Uint8Array)).toBe("{}");
  });

  test("a write over 16 MiB is refused before it is sent (16 MiB + 1 B → 502 after 12 s, MEASURED)", async () => {
    const { fleet, seen } = fleetOf([]);
    await expect(fleet.writeFile(GLASS, "/home/sprite/bg/shelf/x.part0000", new Uint8Array(16 * 1024 * 1024 + 1))).rejects.toBeInstanceOf(RangeError);
    expect(seen).toEqual([]);
  });

  test("read 404 → null; list maps entries; delete of a missing path is fine; rename sends workingDir and asRoot", async () => {
    const entry = { name: "a.json", path: "/dev/shm/bg/out/a.json", type: "file", size: 3, mode: "0644", modTime: "2026-11-29T08:00:00Z", isDir: false };
    const { fleet, seen } = fleetOf([reply(404, { error: "not found" }), reply(200, { path: "/dev/shm/bg/out", entries: [entry], count: 1 }), reply(404), reply(200, { source: "a", dest: "b" })]);
    expect(await fleet.readFile(GLASS, "/dev/shm/bg/out/missing.json")).toBeNull();
    expect(await fleet.listDir(GLASS, "/dev/shm/bg/out")).toEqual([{ name: "a.json", path: "/dev/shm/bg/out/a.json", size: 3, isDir: false, modTime: "2026-11-29T08:00:00Z" }]);
    await fleet.remove(GLASS, "/dev/shm/bg/out/gone.json");
    await fleet.rename(GLASS, "/dev/shm/bg/out/a.json.tmp", "/dev/shm/bg/out/a.json");
    expect(seen.map((r) => r.query?.workingDir ?? (r.json as { workingDir?: string }).workingDir)).toEqual(["/", "/", "/", "/"]);
    expect(seen[3]!.json).toEqual({ source: "/dev/shm/bg/out/a.json.tmp", dest: "/dev/shm/bg/out/a.json", workingDir: "/", asRoot: false });
  });

  const listing = (...names: string[]) => reply(200, { path: "/dev/shm/bg/out", entries: names.map((n) => ({ name: n, path: `/dev/shm/bg/out/${n}`, size: 1, isDir: false, modTime: "" })), count: names.length });

  test("a stalled rename is settled by listing: the destination is there and the source is not → done, sent once", async () => {
    const { fleet, seen } = fleetOf([stall(), listing("x.json")]);
    await fleet.rename(GLASS, "/dev/shm/bg/out/x.json.tmp", "/dev/shm/bg/out/x.json");
    expect(seen.map((r) => r.method)).toEqual(["POST", "GET"]);
    expect(seen[0]!.timeoutMs).toBe(15_000);
  });

  test("a stalled rename whose source is still there fails, and is not sent again", async () => {
    const { fleet, seen } = fleetOf([stall(), listing("x.json.tmp")]);
    await expect(fleet.rename(GLASS, "/dev/shm/bg/out/x.json.tmp", "/dev/shm/bg/out/x.json")).rejects.toBeInstanceOf(FleetError);
    expect(seen.filter((r) => r.method === "POST")).toHaveLength(1);
  });
});

describe("list", () => {
  test("prefix and max_results=500; reads `sprites` (the body also has `data`), filters, and follows pages", async () => {
    const g = (name: string) => ({ name, status: "cold", created_at: "2026-11-29T08:00:00Z", url: null });
    const { fleet, seen } = fleetOf([
      reply(200, { sprites: [g(GLASS), g("hg-dev")], data: [g(GLASS), g("hg-dev")], has_more: true, next_continuation_token: "abc" }),
      reply(200, { sprites: [g(RGLASS)], data: [g(RGLASS)], has_more: false }),
    ]);
    expect((await fleet.list("bgx-glass-")).map((s) => s.name)).toEqual([GLASS, RGLASS]);
    expect(seen.map((r) => r.query)).toEqual([
      { max_results: 500, prefix: "bgx-glass-" },
      { max_results: 500, prefix: "bgx-glass-", continuation_token: "abc" },
    ]);
  });
});

describe("exports kept from v1", () => {
  test("GATEWAY_ONLY_POLICY is GLASS_EGRESS, and localFs is airlock-io's nodeFs", () => {
    expect(GATEWAY_ONLY_POLICY).toEqual(GLASS_EGRESS);
    expect(localFs).toBe(nodeFs);
  });
});

describe("the ledger records the path only, and keeps real incidents and desk traffic off public rows (I-27)", () => {
  test("only a -d- glass row is public; -r- glass and desk rows are under data.family; no body is recorded", async () => {
    const { fleet } = fleetOf([reply(204), reply(204), reply(200, { path: "/home/sprite/bg-desk/in/x", size: 2, mode: "0644" })]);
    await fleet.setPolicy(RGLASS, "network", { rules: GLASS_EGRESS });
    await fleet.setPolicy(GLASS, "network", { rules: GLASS_EGRESS });
    await fleet.writeFile("hg-dev", "/home/sprite/bg-desk/in/x", "{}");
    const rows = ledger().recent(20, "call");
    const scope = (needle: string) => Object.keys([...rows].reverse().find((x) => x.endpoint.includes(needle))!.data as object);
    expect(scope(`${RGLASS}/policy`)).toEqual(["family"]);
    expect(scope(`${GLASS}/policy`)).toEqual(["public"]);
    expect(scope("hg-dev/fs/write")).toEqual(["family"]);
    expect(JSON.stringify(rows)).not.toContain("api.sprites.dev");
  });
});
