/**
 * Fleet spike harness. LAPTOP ONLY: it drives the Sprites REST API through `sprite api`, which signs every
 * request with the laptop's org token. The token never leaves the `sprite` CLI and is never printed.
 * Runs on bun, or on node >= 23 (type stripping): `node scripts/spike-fleet.ts ...`.
 *
 *   soak   --count 20 [--from 1] [--prefix bgx-glass-r-spike]       sequential glass births, each one deleted
 *   shelf  --sprite <name> [--mib 512] [--chunk-mib 16] [--parallel 1,4] [--boundary]
 *                                                                   push a random file in fs/write chunks
 *   probe  [--path /v1/sprites/hg-dev] [--count 60] [--gap-ms 1000] [--timeout-s 60]
 *                                                                   read-only GET latency probe (stall hunting);
 *                                                                   a client timeout triggers an immediate retry
 *   Common: [--out <dir>] (default scratch/spike-fleet, gitignored)
 *
 * Every create/policy/delete call goes through `guard()`: only names starting with a spike prefix are
 * touched, never `hg-dev`, and a birth refuses to start if two non-dev Sprites already exist (3-Sprite cap).
 * Results land as JSON in --out; docs/facts/spike-fleet.md summarizes them.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SPIKE_PREFIXES = ["bgx-glass-r-spike", "bgx-desk-spike"];
const DEV_SPRITE = "hg-dev";
const GLASS_EGRESS = {
  rules: [
    { domain: "api.sprites.dev", action: "allow" },
    { domain: "*", action: "deny" },
  ],
};
const HOME = "/home/sprite";
const BUNDLE_PATH = `${HOME}/glass/health.js`;

// ---------------------------------------------------------------------------------------------- args
const argv = process.argv.slice(2);
const cmd = argv[0] ?? "";
function flag(name: string, def?: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith("--") ? "true" : v;
}
const OUT = flag("out", "scratch/spike-fleet")!;
mkdirSync(OUT, { recursive: true });
const TMP = mkdtempSync(join(tmpdir(), "spike-fleet-"));

// ---------------------------------------------------------------------------------------------- REST via `sprite api`
export interface Curl {
  dns: number;
  connect: number;
  tls: number;
  ttfb: number;
  total: number;
  up: number;
  down: number;
  speedUp: number;
  exit: number;
}
export interface ApiRes {
  status: number;
  body: Buffer;
  text: string;
  wallMs: number; // laptop wall clock, including the `sprite api` wrapper (~60 ms)
  srvMs: number; // estimate for a caller next to the API with a warm connection: ttfb - tls - 1 RTT
  curl: Curl;
  err: string;
}

let seq = 0;
function api(
  method: string,
  path: string,
  o: { json?: unknown; file?: string; timeoutS?: number } = {},
): Promise<ApiRes> {
  const bodyFile = join(TMP, `b${++seq}`);
  const args = ["api", path, "--", "-sS", "-X", method, "--max-time", String(o.timeoutS ?? 60), "-o", bodyFile, "-w", "%{json}"];
  if (o.json !== undefined) args.push("-H", "content-type: application/json", "--data-binary", JSON.stringify(o.json));
  if (o.file) args.push("-H", "content-type: application/octet-stream", "--data-binary", `@${o.file}`);
  const t0 = performance.now();
  return new Promise((resolve) => {
    const p = spawn("sprite", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => (out += d.toString()));
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("close", (code: number | null) => {
      const wallMs = performance.now() - t0;
      let j: Record<string, unknown> = {};
      try {
        j = JSON.parse(out.slice(out.indexOf("{")));
      } catch {
        /* curl printed nothing (wrapper failure) */
      }
      let body: Buffer = Buffer.alloc(0);
      try {
        body = readFileSync(bodyFile);
        rmSync(bodyFile);
      } catch {
        /* no body */
      }
      const s = (k: string) => Math.round(Number(j[k] ?? 0) * 1000);
      const curl: Curl = {
        dns: s("time_namelookup"),
        connect: s("time_connect"),
        tls: s("time_appconnect"),
        ttfb: s("time_starttransfer"),
        total: s("time_total"),
        up: Number(j.size_upload ?? 0),
        down: Number(j.size_download ?? 0),
        speedUp: Number(j.speed_upload ?? 0),
        exit: Number(j.exitcode ?? code ?? -1),
      };
      const rtt = Math.max(0, curl.connect - curl.dns);
      resolve({
        status: Number(j.http_code ?? 0),
        body,
        text: body.toString("utf8"),
        wallMs: Math.round(wallMs),
        srvMs: Math.max(0, curl.ttfb - curl.tls - rtt),
        curl,
        err: err
          .split("\n")
          .filter((l) => l && !/bind: warning|Calling API|^URL:/.test(l))
          .join("\n")
          .trim(),
      });
    });
  });
}

/** Refuse anything but spike-prefixed names; never the dev Sprite. */
function guard(name: string): string {
  if (name === DEV_SPRITE || !SPIKE_PREFIXES.some((p) => name.startsWith(p))) throw new Error(`refusing to touch ${name}`);
  return name;
}

async function listNames(): Promise<string[]> {
  const r = await api("GET", "/v1/sprites");
  const j = JSON.parse(r.text) as { sprites?: Array<{ name: string }> };
  return (j.sprites ?? []).map((s) => s.name);
}

/** POST /exec body frames: 0x01 stdout, 0x02 stderr, then 0x03 + exit code byte. Frames carry no length. */
export function parseExec(b: Buffer): { stdout: string; stderr: string; exitCode: number | null } {
  let end = b.length;
  let exitCode: number | null = null;
  if (b.length >= 2 && b[b.length - 2] === 3) {
    exitCode = b[b.length - 1]!;
    end = b.length - 2;
  }
  let stdout = "";
  let stderr = "";
  let cur = 1;
  let start = 0;
  const flush = (i: number) => {
    const s = b.subarray(start, i).toString("utf8");
    if (cur === 2) stderr += s;
    else stdout += s;
  };
  for (let i = 0; i < end; i++) {
    const c = b[i]!;
    if (c === 1 || c === 2) {
      flush(i);
      cur = c;
      start = i + 1;
    }
  }
  flush(end);
  return { stdout, stderr: stderr.split("\n").filter((l) => !/bind: warning/.test(l)).join("\n"), exitCode };
}

async function exec(name: string, cmd: string[], timeoutS = 30) {
  const qs = cmd.map((c) => `cmd=${encodeURIComponent(c)}`).join("&");
  const r = await api("POST", `/v1/sprites/${name}/exec?${qs}`, { timeoutS });
  return { ...r, ...parseExec(r.body) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------- stats
export function pct(xs: number[], p: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!; // nearest rank
}
const summ = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: xs.length ? Math.max(...xs) : NaN });

// ---------------------------------------------------------------------------------------------- the glass bundle
/** A Bun HTTP health server padded to ~200 KB, standing in for the glass app bundle. */
export function glassBundle(): { src: string; sha256: string } {
  const pad = randomBytes(150 * 1024).toString("base64");
  const src = `// Break Glass fleet spike: glass health server (Bun), padded to ~200 KB to stand in for the app bundle.
import { readFileSync } from "node:fs";
const STARTED = Date.now();
const PAD = "${pad}";
function readTrim(p) { try { return readFileSync(p, "utf8").trim(); } catch { return null; } }
function proc() {
  const s = readTrim("/proc/self/status") || "";
  const pick = (k) => { const m = new RegExp("^" + k + ":\\\\s*(.*)$", "m").exec(s); return m ? m[1] : null; };
  return { uid: pick("Uid"), nnp: pick("NoNewPrivs"), capEff: pick("CapEff") };
}
const server = Bun.serve({
  port: Number(process.env.PORT || 8080),
  hostname: "0.0.0.0",
  fetch(req) {
    if (new URL(req.url).pathname === "/health") {
      return Response.json({ ok: true, pid: process.pid, bun: Bun.version, uptimeMs: Date.now() - STARTED, padBytes: PAD.length, proc: proc() });
    }
    return new Response("glass spike\\n");
  },
});
console.log("glass-spike listening on " + server.port + " pid " + process.pid);
`;
  return { src, sha256: createHash("sha256").update(src).digest("hex") };
}

// ---------------------------------------------------------------------------------------------- soak
interface Step {
  id: string;
  status: number;
  wallMs: number;
  totalMs: number;
  srvMs: number;
  tls?: number; // curl time_appconnect of the last try (a stall after this point is request→first byte)
  ttfb?: number;
  tries?: number;
  note?: string;
}
interface Birth {
  name: string;
  ok: boolean;
  startedAt: string;
  steps: Step[];
  birthToHealthyMs?: number; // create sent → health 200 (laptop wall clock)
  apiSumMs?: number; // Σ curl time_total over the timed path (no wrapper overhead)
  srvSumMs?: number; // Σ srvMs over the timed path
  createStatus?: string;
  poolAgeS?: number; // sprite created_at − checkpoint v1 create_time
  checkpoints?: string[];
  health?: unknown;
  egress?: { dnsStatus: string; gatewayList: string };
  failure?: { step: string; cls: string; status: number; detail: string };
  deleted?: { status: number; getAfter: number; getAfterMs: number; checkpointsAfter: number };
}

function classify(step: string, r: ApiRes | null, why: string): string {
  if (why) return why;
  if (!r) return "harness";
  if (r.curl.exit === 28) return "timeout";
  if (r.curl.exit !== 0 && r.status === 0) return "transport";
  if (r.status === 409) return "409";
  if (r.status >= 500) return "5xx";
  if (r.status >= 400) return "4xx";
  return `unexpected-${step}`;
}

async function birth(name: string, bundleFile: string, bundleLen: number): Promise<Birth> {
  guard(name);
  const b: Birth = { name, ok: false, startedAt: new Date().toISOString(), steps: [] };
  const rec = (id: string, r: ApiRes, extra: Partial<Step> = {}) =>
    b.steps.push({ id, status: r.status, wallMs: r.wallMs, totalMs: r.curl.total, srvMs: r.srvMs, tls: r.curl.tls, ttfb: r.curl.ttfb, ...extra });
  const fail = (step: string, r: ApiRes | null, why = "", detail = "") => {
    b.failure = { step, cls: classify(step, r, why), status: r?.status ?? 0, detail: (detail || r?.text || r?.err || "").slice(0, 300) };
    throw new Error(`${name}: ${step} failed (${b.failure.cls})`);
  };
  const timed = new Set(["create", "net_post", "net_get", "priv_post", "res_post", "fs_write", "svc_put", "svc_start", "exec_first", "health"]);
  const t0 = performance.now();
  let created = false;
  try {
    let r = await api("POST", "/v1/sprites", { json: { name } });
    rec("create", r);
    if (r.status !== 201) fail("create", r);
    created = true;
    const sp = JSON.parse(r.text) as { status?: string; created_at?: string };
    b.createStatus = sp.status;

    r = await api("POST", `/v1/sprites/${name}/policy/network`, { json: GLASS_EGRESS });
    rec("net_post", r);
    if (r.status !== 204 && r.status !== 200) fail("net_post", r);
    r = await api("GET", `/v1/sprites/${name}/policy/network`);
    rec("net_get", r);
    if (r.status !== 200) fail("net_get", r);
    if (JSON.stringify(JSON.parse(r.text)) !== JSON.stringify(GLASS_EGRESS)) fail("net_get", r, "policy-mismatch");

    r = await api("POST", `/v1/sprites/${name}/policy/privileges`, { json: { noNewPrivileges: true } });
    rec("priv_post", r);
    if (r.status !== 204 && r.status !== 200) fail("priv_post", r);
    r = await api("POST", `/v1/sprites/${name}/policy/resources`, { json: { memory: { limit_mb: 12288 } } });
    rec("res_post", r);
    if (r.status !== 204 && r.status !== 200) fail("res_post", r);

    r = await api("PUT", `/v1/sprites/${name}/fs/write?path=${encodeURIComponent(BUNDLE_PATH)}&workingDir=${HOME}&mkdir=true`, {
      file: bundleFile,
      timeoutS: 120,
    });
    rec("fs_write", r);
    if (r.status !== 200 || (JSON.parse(r.text) as { size?: number }).size !== bundleLen) fail("fs_write", r);

    // PUT defines AND starts the service; `duration` (a Go duration) bounds the log window it streams back.
    const svc = { cmd: "bun", args: [BUNDLE_PATH], needs: [], http_port: 8080 };
    r = await api("PUT", `/v1/sprites/${name}/services/glass?duration=1ms`, { json: svc });
    rec("svc_put", r);
    if (r.status !== 200) fail("svc_put", r);
    r = await api("POST", `/v1/sprites/${name}/services/glass/start?duration=1ms`);
    rec("svc_start", r);
    if (r.status !== 200) fail("svc_start", r);

    // First successful exec (retry: a stuck-cold Sprite never answers).
    let tries = 0;
    const tExec = performance.now();
    let e = await exec(name, ["true"], 20);
    while (e.exitCode !== 0) {
      if (performance.now() - tExec > 60_000) fail("exec_first", e, "stuck-cold");
      await sleep(250);
      e = await exec(name, ["true"], 20);
      tries++;
    }
    b.steps.push({ id: "exec_first", status: e.status, wallMs: Math.round(performance.now() - tExec), totalMs: e.curl.total, srvMs: e.srvMs, tls: e.curl.tls, ttfb: e.curl.ttfb, tries: tries + 1 });

    // Health through exec curl localhost (retry until the service answers).
    tries = 0;
    const tH = performance.now();
    let h = await exec(name, ["curl", "-sS", "-m", "2", "http://localhost:8080/health"], 20);
    while (!/"ok":true/.test(h.stdout)) {
      if (performance.now() - tH > 30_000) fail("health", h, "unhealthy", h.stdout + h.stderr);
      await sleep(250);
      h = await exec(name, ["curl", "-sS", "-m", "2", "http://localhost:8080/health"], 20);
      tries++;
    }
    b.birthToHealthyMs = Math.round(performance.now() - t0);
    b.steps.push({ id: "health", status: h.status, wallMs: Math.round(performance.now() - tH), totalMs: h.curl.total, srvMs: h.srvMs, tls: h.curl.tls, ttfb: h.curl.ttfb, tries: tries + 1 });
    b.health = JSON.parse(h.stdout.slice(h.stdout.indexOf("{")));
    b.ok = true;

    // Untimed checks: egress really locked, gateway still reachable, which checkpoints exist.
    const g = await exec(name, [
      "bash",
      "-c",
      "dig +time=2 +tries=1 example.com | grep -o 'status: [A-Z]*'; curl -s -o /dev/null -m 10 -w '%{http_code}' https://api.sprites.dev/v1/gateway/list",
    ]);
    const lines = g.stdout.trim().split("\n");
    b.egress = { dnsStatus: lines[0] ?? "", gatewayList: lines[lines.length - 1] ?? "" };
    r = await api("GET", `/v1/sprites/${name}/checkpoints`);
    rec("ckpt_list", r);
    const cps = JSON.parse(r.text) as Array<{ id: string; create_time: string }>;
    b.checkpoints = cps.map((c) => c.id);
    const v1 = cps.find((c) => c.id === "v1");
    if (v1 && sp.created_at) b.poolAgeS = Math.round((Date.parse(sp.created_at) - Date.parse(v1.create_time)) / 100) / 10;
  } catch (err) {
    if (!b.failure) b.failure = { step: "harness", cls: "harness", status: 0, detail: String(err).slice(0, 300) };
  } finally {
    if (created || b.failure?.step === "create") {
      let d = await api("DELETE", `/v1/sprites/${guard(name)}`);
      for (let i = 0; i < 3 && d.status >= 500; i++) {
        await sleep(1000);
        d = await api("DELETE", `/v1/sprites/${name}`);
      }
      rec("delete", d);
      const tG = performance.now();
      let g = await api("GET", `/v1/sprites/${name}`);
      while (g.status !== 404 && performance.now() - tG < 30_000) {
        await sleep(500);
        g = await api("GET", `/v1/sprites/${name}`);
      }
      rec("get_after", g, { wallMs: Math.round(performance.now() - tG) });
      const c = await api("GET", `/v1/sprites/${name}/checkpoints`);
      rec("ckpt_after", c);
      b.deleted = { status: d.status, getAfter: g.status, getAfterMs: Math.round(performance.now() - tG), checkpointsAfter: c.status };
      if (g.status !== 404 && b.ok) {
        b.ok = false;
        b.failure = { step: "get_after", cls: "not-deleted", status: g.status, detail: g.text.slice(0, 200) };
      }
    }
  }
  const t = b.steps.filter((s) => timed.has(s.id));
  b.apiSumMs = t.reduce((n, s) => n + s.totalMs, 0);
  b.srvSumMs = t.reduce((n, s) => n + s.srvMs, 0);
  return b;
}

async function soak() {
  const count = Number(flag("count", "20"));
  const from = Number(flag("from", "1"));
  const prefix = flag("prefix", "bgx-glass-r-spike")!;
  const { src, sha256 } = glassBundle();
  const bundleFile = join(TMP, "health.js");
  writeFileSync(bundleFile, src);
  console.log(`bundle ${src.length} B sha256 ${sha256.slice(0, 12)}…`);
  const births: Birth[] = [];
  const outFile = join(OUT, `soak-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  for (let i = from; i < from + count; i++) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const name = `${prefix}${i}${attempt ? `r${attempt}` : ""}`;
      const others = (await listNames()).filter((n) => n !== DEV_SPRITE);
      if (others.length >= 2) throw new Error(`capacity guard: ${others.join(", ")} already exist`);
      const b = await birth(name, bundleFile, src.length);
      births.push(b);
      writeFileSync(outFile, JSON.stringify({ bundleBytes: src.length, sha256, births }, null, 2));
      const s = Object.fromEntries(b.steps.map((x) => [x.id, x.wallMs]));
      console.log(
        `${name.padEnd(24)} ${b.ok ? "OK  " : "FAIL"} healthy=${b.birthToHealthyMs ?? "-"}ms api=${b.apiSumMs}ms srv≈${b.srvSumMs}ms ` +
          `ck=${b.checkpoints?.join("/") ?? "-"} pool=${b.poolAgeS ?? "-"}s dns=${b.egress?.dnsStatus ?? "-"} gw=${b.egress?.gatewayList ?? "-"} ` +
          `del=${b.deleted?.status}/${b.deleted?.getAfter}/${b.deleted?.checkpointsAfter}${b.failure ? ` failure=${b.failure.step}:${b.failure.cls}:${b.failure.status}` : ""}\n  ${JSON.stringify(s)}`,
      );
      if (b.ok) break;
    }
  }
  const ok = births.filter((b) => b.ok);
  const stepIds = [...new Set(births.flatMap((b) => b.steps.map((s) => s.id)))];
  const perStep = Object.fromEntries(
    stepIds.map((id) => {
      const ss = ok.flatMap((b) => b.steps.filter((s) => s.id === id));
      return [id, { wall: summ(ss.map((s) => s.wallMs)), curl: summ(ss.map((s) => s.totalMs)), srv: summ(ss.map((s) => s.srvMs)) }];
    }),
  );
  const summary = {
    attempts: births.length,
    succeeded: ok.length,
    failures: births.filter((b) => !b.ok).map((b) => ({ name: b.name, ...b.failure })),
    birthToHealthy: summ(ok.map((b) => b.birthToHealthyMs!)),
    apiSum: summ(ok.map((b) => b.apiSumMs!)),
    srvSum: summ(ok.map((b) => b.srvSumMs!)),
    perStep,
  };
  writeFileSync(outFile, JSON.stringify({ bundleBytes: src.length, sha256, summary, births }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  console.log(`wrote ${outFile}`);
}

// ---------------------------------------------------------------------------------------------- shelf
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

async function shelf() {
  const name = guard(flag("sprite")!);
  const mib = Number(flag("mib", "512"));
  const chunk = Number(flag("chunk-mib", "16")) * 1024 * 1024;
  const pars = flag("parallel", "1,4")!.split(",").map(Number);
  const dest = `${HOME}/shelf`;
  // Random file → fixed-size chunk files (the door's model shelf would hold pinned GGUF blobs instead).
  const total = mib * 1024 * 1024;
  const whole = createHash("sha256");
  const files: string[] = [];
  for (let off = 0, i = 0; off < total; off += chunk, i++) {
    const buf = randomBytes(Math.min(chunk, total - off));
    whole.update(buf);
    const f = join(TMP, `c.${String(i).padStart(3, "0")}`);
    writeFileSync(f, buf);
    files.push(f);
  }
  const sha = whole.digest("hex");
  console.log(`${files.length} chunks of ${chunk} B, ${total} B total, sha256 ${sha.slice(0, 16)}…`);
  const result: Record<string, unknown> = { sprite: name, bytes: total, chunkBytes: chunk, chunks: files.length, sha256: sha, runs: [] };

  if (flag("boundary") === "true") {
    // fs/write is capped at 16 MiB per call: exactly 16 MiB should pass, one byte more should be a 413.
    const f = join(TMP, "over");
    writeFileSync(f, randomBytes(16 * 1024 * 1024 + 1));
    const r = await api("PUT", `/v1/sprites/${name}/fs/write?path=${encodeURIComponent(`${HOME}/over.bin`)}&workingDir=${HOME}&mkdir=true`, {
      file: f,
      timeoutS: 600,
    });
    result.boundary = { bytes: 16 * 1024 * 1024 + 1, status: r.status, body: r.text.slice(0, 200), wallMs: r.wallMs };
    console.log("16 MiB + 1 →", r.status, r.text.slice(0, 120));
  }

  for (const par of pars) {
    await exec(name, ["bash", "-c", `rm -rf ${dest} && mkdir -p ${dest}`]);
    const t0 = performance.now();
    const per = await mapLimit(files, par, async (f, i) => {
      const path = `${dest}/c.${String(i).padStart(3, "0")}`;
      const put = () =>
        api("PUT", `/v1/sprites/${name}/fs/write?path=${encodeURIComponent(path)}&workingDir=${HOME}&mkdir=true`, { file: f, timeoutS: 900 });
      let r = await put();
      const failed: Array<{ status: number; curlExit: number; s: number; body: string }> = [];
      while (r.status !== 200 && failed.length < 3) {
        failed.push({ status: r.status, curlExit: r.curl.exit, s: r.curl.total / 1000, body: (r.text || r.err).slice(0, 160) });
        process.stdout.write(`  p${par} chunk ${i} attempt failed: http=${r.status} curl_exit=${r.curl.exit} after ${(r.curl.total / 1000).toFixed(1)}s ${(r.text || r.err).slice(0, 120)}\n`);
        r = await put();
      }
      process.stdout.write(`  p${par} chunk ${i} ${r.status} ${(r.curl.total / 1000).toFixed(1)}s ${(r.curl.speedUp / 1e6).toFixed(2)}MB/s\n`);
      return { i, status: r.status, wallMs: r.wallMs, totalMs: r.curl.total, speedUp: r.curl.speedUp, retries: failed.length, failed };
    });
    const ms = performance.now() - t0;
    const v = await exec(name, ["bash", "-c", `cat ${dest}/c.* | sha256sum | cut -c1-64; du -sb ${dest} | cut -f1`], 120);
    const [remoteSha, remoteBytes] = v.stdout.trim().split("\n");
    const run = {
      parallel: par,
      seconds: Math.round(ms) / 1000,
      MBps: Math.round((total / 1e6 / (ms / 1000)) * 100) / 100,
      MiBps: Math.round((total / 1048576 / (ms / 1000)) * 100) / 100,
      shaMatch: remoteSha === sha,
      remoteBytes: Number(remoteBytes),
      failedChunks: per.filter((p) => p.status !== 200).length,
      retries: per.reduce((n, p) => n + p.retries, 0),
      failedAttempts: per.flatMap((p) => p.failed.map((x) => ({ chunk: p.i, ...x }))),
      perChunkS: summ(per.map((p) => p.totalMs / 1000)),
      perChunkMBps: summ(per.map((p) => p.speedUp / 1e6)),
    };
    (result.runs as unknown[]).push(run);
    console.log(JSON.stringify(run));
    writeFileSync(join(OUT, `shelf-${name}.json`), JSON.stringify(result, null, 2));
  }
  await exec(name, ["bash", "-c", `rm -rf ${dest} ${HOME}/over.bin`]);
  console.log(`wrote ${join(OUT, `shelf-${name}.json`)}`);
}

// ---------------------------------------------------------------------------------------------- probe
/** Sequential read-only GETs (default: one Sprite's record) to separate laptop-network stalls from API stalls. */
async function probe() {
  const path = flag("path", `/v1/sprites/${DEV_SPRITE}`)!;
  const count = Number(flag("count", "60"));
  const gap = Number(flag("gap-ms", "1000"));
  // --timeout-s N: client timeout per try, then an immediate retry (tests the "short timeout + retry" mitigation).
  const timeoutS = Number(flag("timeout-s", "60"));
  const rows: Array<{ at: string; status: number; tls: number; ttfb: number; total: number; srv: number; tries: number; wallMs: number }> = [];
  for (let i = 0; i < count; i++) {
    const at = new Date().toISOString();
    const t0 = performance.now();
    let r = await api("GET", path, { timeoutS });
    let tries = 1;
    while (r.curl.exit === 28 && tries < 5) {
      r = await api("GET", path, { timeoutS });
      tries++;
    }
    const wallMs = Math.round(performance.now() - t0);
    rows.push({ at, status: r.status, tls: r.curl.tls, ttfb: r.curl.ttfb, total: r.curl.total, srv: r.srvMs, tries, wallMs });
    if (r.curl.total > 3000 || tries > 1) console.log(`stall ${at} status=${r.status} tries=${tries} wall=${wallMs} last_total=${r.curl.total}`);
    await sleep(gap);
  }
  const out = {
    path,
    count,
    timeoutS,
    total: summ(rows.map((r) => r.total)),
    srv: summ(rows.map((r) => r.srv)),
    wall: summ(rows.map((r) => r.wallMs)),
    stalls: rows.filter((r) => r.total > 3000 || r.tries > 1),
    rows,
  };
  writeFileSync(join(OUT, `probe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ path, timeoutS, total: out.total, srv: out.srv, wall: out.wall, stalls: out.stalls.length }));
}

// ---------------------------------------------------------------------------------------------- main
try {
  if (cmd === "soak") await soak();
  else if (cmd === "shelf") await shelf();
  else if (cmd === "probe") await probe();
  else console.log("usage: spike-fleet.ts soak|shelf [--flags]  (see header)");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
