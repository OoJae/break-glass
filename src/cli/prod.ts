/**
 * `./break-glass init --prod` (BUILD_SPEC §5 W5, §2.6, I-25): only with BG_APPROVED_ADMIN=1, which the user sets.
 *
 * bg-door exists (06:23 UTC) and is only checked, never re-set:
 *   network     DOOR_EGRESS must read back; a mismatch is reported (only `shelf build` changes it, with read-back)
 *   privileges  {noNewPrivileges:true} must read back; it is never POSTed again (a change restarts or kills services)
 *   token       secrets/token must be 0400, owned by sprite; its size is shown, its content is never read
 *   URL         auth must still be "sprite" (private)
 * bgx-desk needs the card (a 4th Sprite). With --card, and only if it does not exist yet: create it with the label
 * bg-desk, POST DESK_EGRESS and read it back, POST the privileges policy FIRST (before any desk file) and read it back,
 * wait at least 60 s (the POST restarts the Sprite and splits /dev/shm for about 40 s, D32), read the network policy
 * back again, then `deploy desk --prod`. An existing bgx-desk is checked the same way and never re-POSTed privileges.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DESK_EGRESS,
  DESK_SPRITE,
  DOOR_EGRESS,
  DOOR_SPRITE,
  ENV,
  fleetOpAllowed,
  networkPolicyMatches,
  PATHS,
  PRIVILEGES,
  V,
  type FamilyConfig,
  type Fleet,
  type NetworkRule,
  type SiteConfig,
} from "../shared/contracts.ts";
import type { SpriteCli } from "./sprite-cli.ts";

/** The label every desk carries: the cloud connectors are granted to it (§2.7). */
export const DESK_LABEL = "bg-desk";
/** §2.6, D32: after the privileges POST, wait at least this long before any desk write or service PUT. */
export const PRIVILEGES_SETTLE_MS = 60_000;

export interface Finding {
  what: string;
  ok: boolean;
  detail: string;
}
export interface ProdDeps {
  fleet: Fleet;
  cli: SpriteCli;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

const rulesText = (p: unknown) => {
  const rules = (p as { rules?: NetworkRule[] } | null)?.rules;
  return Array.isArray(rules) ? rules.map((r) => `${r.domain} ${r.action}`).join(", ") : "no policy";
};
const hasPrivileges = (p: unknown) => (p as { noNewPrivileges?: unknown } | null)?.noNewPrivileges === PRIVILEGES.noNewPrivileges;

/** `stat` of the token file on bg-door: mode, owner and size only. The content is never read. */
export const TOKEN_STAT_ARGV: readonly string[] = ["stat", "-c", "%a %U %s", PATHS.door.token];

/** Read bg-door's policies, token file and URL auth. Nothing here writes. */
export async function checkDoor(d: ProdDeps): Promise<Finding[]> {
  if (!(await d.fleet.get(DOOR_SPRITE))) return [{ what: DOOR_SPRITE, ok: false, detail: "does not exist (the user created it at 06:23 UTC)" }];
  const network = await d.fleet.getPolicy(DOOR_SPRITE, "network");
  const privileges = await d.fleet.getPolicy(DOOR_SPRITE, "privileges");
  const stat = (await d.fleet.exec(DOOR_SPRITE, TOKEN_STAT_ARGV)).stdout.trim().split(/\s+/);
  const facts = await d.cli.info(DOOR_SPRITE);
  const netOk = networkPolicyMatches(network, DOOR_EGRESS);
  return [
    { what: "network", ok: netOk, detail: netOk ? "DOOR_EGRESS reads back: skipped" : `reads back as ${rulesText(network)}, not DOOR_EGRESS; left as it is (only \`shelf build\` changes it)` },
    { what: "privileges", ok: hasPrivileges(privileges), detail: hasPrivileges(privileges) ? "noNewPrivileges reads back: skipped (never POSTed again)" : `reads back as ${JSON.stringify(privileges)}; never POSTed on bg-door (I-25)` },
    { what: "token", ok: stat[0] === "400" && stat[1] === "sprite", detail: stat.length === 3 ? `mode 0${stat[0]}, owner ${stat[1]}, ${stat[2]} B (content not read)` : `no token file at ${PATHS.door.token}` },
    { what: "url", ok: facts?.auth === "sprite", detail: `${facts?.url ?? "no URL"}: auth ${facts?.auth ?? "unknown"}${facts?.auth === "sprite" ? " (private)" : ", expected sprite until review"}` },
  ];
}

async function setNetwork(d: ProdDeps, name: string, rules: readonly NetworkRule[]): Promise<Finding> {
  await d.fleet.setPolicy(name, "network", { rules });
  const back = await d.fleet.getPolicy(name, "network");
  return { what: "network", ok: networkPolicyMatches(back, rules), detail: `POSTed DESK_EGRESS; reads back as ${rulesText(back)}` };
}

/** Check an existing bgx-desk: its label, its egress (re-POSTed only if wrong: it applies live) and its privileges (never re-POSTed). */
async function checkDesk(d: ProdDeps): Promise<Finding[]> {
  const facts = await d.cli.info(DESK_SPRITE);
  const network = await d.fleet.getPolicy(DESK_SPRITE, "network");
  const privileges = await d.fleet.getPolicy(DESK_SPRITE, "privileges");
  const label: Finding = { what: "label", ok: Boolean(facts?.labels.includes(DESK_LABEL)), detail: `labels: ${facts?.labels.join(", ") || "none"}` };
  const net = networkPolicyMatches(network, DESK_EGRESS) ? { what: "network", ok: true, detail: "DESK_EGRESS reads back: skipped" } : await setNetwork(d, DESK_SPRITE, DESK_EGRESS);
  const priv: Finding = hasPrivileges(privileges)
    ? { what: "privileges", ok: true, detail: "noNewPrivileges reads back: skipped" }
    : { what: "privileges", ok: false, detail: "not set; init sets it only on a new bgx-desk, before any desk file (the POST restarts the Sprite)" };
  return [label, net, priv];
}

/** Create bgx-desk in the §2.6 order. The guard runs before the `sprite create` spawn, as the Fleet would. */
async function createDesk(d: ProdDeps): Promise<Finding[]> {
  const allowed = fleetOpAllowed("cli", DESK_SPRITE, "create");
  if (!allowed.ok) throw new Error(allowed.reason);
  await d.cli.create(DESK_SPRITE, [DESK_LABEL]);
  if (!(await d.fleet.get(DESK_SPRITE))) throw new Error(`${DESK_SPRITE}: created, but GET does not find it`);
  const facts = await d.cli.info(DESK_SPRITE);
  const out: Finding[] = [{ what: "created", ok: Boolean(facts?.labels.includes(DESK_LABEL)), detail: `labels: ${facts?.labels.join(", ") || "none"}; URL auth ${facts?.auth ?? "unknown"}` }];
  out.push(await setNetwork(d, DESK_SPRITE, DESK_EGRESS));
  await d.fleet.setPolicy(DESK_SPRITE, "privileges", PRIVILEGES);
  const priv = await d.fleet.getPolicy(DESK_SPRITE, "privileges");
  out.push({ what: "privileges", ok: hasPrivileges(priv), detail: `POSTed first, reads back as ${JSON.stringify(priv)}` });
  d.log(`  ${DESK_SPRITE}: waiting ${PRIVILEGES_SETTLE_MS / 1000} s after the privileges POST before any desk write (D32)`);
  await d.sleep(PRIVILEGES_SETTLE_MS);
  const again = await d.fleet.getPolicy(DESK_SPRITE, "network");
  out.push({ what: "network after restart", ok: networkPolicyMatches(again, DESK_EGRESS), detail: `reads back as ${rulesText(again)}` });
  return out;
}

export type DeskOutcome = "created" | "existed" | "needs_card";

export async function initDesk(d: ProdDeps, o: { card: boolean }): Promise<{ outcome: DeskOutcome; findings: Finding[] }> {
  if (await d.fleet.get(DESK_SPRITE)) return { outcome: "existed", findings: await checkDesk(d) };
  if (!o.card) return { outcome: "needs_card", findings: [{ what: DESK_SPRITE, ok: true, detail: "needs the card (a 4th Sprite: Pay As You Go); rerun with --card once it is added" }] };
  return { outcome: "created", findings: await createDesk(d) };
}

/** site/config.json (W4's file; init fills its values): the door's URL, the family's Box link and label. */
export function siteConfigFor(doorUrl: string, family: FamilyConfig): SiteConfig {
  return V.siteConfig.parse({ v: 1, door_url: doorUrl, box_binder_url: family.box_shared_url ?? null, family_label: family.label });
}

/** Write it only where W4 keeps the site; otherwise the values are printed for W4. */
export function writeSiteConfig(siteDir: string, config: SiteConfig): string | null {
  if (!existsSync(siteDir)) return null;
  const path = join(siteDir, "config.json");
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}

export function approvedAdmin(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[ENV.approvedAdmin] === "1";
}
