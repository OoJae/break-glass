/**
 * `./break-glass access --dev [--incident <id>]`: the three access probes in a real terminal (the split-screen shot
 * beside `watch -n1 sprite list`). In Setup B the door is this laptop (status 0, "laptop: not a Sprite"), the desk is
 * hg-dev, and the glass is the incident's bgx-glass-* Sprite if it exists. Rows are the gateway's own words.
 */
import { probeAccess } from "../door/access.ts";
import { DEV_DESK_SPRITE, GLASS_ANY_PREFIX, parseBoxConnections, parseGlassName, RE, type AccessRow, type Fleet } from "../shared/contracts.ts";
import { flagValue, intFlag, targetMode, UsageError } from "./args.ts";
import type { Command } from "./io.ts";

const PHASES = ["before", "during", "after"] as const;

/** The incident's live glass: the highest birth attempt among bgx-glass-?-<id>[-n]. */
export async function findGlass(fleet: Fleet, incident: string): Promise<string | null> {
  const mine = (await fleet.list(GLASS_ANY_PREFIX)).map((s) => s.name).filter((n) => parseGlassName(n)?.incident_id === incident);
  return mine.sort((a, b) => parseGlassName(a)!.attempt - parseGlassName(b)!.attempt).at(-1) ?? null;
}

export interface AccessOpts {
  incident: string | null;
  phase: AccessRow["phase"] | null;
  boxConnections: string | undefined;
  now: () => Date;
}

export async function devAccessRows(fleet: Fleet, o: AccessOpts): Promise<AccessRow[]> {
  const conns = parseBoxConnections(o.boxConnections);
  const glass = o.incident ? await findGlass(fleet, o.incident) : null;
  const phase = o.phase ?? (glass ? "during" : "before");
  const base = { incident_id: o.incident, phase };
  const deps = { now: o.now };
  const rows = await Promise.all([
    probeAccess(null, { ...base, caller: "door", sprite: null, boxConnection: conns.binder ?? conns.demo }, deps),
    probeAccess(fleet, { ...base, caller: "desk", sprite: DEV_DESK_SPRITE, boxConnection: conns.binder ?? conns.demo }, deps),
    ...(glass ? [probeAccess(fleet, { ...base, caller: "glass", sprite: glass, boxConnection: parseGlassName(glass)!.letter === "r" ? conns.binder : conns.demo }, deps)] : []),
  ]);
  return rows;
}

export function accessLines(rows: readonly AccessRow[], incident: string | null): string[] {
  const head = `${rows[0]?.at ?? ""} · phase ${rows[0]?.phase ?? "?"}${incident ? ` · incident ${incident}` : ""}`;
  const lines = rows.map((r) => `${r.caller.padEnd(5)}  ${(r.sprite ?? "laptop").padEnd(20)}  status=${String(r.status).padEnd(3)}  ${r.body}`);
  if (incident && !rows.some((r) => r.caller === "glass")) lines.push(`glass  no bgx-glass-?-${incident} Sprite (not born yet, or deleted)`);
  return [head, ...lines];
}

export const accessCommand: Command = {
  summary: "the door, desk and glass Box probes, in the gateway's own words",
  usage: "access --dev [--incident <id>] [--phase before|during|after] [--every <s>]",
  async run(args, io) {
    if (targetMode(args) !== "dev") throw new UsageError("only Setup B (--dev) is built so far: in Setup A the door probes from bg-door itself");
    const incident = flagValue(args, "incident") ?? null;
    if (incident !== null && !RE.incidentId.test(incident)) throw new UsageError(`--incident ${incident} is not an incident id`);
    const phase = flagValue(args, "phase") ?? null;
    if (phase !== null && !(PHASES as readonly string[]).includes(phase)) throw new UsageError(`--phase must be ${PHASES.join(" | ")}`);
    const every = args.flags.has("every") ? intFlag(args, "every", 1, 3600) : 0;
    const opts: AccessOpts = { incident, phase: phase as AccessOpts["phase"], boxConnections: io.env.BG_BOX_CONNECTIONS, now: () => io.now() };
    for (;;) {
      for (const l of accessLines(await devAccessRows(io.fleet(), opts), incident)) io.out(l);
      if (!every) return 0;
      await Bun.sleep(every * 1000);
    }
  },
};
