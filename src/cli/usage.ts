/**
 * `./break-glass usage --push`: GET /v1/usage from the laptop (the door's token gets 403 there, MEASURED by W1) and write
 * the snapshot to PATHS.door.usage on bg-door, read back. The door's bill shows Sprites cost from it. /v1/usage has read
 * cpu_time_sec 0.0 for the org all day (MEASURED 06:43 and 10:17 UTC), so the bill stays an estimate from cpu.stat.
 */
import { DOOR_SPRITE, PATHS, V, type Fleet, type UsageSnapshot } from "../shared/contracts.ts";
import { flagValue, hasFlag, UsageError } from "./args.ts";
import type { Command } from "./io.ts";

interface UsageRow {
  cpu_time_sec?: unknown;
  storage_byte_sec?: unknown;
  last_recorded_at?: unknown;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** The org's totals since `start`, as V.usage. */
export function usageSnapshot(raw: unknown, start: string, now: Date): UsageSnapshot {
  const rows = ((raw as { usage?: unknown } | null)?.usage ?? []) as UsageRow[];
  if (!Array.isArray(rows)) throw new Error("/v1/usage: no usage list in the answer");
  const cpu = rows.reduce((n, r) => n + num(r.cpu_time_sec), 0);
  const storage = rows.reduce((n, r) => n + num(r.storage_byte_sec), 0);
  const recorded = rows.map((r) => r.last_recorded_at).filter((t): t is string => typeof t === "string" && Number.isFinite(Date.parse(t)));
  const asOf = recorded.length ? new Date(Math.max(...recorded.map((t) => Date.parse(t)))).toISOString() : now.toISOString();
  const note = cpu === 0 ? "Sprites usage reads 0 CPU-seconds for the org; the bill's Sprites cost is an estimate from each glass's cpu.stat" : null;
  return V.usage.parse({ v: 1, as_of: asOf, start: new Date(start).toISOString(), cpu_time_sec: cpu, storage_byte_sec: storage, note });
}

export async function pushUsage(fleet: Fleet, start: string, now: Date): Promise<{ snapshot: UsageSnapshot; readBack: boolean }> {
  const snapshot = usageSnapshot(await fleet.usage({ start }), start, now);
  const text = `${JSON.stringify(snapshot, null, 2)}\n`;
  await fleet.writeFile(DOOR_SPRITE, PATHS.door.usage, text, { mode: "0644", mkdir: true });
  const back = await fleet.readFile(DOOR_SPRITE, PATHS.door.usage);
  return { snapshot, readBack: back !== null && new TextDecoder().decode(back) === text };
}

/** Midnight UTC of `now`: the day the bill covers. */
export function startOfDay(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

export const usageCommand: Command = {
  summary: "GET /v1/usage on the laptop → PATHS.door.usage on bg-door (the door's token cannot read it)",
  usage: "usage --push [--start <iso>]",
  async run(args, io) {
    if (!hasFlag(args, "push")) throw new UsageError("usage what? --push");
    const start = flagValue(args, "start") ?? startOfDay(io.now());
    if (!Number.isFinite(Date.parse(start))) throw new UsageError(`--start ${start} is not a time`);
    const r = await pushUsage(io.fleet(), start, io.now());
    io.out(`/v1/usage since ${r.snapshot.start}: cpu_time_sec ${r.snapshot.cpu_time_sec}, storage_byte_sec ${r.snapshot.storage_byte_sec}, as of ${r.snapshot.as_of}`);
    if (r.snapshot.note) io.out(`  note: ${r.snapshot.note}`);
    (r.readBack ? io.out : io.err)(`  ${DOOR_SPRITE}:${PATHS.door.usage} ${r.readBack ? "written and read back" : "does NOT read back"}`);
    return r.readBack ? 0 : 1;
  },
};
