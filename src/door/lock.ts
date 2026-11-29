/**
 * One door per BG_DOOR_HOME and one door per desk (I-34).
 *
 *   door.lock   $BG_DOOR_HOME/state/door.lock = {pid, started_at}, created exclusively. A lock whose process is gone is
 *               stale and is replaced; a live one stops the second door at startup.
 *   desk lease  PATHS.desk.lease on the desk = {door, epoch, until}, renewed every LEASE_RENEW_MS and valid for
 *               LEASE_VALID_MS. A door that finds another door's live lease does not start its courier (it shows a
 *               banner instead). The same door restarting may take over its own lease: door.lock already makes it the
 *               only process of that door.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SpriteFs } from "../shared/contracts.ts";

export const LEASE_RENEW_MS = 30_000;
export const LEASE_VALID_MS = 90_000;

interface Holder {
  pid: number;
  started_at: string;
}

function readHolder(path: string): Holder | null {
  try {
    const h = JSON.parse(readFileSync(path, "utf8")) as Partial<Holder>;
    return typeof h.pid === "number" && typeof h.started_at === "string" ? { pid: h.pid, started_at: h.started_at } : null;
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

export interface DoorLock {
  release(): void;
}

/** Take door.lock or throw if another live door holds it. */
export function acquireDoorLock(path: string, now: Date = new Date()): DoorLock {
  mkdirSync(dirname(path), { recursive: true });
  const mine: Holder = { pid: process.pid, started_at: now.toISOString() };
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
      if (holder && pidAlive(holder.pid)) throw new Error(`another door (pid ${holder.pid}, since ${holder.started_at}) holds ${path}`);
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
