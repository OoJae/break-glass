/**
 * One door per BG_DOOR_HOME and one door per desk (I-34).
 *
 *   door.lock   $BG_DOOR_HOME/state/door.lock = {pid, started_at, boot_id, proc_start}, created exclusively. A lock
 *               whose process is gone is stale and is replaced; a live one stops the second door at startup. On Linux
 *               the holder is also matched by its kernel boot id and process start time (/proc), so after an unclean
 *               stop (SIGKILL, an environment restart) a reused PID, even this door's own, is not taken for the old
 *               door. Elsewhere (the laptop) a live PID is a holder.
 *   desk lease  PATHS.desk.lease on the desk = {door, epoch, until}, renewed every LEASE_RENEW_MS and valid for
 *               LEASE_VALID_MS. A door that finds another door's live lease does not start its courier (it shows a
 *               banner instead). The same door restarting may take over its own lease: door.lock already makes it the
 *               only process of that door.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SpriteFs } from "../shared/contracts.ts";

export const LEASE_RENEW_MS = 30_000;
export const LEASE_VALID_MS = 90_000;

/** A process as Linux knows it: the kernel's boot id and the start time (clock ticks since boot) of its PID. */
export interface ProcIdentity {
  boot_id: string;
  proc_start: string;
}

interface Holder extends Partial<ProcIdentity> {
  pid: number;
  started_at: string;
}

const HAS_PROC = existsSync("/proc/self/stat");

/** /proc/sys/kernel/random/boot_id and field 22 of /proc/<pid>/stat; null without /proc or once the process is gone. */
export function procIdentity(pid: number): ProcIdentity | null {
  try {
    const boot_id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 2 (comm) is in parentheses and may hold spaces: the fields after it start at field 3.
    const proc_start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return proc_start ? { boot_id, proc_start } : null;
  } catch {
    return null;
  }
}

function readHolder(path: string): Holder | null {
  try {
    const h = JSON.parse(readFileSync(path, "utf8")) as Partial<Holder>;
    if (typeof h.pid !== "number" || typeof h.started_at !== "string") return null;
    return { pid: h.pid, started_at: h.started_at, ...(typeof h.boot_id === "string" && typeof h.proc_start === "string" ? { boot_id: h.boot_id, proc_start: h.proc_start } : {}) };
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

/**
 * Is the door that wrote this lock still running? A live PID holds, unless the lock carries an identity and /proc
 * shows that PID is now another process (a reboot, or a reused PID). A lock without identity (an older door, or one
 * that could not read /proc) and a PID whose identity cannot be read both count as held: two doors on one home are
 * worse than a door that waits for its lock file to be removed (I-34).
 */
function holderAlive(h: Holder): boolean {
  if (!pidAlive(h.pid)) return false;
  if (!HAS_PROC || h.boot_id === undefined || h.proc_start === undefined) return true;
  const now = procIdentity(h.pid);
  return now === null || (now.boot_id === h.boot_id && now.proc_start === h.proc_start);
}

export interface DoorLock {
  release(): void;
}

/** Take door.lock or throw if another live door holds it. */
export function acquireDoorLock(path: string, now: Date = new Date()): DoorLock {
  mkdirSync(dirname(path), { recursive: true });
  const mine: Holder = { pid: process.pid, started_at: now.toISOString(), ...procIdentity(process.pid) };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
      return {
        release() {
          if (readHolder(path)?.pid === mine.pid) rmSync(path, { force: true });
        },
      };
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const holder = readHolder(path);
      if (holder && holderAlive(holder)) throw new Error(`another door (pid ${holder.pid}, since ${holder.started_at}) holds ${path}`);
      rmSync(path, { force: true });
    }
  }
  throw new Error(`could not take ${path}`);
}

export interface Lease {
  door: string;
  epoch: string;
  until: string;
}
export type LeaseResult = { ok: true; lease: Lease } | { ok: false; holder: Lease };

async function readLease(fs: SpriteFs, path: string): Promise<Lease | null> {
  const bytes = await fs.read(path);
  if (!bytes) return null;
  try {
    const l = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Lease>;
    return typeof l.door === "string" && typeof l.epoch === "string" && typeof l.until === "string" ? { door: l.door, epoch: l.epoch, until: l.until } : null;
  } catch {
    return null;
  }
}

/**
 * Take or renew the desk lease for door `me.door` (process `me.epoch`). Refused while another door's lease is live.
 * The lease is read back after writing, so of two doors racing, the one whose write landed last keeps it.
 */
export async function takeLease(fs: SpriteFs, path: string, me: { door: string; epoch: string }, now: Date): Promise<LeaseResult> {
  const current = await readLease(fs, path);
  if (current && current.door !== me.door && Date.parse(current.until) > now.getTime()) return { ok: false, holder: current };
  const lease: Lease = { door: me.door, epoch: me.epoch, until: new Date(now.getTime() + LEASE_VALID_MS).toISOString() };
  await fs.write(path, JSON.stringify(lease), { mode: "0644" });
  const back = await readLease(fs, path);
  return back?.epoch === me.epoch ? { ok: true, lease } : { ok: false, holder: back ?? lease };
}
