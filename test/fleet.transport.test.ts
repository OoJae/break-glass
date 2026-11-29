/**
 * The two Sprites transports in src/core/fleet.ts, end to end:
 *   cli    against a fake `sprite` binary: the §4.1 curl arguments, stdin bodies, at most 4 spawns, timeouts, and a
 *          guard refusal that spawns nothing (the hg-dev guard).
 *   token  against a local fake Sprites API: the bearer header, the token file's mode, no admin routes, no redirects,
 *          timeouts, and the token never in an error or the ledger.
 * Then the airlock writer and reader from airlock-io over fleetFs(), through the token transport.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import { FleetError, FleetRefusedError, TransportError, cliTransport, createFleet, fleetFs, tokenTransport, transportFromEnv } from "../src/core/fleet.ts";
import { createInbox, createOutbox } from "../src/shared/airlock-io.ts";
import { newEpoch, type BodiesByDirection } from "../src/shared/contracts.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-fleet-ledger-"));

const GLASS = "bgx-glass-d-910001";
const TOKEN = "bgx-test-token-4f9c2e7a1b3d5f60718293a4b5c6d7e8";

// ---------------------------------------------------------------------------------------------
// A fake `sprite` binary: records its argv (NUL-separated) and stdin, honours -o and -D, and reads its answer from
// files next to it (status, body, sleep). It also counts how many copies are running at once.
// ---------------------------------------------------------------------------------------------

const FAKE_SPRITE = `#!/bin/bash
dir="$(cd "$(dirname "$0")" && pwd)"
id="$$"
args=("$@"); out=""; head=""; data=0
for ((i=0; i<\${#args[@]}; i++)); do
  case "\${args[$i]}" in
    -o) out="\${args[$((i+1))]}";;
    -D) head="\${args[$((i+1))]}";;
    --data-binary) data=1;;
  esac
done
printf '%s\\0' "$@" > "$dir/args.$id"
if [ "$data" = 1 ]; then cat > "$dir/stdin.$id"; fi
touch "$dir/running.$id"
if [ -f "$dir/sleep" ]; then sleep "$(cat "$dir/sleep")" </dev/null >/dev/null 2>&1; fi
ls "$dir" | grep -c '^running\\.' >> "$dir/peak"
rm -f "$dir/running.$id"
status="$(cat "$dir/status" 2>/dev/null || echo 200)"
if [ "$status" = 000 ]; then printf '\\n__BG_STATUS__000\\n'; exit 7; fi
if [ -f "$dir/body" ]; then cp "$dir/body" "$out"; fi
printf 'HTTP/1.1 100 Continue\\r\\n\\r\\nHTTP/2 %s\\r\\ncontent-type: application/json\\r\\nX-Fake: yes\\r\\n\\r\\n' "$status" > "$head"
echo "Calling API: https://api.sprites.dev" >&2
printf '\\n__BG_STATUS__%s\\n' "$status"
`;

function fakeSprite(answer: { status?: string; body?: string; sleep?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bg-fake-sprite-"));
  const bin = join(dir, "sprite");
  writeFileSync(bin, FAKE_SPRITE);
  chmodSync(bin, 0o755);
  if (answer.status) writeFileSync(join(dir, "status"), answer.status);
  if (answer.body !== undefined) writeFileSync(join(dir, "body"), answer.body);
  if (answer.sleep) writeFileSync(join(dir, "sleep"), answer.sleep);
  const files = (prefix: string) => readdirSync(dir).filter((f) => f.startsWith(prefix));
  return {
    bin,
    calls: () => files("args.").map((f) => readFileSync(join(dir, f), "utf8").split("\0").slice(0, -1)),
    stdin: () => files("stdin.").map((f) => readFileSync(join(dir, f), "utf8")),
    peak: () => Math.max(0, ...readFileSync(join(dir, "peak"), "utf8").trim().split("\n").map(Number)),
  };
}

describe("cli transport (sprite api)", () => {
  test("the §4.1 curl arguments, the body on stdin, and the last header block and body read back", async () => {
    const fake = fakeSprite({ body: '{"path":"/dev/shm/bg/in/a.json","size":2,"mode":"0644"}' });
    const t = cliTransport({ bin: fake.bin });
    const res = await t.request({ method: "PUT", path: `/v1/sprites/${GLASS}/fs/write`, query: { path: "/dev/shm/bg/in/a.json", workingDir: "/", mkdir: true }, body: "{}", timeoutMs: 4_500 });
    expect(res.status).toBe(200);
    expect(res.headers["x-fake"]).toBe("yes");
    expect(JSON.parse(new TextDecoder().decode(res.body))).toMatchObject({ size: 2 });
    const [argv] = fake.calls();
    expect(argv!.slice(0, 4)).toEqual(["api", `/v1/sprites/${GLASS}/fs/write?path=%2Fdev%2Fshm%2Fbg%2Fin%2Fa.json&workingDir=%2F&mkdir=true`, "--", "-X"]);
    expect(argv!.slice(4, 7)).toEqual(["PUT", "-sS", "-o"]);
    expect(argv![8]).toBe("-D");
    expect(argv!.slice(10)).toEqual(["-w", "\n__BG_STATUS__%{http_code}\n", "--max-time", "4.500", "-H", "content-type: application/octet-stream", "--data-binary", "@-"]);
    expect(fake.stdin()).toEqual(["{}"]);
    expect(t.kind).toBe("cli");
  });

  test("at most 4 spawns at once", async () => {
    const fake = fakeSprite({ body: "{}", sleep: "0.3" });
    const t = cliTransport({ bin: fake.bin });
    await Promise.all(Array.from({ length: 8 }, () => t.request({ method: "GET", path: "/v1/sprites", timeoutMs: 5_000 })));
    expect(fake.calls()).toHaveLength(8);
    expect(fake.peak()).toBe(4);
  });

  test("a stalled call is killed at its budget and reported as a timeout; a curl failure is not a timeout", async () => {
    const slow = fakeSprite({ sleep: "5" });
    const t0 = performance.now();
    const err = await cliTransport({ bin: slow.bin }).request({ method: "GET", path: "/v1/sprites", timeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransportError);
    expect((err as TransportError).timedOut).toBe(true);
    expect(performance.now() - t0).toBeLessThan(3_000);
    const broken = fakeSprite({ status: "000" });
    await expect(cliTransport({ bin: broken.bin }).request({ method: "GET", path: "/v1/sprites", timeoutMs: 5_000 })).rejects.toMatchObject({ name: "TransportError", timedOut: false });
  });

  test("the hg-dev guard throws before spawning anything", async () => {
    const fake = fakeSprite();
    const fleet = createFleet(cliTransport({ bin: fake.bin }), "door");
    await expect(fleet.exec("hg-dev", ["bash", "-c", "cat ~/dev-w6/demo/canaries.json"])).rejects.toBeInstanceOf(FleetRefusedError);
    await expect(fleet.writeFile("hg-dev", "/home/sprite/dev-w1/x", "x")).rejects.toBeInstanceOf(FleetRefusedError);
    await expect(fleet.destroy("hg-dev")).rejects.toBeInstanceOf(FleetRefusedError);
    expect(fake.calls()).toEqual([]);
  });

  test("admin routes: a write needs BG_MODE=prod and BG_APPROVED_ADMIN=1, checked before spawning", async () => {
    const fake = fakeSprite({ body: "{}" });
    const devCli = cliTransport({ bin: fake.bin, env: { BG_MODE: "dev" } });
    await expect(devCli.request({ method: "POST", path: "/v1/tokens", json: {} })).rejects.toBeInstanceOf(FleetRefusedError);
    await expect(devCli.request({ method: "PATCH", path: "/v1/oauth/connections/abc", json: {} })).rejects.toBeInstanceOf(FleetRefusedError);
    expect(fake.calls()).toEqual([]);
    const approved = cliTransport({ bin: fake.bin, env: { BG_MODE: "prod", BG_APPROVED_ADMIN: "1" } });
    expect((await approved.request({ method: "PATCH", path: "/v1/oauth/connections/abc", json: {}, timeoutMs: 5_000 })).status).toBe(200);
    expect(fake.calls()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// A fake Sprites API for the token transport: fs routes over a Map, plus /slow and /redirect.
// ---------------------------------------------------------------------------------------------

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string | null;
}

function fakeApi() {
  const files = new Map<string, Uint8Array>();
  const seen: Seen[] = [];
  const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const q = Object.fromEntries(u.searchParams);
      seen.push({ method: req.method, path: u.pathname, query: q, auth: req.headers.get("authorization") });
      if (u.pathname === "/slow") return Bun.sleep(2_000).then(() => json(200, {}));
      if (u.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "https://example.com/elsewhere" } });
      const m = /^\/v1\/sprites\/([a-z0-9-]+)(\/fs\/(write|read|list|rename|delete))?$/.exec(u.pathname);
      if (!m) return json(404, { error: "not found" });
      if (!m[2]) return req.method === "GET" ? json(404, { error: "sprite not found" }) : json(204, {});
      const op = m[3];
      const body = req.method === "GET" ? null : new Uint8Array(await req.arrayBuffer());
      if (op === "write") {
        files.set(q.path!, body!);
        return json(200, { path: q.path, size: body!.byteLength, mode: q.mode ?? "0644" });
      }
      if (op === "read") return files.has(q.path!) ? new Response(files.get(q.path!) as Uint8Array<ArrayBuffer>) : json(404, { error: "file not found" });
      if (op === "list") {
        const prefix = `${q.path}/`;
        const entries = [...files.entries()]
          .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
          .map(([p, d]) => ({ name: p.slice(prefix.length), path: p, type: "file", size: d.byteLength, mode: "0644", modTime: "2026-11-29T08:00:00Z", isDir: false }));
        return entries.length ? json(200, { path: q.path, entries, count: entries.length }) : json(404, { error: "directory not found" });
      }
      const j = JSON.parse(new TextDecoder().decode(body!)) as { source?: string; dest?: string; path?: string; workingDir?: string };
      if (j.workingDir !== "/") return json(400, { error: "workingDir is required" });
      if (op === "rename") {
        if (!files.has(j.source!)) return json(404, { error: "source not found" });
        files.set(j.dest!, files.get(j.source!)!);
        files.delete(j.source!);
        return json(200, { source: j.source, dest: j.dest });
      }
      const existed = files.delete(j.path!);
      return existed ? json(200, { deleted: [j.path], count: 1 }) : json(404, { error: "not found" });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, files, seen, stop: () => server.stop(true) };
}

function tokenFile(mode: number): string {
  const p = join(mkdtempSync(join(tmpdir(), "bg-token-")), "token");
  writeFileSync(p, `${TOKEN}\n`);
  chmodSync(p, mode);
  return p;
}

describe("token transport (bg-door)", () => {
  let api: ReturnType<typeof fakeApi>;
  beforeAll(() => {
    api = fakeApi();
  });
  afterAll(() => api.stop());

  test("sends the token as a bearer header to the API, read once from a 0400 file", async () => {
    const t = tokenTransport({ tokenFile: tokenFile(0o400), api: api.url });
    const res = await t.request({ method: "GET", path: `/v1/sprites/${GLASS}`, timeoutMs: 2_000 });
    expect(res.status).toBe(404);
    expect(api.seen.at(-1)).toMatchObject({ method: "GET", path: `/v1/sprites/${GLASS}`, auth: `Bearer ${TOKEN}` });
    expect(t.kind).toBe("token");
  });

  test("refuses a token file readable by group or others, and an API that is not https", () => {
    expect(() => tokenTransport({ tokenFile: tokenFile(0o644), api: api.url })).toThrow(/readable by group or others/);
    expect(() => tokenTransport({ tokenFile: tokenFile(0o400), api: "http://api.sprites.dev" })).toThrow(/not https/);
  });

  test("never calls org-admin routes, not even GET, and never follows a redirect with the token", async () => {
    const t = tokenTransport({ tokenFile: tokenFile(0o600), api: api.url });
    const before = api.seen.length;
    await expect(t.request({ method: "GET", path: "/v1/tokens" })).rejects.toBeInstanceOf(FleetRefusedError);
    await expect(t.request({ method: "PATCH", path: "/v1/oauth/connections/x", json: {} })).rejects.toBeInstanceOf(FleetRefusedError);
    expect(api.seen.length).toBe(before);
    expect((await t.request({ method: "GET", path: "/redirect", timeoutMs: 2_000 })).status).toBe(302);
    expect(api.seen.filter((s) => s.path === "/elsewhere")).toEqual([]);
  });

  test("a stall past the budget is a timeout", async () => {
    const t = tokenTransport({ tokenFile: tokenFile(0o400), api: api.url });
    await expect(t.request({ method: "GET", path: "/slow", timeoutMs: 200 })).rejects.toMatchObject({ name: "TransportError", timedOut: true });
  });

  test("the token never appears in an error or in ledger.db", async () => {
    const fleet = createFleet(tokenTransport({ tokenFile: tokenFile(0o400), api: api.url }), "door");
    const err = await fleet.create("bgx-glass-d-910002").catch((e: unknown) => e); // the fake answers 204 with no name
    expect(err).toBeInstanceOf(FleetError);
    await fleet.writeFile(GLASS, "/dev/shm/bg/in/t.json", "{}");
    const failed = await fleet.readFile(GLASS, "/etc/passwd").catch((e: unknown) => e);
    expect(String(err) + String(failed)).not.toContain(TOKEN);
    const home = process.env.AGENT_HOME!;
    for (const f of ["ledger.db", "ledger.db-wal"].map((n) => join(home, n)).filter(existsSync)) {
      expect(readFileSync(f).includes(Buffer.from(TOKEN))).toBe(false);
    }
    expect(ledger().recent(50).some((r) => r.endpoint === `/v1/sprites/${GLASS}/fs/write`)).toBe(true);
  });

  test("the airlock writer and reader work over fleetFs (workingDir=/, mkdir, rename), and a missing directory lists as []", async () => {
    const fleet = createFleet(tokenTransport({ tokenFile: tokenFile(0o400), api: api.url }), "door");
    const fs = fleetFs(fleet, GLASS);
    expect(await fs.list("/dev/shm/bg/nothing")).toEqual([]);
    const status: BodiesByDirection["glass_out"]["status"] = {
      phase: "er_sheet",
      egress_ok: true,
      binder: { files: 9, bytes: 18_234, skipped: 0 },
      box: { reads: 12, writes: 3, bytes_out: 4096, er_sheet_file_id: "1234567890123" },
      provider_bytes_out: 0,
      model: "off",
      model_id: null,
      timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
      error: null,
    };
    const roster: BodiesByDirection["glass_out"]["roster"] = { on_call: ["child_b", "child_a"], plan_version: 5, changed_by: "human", source: "initial", edited_by: null };
    const out = await createOutbox({ fs, dir: "/dev/shm/bg/out", direction: "glass_out", epoch: newEpoch(Date.UTC(2026, 10, 29, 8), () => 0.5) });
    await out.write("status", "910001", status);
    await out.write("roster", "910001", roster);
    expect([...api.files.keys()].filter((p) => p.startsWith("/dev/shm/bg/out/")).every((p) => !p.endsWith(".tmp"))).toBe(true);
    const { items, gaps } = await createInbox({ fs, dir: "/dev/shm/bg/out", direction: "glass_out" }).poll();
    expect(gaps).toEqual([]);
    expect(items.map((i) => [i.seq, i.kind, i.result.ok])).toEqual([
      [1, "status", true],
      [2, "roster", true],
    ]);
    const writes = api.seen.filter((s) => s.path.endsWith("/fs/write") && s.query.path!.startsWith("/dev/shm/bg/out/"));
    expect(writes.every((w) => w.query.workingDir === "/" && w.query.mkdir === "true" && w.query.mode === "0644")).toBe(true);
  });
});

describe("transportFromEnv", () => {
  test("cli by default; token from BG_TOKEN_FILE; token with the hg-dev desk is refused (the bgx- token gets 403 there)", () => {
    expect(transportFromEnv({}).kind).toBe("cli");
    expect(transportFromEnv({ BG_TRANSPORT: "token", BG_DESK: "bgx-desk", BG_TOKEN_FILE: tokenFile(0o400) }).kind).toBe("token");
    expect(() => transportFromEnv({ BG_TRANSPORT: "token", BG_DESK: "hg-dev" })).toThrow(/needs BG_TRANSPORT=cli/);
  });
});
