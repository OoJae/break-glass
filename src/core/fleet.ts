/**
 * Fleet: the only way the door and the CLI touch Sprites (BUILD_SPEC §4.1).
 *
 * Two transports carry the same REST calls:
 *   cli    the laptop: spawns `sprite api <path> -- <curl args>`, so the org token never leaves the sprite CLI.
 *   token  bg-door: fetch https://api.sprites.dev with the restricted bgx- token, read once from BG_TOKEN_FILE.
 *
 * createFleet() puts the guards in front of both. fleetOpAllowed() (hg-dev protected, fs confined to each Sprite's
 * tree, FIXED_COMMANDS only on glasses and desks) and adminCallAllowed() run before every request, so a refusal
 * throws before anything is spawned or fetched.
 *
 * Stalls (MEASURED, docs/facts/spike-fleet.md): about 4% of per-Sprite calls stall 9–11.5 s before the first byte,
 * and one ended in a 502 after 19.6 s.
 *   - Idempotent calls get FLEET_TIMING.stallMs (3 s) plus time for their body, and one retry. A timeout, a network
 *     error or a 502/503/504 is retryable for them.
 *   - create and fs rename are sent once, with a budget that outlasts the measured stalls. An unclear outcome
 *     (a timeout or a 5xx) is settled by reading the state back (GET by name, list the directory), never by sending
 *     the call again: a second POST would 409 or spend one of the token's 1000 lifetime creations.
 *   - checkpoint, restore and the two fixed commands that change state (install_ollama, box_delete) are sent once.
 *
 * The ledger gets one "call" row per state-changing call, and one per failed or retried read. It records the path
 * only, never a body, a query or the token. Only rows about a demo glass (-d-) are public. Rows about a -r- glass,
 * the desk or the door go under data.family, so neither a real incident's name nor its desk traffic reaches a public
 * stream (I-27).
 */
import { readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { ledger } from "./ledger.ts";
import {
  ENV,
  EXEC_STDIN_MAX_BYTES,
  FIXED_COMMANDS,
  FS_WRITE_MAX_BYTES,
  GLASS_EGRESS,
  PATHS,
  SERVICE_LOG_WINDOW,
  adminCallAllowed,
  backendsFromEnv,
  fleetOpAllowed,
  isHardened,
  modeFromEnv,
  parseGlassName,
  type BgMode,
  type ExecResult,
  type FixedCommandId,
  type Fleet,
  type FleetActor,
  type FleetOp,
  type FleetOpContext,
  type FsEntry,
  type NetworkRule,
  type PolicyKind,
  type ServiceDef,
  type ServiceStatus,
  type SpriteFs,
  type SpriteInfo,
  type SpritesRequest,
  type SpritesResponse,
  type SpritesTransport,
} from "../shared/contracts.ts";

export { nodeFs as localFs } from "../shared/airlock-io.ts";

export const SPRITES_API = "https://api.sprites.dev";

/** The connector gateway only. Kept for older callers; the same rules as GLASS_EGRESS. */
export const GATEWAY_ONLY_POLICY: readonly NetworkRule[] = GLASS_EGRESS;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** A guard refused the call. Nothing was spawned or fetched. */
export class FleetRefusedError extends Error {
  override readonly name = "FleetRefusedError";
}

/** The transport got no HTTP answer. `timedOut`: the attempt's budget ran out (a stall, or a slow link). */
export class TransportError extends Error {
  override readonly name = "TransportError";
  constructor(
    message: string,
    readonly timedOut: boolean,
  ) {
    super(message);
  }
}

/** An answer this call cannot accept, including an error event inside a 200 stream. `detail` is the API's own words. */
export class FleetError extends Error {
  override readonly name = "FleetError";
  constructor(
    readonly op: FleetOp,
    readonly sprite: string | null,
    readonly status: number,
    readonly detail: string,
  ) {
    super(`${op}${sprite ? ` ${sprite}` : ""} → ${status ? `HTTP ${status}` : "no answer"}${detail ? `: ${detail}` : ""}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Timing and retry rules
// ---------------------------------------------------------------------------------------------

export interface FleetTiming {
  /** One attempt of an idempotent call, before any body time. Normal calls take 0.14–0.31 s door-side and at most 2.8 s (p95) from the laptop. */
  stallMs: number;
  /** Request bodies add time at this rate (the laptop's uplink MEASURED 0.40 MB/s). */
  bodyBytesPerS: number;
  /** Extra time for fs read and list answers (airlock files are at most 256 KiB). */
  readExtraMs: number;
  /** The single attempt of create and rename: longer than every measured stall that succeeded (11.8 s). */
  oneShotMs: number;
  /** Default budget for a command; the fixed commands' own limits are at most 5 s (curl -m 5). */
  execMs: number;
  /** service stop waits for the process (the API's own default is 10 s). */
  stopMs: number;
  /** checkpoint and restore (a checkpoint took 38.9 s while a large download was writing). */
  slowMs: number;
  /** destroy: poll GET until a 404, this long and this often. */
  confirm404Ms: number;
  confirmPollMs: number;
}
export const FLEET_TIMING: Readonly<FleetTiming> = {
  stallMs: 3_000,
  bodyBytesPerS: 250_000,
  readExtraMs: 2_000,
  oneShotMs: 15_000,
  execMs: 10_000,
  stopMs: 13_000,
  slowMs: 90_000,
  confirm404Ms: 30_000,
  confirmPollMs: 500,
};

/** Statuses an idempotent call retries once (a stall can end in a 502, MEASURED). */
const RETRY_STATUS: ReadonlySet<number> = new Set([502, 503, 504]);
/** Fixed commands that only read, so a stalled one may run again. box_delete and install_ollama are never repeated. */
const READ_ONLY_COMMANDS: ReadonlySet<FixedCommandId> = new Set([
  "dns_example",
  "dns_registry",
  "raw_ip",
  "env_keys",
  "gateway_list",
  "ollama_ps",
  "binder_mount",
  "box_access",
  "cpu_stat",
]);
/** Reads that leave no ledger row when they succeed (the courier polls every 500 ms). */
const QUIET_OPS: ReadonlySet<FleetOp> = new Set(["list", "get", "fs_read", "fs_list", "policy_get", "service_get", "usage"]);
const POLICY_KINDS: ReadonlySet<string> = new Set(["network", "privileges", "resources"]);
/** Sprite and service names: lowercase letters, digits and dashes (uppercase gets a 400, MEASURED). */
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const FILE_MODE_RE = /^0?[0-7]{3}$/;
const CHECKPOINT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** Used when a caller of a transport sets no timeout. */
const DEFAULT_TRANSPORT_TIMEOUT_MS = 30_000;

/** The FIXED_COMMANDS id whose argv is exactly `argv`, or null. */
export function fixedCommandId(argv: readonly string[]): FixedCommandId | null {
  for (const [id, c] of Object.entries(FIXED_COMMANDS)) {
    if (c.argv.length === argv.length && c.argv.every((a, i) => a === argv[i])) return id as FixedCommandId;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Exec framing
// ---------------------------------------------------------------------------------------------

/**
 * Decode a POST /exec body. MEASURED framing: 0x01 starts stdout, 0x02 starts stderr, and 0x03 is followed by one
 * exit-code byte. Frames carry no length prefix, so a payload runs to the next marker. Bytes before any marker are
 * stdout. A body cut before its exit byte has exitCode null.
 */
export function parseExecFrames(body: Uint8Array): { stdout: string; stderr: string; exitCode: number | null } {
  const out: number[] = [];
  const err: number[] = [];
  let sink = out;
  let exitCode: number | null = null;
  for (let i = 0; i < body.length; i++) {
    const b = body[i]!;
    if (b === 0x01) sink = out;
    else if (b === 0x02) sink = err;
    else if (b === 0x03) {
      exitCode = i + 1 < body.length ? body[i + 1]! : null;
      break;
    } else sink.push(b);
  }
  const dec = new TextDecoder();
  return { stdout: dec.decode(new Uint8Array(out)), stderr: dec.decode(new Uint8Array(err)), exitCode };
}

// ---------------------------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------------------------

interface Body {
  bytes: Uint8Array;
  contentType: string;
}

const toBytes = (d: Uint8Array | string): Uint8Array => (typeof d === "string" ? new TextEncoder().encode(d) : d);

function requestBody(req: SpritesRequest): Body | null {
  if (req.json !== undefined) return { bytes: toBytes(JSON.stringify(req.json)), contentType: "application/json" };
  if (req.body !== undefined) return { bytes: toBytes(req.body), contentType: "application/octet-stream" };
  return null;
}

function requestHeaders(req: SpritesRequest, body: Body | null): Record<string, string> {
  const headers: Record<string, string> = { ...(req.headers ?? {}) };
  const hasType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
  if (body && !hasType) headers["content-type"] = body.contentType;
  return headers;
}

/** `path?query`, with repeated keys for array values (exec's cmd= and env=). */
export function pathWithQuery(req: Pick<SpritesRequest, "path" | "query">): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (Array.isArray(v)) for (const item of v) q.append(k, String(item));
    else q.append(k, String(v));
  }
  const s = q.toString();
  return s ? `${req.path}?${s}` : req.path;
}

function guardAdmin(actor: FleetActor, req: SpritesRequest, opts: { mode: BgMode; approved: boolean }): void {
  const r = adminCallAllowed(actor, req.method, req.path, opts);
  if (!r.ok) throw new FleetRefusedError(r.reason);
}

/** At most `max` tasks at once; a finishing task hands its slot straight to the next waiter. */
function limiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** The last header block curl wrote with -D (after any 100 Continue), as lowercase names. */
function parseHeaderDump(dump: string): Record<string, string> {
  const blocks = dump.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//.test(b.trim()));
  const last = blocks.at(-1) ?? "";
  const headers: Record<string, string> = {};
  for (const line of last.split(/\r?\n/).slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

async function readOrEmpty(path: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(path));
  } catch {
    return new Uint8Array(0); // curl writes no file for an empty body (204)
  }
}

const STATUS_MARK = "__BG_STATUS__";

async function spriteApi(bin: string, req: SpritesRequest): Promise<SpritesResponse> {
  const body = requestBody(req);
  const timeoutMs = req.timeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
  const dir = await mkdtemp(join(tmpdir(), "bg-sprite-api-"));
  const bodyFile = join(dir, "body");
  const headFile = join(dir, "headers");
  const args = [bin, "api", pathWithQuery(req), "--", "-X", req.method, "-sS", "-o", bodyFile, "-D", headFile];
  args.push("-w", `\n${STATUS_MARK}%{http_code}\n`, "--max-time", (timeoutMs / 1000).toFixed(3));
  for (const [k, v] of Object.entries(requestHeaders(req, body))) args.push("-H", `${k}: ${v}`);
  if (body) args.push("--data-binary", "@-");
  try {
    const t0 = performance.now();
    // stderr carries the CLI's banners ("Calling API", "URL:", "bind: warning"): ignored.
    const proc = Bun.spawn(args, { stdin: body ? body.bytes : "ignore", stdout: "pipe", stderr: "ignore" });
    let killed = false;
    const backstop = setTimeout(() => {
      killed = true;
      proc.kill();
    }, timeoutMs + 1_000);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(backstop);
    const m = new RegExp(`${STATUS_MARK}(\\d{3})`).exec(out);
    const status = m ? Number(m[1]) : 0;
    if (status === 0) {
      const timedOut = killed || code === 28 || performance.now() - t0 >= timeoutMs;
      throw new TransportError(`${req.method} ${req.path}: ${timedOut ? `no answer within ${timeoutMs} ms` : `sprite api exited ${code} with no HTTP status`}`, timedOut);
    }
    return { status, headers: parseHeaderDump(new TextDecoder().decode(await readOrEmpty(headFile))), body: await readOrEmpty(bodyFile) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The laptop transport: `sprite api` holds the org token, so this process never sees it. At most `concurrency`
 * (default 4) spawns at once. adminCallAllowed runs for every path, as actor "cli": admin writes need BG_MODE=prod
 * and BG_APPROVED_ADMIN=1, which only the user sets.
 */
export function cliTransport(opts: { bin?: string; concurrency?: number; env?: Record<string, string | undefined> } = {}): SpritesTransport {
  const bin = opts.bin ?? "sprite";
  const gate = limiter(opts.concurrency ?? 4);
  const env = opts.env ?? process.env;
  const admin = { mode: modeFromEnv(env), approved: env[ENV.approvedAdmin] === "1" };
  return {
    kind: "cli",
    async request(req) {
      guardAdmin("cli", req, admin);
      return gate(() => spriteApi(bin, req));
    },
  };
}

function readTokenFile(file: string): string {
  const st = statSync(file);
  if ((st.mode & 0o077) !== 0) throw new Error(`${file} is readable by group or others (mode ${(st.mode & 0o777).toString(8)}); expected 0400`);
  const token = readFileSync(file, "utf8").trim();
  if (!token) throw new Error(`${file} is empty`);
  return token;
}

function isLoopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/**
 * The door's transport on bg-door. Reads the token once (the file must not be group- or world-readable) and never
 * logs it, sends it only over https (plain http only to loopback, for tests), and never follows a redirect with it.
 * The door never calls org-admin routes, so those are refused before any fetch.
 */
export function tokenTransport(opts: { tokenFile?: string; api?: string } = {}): SpritesTransport {
  const api = new URL(opts.api ?? SPRITES_API);
  if (api.protocol !== "https:" && !isLoopback(api)) throw new Error(`token transport: ${api.origin} is not https`);
  const base = api.toString().replace(/\/+$/, "");
  const token = readTokenFile(opts.tokenFile ?? PATHS.door.token);
  return {
    kind: "token",
    async request(req) {
      guardAdmin("door", req, { mode: "prod", approved: false });
      const body = requestBody(req);
      const timeoutMs = req.timeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
      try {
        const res = await fetch(`${base}${pathWithQuery(req)}`, {
          method: req.method,
          headers: { ...requestHeaders(req, body), authorization: `Bearer ${token}` },
          body: body ? (body.bytes as Uint8Array<ArrayBuffer>) : undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => (headers[k] = v));
        return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
      } catch (err) {
        const name = (err as Error | null)?.name;
        if (name === "TimeoutError" || name === "AbortError") throw new TransportError(`${req.method} ${req.path}: no answer within ${timeoutMs} ms`, true);
        throw new TransportError(`${req.method} ${req.path}: ${(err as Error | null)?.message ?? "fetch failed"}`, false);
      }
    },
  };
}

/** BG_TRANSPORT (via backendsFromEnv, which refuses token + hg-dev): token reads BG_TOKEN_FILE, cli uses `sprite api`. */
export function transportFromEnv(env: Record<string, string | undefined> = process.env): SpritesTransport {
  return backendsFromEnv(env).transport === "token" ? tokenTransport({ tokenFile: env[ENV.tokenFile] ?? PATHS.door.token }) : cliTransport({ env });
}

// ---------------------------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------------------------

const textOf = (res: SpritesResponse): string => new TextDecoder().decode(res.body);

function jsonOf(res: SpritesResponse): unknown {
  try {
    return JSON.parse(textOf(res));
  } catch {
    return null;
  }
}

/** The API's own error words, on one line, at most 200 characters. */
function apiError(res: SpritesResponse): string {
  const j = jsonOf(res) as { error?: unknown; message?: unknown; errors?: unknown } | null;
  const words =
    typeof j?.error === "string" ? j.error : typeof j?.message === "string" ? j.message : Array.isArray(j?.errors) ? j.errors.map(String).join("; ") : textOf(res);
  return words.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** NDJSON lines of a streamed answer (restore, checkpoint, services); lines that are not JSON objects are skipped. */
function streamEvents(res: SpritesResponse): Array<Record<string, unknown>> {
  return textOf(res)
    .split("\n")
    .flatMap((line) => {
      try {
        const v: unknown = JSON.parse(line);
        return v !== null && typeof v === "object" && !Array.isArray(v) ? [v as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    });
}

/** The first {"type":"error"} event's words, or null. MEASURED: a missing checkpoint id restores with HTTP 200 and this event. */
function streamError(res: SpritesResponse): string | null {
  const e = streamEvents(res).find((ev) => ev.type === "error");
  return e ? String(e.error ?? e.data ?? "error").slice(0, 200) : null;
}

/** MEASURED: a re-PUT of an identical running service answers {"message":"Service already running with that command, use … restart"}. */
function alreadyRunning(res: SpritesResponse): boolean {
  const j = jsonOf(res) as { message?: unknown } | null;
  return typeof j?.message === "string" && /already running/i.test(j.message);
}

function spriteInfo(x: unknown): SpriteInfo | null {
  const r = x as Record<string, unknown> | null;
  if (typeof r?.name !== "string") return null;
  return {
    name: r.name,
    status: typeof r.status === "string" ? r.status : "unknown",
    created_at: typeof r.created_at === "string" ? r.created_at : "",
    url: typeof r.url === "string" ? r.url : null,
  };
}

function fsEntry(x: unknown): FsEntry[] {
  const r = x as Record<string, unknown> | null;
  if (typeof r?.name !== "string" || typeof r.path !== "string") return [];
  return [{ name: r.name, path: r.path, size: Number(r.size ?? 0), isDir: r.isDir === true, modTime: typeof r.modTime === "string" ? r.modTime : "" }];
}

// ---------------------------------------------------------------------------------------------
// The Fleet
// ---------------------------------------------------------------------------------------------

interface Call {
  op: FleetOp;
  sprite: string | null;
  req: SpritesRequest;
  timeoutMs: number;
  retry: boolean;
}

interface Attempt {
  status: number;
  ms: number;
  timed_out: boolean;
}

function recordCall(actor: FleetActor, c: Call, attempts: Attempt[], bytesOut: number, bytesIn: number): void {
  const last = attempts.at(-1)!;
  const failed = last.status === 0 || last.status >= 500;
  if (QUIET_OPS.has(c.op) && attempts.length === 1 && !failed) return;
  const ms = attempts.reduce((n, a) => n + a.ms, 0);
  const outcome = last.status ? String(last.status) : last.timed_out ? "timeout" : "no answer";
  const payload = { op: c.op, sprite: c.sprite, attempts };
  ledger().record({
    kind: "call",
    actor,
    provider: "sprites",
    endpoint: c.req.path,
    status: last.status,
    ms,
    bytesOut,
    bytesIn,
    summary: `${c.op}${c.sprite ? ` ${c.sprite}` : ""} → ${outcome}${attempts.length > 1 ? ` (${attempts.length} attempts)` : ""}`,
    data: c.sprite === null || parseGlassName(c.sprite)?.letter === "d" ? { public: payload } : { family: payload },
  });
}

/**
 * The Fleet over a transport. `mode` and `approvedAdmin` feed adminCallAllowed (dev and unapproved by default).
 * `timing` overrides FLEET_TIMING (tests).
 */
export function createFleet(
  transport: SpritesTransport,
  actor: FleetActor,
  opts: { mode?: BgMode; approvedAdmin?: boolean; timing?: Partial<FleetTiming> } = {},
): Fleet {
  const admin = { mode: opts.mode ?? "dev", approved: opts.approvedAdmin ?? false };
  const t: FleetTiming = { ...FLEET_TIMING, ...opts.timing };
  const bodyMs = (bytes: number) => Math.ceil((bytes / t.bodyBytesPerS) * 1000);
  const sp = (name: string, rest = "") => `/v1/sprites/${name}${rest}`;

  function allow(name: string | null, op: FleetOp, ctx: FleetOpContext = {}): void {
    if (name !== null && !NAME_RE.test(name)) throw new FleetRefusedError(`${op}: ${JSON.stringify(name)} is not a Sprite name`);
    const r = fleetOpAllowed(actor, name, op, ctx);
    if (!r.ok) throw new FleetRefusedError(r.reason);
  }

  async function send(c: Call): Promise<SpritesResponse> {
    guardAdmin(actor, c.req, admin);
    const bytesOut = requestBody(c.req)?.bytes.byteLength ?? 0;
    const attempts: Attempt[] = [];
    for (;;) {
      const a0 = performance.now();
      const ms = () => Math.round(performance.now() - a0);
      const again = c.retry && attempts.length === 0;
      try {
        const res = await transport.request({ ...c.req, timeoutMs: c.timeoutMs });
        attempts.push({ status: res.status, ms: ms(), timed_out: false });
        if (again && RETRY_STATUS.has(res.status)) continue;
        recordCall(actor, c, attempts, bytesOut, res.body.byteLength);
        return res;
      } catch (err) {
        if (!(err instanceof TransportError)) throw err;
        attempts.push({ status: 0, ms: ms(), timed_out: err.timedOut });
        if (again) continue;
        recordCall(actor, c, attempts, bytesOut, 0);
        throw err;
      }
    }
  }

  /** Accept `ok` statuses; anything else throws with the API's own words. */
  function accept(res: SpritesResponse, op: FleetOp, sprite: string | null, ok: readonly number[]): SpritesResponse {
    if (!ok.includes(res.status)) throw new FleetError(op, sprite, res.status, apiError(res));
    return res;
  }

  /** An unclear create (timeout or 5xx) is settled by GET, never by a second POST. */
  async function adoptCreated(name: string, why: string, status: number): Promise<SpriteInfo> {
    const found = await fleet.get(name);
    if (found) return found;
    throw new FleetError("create", name, status, `${why}, and GET ${name} found nothing (not sent again)`);
  }

  /** An unclear rename is settled by listing: it happened if the destination is there and the source is not. */
  async function renameHappened(name: string, from: string, to: string): Promise<boolean> {
    const destDir = await fleet.listDir(name, posix.dirname(to));
    const srcDir = posix.dirname(from) === posix.dirname(to) ? destDir : await fleet.listDir(name, posix.dirname(from));
    const has = (list: FsEntry[] | null, path: string) => (list ?? []).some((e) => e.name === posix.basename(path));
    return has(destDir, to) && !has(srcDir, from);
  }

  function serviceName(service: string): string {
    if (!NAME_RE.test(service)) throw new FleetRefusedError(`${JSON.stringify(service)} is not a service name`);
    return service;
  }

  const fleet: Fleet = {
    transport: transport.kind,

    async list(prefix = "") {
      allow(null, "list");
      const out: SpriteInfo[] = [];
      let token: string | null = null;
      for (let page = 0; page < 20; page++) {
        const query: Record<string, string | number> = { max_results: 500 };
        if (prefix) query.prefix = prefix;
        if (token) query.continuation_token = token;
        const res = accept(await send({ op: "list", sprite: null, req: { method: "GET", path: "/v1/sprites", query }, timeoutMs: t.stallMs, retry: true }), "list", null, [200]);
        // MEASURED: the body carries both `sprites` and `data`.
        const body = jsonOf(res) as { sprites?: unknown; data?: unknown; has_more?: unknown; next_continuation_token?: unknown } | null;
        const rows = Array.isArray(body?.sprites) ? body.sprites : Array.isArray(body?.data) ? body.data : [];
        for (const row of rows) {
          const s = spriteInfo(row);
          if (s && s.name.startsWith(prefix)) out.push(s);
        }
        token = body?.has_more === true && typeof body.next_continuation_token === "string" ? body.next_continuation_token : null;
        if (!token) break;
      }
      return out;
    },

    async get(name) {
      allow(name, "get");
      const res = await send({ op: "get", sprite: name, req: { method: "GET", path: sp(name) }, timeoutMs: t.stallMs, retry: true });
      if (res.status === 404) return null;
      const info = spriteInfo(jsonOf(accept(res, "get", name, [200])));
      if (!info) throw new FleetError("get", name, res.status, "the answer has no sprite name");
      return info;
    },

    async create(name, o = {}) {
      allow(name, "create");
      const req: SpritesRequest = { method: "POST", path: "/v1/sprites", json: { name, url_settings: { auth: o.urlAuth ?? "sprite" } } };
      let res: SpritesResponse;
      try {
        res = await send({ op: "create", sprite: name, req, timeoutMs: t.oneShotMs, retry: false });
      } catch (err) {
        if (err instanceof TransportError) return adoptCreated(name, err.message, 0);
        throw err;
      }
      if (res.status >= 500) return adoptCreated(name, `HTTP ${res.status}: ${apiError(res)}`, res.status);
      const info = spriteInfo(jsonOf(accept(res, "create", name, [200, 201])));
      if (!info) throw new FleetError("create", name, res.status, "the answer has no sprite name");
      return info;
    },

    async destroy(name) {
      allow(name, "destroy");
      const t0 = performance.now();
      const res = accept(await send({ op: "destroy", sprite: name, req: { method: "DELETE", path: sp(name) }, timeoutMs: t.stallMs, retry: true }), "destroy", name, [200, 204, 404]);
      const deadline = t0 + t.confirm404Ms;
      let confirmed404 = false;
      for (;;) {
        try {
          if ((await fleet.get(name)) === null) {
            confirmed404 = true;
            break;
          }
        } catch (err) {
          if (!(err instanceof TransportError || err instanceof FleetError)) throw err; // keep polling until the deadline
        }
        if (performance.now() >= deadline) break;
        await Bun.sleep(t.confirmPollMs);
      }
      return { status: res.status, confirmed404, ms: Math.round(performance.now() - t0) };
    },

    async exec(name, cmd, o = {}) {
      const env = o.env ?? {};
      allow(name, "exec", { argv: cmd, env });
      const stdin = o.stdin === undefined ? null : toBytes(o.stdin);
      if (stdin && stdin.byteLength > EXEC_STDIN_MAX_BYTES) throw new RangeError(`exec stdin is ${stdin.byteLength} B; the limit is ${EXEC_STDIN_MAX_BYTES} B`);
      const query: Record<string, string | boolean | readonly string[]> = { cmd: [...cmd] };
      const pairs = Object.entries(env).map(([k, v]) => `${k}=${v}`);
      if (pairs.length) query.env = pairs;
      if (o.dir) query.dir = o.dir;
      if (stdin) query.stdin = true;
      const id = fixedCommandId(cmd);
      const t0 = performance.now();
      const req: SpritesRequest = { method: "POST", path: sp(name, "/exec"), query, ...(stdin ? { body: stdin } : {}) };
      const res = accept(
        await send({ op: "exec", sprite: name, req, timeoutMs: (o.timeoutMs ?? t.execMs) + bodyMs(stdin?.byteLength ?? 0), retry: id !== null && READ_ONLY_COMMANDS.has(id) }),
        "exec",
        name,
        [200],
      );
      return { ...parseExecFrames(res.body), ms: Math.round(performance.now() - t0) } satisfies ExecResult;
    },

    async readFile(name, path) {
      allow(name, "fs_read", { path });
      const req: SpritesRequest = { method: "GET", path: sp(name, "/fs/read"), query: { path, workingDir: "/" } };
      const res = await send({ op: "fs_read", sprite: name, req, timeoutMs: t.stallMs + t.readExtraMs, retry: true });
      if (res.status === 404) return null;
      return accept(res, "fs_read", name, [200]).body;
    },

    async writeFile(name, path, data, o = {}) {
      allow(name, "fs_write", { path });
      const body = toBytes(data);
      if (body.byteLength > FS_WRITE_MAX_BYTES) {
        throw new RangeError(`${path}: ${body.byteLength} B is over the ${FS_WRITE_MAX_BYTES} B fs/write limit (MEASURED: 16 MiB + 1 B → 502 after 12 s)`);
      }
      if (o.mode !== undefined && !FILE_MODE_RE.test(o.mode)) throw new RangeError(`file mode ${JSON.stringify(o.mode)} is not octal like 0644`);
      const query: Record<string, string | boolean> = { path, workingDir: "/", mkdir: o.mkdir ?? true };
      if (o.mode) query.mode = o.mode;
      const req: SpritesRequest = { method: "PUT", path: sp(name, "/fs/write"), query, body, headers: { "content-type": "application/octet-stream" } };
      accept(await send({ op: "fs_write", sprite: name, req, timeoutMs: t.stallMs + bodyMs(body.byteLength), retry: true }), "fs_write", name, [200, 201]);
    },

    async listDir(name, path) {
      allow(name, "fs_list", { path });
      const req: SpritesRequest = { method: "GET", path: sp(name, "/fs/list"), query: { path, workingDir: "/" } };
      const res = await send({ op: "fs_list", sprite: name, req, timeoutMs: t.stallMs + t.readExtraMs, retry: true });
      if (res.status === 404) return null;
      const body = jsonOf(accept(res, "fs_list", name, [200])) as { entries?: unknown } | null;
      return (Array.isArray(body?.entries) ? body.entries : []).flatMap(fsEntry);
    },

    async rename(name, from, to) {
      allow(name, "fs_rename", { path: from, dest: to });
      const req: SpritesRequest = { method: "POST", path: sp(name, "/fs/rename"), json: { source: from, dest: to, workingDir: "/", asRoot: false } };
      let status = 0;
      let detail = "";
      try {
        const res = await send({ op: "fs_rename", sprite: name, req, timeoutMs: t.oneShotMs, retry: false });
        if (res.status === 200) return;
        if (res.status < 500) throw new FleetError("fs_rename", name, res.status, apiError(res));
        status = res.status;
        detail = apiError(res);
      } catch (err) {
        if (!(err instanceof TransportError)) throw err;
        detail = err.message;
      }
      if (await renameHappened(name, from, to)) return;
      throw new FleetError("fs_rename", name, status, `${detail}; ${to} is not there (not sent again)`);
    },

    async remove(name, path, o = {}) {
      allow(name, "fs_delete", { path });
      const req: SpritesRequest = { method: "DELETE", path: sp(name, "/fs/delete"), json: { path, workingDir: "/", recursive: o.recursive ?? false, asRoot: false } };
      accept(await send({ op: "fs_delete", sprite: name, req, timeoutMs: t.stallMs, retry: true }), "fs_delete", name, [200, 204, 404]);
    },

    async setPolicy(name, kind, body) {
      // The guard refuses a privileges policy on any glass and on bg-door once it knows the kind (I-25).
      allow(name, "policy_set", { policy: kind });
      if (!POLICY_KINDS.has(kind)) throw new FleetRefusedError(`unknown policy ${JSON.stringify(kind)}`);
      const req: SpritesRequest = { method: "POST", path: sp(name, `/policy/${kind}`), json: body };
      accept(await send({ op: "policy_set", sprite: name, req, timeoutMs: t.stallMs, retry: true }), "policy_set", name, [200, 204]);
    },

    async getPolicy(name, kind: PolicyKind) {
      allow(name, "policy_get", { policy: kind });
      if (!POLICY_KINDS.has(kind)) throw new FleetRefusedError(`unknown policy ${JSON.stringify(kind)}`);
      const res = await send({ op: "policy_get", sprite: name, req: { method: "GET", path: sp(name, `/policy/${kind}`) }, timeoutMs: t.stallMs, retry: true });
      if (res.status === 404) return null;
      return jsonOf(accept(res, "policy_get", name, [200]));
    },

    async putService(name, service, def: ServiceDef) {
      allow(name, "service_put", { service });
      if (!isHardened(def)) throw new FleetRefusedError(`service ${service} on ${name} does not run through SERVICE_HARDENING (I-24); build it with hardenedService()`);
      const req: SpritesRequest = { method: "PUT", path: sp(name, `/services/${serviceName(service)}`), query: { duration: SERVICE_LOG_WINDOW }, json: def };
      const res = await send({ op: "service_put", sprite: name, req, timeoutMs: t.stallMs, retry: true });
      if (alreadyRunning(res)) return;
      accept(res, "service_put", name, [200, 201]);
      const err = streamError(res);
      if (err) throw new FleetError("service_put", name, res.status, err);
    },

    async startService(name, service) {
      allow(name, "service_start", { service });
      const req: SpritesRequest = { method: "POST", path: sp(name, `/services/${serviceName(service)}/start`), query: { duration: SERVICE_LOG_WINDOW } };
      const res = accept(await send({ op: "service_start", sprite: name, req, timeoutMs: t.stallMs, retry: true }), "service_start", name, [200]);
      const err = streamError(res);
      if (err) throw new FleetError("service_start", name, res.status, err);
    },

    async stopService(name, service) {
      allow(name, "service_stop", { service });
      const req: SpritesRequest = { method: "POST", path: sp(name, `/services/${serviceName(service)}/stop`) };
      const res = accept(await send({ op: "service_stop", sprite: name, req, timeoutMs: t.stopMs, retry: true }), "service_stop", name, [200]);
      const err = streamError(res);
      if (err) throw new FleetError("service_stop", name, res.status, err);
    },

    async serviceStatus(name, service) {
      allow(name, "service_get", { service });
      const req: SpritesRequest = { method: "GET", path: sp(name, `/services/${serviceName(service)}`) };
      const res = await send({ op: "service_get", sprite: name, req, timeoutMs: t.stallMs, retry: true });
      if (res.status === 404) return null;
      return serviceStatusOf(jsonOf(accept(res, "service_get", name, [200])), name);
    },

    async checkpoint(name, comment) {
      allow(name, "checkpoint");
      const t0 = performance.now();
      const req: SpritesRequest = { method: "POST", path: sp(name, "/checkpoint"), json: { comment } };
      const res = accept(await send({ op: "checkpoint", sprite: name, req, timeoutMs: t.slowMs, retry: false }), "checkpoint", name, [200]);
      const err = streamError(res);
      if (err) throw new FleetError("checkpoint", name, res.status, err);
      const done = streamEvents(res).find((ev) => ev.type === "complete");
      const id = /\b(v\d+)\b/.exec(String(done?.data ?? ""))?.[1];
      if (!id) throw new FleetError("checkpoint", name, res.status, "the stream named no checkpoint");
      return { id, ms: Math.round(performance.now() - t0) };
    },

    async restore(name, checkpointId) {
      allow(name, "restore");
      if (!CHECKPOINT_ID_RE.test(checkpointId)) throw new FleetRefusedError(`${JSON.stringify(checkpointId)} is not a checkpoint id`);
      const t0 = performance.now();
      const req: SpritesRequest = { method: "POST", path: sp(name, `/checkpoints/${checkpointId}/restore`) };
      const res = accept(await send({ op: "restore", sprite: name, req, timeoutMs: t.slowMs, retry: false }), "restore", name, [200]);
      const err = streamError(res);
      if (err) throw new FleetError("restore", name, res.status, err);
      return { ms: Math.round(performance.now() - t0) };
    },

    async usage(query) {
      allow(null, "usage");
      const q: Record<string, string> = { start: query.start };
      if (query.end) q.end = query.end;
      if (query.interval) q.interval = query.interval;
      if (query.group_by) q.group_by = query.group_by;
      const res = await send({ op: "usage", sprite: null, req: { method: "GET", path: "/v1/usage", query: q }, timeoutMs: t.stallMs, retry: true });
      return jsonOf(accept(res, "usage", null, [200]));
    },
  };
  return fleet;
}

/**
 * GET …/services/{svc} as a ServiceStatus. MEASURED (hg-dev, 09:25 UTC): the definition {cmd, args, env, dir, needs}
 * plus state {status, pid, started_at}. Only the state and isHardened() of the definition leave this function, so
 * a service's env never travels through the port.
 */
export function serviceStatusOf(body: unknown, sprite: string): ServiceStatus {
  const b = (body ?? {}) as { cmd?: unknown; args?: unknown; needs?: unknown; state?: { status?: unknown; pid?: unknown; started_at?: unknown } };
  const state = b.state;
  if (!state || typeof state.status !== "string") throw new FleetError("service_get", sprite, 200, "the answer has no state.status");
  const args = Array.isArray(b.args) ? b.args.filter((a): a is string => typeof a === "string") : [];
  const needs = Array.isArray(b.needs) ? b.needs.filter((n): n is string => typeof n === "string") : [];
  return {
    status: state.status,
    pid: typeof state.pid === "number" ? state.pid : null,
    started_at: typeof state.started_at === "string" ? state.started_at : null,
    hardened: typeof b.cmd === "string" && isHardened({ cmd: b.cmd, args, needs }),
  };
}

/** A directory tree on another Sprite as a SpriteFs (the courier's view of a glass or the desk). A missing directory lists as []. */
export function fleetFs(fleet: Fleet, sprite: string): SpriteFs {
  return {
    where: sprite,
    list: async (dir) => (await fleet.listDir(sprite, dir)) ?? [],
    read: (path) => fleet.readFile(sprite, path),
    write: (path, data, o) => fleet.writeFile(sprite, path, data, { mkdir: true, mode: o?.mode ?? "0644" }),
    rename: (from, to) => fleet.rename(sprite, from, to),
    remove: (path, o) => fleet.remove(sprite, path, o),
  };
}
