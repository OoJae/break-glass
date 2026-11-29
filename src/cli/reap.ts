/**
 * `./break-glass reap`: the operator's cleanup of glasses the door can no longer reap (it is down, or its ops.db is
 * gone). The door's own reaper (W1) stays primary. Same rules (BUILD_SPEC §2.4): only bgx-glass-* names; a glass is
 * deleted only past its mode's age cap, a stray name only past 30 minutes; a name whose age is unknown, and every test
 * glass (TEST_INCIDENT_RE), is never touched. A dry run unless --force.
 */
import { GLASS_ANY_PREFIX, MODE_RULES, parseGlassName, TEST_INCIDENT_RE, type Fleet, type SpriteInfo } from "../shared/contracts.ts";
import { hasFlag } from "./args.ts";
import type { Command } from "./io.ts";

export const STRAY_MIN_AGE_S = 30 * 60;
/** An -r- glass may be a real incident (8 h cap) or a drill (2 h); keep it for the longer. */
const LETTER_CAP_S = { r: MODE_RULES.real.max_age_cap_s, d: MODE_RULES.demo.max_age_cap_s } as const;

export interface ReapDecision {
  sprite: string;
  delete: boolean;
  reason: string;
}

export function ageS(created_at: string, now: Date): number | null {
  const t = Date.parse(created_at);
  return Number.isFinite(t) && created_at ? Math.floor((now.getTime() - t) / 1000) : null;
}

export function reapPlan(sprites: readonly SpriteInfo[], now: Date): ReapDecision[] {
  return sprites
    .filter((s) => s.name.startsWith(GLASS_ANY_PREFIX))
    .map((s): ReapDecision => {
      const age = ageS(s.created_at, now);
      const g = parseGlassName(s.name);
      if (age === null) return { sprite: s.name, delete: false, reason: "age unknown: never deleted" };
      if (!g) return age > STRAY_MIN_AGE_S ? { sprite: s.name, delete: true, reason: `stray name, ${age} s old` } : { sprite: s.name, delete: false, reason: `stray name, only ${age} s old (30 min rule)` };
      if (TEST_INCIDENT_RE.test(g.incident_id)) return { sprite: s.name, delete: false, reason: "test glass: its builder deletes it" };
      const cap = LETTER_CAP_S[g.letter];
      return age > cap ? { sprite: s.name, delete: true, reason: `${age} s old, past the ${cap} s cap` } : { sprite: s.name, delete: false, reason: `${age} s old, within the ${cap} s cap (the door reaps it)` };
    });
}

export async function reap(fleet: Fleet, now: Date, force: boolean, out: (line: string) => void): Promise<number> {
  const plan = reapPlan(await fleet.list(GLASS_ANY_PREFIX), now);
  if (plan.length === 0) out("no glasses");
  let failed = 0;
  for (const d of plan) {
    if (!d.delete || !force) {
      out(`${d.delete ? "would delete" : "keep"} ${d.sprite}: ${d.reason}`);
      continue;
    }
    const r = await fleet.destroy(d.sprite);
    if (!r.confirmed404) failed++;
    out(`deleted ${d.sprite}: ${d.reason}; DELETE ${r.status}, ${r.confirmed404 ? "GET 404 confirmed" : "NOT confirmed gone"} (${r.ms} ms)`);
  }
  if (!force && plan.some((d) => d.delete)) out("dry run: pass --force to delete");
  return failed ? 1 : 0;
}

export const reapCommand: Command = {
  summary: "delete orphaned glasses past their age cap (dry run unless --force)",
  usage: "reap [--force]",
  run: (args, io) => reap(io.fleet(), io.now(), hasFlag(args, "force"), io.out),
};
