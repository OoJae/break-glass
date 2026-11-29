/**
 * `./break-glass access --dev|--prod [--incident <id>] [--every <s>]`: the three access probes in a real terminal (the
 * split-screen shot beside `watch -n1 sprite list`). Rows are the gateway's own words.
 *   Setup B (--dev)   door: this laptop (status 0, "laptop: not a Sprite"); desk: hg-dev; glass: the incident's glass
 *   Setup A (--prod)  door: bg-door itself, the fixed box_access command run there, so the gateway sees bg-door;
 *                     desk: bgx-desk (once the card adds it); glass: the incident's glass
 * With --every the screen is redrawn in place, like watch, and the phase follows the glass: before it is born, during
 * its life, after it is gone. A single frame without the glass reads "before" unless --phase says otherwise.
 */
import { parseBoxAccess, probeAccess } from "../door/access.ts";
import { displayText, DOOR_SPRITE, FIXED_COMMANDS, GLASS_ANY_PREFIX, parseBoxConnections, parseGlassName, RE, validateApi, type AccessRow, type Fleet } from "../shared/contracts.ts";
import { flagValue, intFlag, targetMode, UsageError } from "./args.ts";
import { deskSprite } from "./desk.ts";
import type { Command } from "./io.ts";

const PHASES = ["before", "during", "after"] as const;
/** Clear the screen and go home, so a refreshed frame replaces the last one. */
export const CLEAR = "\u001b[2J\u001b[H";
const NO_CONNECTION = "unconfigured";

/** The incident's live glass: the highest birth attempt among bgx-glass-?-<id>[-n]. */
export async function findGlass(fleet: Fleet, incident: string): Promise<string | null> {
  const mine = (await fleet.list(GLASS_ANY_PREFIX)).map((s) => s.name).filter((n) => parseGlassName(n)?.incident_id === incident);
  return mine.sort((a, b) => parseGlassName(a)!.attempt - parseGlassName(b)!.attempt).at(-1) ?? null;
}

export interface AccessOpts {
  mode: "dev" | "prod";
  incident: string | null;
  phase: AccessRow["phase"] | null;
  boxConnections: string | undefined;
  now: () => Date;
  /** An earlier frame (--every) showed the incident's glass, so a frame without it is "after", not "before" (I-1). */
  glassSeen?: boolean;
}

type Base = Pick<AccessRow, "incident_id" | "phase">;

/** Setup A's door row: box_access run on bg-door from the laptop, so the gateway answers bg-door's own identity. */
async function doorRowOnSprite(fleet: Fleet, base: Base, connection: string | null, now: () => Date): Promise<AccessRow> {
  let answer: { status: number; body: string };
  try {
    const r = await fleet.exec(DOOR_SPRITE, FIXED_COMMANDS.box_access.argv, { env: { BG_BOX_CONN: connection ?? NO_CONNECTION } });
    answer = parseBoxAccess(r.stdout);
  } catch (e) {
    answer = { status: 0, body: `no answer from ${DOOR_SPRITE}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const row: AccessRow = { ...base, caller: "door", sprite: DOOR_SPRITE, status: answer.status, body: displayText(answer.body, 160), at: now().toISOString() };
  const issues = validateApi("AccessRow", row);
  if (issues.length) throw new Error(`door access row fails its schema (${issues.join("; ")})`);
  return row;
}

/** A desk that does not exist (bgx-desk before the card) is a row that says so, not a probe that fails. */
async function deskRow(fleet: Fleet, o: AccessOpts, base: Base, connection: string | null): Promise<AccessRow> {
  const desk = deskSprite(o.mode);
  if (o.mode === "prod" && !(await fleet.get(desk))) return { ...base, caller: "desk", sprite: desk, status: 0, body: `no ${desk} Sprite yet (it needs the card)`, at: o.now().toISOString() };
  return probeAccess(fleet, { ...base, caller: "desk", sprite: desk, boxConnection: connection }, { now: o.now });
}

export async function accessRows(fleet: Fleet, o: AccessOpts): Promise<AccessRow[]> {
  const conns = parseBoxConnections(o.boxConnections);
  const any = conns.binder ?? conns.demo;
  const glass = o.incident ? await findGlass(fleet, o.incident) : null;
  const base: Base = { incident_id: o.incident, phase: o.phase ?? (glass ? "during" : o.glassSeen ? "after" : "before") };
  const door = o.mode === "prod" ? doorRowOnSprite(fleet, base, any, o.now) : probeAccess(null, { ...base, caller: "door", sprite: null, boxConnection: any }, { now: o.now });
  const glassRow = glass ? [probeAccess(fleet, { ...base, caller: "glass", sprite: glass, boxConnection: parseGlassName(glass)!.letter === "r" ? conns.binder : conns.demo }, { now: o.now })] : [];
  return Promise.all([door, deskRow(fleet, o, base, any), ...glassRow]);
}

export function accessLines(rows: readonly AccessRow[], incident: string | null): string[] {
  const head = `${rows[0]?.at ?? ""} · phase ${rows[0]?.phase ?? "?"}${incident ? ` · incident ${incident}` : ""}`;
  const lines = rows.map((r) => `${r.caller.padEnd(5)}  ${(r.sprite ?? "laptop").padEnd(20)}  status=${String(r.status).padEnd(3)}  ${r.body}`);
  if (incident && !rows.some((r) => r.caller === "glass")) lines.push(`glass  no bgx-glass-?-${incident} Sprite (not born yet, or deleted)`);
  return [head, ...lines];
}

export const accessCommand: Command = {
  summary: "the door, desk and glass Box probes, in the gateway's own words (Setup B: --dev, Setup A: --prod)",
  usage: "access --dev|--prod [--incident <id>] [--phase before|during|after] [--every <s>]",
  async run(args, io) {
    const mode = targetMode(args);
    const incident = flagValue(args, "incident") ?? null;
    if (incident !== null && !RE.incidentId.test(incident)) throw new UsageError(`--incident ${incident} is not an incident id`);
    const phase = flagValue(args, "phase") ?? null;
    if (phase !== null && !(PHASES as readonly string[]).includes(phase)) throw new UsageError(`--phase must be ${PHASES.join(" | ")}`);
    const every = args.flags.has("every") ? intFlag(args, "every", 1, 3600) : 0;
    const opts: AccessOpts = { mode, incident, phase: phase as AccessOpts["phase"], boxConnections: io.env.BG_BOX_CONNECTIONS, now: () => io.now() };
    let seen = false;
    for (;;) {
      const rows = await accessRows(io.fleet(), { ...opts, glassSeen: seen });
      seen ||= rows.some((r) => r.caller === "glass");
      const lines = accessLines(rows, incident);
      io.out(every ? `${CLEAR}${lines.join("\n")}` : lines.join("\n"));
      if (!every) return 0;
      await io.sleep(every * 1000);
    }
  },
};
