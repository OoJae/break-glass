/**
 * `./break-glass shelf build --prod` (BUILD_SPEC §4.5, D34): the model shelf on bg-door, for the door's push to glasses.
 *
 *   1. bg-door's egress must read back as DOOR_EGRESS before anything opens. If it reads back as SHELF_EGRESS, an
 *      earlier build could not close its window: that window is closed first (DOOR_EGRESS, read back).
 *   2. The door service is stopped (a door holding the token never runs during the window). A door that is not running
 *      (409) or not defined (404) is left that way, except one an earlier build left stopped behind its open window.
 *      Its status is read first: a door that read running is started again even if its stop was answered 409 (the
 *      Fleet's retry after a first try that stalled and applied). A stop that fails opens no window, and a door that
 *      ran (or may have) is started again.
 *   3. dist/shelf.js goes to bg-door; the egress window SHELF_EGRESS is POSTed and must read back.
 *   4. shelf.js runs on bg-door inside one long exec (MEASURED 10:27 UTC: a `setsid nohup … &` job died with its exec
 *      session before writing a byte), while the laptop polls its status file for progress.
 *   5. Whatever failed: a job still running is stopped, then DOOR_EGRESS is POSTed and read back, up to 3 times 2 s apart
 *      (a policy call can stall twice in a row from the laptop, MEASURED 10:38 UTC). If it still does not read back, the
 *      command says so and exits 3, and the door stays stopped: it never runs while the window may be open.
 *   6. Whatever failed after the stop: the door service is started again (one retry). Then shelf/manifest.json must
 *      validate (V.shelfManifest).
 * Only this command changes bg-door's network policy, and never its privileges.
 */
import { DOOR_EGRESS, DOOR_SPRITE, networkPolicyMatches, PATHS, V, type Fleet, type NetworkRule, type ServiceStatus, type ShelfManifest } from "../shared/contracts.ts";
import { targetMode, UsageError } from "./args.ts";
import { buildBundle } from "./bundle.ts";
import { DOOR_SERVICE, SHELF_MANIFEST_PATH } from "./door.ts";
import type { Command } from "./io.ts";
import type { ShelfStatus } from "./shelf-fetch.ts";
import { SHELF_EGRESS } from "./shelf-pins.ts";

export const SHELF_SCRIPT = `${PATHS.door.app}/shelf.js`;
export const SHELF_STATUS = `${PATHS.door.state}/shelf-build.json`;
/** 2.58 GB inside Fly took about 107 s through install.sh plus a pull (spike-fleet §4); leave room, then close the window. */
export const SHELF_DEADLINE_MS = 15 * 60_000;
const POLL_MS = 5_000;

export const RUN_ARGV: readonly string[] = [PATHS.bun, "run", SHELF_SCRIPT, PATHS.door.shelf, SHELF_STATUS];
export const STOP_ARGV: readonly string[] = ["bash", "-c", `pkill -f '${SHELF_SCRIPT}' || true`];

export interface ShelfDeps {
  fleet: Fleet;
  script: Uint8Array;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
  deadlineMs?: number;
  pollMs?: number;
}
export interface ShelfOutcome {
  ok: boolean;
  /** DOOR_EGRESS did not read back at the end: bg-door's egress may still be the shelf window. */
  egressOpen: boolean;
  detail: string;
  manifest: ShelfManifest | null;
}
/** The exit code when DOOR_EGRESS could not be restored (0 ok, 1 failed, 2 usage). */
export const EXIT_EGRESS_OPEN = 3;
export const RESTORE_TRIES = 3;
const PAUSE_MS = 2_000;

const rulesText = (p: unknown) => {
  const rules = (p as { rules?: NetworkRule[] } | null)?.rules;
  return Array.isArray(rules) ? rules.map((r) => `${r.domain} ${r.action}`).join(", ") : "no policy";
};
const statusOf = (e: unknown) => (e as { status?: unknown } | null)?.status;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const notRestored = (why: string) => `DOOR_EGRESS NOT restored: ${DOOR_SPRITE} egress is the shelf window (${why}); the door stays stopped; run ./break-glass shelf build --prod again to close it`;

async function setAndReadBack(fleet: Fleet, rules: readonly NetworkRule[]): Promise<{ ok: boolean; got: string }> {
  await fleet.setPolicy(DOOR_SPRITE, "network", { rules });
  const back = await fleet.getPolicy(DOOR_SPRITE, "network");
  return { ok: networkPolicyMatches(back, rules), got: rulesText(back) };
}

/** POST DOOR_EGRESS and read it back, up to RESTORE_TRIES times, PAUSE_MS apart. Never throws. */
async function closeWindow(d: ShelfDeps): Promise<{ ok: boolean; got: string }> {
  let last = "not tried";
  for (let i = 1; i <= RESTORE_TRIES; i++) {
    try {
      const r = await setAndReadBack(d.fleet, DOOR_EGRESS);
      if (r.ok) return r;
      last = `reads back as ${r.got}`;
    } catch (e) {
      last = message(e);
    }
    if (i < RESTORE_TRIES) await d.sleep(PAUSE_MS);
  }
  return { ok: false, got: `${RESTORE_TRIES} tries; last: ${last}` };
}

/** The job's status file; null if it is not there yet, or a read stalls (MEASURED: one did, at 10:27 UTC). */
async function readStatus(fleet: Fleet): Promise<ShelfStatus | null> {
  try {
    const raw = await fleet.readFile(DOOR_SPRITE, SHELF_STATUS);
    return raw ? (JSON.parse(new TextDecoder().decode(raw)) as ShelfStatus) : null;
  } catch {
    return null;
  }
}

/** Run shelf.js in one exec that lasts until it is done, logging each new step from its status file meanwhile. */
async function runJob(d: ShelfDeps): Promise<ShelfStatus | null> {
  let running = true;
  let step = "";
  const report = (s: ShelfStatus | null) => {
    if (!s || s.step === step) return;
    step = s.step;
    d.log(`  ${DOOR_SPRITE}: ${s.state} · ${s.step} · ${Math.round(s.ms / 1000)} s`);
  };
  const progress = (async () => {
    while (running) {
      await d.sleep(d.pollMs ?? POLL_MS);
      if (running) report(await readStatus(d.fleet));
    }
  })();
  try {
    await d.fleet.exec(DOOR_SPRITE, RUN_ARGV, { timeoutMs: d.deadlineMs ?? SHELF_DEADLINE_MS });
  } finally {
    running = false;
    await progress;
  }
  for (let tries = 0; tries < 3; tries++) {
    const s = await readStatus(d.fleet);
    if (s) {
      report(s);
      return s;
    }
  }
  return null;
}

/** What stopping the door found: 404 is a door never defined, 409 one not running (MEASURED on bg-door 10:31 UTC). */
type DoorBefore = "stopped" | "not running" | "not defined";

/** The door's service before the window: its status when the Fleet can read it (null: not defined), else undefined. */
async function doorStatus(fleet: Fleet): Promise<ServiceStatus | null | undefined> {
  if (!fleet.serviceStatus) return undefined;
  return fleet.serviceStatus(DOOR_SPRITE, DOOR_SERVICE).catch(() => undefined);
}

/**
 * A 409 means "not running", except for a door that read running just before: the Fleet retries a stop whose first try
 * stalled, and if that try applied, the retry is answered 409. That door was running, so it is started again after.
 */
async function stopDoor(fleet: Fleet, before: ServiceStatus | null | undefined): Promise<DoorBefore> {
  if (before === null) return "not defined";
  try {
    await fleet.stopService(DOOR_SPRITE, DOOR_SERVICE);
    return "stopped";
  } catch (e) {
    if (statusOf(e) === 404) return "not defined";
    if (statusOf(e) === 409) return before?.status === "running" ? "stopped" : "not running";
    throw e;
  }
}

/** Start the door again, with one retry PAUSE_MS later; null once it started, else why not. Never throws. */
async function startDoor(d: ShelfDeps): Promise<string | null> {
  let last = "";
  for (let i = 1; i <= 2; i++) {
    try {
      await d.fleet.startService(DOOR_SPRITE, DOOR_SERVICE);
      return null;
    } catch (e) {
      last = message(e);
      if (i === 1) await d.sleep(PAUSE_MS);
    }
  }
  return last;
}

interface WindowRun {
  job: ShelfStatus | null;
  failure: string | null;
  /** null: the window was never opened (a step before the POST failed). */
  closed: { ok: boolean; got: string } | null;
}

/** Steps 3-5: put shelf.js, open the window, run the job, close the window. Never throws, and always closes the window. */
async function inWindow(d: ShelfDeps): Promise<WindowRun> {
  const w: WindowRun = { job: null, failure: null, closed: null };
  let opening = false;
  try {
    await d.fleet.writeFile(DOOR_SPRITE, SHELF_SCRIPT, d.script, { mode: "0644", mkdir: true });
    await d.fleet.remove(DOOR_SPRITE, SHELF_STATUS);
    opening = true; // from here on the window may be open: a POST that throws may still have applied
    const open = await setAndReadBack(d.fleet, SHELF_EGRESS);
    if (!open.ok) throw new Error(`the egress window reads back as ${open.got}`);
    d.log(`  ${DOOR_SPRITE}: egress window open (read back: ${open.got})`);
    w.job = await runJob(d);
    if (w.job?.state !== "done") w.failure = w.job ? `shelf.js ${w.job.state} at ${w.job.step}${w.job.error ? `: ${w.job.error}` : ""}` : "shelf.js wrote no status";
  } catch (e) {
    w.failure = message(e);
  }
  if (opening) {
    if (w.job?.state !== "done") await d.fleet.exec(DOOR_SPRITE, STOP_ARGV).catch(() => undefined);
    w.closed = await closeWindow(d);
    d.log(`  ${DOOR_SPRITE}: ${w.closed.ok ? "DOOR_EGRESS restored and read back" : notRestored(w.closed.got)}`);
  }
  return w;
}

export async function shelfBuild(d: ShelfDeps): Promise<ShelfOutcome> {
  const before = await d.fleet.getPolicy(DOOR_SPRITE, "network");
  const leftOpen = networkPolicyMatches(before, SHELF_EGRESS);
  if (!leftOpen && !networkPolicyMatches(before, DOOR_EGRESS)) return { ok: false, egressOpen: false, detail: `${DOOR_SPRITE}'s egress reads back as ${rulesText(before)}, not DOOR_EGRESS: no window is opened over it`, manifest: null };
  if (leftOpen) {
    d.log(`  ${DOOR_SPRITE}: egress reads back as the shelf window (an earlier build could not close it): closing it first`);
    const closed = await closeWindow(d);
    if (!closed.ok) return { ok: false, egressOpen: true, detail: notRestored(closed.got), manifest: null };
    d.log(`  ${DOOR_SPRITE}: DOOR_EGRESS restored and read back`);
  }
  const service = await doorStatus(d.fleet);
  let door: DoorBefore;
  try {
    door = await stopDoor(d.fleet, service);
  } catch (e) {
    // a stop that stalled may still have applied: no window opens, and a door that ran (or may have) is started again
    const ran = service === undefined || service?.status === "running" || leftOpen;
    const start = ran ? await startDoor(d) : null;
    const after = !ran ? "it was not running, so it is left that way" : start === null ? "the door service was started again" : `the door service may be stopped: start failed (${start})`;
    return { ok: false, egressOpen: false, detail: `stopping the door failed (${message(e)}): no window was opened; ${after}`, manifest: null };
  }
  // a door the earlier build left stopped behind its open window is started again too
  const restart = door === "stopped" || (door === "not running" && leftOpen);
  d.log(`  ${DOOR_SPRITE}: door service ${door} for the window${restart ? "" : " (left that way)"}`);
  const w = await inWindow(d);
  const egressOpen = w.closed?.ok === false;
  const startFailure = restart && !egressOpen ? await startDoor(d) : null;
  const failures = [w.failure, startFailure === null ? null : `the door service did not start again (${startFailure})`].filter((f): f is string => f !== null);
  if (egressOpen) return { ok: false, egressOpen, detail: [...failures, notRestored(w.closed!.got)].join("; "), manifest: null };
  if (failures.length) return { ok: false, egressOpen, detail: failures.join("; "), manifest: null };
  const raw = await d.fleet.readFile(DOOR_SPRITE, SHELF_MANIFEST_PATH);
  const checked = raw ? V.shelfManifest.check(JSON.parse(new TextDecoder().decode(raw))) : null;
  if (!checked?.ok) return { ok: false, egressOpen, detail: `${SHELF_MANIFEST_PATH} ${raw ? "fails V.shelfManifest" : "is missing"}`, manifest: null };
  const m = checked.value;
  return { ok: true, egressOpen, detail: `${m.files.length} files, ${m.total_bytes} B, ${m.files.reduce((n, f) => n + f.chunks, 0)} chunks, built in ${Math.round(w.job!.ms / 1000)} s`, manifest: m };
}

export const shelfCommand: Command = {
  summary: "build the model shelf on bg-door in a short egress window (read back, restored after; exit 3 if DOOR_EGRESS does not read back)",
  usage: "shelf build --prod",
  async run(args, io) {
    if (args.positional[0] !== "build") throw new UsageError("shelf what? build");
    if (targetMode(args) !== "prod") throw new UsageError("the shelf lives on bg-door: --prod (the laptop never moves weights, §4.5)");
    const script = new Uint8Array(await Bun.file((await buildBundle("shelf")).path).arrayBuffer());
    io.out("shelf build --prod:");
    const r = await shelfBuild({ fleet: io.fleet(), script, sleep: (ms) => io.sleep(ms), now: () => io.now(), log: io.out });
    (r.ok ? io.out : io.err)(`  ${r.ok ? "ok" : "failed"}: ${r.detail}`);
    if (r.ok) io.out("  run ./break-glass deploy door --prod again so the door pushes the shelf (BG_SHELF=push)");
    return r.ok ? 0 : r.egressOpen ? EXIT_EGRESS_OPEN : 1;
  },
};
