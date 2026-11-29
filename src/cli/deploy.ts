/**
 * Deploys (BUILD_SPEC §5 W5): put a freshly built bundle and the files it reads on a Sprite, restart its hardened
 * service, and check it.
 *
 *   1. Read what is there now: the running bundle's bytes and each file's previous bytes (or "absent").
 *   2. Write <bundle>.next and the files, move the running bundle to <bundle>.prev, rename .next in, restart (PUT,
 *      stop, start). Every idempotent call gets a second try after a stall; renames are sent once.
 *   3. Check: the bundle and every file read back with the expected sha256; the service is running, hardened and keeps
 *      its pid while it settles (when the Fleet has serviceStatus); then the target's own probe (the door's /health).
 *   4. If any step after the first write throws, or the check fails, roll back: the files get their previous bytes (new
 *      ones are removed), the previous bundle is renamed back, the service is restarted, and the same check runs against
 *      the previous sha256s. A first deploy has nothing to restore, so its service is stopped. If the rollback fails
 *      too, a service this deploy stopped is started again, so it is never left with no process.
 * Checkpoint and restore are P2.
 */
import { isHardened, type Fleet, type ServiceDef } from "../shared/contracts.ts";
import { sha256Hex } from "./bundle.ts";

export interface AppFile {
  /** Absolute path on the Sprite. */
  path: string;
  data: Uint8Array;
  /** fs/write mode; default 0644. */
  mode?: string;
}
export interface Check {
  ok: boolean;
  detail: string;
}
export interface AppTarget {
  sprite: string;
  service: string;
  /** Absolute path of the bundle the service runs, e.g. PATHS.desk.bundle. */
  bundlePath: string;
  def: ServiceDef;
  /** Files the service reads besides its bundle (configs, decks, the UI). Written before the restart, put back on a rollback. */
  files: readonly AppFile[];
  /** A check of the running service after the read-back, e.g. the door's /health. */
  probe?: () => Promise<Check>;
}
export interface DeployResult extends Check {
  rolledBack: boolean;
}
export interface DeployOptions {
  log: (line: string) => void;
  /** How long the service must keep its pid after the restart (serviceStatus is read before and after). */
  settleMs?: number;
  /** Bun.sleep; tests pass a clock that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * An env file a fixed service definition sources (`set -a && . <file>`): door.env, desk.env. Every value is a path, a
 * URL, an enum or a connection list, so a shell can source it as it is; anything else throws.
 */
export function envFileText(env: Record<string, string>): string {
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || !/^[A-Za-z0-9_.:/,=+@-]*$/.test(v)) throw new Error(`env ${k}: the value has a character an env file cannot hold safely`);
  }
  return `${Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")}\n`;
}

/** The cli transport spawns at most 4 `sprite api` processes at once (§4.1). */
const PARALLEL = 4;
export const SERVICE_SETTLE_MS = 3_000;
export const SERVICE_START_MS = 10_000;
const START_POLL_MS = 1_000;
const RETRY_PAUSE_MS = 2_000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const statusOf = (e: unknown) => (e as { status?: unknown } | null)?.status;
const shaOrNull = (b: Uint8Array | null) => (b ? sha256Hex(b) : null);
const short = (sha: string | null) => (sha ? sha.slice(0, 12) : "absent");

/** Run `fn` over `items`, at most PARALLEL at a time, keeping the order of the results. */
export async function eachLimited<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  return out;
}

async function exists(fleet: Fleet, sprite: string, path: string): Promise<boolean> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const name = path.slice(path.lastIndexOf("/") + 1);
  return ((await fleet.listDir(sprite, dir)) ?? []).some((e) => e.name === name);
}

type Sleep = (ms: number) => Promise<void>;

/**
 * Move `from` to `to`, replacing whatever is at `to`. The list and the delete are idempotent and get a second try; the
 * rename is sent once (the Fleet settles an unclear one by listing), because a rename sent again after one that did
 * happen would delete the bundle it had just moved.
 */
async function replace(fleet: Fleet, sprite: string, from: string, to: string, sleep: Sleep): Promise<void> {
  if (await twice(() => exists(fleet, sprite, to), sleep)) await twice(() => fleet.remove(sprite, to), sleep);
  await fleet.rename(sprite, from, to);
}

/** Stop it; a service that is not defined (404) or not running (409, MEASURED on bg-door 10:31 UTC) is already stopped. */
async function stopService(fleet: Fleet, t: AppTarget): Promise<void> {
  try {
    await fleet.stopService(t.sprite, t.service);
  } catch (e) {
    if (statusOf(e) !== 404 && statusOf(e) !== 409) throw e;
  }
}

/** Whether this deploy may have stopped the service without starting it again, so a failure starts it again. */
interface ServiceState {
  stopped: boolean;
}

/**
 * PUT the definition, stop, then start, each tried again once after a stall. A PUT defines and starts a service only
 * when it does not exist yet: MEASURED on bg-door 10:31-10:37 UTC, a PUT over an existing `door`, running or stopped,
 * answered "Service already running with that command", changed nothing and left a stopped service stopped
 * (serviceStatus caught it). So a target keeps one fixed definition and puts what changes in its files (door.env,
 * desk.env). The PUT goes first: one that stalls (W3, 15:36 UTC: a rollback's PUT timed out after its stop and left
 * bg-desk with no process) then leaves the service running. Start on a running service is a no-op (§4.1).
 */
async function restart(fleet: Fleet, t: AppTarget, svc: ServiceState, sleep: Sleep): Promise<void> {
  await twice(() => fleet.putService(t.sprite, t.service, t.def), sleep);
  svc.stopped = true; // from the stop on, until a start succeeds (a stop that stalls may still have stopped it)
  await twice(() => stopService(fleet, t), sleep);
  await twice(() => fleet.startService(t.sprite, t.service), sleep);
  svc.stopped = false;
}

/** After a rollback that failed: a service this deploy stopped is started again, so it is not left with no process. */
async function startAgain(fleet: Fleet, t: AppTarget, svc: ServiceState, sleep: Sleep): Promise<string> {
  if (!svc.stopped) return `${t.service} was not stopped`;
  try {
    await twice(() => fleet.startService(t.sprite, t.service), sleep);
    svc.stopped = false;
    return `${t.service} started again`;
  } catch (e) {
    return `${t.service} may be stopped (start: ${message(e)}): run the deploy again`;
  }
}

/** What the Sprite should hold: sha256 of the bundle and of each file (null: the file must not exist). */
interface Expected {
  bundle: string | null;
  files: ReadonlyArray<string | null>;
}

async function readBack(fleet: Fleet, t: AppTarget, want: Expected): Promise<Check> {
  const got = shaOrNull(await fleet.readFile(t.sprite, t.bundlePath));
  if (got !== want.bundle) return { ok: false, detail: `${t.bundlePath} reads back as sha256 ${short(got)}, not ${short(want.bundle)}` };
  const files = await eachLimited(t.files, async (f) => shaOrNull(await fleet.readFile(t.sprite, f.path)));
  const bad = t.files.findIndex((_, i) => files[i] !== want.files[i]);
  if (bad !== -1) return { ok: false, detail: `${t.files[bad]!.path} reads back as sha256 ${short(files[bad]!)}, not ${short(want.files[bad]!)}` };
  return { ok: true, detail: `bundle sha256 ${short(want.bundle)} and ${t.files.length} files read back` };
}

/**
 * Running and hardened, twice, `settleMs` apart, with the same pid (a crash loop changes it). A service just PUT may
 * read "stopped" for a moment (MEASURED on bg-door 10:31 UTC), so the first reading waits up to SERVICE_START_MS for
 * "running". null: the Fleet cannot tell.
 */
export async function serviceSteady(fleet: Fleet, t: AppTarget, settleMs: number, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<Check | null> {
  if (!fleet.serviceStatus) return null;
  // undefined: the read stalled (MEASURED from the laptop 10:39 UTC: a GET of the service timed out twice); try again
  const read = () => fleet.serviceStatus!(t.sprite, t.service).catch(() => undefined);
  let first = await read();
  for (let waited = 0; first?.status !== "running" && waited < SERVICE_START_MS; waited += START_POLL_MS) {
    await sleep(START_POLL_MS);
    first = await read();
  }
  await sleep(settleMs);
  let second = await read();
  for (let tries = 1; second === undefined && tries < 3; tries++) {
    await sleep(START_POLL_MS);
    second = await read();
  }
  if (first === undefined || second === undefined) return { ok: false, detail: `the status of ${t.service} could not be read (every GET stalled)` };
  for (const s of [first, second]) {
    if (!s) return { ok: false, detail: `service ${t.service} is not defined on ${t.sprite}` };
    if (s.status !== "running") return { ok: false, detail: `service ${t.service} is ${s.status}` };
    if (!s.hardened) return { ok: false, detail: `service ${t.service} runs without SERVICE_HARDENING (I-24)` };
  }
  if (first!.pid !== second!.pid) return { ok: false, detail: `service ${t.service} restarted while settling (pid ${first!.pid} → ${second!.pid})` };
  return { ok: true, detail: `${t.service} running as pid ${second!.pid}, hardened` };
}

/** A step that throws (a call that stalled twice inside the Fleet) gets one more try after a pause. */
async function twice<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  try {
    return await fn();
  } catch {
    await sleep(RETRY_PAUSE_MS);
    return fn();
  }
}

async function verify(fleet: Fleet, t: AppTarget, want: Expected, o: DeployOptions): Promise<Check> {
  const sleep = o.sleep ?? Bun.sleep;
  const details: string[] = [];
  const steps: Array<() => Promise<Check | null>> = [
    () => twice(() => readBack(fleet, t, want), sleep),
    () => serviceSteady(fleet, t, o.settleMs ?? SERVICE_SETTLE_MS, sleep),
    async () => (t.probe ? t.probe() : null),
  ];
  for (const step of steps) {
    const c = await step();
    if (!c) continue;
    if (!c.ok) return c;
    details.push(c.detail);
  }
  return { ok: true, detail: details.join("; ") };
}

interface Snapshot {
  bundle: Uint8Array | null;
  files: Array<Uint8Array | null>;
}
/** How far a deploy got, so a rollback undoes exactly that. */
interface Progress {
  filesWritten: boolean;
  /** The running bundle was moved to .prev by this deploy. */
  swapped: boolean;
  /** The new bundle is at bundlePath. */
  live: boolean;
}

async function restoreFiles(fleet: Fleet, t: AppTarget, before: Snapshot, sleep: (ms: number) => Promise<void>): Promise<void> {
  await eachLimited(
    t.files.map((f, i) => ({ f, old: before.files[i] ?? null })),
    ({ f, old }) => twice(() => (old ? fleet.writeFile(t.sprite, f.path, old, { mode: f.mode ?? "0644", mkdir: true }) : fleet.remove(t.sprite, f.path)), sleep),
  );
}

async function rollBack(fleet: Fleet, t: AppTarget, before: Snapshot, p: Progress, svc: ServiceState, failure: string, o: DeployOptions): Promise<DeployResult> {
  o.log(`${t.sprite}: ${failure}; rolling back`);
  const sleep = o.sleep ?? Bun.sleep;
  try {
    if (p.filesWritten) await restoreFiles(fleet, t, before, sleep);
    if (!before.bundle) {
      await twice(() => stopService(fleet, t), sleep);
      return { ok: false, rolledBack: false, detail: `${failure}; nothing to restore, so ${t.service} is stopped` };
    }
    if (p.swapped) {
      if (p.live) await replace(fleet, t.sprite, t.bundlePath, `${t.bundlePath}.failed`, sleep);
      await fleet.rename(t.sprite, `${t.bundlePath}.prev`, t.bundlePath);
    }
    await restart(fleet, t, svc, sleep);
    const after = await verify(fleet, t, { bundle: sha256Hex(before.bundle), files: before.files.map(shaOrNull) }, o);
    return { ok: false, rolledBack: true, detail: `${failure}; restored the previous bundle (${after.ok ? "it passes the same check" : `still failing: ${after.detail}`})` };
  } catch (e) {
    // a failed first deploy stays stopped; a service that had a previous version is not left with no process
    const left = before.bundle ? await startAgain(fleet, t, svc, sleep) : `${t.service} is not started again (a first deploy has no previous version)`;
    return { ok: false, rolledBack: false, detail: `${failure}; the rollback failed too: ${message(e)}; ${left}` };
  }
}

/**
 * Every write is idempotent until the swap, so each gets a second try after a stall (MEASURED 16:25-17:02 UTC: three
 * of six bgx-desk deploys from the laptop stopped at their first desk.js write, "no answer within 3774 ms", with nothing
 * changed). The CLI's Fleet also gives a body the laptop's real uplink rate (CLI_FLEET_TIMING in io.ts).
 */
export async function deployApp(fleet: Fleet, t: AppTarget, bundle: Uint8Array, o: DeployOptions): Promise<DeployResult> {
  if (!isHardened(t.def)) throw new Error(`service ${t.service} is not hardened (I-24)`);
  const sleep = o.sleep ?? Bun.sleep;
  const before: Snapshot = {
    bundle: await twice(() => fleet.readFile(t.sprite, t.bundlePath), sleep),
    files: await eachLimited(t.files, (f) => twice(() => fleet.readFile(t.sprite, f.path), sleep)),
  };
  const want: Expected = { bundle: sha256Hex(bundle), files: t.files.map((f) => sha256Hex(f.data)) };
  const next = `${t.bundlePath}.next`;
  try {
    await twice(() => fleet.writeFile(t.sprite, next, bundle, { mode: "0644", mkdir: true }), sleep);
  } catch (e) {
    return { ok: false, rolledBack: false, detail: `${next} could not be written (${message(e)}); nothing else was changed, and ${t.service} still runs the previous version` };
  }
  const p: Progress = { filesWritten: false, swapped: false, live: false };
  const svc: ServiceState = { stopped: false };
  let failure: string;
  try {
    p.filesWritten = true; // before the writes: a partial write is put back too
    await eachLimited(t.files, (f) => twice(() => fleet.writeFile(t.sprite, f.path, f.data, { mode: f.mode ?? "0644", mkdir: true }), sleep));
    if (before.bundle) {
      await replace(fleet, t.sprite, t.bundlePath, `${t.bundlePath}.prev`, sleep);
      p.swapped = true;
    }
    await fleet.rename(t.sprite, next, t.bundlePath);
    p.live = true;
    await restart(fleet, t, svc, sleep);
    o.log(`${t.sprite}: ${t.bundlePath} (${bundle.byteLength} B, sha256 ${short(want.bundle)}) and ${t.files.length} files, service ${t.service} restarted`);
    const check = await verify(fleet, t, want, o);
    if (check.ok) return { ...check, rolledBack: false };
    failure = `check failed (${check.detail})`;
  } catch (e) {
    failure = `deploy failed (${message(e)})`;
  }
  return rollBack(fleet, t, before, p, svc, failure, o);
}
