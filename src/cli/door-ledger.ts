/**
 * The door's ledger.db for the commands that read it (verify-access, soak, report --prod). Setup B: the laptop door's own file,
 * $BG_DOOR_HOME/agent/ledger.db. Setup A: bg-door's, copied through the fleet (fs/read under /home/sprite/bg-door) into a
 * temp directory with its -wal and -shm files, so rows still in the write-ahead log are read too, then folded into the
 * copy. The caller removes the copy with `cleanup()`.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOOR_SPRITE, PATHS, type Fleet } from "../shared/contracts.ts";
import { doorHome, userPath, type CliIo } from "./io.ts";

export interface LedgerCopy {
  path: string;
  cleanup(): void;
}

export async function copyDoorLedger(fleet: Fleet, dir: string = mkdtempSync(join(tmpdir(), "bg-door-ledger-"))): Promise<LedgerCopy> {
  const remote = `${PATHS.door.agentHome}/ledger.db`;
  const main = await fleet.readFile(DOOR_SPRITE, remote);
  if (!main) throw new Error(`${DOOR_SPRITE}:${remote} does not exist yet`);
  writeFileSync(join(dir, "ledger.db"), main);
  for (const suffix of ["-wal", "-shm"]) {
    const extra = await fleet.readFile(DOOR_SPRITE, `${remote}${suffix}`);
    if (extra) writeFileSync(join(dir, `ledger.db${suffix}`), extra);
  }
  // The copy is ours: fold the WAL in and leave WAL mode, so a read-only open needs no -shm (it fails without one).
  const db = new Database(join(dir, "ledger.db"));
  try {
    db.exec("PRAGMA journal_mode=DELETE");
  } finally {
    db.close();
  }
  return { path: join(dir, "ledger.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** --ledger <db> if given; else the door of this setup. */
export async function doorLedger(io: CliIo, mode: "dev" | "prod", given: string | undefined): Promise<LedgerCopy> {
  if (given) return { path: userPath(io, given), cleanup: () => {} };
  if (mode === "dev") return { path: join(doorHome(io), "agent/ledger.db"), cleanup: () => {} };
  return copyDoorLedger(io.fleet());
}
