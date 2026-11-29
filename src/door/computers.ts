/**
 * The computers and phones panels (GET /api/computers, GET /api/phones, BUILD_SPEC §3.7, §5 W4).
 *
 * Computers: the door, the desk and each incident's glass.
 *
 * Glass states follow COMPUTER_TRANSITIONS from the incident and the fleet listing: born (created) → locked (birth
 * over: egress read back) → ready (ER sheet written) → dying (resolving) → gone (deleted; incident closed).
 * can_read and box_status come only from access probes (AccessRow), never from names; with no probe yet they are
 * "nothing" and null. Real and drill glasses are listed only for a viewer holding that incident's token (I-27).
 * The list is bounded (16 rows): live incidents first, newest first, then the most recent closed ones.
 *
 * Phones: one on-page phone per family member (joined "drill_page"), plus phones joined by QR ("own_phone", demo
 * roles only), in the on-call order in force; rank is the role's current place in it (null: notify only). A phone's
 * state comes from the pager's views of its role's latest page.
 */
import { randomBytes } from "node:crypto";
import {
  MODE_RULES,
  type AccessRow,
  type BinderRoot,
  type ComputerRow,
  type ComputerState,
  type EgressProfile,
  type FamilyConfig,
  type PageView,
  type PhoneRow,
  type PhoneState,
  type RoleId,
  type SpriteInfo,
  type UiViewer,
} from "../shared/contracts.ts";
import type { DoorConfig } from "./config.ts";
import type { IncidentRow } from "./opslog.ts";

export interface ComputersInput {
  cfg: DoorConfig;
  incidents: readonly IncidentRow[];
  /** fleet.list("bgx-glass-") now. */
  glasses: readonly SpriteInfo[];
  /** The desk Sprite's status from fleet.get, or null if unknown. */
  deskStatus: string | null;
  viewer: UiViewer;
  now: Date;
  /** The latest access probe made from a computer (by Sprite name; "door" for the door itself) and the binder root it asked for. */
  access?: (computer: string) => AccessSeen | null;
}

export interface AccessSeen {
  row: AccessRow;
  /** The root of the probed connection (the incident's mode). */
  root: BinderRoot;
}

export const MAX_COMPUTER_ROWS = 16;

/** What the latest probe could read: its binder root on 200, else nothing. */
function canRead(seen: AccessSeen | null): Pick<ComputerRow, "can_read" | "box_status"> {
  if (!seen) return { can_read: "nothing", box_status: null };
  return { can_read: seen.row.status === 200 ? seen.root : "nothing", box_status: seen.row.status };
}

/** One glass row as the computers panel and the `computer` UI event show it. */
export function glassRow(o: { incident: IncidentRow; sprite: string; state: ComputerState; bornAt: string | null; goneAt: string | null; now: Date; costUsd: number | null; access?: AccessSeen | null }): ComputerRow {
  const end = o.goneAt ? Date.parse(o.goneAt) : o.now.getTime();
  return {
    name: o.sprite,
    role: "glass",
    host: "sprite",
    state: o.state,
    incident_id: o.incident.incident_id,
    born_at: o.bornAt,
    gone_at: o.goneAt,
    lived_s: o.bornAt ? Math.max(0, Math.floor((end - Date.parse(o.bornAt)) / 1000)) : null,
    ...canRead(o.access ?? null),
    egress: "gateway_only",
    cost_usd: o.costUsd,
  };
}

/** Live incidents first, newest first, then closed ones, newest first. */
export function newestFirst(rows: readonly IncidentRow[]): IncidentRow[] {
  const live = (r: IncidentRow) => r.state !== "resolved" && r.state !== "failed";
  return [...rows].sort((a, b) => Number(live(b)) - Number(live(a)) || (a.opened_at < b.opened_at ? 1 : a.opened_at > b.opened_at ? -1 : b.incident_id.localeCompare(a.incident_id)));
}

const DESK_EGRESS_OF: Readonly<Record<string, EgressProfile>> = { "hg-dev": "unrestricted", "bgx-desk": "gateway_and_apify" };

function sleepState(status: string | null): ComputerState {
  if (status === null) return "unknown";
  return status === "cold" ? "asleep" : "awake";
}

function glassState(row: IncidentRow, listed: SpriteInfo | undefined): ComputerState {
  if (!listed) return row.state === "resolved" || row.state === "failed" ? "gone" : "born";
  if (row.state === "live") return "ready";
  if (row.state === "resolving") return "dying";
  return row.state === "birthing" ? "locked" : "unknown";
}

export function computerRows(o: ComputersInput): ComputerRow[] {
  const prod = o.cfg.mode === "prod";
  const desk = o.cfg.backends.desk;
  const access = o.access ?? (() => null);
  const rows: ComputerRow[] = [
    { name: prod ? "bg-door" : "laptop", role: "door", host: prod ? "sprite" : "laptop", state: "awake", incident_id: null, born_at: null, gone_at: null, lived_s: null, ...canRead(access("door")), egress: prod ? "gateway_only" : "unrestricted", cost_usd: null },
    {
      name: desk.startsWith("local:") ? "local-desk" : desk,
      role: "desk",
      host: desk.startsWith("local:") ? "laptop" : "sprite",
      state: desk.startsWith("local:") ? "awake" : sleepState(o.deskStatus),
      incident_id: null,
      born_at: null,
      gone_at: null,
      lived_s: null,
      ...canRead(desk.startsWith("local:") ? null : access(desk)),
      egress: DESK_EGRESS_OF[desk] ?? "unrestricted",
      cost_usd: null,
    },
  ];
  const listed = new Map(o.glasses.map((g) => [g.name, g]));
  for (const row of newestFirst(o.incidents)) {
    if (rows.length >= MAX_COMPUTER_ROWS) break;
    if (!row.glass) continue;
    if (MODE_RULES[row.mode].audience !== "public" && o.viewer.incident_id !== row.incident_id) continue;
    const g = listed.get(row.glass);
    const born = g && Number.isFinite(Date.parse(g.created_at)) ? g.created_at : null;
    const gone = !g && row.resolved_at ? row.resolved_at : null;
    rows.push(glassRow({ incident: row, sprite: row.glass, state: glassState(row, g), bornAt: born, goneAt: gone, now: o.now, costUsd: null, access: access(row.glass) }));
  }
  return rows;
}

export interface JoinedPhone {
  phone_id: string;
  role: RoleId;
  incident_id: string;
}

/** Phones joined by QR (in RAM: a phone token lives one hour, LINK_TTL_S.phone). */
export function createPhoneRegistry() {
  const phones = new Map<string, JoinedPhone>();
  return {
    join(role: RoleId, incidentId: string): JoinedPhone {
      const phone: JoinedPhone = { phone_id: `ph-${randomBytes(4).toString("hex")}`, role, incident_id: incidentId };
      phones.set(phone.phone_id, phone);
      return phone;
    },
    get: (phoneId: string) => phones.get(phoneId) ?? null,
    /** The pager's phonesFor: the joined phones of a role in an incident. */
    phonesFor: (incidentId: string | null, role: RoleId): string[] => [...phones.values()].filter((p) => p.incident_id === incidentId && p.role === role).map((p) => p.phone_id),
    joined: (incidentId: string): JoinedPhone[] => [...phones.values()].filter((p) => p.incident_id === incidentId),
  };
}
export type PhoneRegistry = ReturnType<typeof createPhoneRegistry>;

function phoneState(page: PageView | undefined): PhoneState {
  if (!page) return "idle";
  if (page.acked_at) return "acked";
  return page.escalated ? "escalated" : "ringing";
}

/**
 * One row per family member (on-page phones, ids by roster position) and per joined phone, from the latest page to
 * each role, sorted by `onCall` (the order in force): on-call roles by rank, then notify-only members.
 */
export function phoneRows(family: FamilyConfig, views: readonly PageView[], joined: readonly JoinedPhone[], onCall: readonly RoleId[]): PhoneRow[] {
  const latest = (role: RoleId) => [...views].reverse().find((v) => v.role === role);
  const rankOf = (role: RoleId) => (onCall.includes(role) ? onCall.indexOf(role) + 1 : null);
  const row = (phone_id: string, role: RoleId, kind: PhoneRow["joined"]): PhoneRow => {
    const page = latest(role);
    return {
      phone_id,
      role,
      display_name: family.roster.find((m) => m.role === role)?.display_name ?? role,
      state: phoneState(page),
      page_id: page?.page_id ?? null,
      rang_at: page?.sent_at ?? null,
      acked_at: page?.acked_at ?? null,
      joined: kind,
      rank: rankOf(role),
    };
  };
  const order = (r: PhoneRow) => r.rank ?? onCall.length + 1;
  const rows = [...family.roster.map((m, i) => row(`ph-pg${String(i + 1).padStart(2, "0")}`, m.role, "drill_page")), ...joined.map((p) => row(p.phone_id, p.role, "own_phone"))];
  return rows.sort((a, b) => order(a) - order(b)).slice(0, 32);
}
