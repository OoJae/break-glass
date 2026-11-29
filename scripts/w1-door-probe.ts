/**
 * W1 M0.5: what the door's restricted token can do from bg-door, how stalls behave, and how fast the door can push
 * a model shelf to a glass (BUILD_SPEC §4.5 decision rule: push if ≥ 28 MB/s).
 *
 * Runs ON bg-door, bundled (bg-door has no npm egress):
 *   bun build scripts/w1-door-probe.ts --target=bun --outfile w1-door-probe.js
 *   sprite exec -s bg-door --env AGENT_HOME=/home/sprite/bg-door/spike/w1-agent -- \
 *     bun run /home/sprite/bg-door/spike/w1-door-probe.js --id 91nnnn --out /home/sprite/bg-door/spike/w1-probe.json
 *
 * Every call goes through createFleet(tokenTransport(), "door"), so the guards apply. The transport is wrapped only
 * to log each attempt (method, path, status, ms, timeout), which shows the 3 s retry at work. It creates one test
 * glass bgx-glass-d-<id> (refused if any bgx-glass- Sprite exists: one slot org-wide), and deletes it in `finally`.
 * The token file is stat'ed, never printed.
 *
 * --mode shm (a second, focused run): does a privileges POST restart a fresh glass and wipe /dev/shm, how long after
 * the POST, and do exec sessions and a hardened service see the files fs/write puts in /dev/shm?
 */
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { TransportError, createFleet, tokenTransport, type FleetTiming } from "../src/core/fleet.ts";
import {
  CHUNK_BYTES,
  FIXED_COMMANDS,
  GLASS_EGRESS,
  PATHS,
  PRIVILEGES,
  TEST_INCIDENT_RE,
  glassName,
  hardenedService,
  networkPolicyMatches,
  type Fleet,
  type SpritesTransport,
} from "../src/shared/contracts.ts";

interface Attempt {
  phase: string;
  method: string;
  path: string;
  status: number;
  ms: number;
  timed_out: boolean;
  error: string | null;
}
interface OpResult {
  op: string;
  ok: boolean;
  ms: number;
  result: unknown;
  error: string | null;
}

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const ID = args.get("id") ?? "";
if (!TEST_INCIDENT_RE.test(ID) || !ID.startsWith("91")) throw new Error(`--id must be a W1 test id 91nnnn, got ${JSON.stringify(ID)}`);
const OUT = args.get("out") ?? "/home/sprite/bg-door/spike/w1-probe.json";
const MIB = Number(args.get("mib") ?? 512);
const STREAMS = (args.get("streams") ?? "1,4,8").split(",").map(Number);
const STALL_N = Number(args.get("stall-n") ?? 60);
const RUN_BUDGET_MS = Number(args.get("run-budget-s") ?? 150) * 1000;
const MODE = args.get("mode") ?? "full";
const NAME = glassName("demo", ID);

const attempts: Attempt[] = [];
let phase = "setup";

/** Log every attempt the Fleet makes (the Fleet itself decides timeouts and retries). */
function logged(inner: SpritesTransport): SpritesTransport {
  return {
    kind: inner.kind,
    async request(req) {
      const t0 = performance.now();
      const base = { phase, method: req.method, path: req.path };
      try {
        const r = await inner.request(req);
        attempts.push({ ...base, status: r.status, ms: Math.round(performance.now() - t0), timed_out: false, error: null });
        return r;
      } catch (err) {
        const e = err as Error;
        attempts.push({ ...base, status: 0, ms: Math.round(performance.now() - t0), timed_out: err instanceof TransportError && err.timedOut, error: e.message.slice(0, 160) });
        throw err;
      }
    },
  };
}

const ops: OpResult[] = [];
async function op<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  const t0 = performance.now();
  try {
    const result = await run();
    ops.push({ op: name, ok: true, ms: Math.round(performance.now() - t0), result: result ?? null, error: null });
    return result;
  } catch (err) {
    ops.push({ op: name, ok: false, ms: Math.round(performance.now() - t0), result: null, error: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 240) });
    return null;
  }
}

function pct(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
}

function userName(uid: number): string {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const f = line.split(":");
    if (Number(f[2]) === uid) return f[0]!;
  }
  return `uid ${uid}`;
}

/** Owner and mode of the token file; its content is never read here. */
function tokenFileFacts() {
  const file = process.env.BG_TOKEN_FILE ?? PATHS.door.token;
  const st = statSync(file);
  return { path: file, owner: userName(st.uid), group: st.gid, mode: (st.mode & 0o777).toString(8).padStart(4, "0"), bytes: st.size, probe_uid: process.getuid?.() ?? null, probe_user: userName(process.getuid?.() ?? -1) };
}

const SVC_OUT = "/dev/shm/bg/svc/report.txt";
/** A hardened service that reports its own privileges and tries the in-Sprite API socket (the door's keep-awake path). */
const SVC_SCRIPT = [
  "o=/dev/shm/bg/svc/report.txt; mkdir -p /dev/shm/bg/svc",
  "{",
  'echo "uid=$(id -u) user=$(id -un)"',
  "grep -E '^(NoNewPrivs|CapEff)' /proc/self/status",
  "ls -l /.sprite/api.sock 2>&1",
  "for spec in 'GET /v1/tasks' 'POST /v1/tasks {\"name\":\"bg-probe\",\"expire\":\"2m\"}' 'PUT /v1/tasks/bg-probe {\"expire\":\"2m\"}' 'GET /v1/tasks' 'DELETE /v1/tasks/bg-probe' 'GET /v1/tasks'; do",
  '  set -- $spec; m=$1; p=$2; d=${3:-}; echo "--- curl $m $p"',
  '  if [ -n "$d" ]; then curl -sS -m 3 --unix-socket /.sprite/api.sock -X "$m" -H "content-type: application/json" -d "$d" -w " http=%{http_code}" "http://sprite$p" 2>&1; else curl -sS -m 3 --unix-socket /.sprite/api.sock -X "$m" -w " http=%{http_code}" "http://sprite$p" 2>&1; fi; echo',
  "done",
  'echo "--- bun fetch unix GET /v1/tasks"',
  '/.sprite/bin/bun -e \'fetch("http://sprite/v1/tasks",{unix:"/.sprite/api.sock"}).then(async r=>console.log(r.status,(await r.text()).slice(0,200))).catch(e=>console.log("error",e.message))\' 2>&1',
  'echo "--- sudo -n true"; sudo -n true 2>&1; echo "sudo_rc=$?"',
  '} > "$o.tmp" 2>&1; mv "$o.tmp" "$o"; exec sleep 600',
].join("\n");

async function waitForFile(fleet: Fleet, path: string, ms: number): Promise<string | null> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const b = await fleet.readFile(NAME, path).catch(() => null);
    if (b) return new TextDecoder().decode(b);
    await Bun.sleep(500);
  }
  return null;
}

async function birthOps(fleet: Fleet): Promise<void> {
  phase = "ops";
  await op("policy_set network GLASS_EGRESS", () => fleet.setPolicy(NAME, "network", { rules: GLASS_EGRESS }));
  await op("policy_get network (read-back matches)", async () => networkPolicyMatches(await fleet.getPolicy(NAME, "network"), GLASS_EGRESS));
  await op("policy_set privileges", () => fleet.setPolicy(NAME, "privileges", PRIVILEGES));
  await op("policy_get privileges", () => fleet.getPolicy(NAME, "privileges"));
  const dir = "/dev/shm/bg/probe";
  await op("fs_write /dev/shm 0644", () => fleet.writeFile(NAME, `${dir}/a.txt`, "probe-bytes\n", { mode: "0644" }));
  await op("fs_read (bytes equal)", async () => new TextDecoder().decode((await fleet.readFile(NAME, `${dir}/a.txt`)) ?? new Uint8Array()) === "probe-bytes\n");
  await op("fs_list", async () => (await fleet.listDir(NAME, dir))?.map((e) => `${e.name}:${e.size}:${e.isDir}`));
  await op("fs_rename", () => fleet.rename(NAME, `${dir}/a.txt`, `${dir}/b.txt`));
  await op("fs_list after rename", async () => (await fleet.listDir(NAME, dir))?.map((e) => e.name));
  await op("fs_delete", () => fleet.remove(NAME, `${dir}/b.txt`));
  await op("fs_read missing → null", () => fleet.readFile(NAME, `${dir}/b.txt`));
  await op("fs_delete missing", () => fleet.remove(NAME, `${dir}/b.txt`));
  await op("fs_list missing dir → null", () => fleet.listDir(NAME, "/dev/shm/bg/nothing-here"));
  await op("fs_delete dir recursive", () => fleet.remove(NAME, dir, { recursive: true }));
  const def = hardenedService("bash", ["-c", SVC_SCRIPT]);
  await op("service_put hardened (defines and starts)", () => fleet.putService(NAME, "probe", def));
  await op("hardened service report (api.sock)", () => waitForFile(fleet, SVC_OUT, 20_000));
  await op("service_put identical again (already running = success)", () => fleet.putService(NAME, "probe", def));
  await op("service_start on a running service", () => fleet.startService(NAME, "probe"));
  for (const id of ["cpu_stat", "env_keys", "dns_example", "raw_ip", "gateway_list"] as const) {
    await op(`exec ${id}`, async () => {
      const r = await fleet.exec(NAME, [...FIXED_COMMANDS[id].argv]);
      return { exit: r.exitCode, ms: r.ms, stdout: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 120) };
    });
  }
  await op("exec a command that is not fixed (guard)", () => fleet.exec(NAME, ["bash", "-c", "id"]));
  await op("checkpoint a glass (guard, I-9)", () => fleet.checkpoint(NAME, "never"));
  await op("get", () => fleet.get(NAME));
  await op("list bgx-glass-", async () => (await fleet.list("bgx-glass-")).map((s) => `${s.name}:${s.status}`));
  await op("usage (the door's token)", () => fleet.usage({ start: "2026-11-29T00:00:00Z" }));
  await op("service_stop", () => fleet.stopService(NAME, "probe"));
}

/** N alternating calls: through the Fleet (3 s + one retry), and with a 30 s budget to see natural stall lengths. */
async function stallProbe(quick: Fleet, long: Fleet) {
  phase = "stall";
  const quickMs: number[] = [];
  const longMs: number[] = [];
  const failures: string[] = [];
  for (let i = 0; i < STALL_N; i++) {
    for (const [f, sink] of [
      [quick, quickMs],
      [long, longMs],
    ] as const) {
      const t0 = performance.now();
      try {
        await f.getPolicy(NAME, "network");
        sink.push(Math.round(performance.now() - t0));
      } catch (err) {
        failures.push(`${f === quick ? "quick" : "long"}: ${(err as Error).message.slice(0, 120)}`);
      }
    }
  }
  const mine = attempts.filter((a) => a.phase === "stall");
  return {
    calls_each: STALL_N,
    call: "GET /v1/sprites/<glass>/policy/network",
    fleet_3s_retry: { ms_p50: pct(quickMs, 50), ms_p95: pct(quickMs, 95), ms_max: pct(quickMs, 100), over_2500ms: quickMs.filter((m) => m > 2500).length },
    budget_30s: { ms_p50: pct(longMs, 50), ms_p95: pct(longMs, 95), ms_max: pct(longMs, 100), over_2500ms: longMs.filter((m) => m > 2500).length, over_9000ms: longMs.filter((m) => m >= 9000).length },
    attempts_timed_out: mine.filter((a) => a.timed_out).length,
    attempts_5xx: mine.filter((a) => a.status >= 500).length,
    failures,
  };
}

async function pushRun(fleet: Fleet, chunks: Uint8Array[], streams: number) {
  phase = `push-${streams}`;
  const dir = `/home/sprite/bg/shelf/probe-s${streams}`;
  const per: Array<{ i: number; ms: number; ok: boolean; error: string | null }> = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: streams }, async () => {
      while (next < chunks.length && performance.now() - t0 < RUN_BUDGET_MS) {
        const i = next++;
        const c0 = performance.now();
        try {
          await fleet.writeFile(NAME, `${dir}/blob.part${String(i).padStart(4, "0")}`, chunks[i]!);
          per.push({ i, ms: Math.round(performance.now() - c0), ok: true, error: null });
        } catch (err) {
          per.push({ i, ms: Math.round(performance.now() - c0), ok: false, error: (err as Error).message.slice(0, 120) });
        }
      }
    }),
  );
  const wallMs = performance.now() - t0;
  const okBytes = per.filter((p) => p.ok).length * CHUNK_BYTES;
  const listed = (await fleet.listDir(NAME, dir).catch(() => null))?.filter((e) => e.size === CHUNK_BYTES).length ?? null;
  const mine = attempts.filter((a) => a.phase === phase);
  const ms = per.filter((p) => p.ok).map((p) => p.ms);
  return {
    streams,
    chunks_total: chunks.length,
    chunks_ok: per.filter((p) => p.ok).length,
    chunks_listed_full_size: listed,
    bytes: okBytes,
    wall_s: Math.round(wallMs) / 1000,
    mb_per_s: Math.round((okBytes / 1e6 / (wallMs / 1000)) * 100) / 100,
    chunk_ms_p50: pct(ms, 50),
    chunk_ms_p95: pct(ms, 95),
    chunk_ms_max: pct(ms, 100),
    attempts: mine.length,
    attempts_failed: mine.filter((a) => a.status === 0 || a.status >= 400).map((a) => `${a.status}${a.timed_out ? " timeout" : ""} ${a.ms}ms`),
    stopped_by_budget: per.length < chunks.length,
    errors: per.filter((p) => !p.ok).map((p) => `${p.i}: ${p.error}`),
  };
}

const SHM_SVC_SCRIPT = [
  "d=/home/sprite/bg/svc; mkdir -p $d /dev/shm/bg/svc",
  "{",
  'echo "uid=$(id -u) user=$(id -un)"; grep -E \'^(NoNewPrivs|CapEff)\' /proc/self/status',
  'echo "--- /dev/shm as the service sees it"; stat -c "dev=%d ino=%i" /dev/shm; df -h /dev/shm | tail -n 1; ls -la /dev/shm/bg/m/ 2>&1; cat /dev/shm/bg/m/1.txt 2>&1',
  'echo "--- api.sock"; ls -l /.sprite/api.sock 2>&1',
  "for spec in 'GET /v1/tasks' 'POST /v1/tasks {\"name\":\"bg-probe\",\"expire\":\"2m\"}' 'PUT /v1/tasks/bg-probe {\"expire\":\"2m\"}' 'GET /v1/tasks' 'DELETE /v1/tasks/bg-probe'; do",
  '  set -- $spec; m=$1; p=$2; dd=${3:-}; echo "--- curl $m $p"',
  '  if [ -n "$dd" ]; then curl -sS -m 3 --unix-socket /.sprite/api.sock -X "$m" -H "content-type: application/json" -d "$dd" -w " http=%{http_code}" "http://sprite$p" 2>&1; else curl -sS -m 3 --unix-socket /.sprite/api.sock -X "$m" -w " http=%{http_code}" "http://sprite$p" 2>&1; fi; echo',
  "done",
  'echo "--- bun fetch over the socket"; /.sprite/bin/bun -e \'fetch("http://sprite/v1/tasks",{unix:"/.sprite/api.sock"}).then(async r=>console.log(r.status,(await r.text()).slice(0,200))).catch(e=>console.log("error",e.message))\' 2>&1',
  'echo "--- sudo -n true"; sudo -n true 2>&1; echo "sudo_rc=$?"',
  '} > $d/report.tmp 2>&1; cp $d/report.tmp /dev/shm/bg/svc/report.txt; mv $d/report.tmp $d/report.txt; exec sleep 600',
].join("\n");

const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);

/** Does the privileges POST restart a fresh glass and wipe /dev/shm? Who sees fs/write's /dev/shm files? */
async function shmProbe(fleet: Fleet) {
  phase = "shm";
  const out: Record<string, unknown> = {};
  await fleet.writeFile(NAME, "/dev/shm/bg/m/0.txt", "zero\n", { mode: "0644" });
  out.before_policies_readback = text(await fleet.readFile(NAME, "/dev/shm/bg/m/0.txt"));
  await fleet.writeFile(NAME, "/dev/shm/bg/binder/f.txt", "f\n", { mode: "0644" });
  const bm = await fleet.exec(NAME, [...FIXED_COMMANDS.binder_mount.argv]);
  out.exec_sees_fs_write = bm.stdout.trim().split("\n");
  out.cpu_before = (await fleet.exec(NAME, [...FIXED_COMMANDS.cpu_stat.argv])).stdout.split("\n")[0];
  await fleet.setPolicy(NAME, "network", { rules: GLASS_EGRESS });
  out.network_readback_ok = networkPolicyMatches(await fleet.getPolicy(NAME, "network"), GLASS_EGRESS);
  out.marker_after_network = text(await fleet.readFile(NAME, "/dev/shm/bg/m/0.txt"));
  const t0 = performance.now();
  await fleet.setPolicy(NAME, "privileges", PRIVILEGES);
  out.privileges_post_ms = Math.round(performance.now() - t0);
  const timeline: Array<{ t_ms: number; marker: string; exec: string }> = [];
  let goneSince: number | null = null;
  while (performance.now() - t0 < 25_000) {
    const t = Math.round(performance.now() - t0);
    const marker = await fleet.readFile(NAME, "/dev/shm/bg/m/0.txt").then((b) => (b ? "present" : "gone"), (e: Error) => `error ${e.message.slice(0, 80)}`);
    const exec = await fleet.exec(NAME, [...FIXED_COMMANDS.cpu_stat.argv]).then((r) => (r.exitCode === 0 ? r.stdout.split("\n")[0]! : `exit ${r.exitCode}`), (e: Error) => `error ${e.message.slice(0, 80)}`);
    timeline.push({ t_ms: t, marker, exec });
    if (marker === "gone" && exec.startsWith("usage_usec")) goneSince ??= t;
    if (goneSince !== null && t - goneSince > 3_000) break;
    await Bun.sleep(250);
  }
  out.after_privileges = timeline;
  await fleet.writeFile(NAME, "/dev/shm/bg/m/1.txt", "one\n", { mode: "0644" });
  out.write_after_restart_readback = text(await fleet.readFile(NAME, "/dev/shm/bg/m/1.txt"));
  await Bun.sleep(5_000);
  out.write_after_restart_5s_later = text(await fleet.readFile(NAME, "/dev/shm/bg/m/1.txt"));
  await fleet.putService(NAME, "probe", hardenedService("bash", ["-c", SHM_SVC_SCRIPT]));
  const s0 = performance.now();
  let disk: string | null = null;
  let shm: string | null = null;
  while (performance.now() - s0 < 20_000 && (disk === null || shm === null)) {
    disk ??= text(await fleet.readFile(NAME, "/home/sprite/bg/svc/report.txt").catch(() => null));
    shm ??= text(await fleet.readFile(NAME, "/dev/shm/bg/svc/report.txt").catch(() => null));
    await Bun.sleep(500);
  }
  out.service_report_on_disk = disk;
  out.service_report_in_shm_seen_by_fs_read = shm === null ? null : shm === disk ? "same as disk" : shm;
  out.service_report_ms = Math.round(performance.now() - s0);
  out.exec_view_after = (await fleet.exec(NAME, [...FIXED_COMMANDS.binder_mount.argv])).stdout.trim().split("\n");
  out.marker_1_after_service = text(await fleet.readFile(NAME, "/dev/shm/bg/m/1.txt"));
  await fleet.stopService(NAME, "probe").catch(() => undefined);
  return out;
}

async function main(): Promise<void> {
  const report: Record<string, unknown> = { probe: "w1-door-probe", glass: NAME, started_at: new Date().toISOString(), bun: Bun.version, synthetic: false };
  report.token_file = tokenFileFacts();
  const transport = logged(tokenTransport());
  const quick = createFleet(transport, "door", { mode: "prod" });
  const longTiming: Partial<FleetTiming> = { stallMs: 30_000 };
  const long = createFleet(transport, "door", { mode: "prod", timing: longTiming });

  const existing = (await quick.list("bgx-")).map((s) => s.name);
  report.visible_before = existing;
  if (existing.some((n) => n.startsWith("bgx-glass-"))) throw new Error(`a glass already exists (${existing.join(", ")}): the one slot is busy`);

  phase = "data";
  const d0 = performance.now();
  const chunks = MODE === "shm" ? [] : Array.from({ length: Math.round((MIB * 1024 * 1024) / CHUNK_BYTES) }, () => new Uint8Array(randomBytes(CHUNK_BYTES)));
  report.random_data = { chunks: chunks.length, chunk_bytes: CHUNK_BYTES, ms: Math.round(performance.now() - d0) };

  phase = "create";
  const created = await op("create", () => quick.create(NAME));
  try {
    if (!created) throw new Error("create failed");
    if (MODE === "shm") {
      report.shm = await shmProbe(quick);
      return;
    }
    await birthOps(quick);
    report.stalls = await stallProbe(quick, long);
    const runs = [];
    for (const s of STREAMS) {
      runs.push(await pushRun(quick, chunks, s));
      if (s === 4) {
        phase = "readback";
        const r0 = performance.now();
        const back = await long.readFile(NAME, "/home/sprite/bg/shelf/probe-s4/blob.part0000").catch((e: Error) => e);
        const ms = performance.now() - r0;
        report.readback = back instanceof Uint8Array
          ? { bytes: back.byteLength, sha_ok: createHash("sha256").update(back).digest("hex") === createHash("sha256").update(chunks[0]!).digest("hex"), ms: Math.round(ms), mb_per_s: Math.round((back.byteLength / 1e6 / (ms / 1000)) * 100) / 100 }
          : { error: String(back) };
      }
      await quick.remove(NAME, `/home/sprite/bg/shelf/probe-s${s}`, { recursive: true }).catch(() => undefined);
    }
    report.push = runs;
  } finally {
    phase = "delete";
    report.destroy = await op("destroy (DELETE, then GET until 404)", () => quick.destroy(NAME));
    report.after = await op("get after destroy → null", () => quick.get(NAME));
    report.ops = ops;
    report.attempts_slow_or_failed = attempts.filter((a) => a.ms > 2500 || a.status === 0 || a.status >= 500);
    report.attempt_count = attempts.length;
    report.finished_at = new Date().toISOString();
    writeFileSync(OUT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ out: OUT, glass: NAME, destroy: report.destroy, push: (report.push as Array<{ streams: number; mb_per_s: number }> | undefined)?.map((r) => [r.streams, r.mb_per_s]) }));
  }
}

await main();
