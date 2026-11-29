/**
 * `./break-glass shelf build --prod` (BUILD_SPEC §4.5, D34): the model shelf on bg-door, for the door's push to glasses.
 *
 *   1. bg-door's egress must read back as DOOR_EGRESS before anything opens.
 *   2. The door service is stopped (a door holding the token never runs during the window).
 *   3. dist/shelf.js goes to bg-door; the egress window SHELF_EGRESS is POSTed and must read back.
 *   4. shelf.js runs on bg-door inside one long exec (MEASURED 10:27 UTC: a `setsid nohup … &` job died with its exec
 *      session before writing a byte), while the laptop polls its status file for progress.
 *   5. finally: DOOR_EGRESS is POSTed and read back, whatever happened; a job still running is stopped first.
 *   6. The door service is started again, and shelf/manifest.json must validate (V.shelfManifest).
 * Only this command changes bg-door's network policy, and never its privileges.
 */
import { DOOR_EGRESS, DOOR_SPRITE, networkPolicyMatches, PATHS, V, type Fleet, type NetworkRule, type ShelfManifest } from "../shared/contracts.ts";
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
  detail: string;
  manifest: ShelfManifest | null;
}

const rulesText = (p: unknown) => {
  const rules = (p as { rules?: NetworkRule[] } | null)?.rules;
  return Array.isArray(rules) ? rules.map((r) => `${r.domain} ${r.action}`).join(", ") : "no policy";
};
const statusOf = (e: unknown) => (e as { status?: unknown } | null)?.status;

async function setAndReadBack(fleet: Fleet, rules: readonly NetworkRule[]): Promise<{ ok: boolean; got: string }> {
  await fleet.setPolicy(DOOR_SPRITE, "network", { rules });
  const back = await fleet.getPolicy(DOOR_SPRITE, "network");
  return { ok: networkPolicyMatches(back, rules), got: rulesText(back) };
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

/** Stop the door service; false if it was never defined. */
async function stopDoor(fleet: Fleet): Promise<boolean> {
  try {
    await fleet.stopService(DOOR_SPRITE, DOOR_SERVICE);
    return true;
  } catch (e) {
    if (statusOf(e) === 404) return false;
    throw e;
  }
}

export async function shelfBuild(d: ShelfDeps): Promise<ShelfOutcome> {
  const before = await d.fleet.getPolicy(DOOR_SPRITE, "network");
  if (!networkPolicyMatches(before, DOOR_EGRESS)) return { ok: false, detail: `${DOOR_SPRITE}'s egress reads back as ${rulesText(before)}, not DOOR_EGRESS: no window is opened over it`, manifest: null };
  const doorDefined = await stopDoor(d.fleet);
  d.log(`  ${DOOR_SPRITE}: door service ${doorDefined ? "stopped" : "not defined"} for the window`);
  await d.fleet.writeFile(DOOR_SPRITE, SHELF_SCRIPT, d.script, { mode: "0644", mkdir: true });
  await d.fleet.remove(DOOR_SPRITE, SHELF_STATUS);
  let job: ShelfStatus | null = null;
  let failure: string | null = null;
  try {
    const open = await setAndReadBack(d.fleet, SHELF_EGRESS);
    if (!open.ok) throw new Error(`the egress window reads back as ${open.got}`);
    d.log(`  ${DOOR_SPRITE}: egress window open (read back: ${open.got})`);
    job = await runJob(d);
    if (job?.state !== "done") failure = job ? `shelf.js ${job.state} at ${job.step}${job.error ? `: ${job.error}` : ""}` : "shelf.js wrote no status";
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  } finally {
    if (job?.state !== "done") await d.fleet.exec(DOOR_SPRITE, STOP_ARGV).catch(() => undefined);
    const closed = await setAndReadBack(d.fleet, DOOR_EGRESS);
    d.log(`  ${DOOR_SPRITE}: DOOR_EGRESS ${closed.ok ? "restored and read back" : `NOT restored: reads back as ${closed.got}`}`);
    if (!closed.ok) failure = `${failure ? `${failure}; ` : ""}DOOR_EGRESS did not read back (${closed.got})`;
  }
  if (doorDefined) await d.fleet.startService(DOOR_SPRITE, DOOR_SERVICE);
  if (failure) return { ok: false, detail: failure, manifest: null };
  const raw = await d.fleet.readFile(DOOR_SPRITE, SHELF_MANIFEST_PATH);
  const checked = raw ? V.shelfManifest.check(JSON.parse(new TextDecoder().decode(raw))) : null;
  if (!checked?.ok) return { ok: false, detail: `${SHELF_MANIFEST_PATH} ${raw ? "fails V.shelfManifest" : "is missing"}`, manifest: null };
  const m = checked.value;
  return { ok: true, detail: `${m.files.length} files, ${m.total_bytes} B, ${m.files.reduce((n, f) => n + f.chunks, 0)} chunks, built in ${Math.round(job!.ms / 1000)} s`, manifest: m };
}

export const shelfCommand: Command = {
  summary: "build the model shelf on bg-door in a short egress window (read back, restored in a finally)",
  usage: "shelf build --prod",
  async run(args, io) {
    if (args.positional[0] !== "build") throw new UsageError("shelf what? build");
    if (targetMode(args) !== "prod") throw new UsageError("the shelf lives on bg-door: --prod (the laptop never moves weights, §4.5)");
    const script = new Uint8Array(await Bun.file((await buildBundle("shelf")).path).arrayBuffer());
    io.out("shelf build --prod:");
    const r = await shelfBuild({ fleet: io.fleet(), script, sleep: (ms) => io.sleep(ms), now: () => io.now(), log: io.out });
    (r.ok ? io.out : io.err)(`  ${r.ok ? "ok" : "failed"}: ${r.detail}`);
    if (r.ok) io.out("  run ./break-glass deploy door --prod again so the door pushes the shelf (BG_SHELF=push)");
    return r.ok ? 0 : 1;
  },
};
