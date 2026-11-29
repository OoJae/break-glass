/**
 * plan.md → the roster and needs the glass writes to out/ (BUILD_SPEC §3.6). Deterministic: only the structured sections
 * that parsePlanMd() reads, the incident (the door's cached roster) and the clock. A model never sets anything here.
 *
 * Everything that leaves the glass must name roles and places the family config knows, or the courier quarantines the
 * whole file (domainIssues). So entries for unknown roles or places are dropped here, never forwarded.
 */
import {
  PLAN_SECTIONS,
  TEXT_PATTERNS,
  localTime,
  localWeekday,
  parsePlanMd,
  type BoxUserRef,
  type IncidentFile,
  type NeedsBody,
  type PlanParse,
  type RoleId,
  type RosterBody,
} from "../shared/contracts.ts";

export type PlanSection = (typeof PLAN_SECTIONS)[number];

/** plan.md as mounted: its text, Box version and last editor. */
export interface PlanFile {
  text: string;
  version: number | null;
  modifiedBy: BoxUserRef | null;
}

/** The parse plus which structured sections are present (an empty "## Agent may do alone" means "nothing"). */
export interface CompiledPlan {
  parse: PlanParse;
  sections: ReadonlySet<PlanSection>;
  version: number;
  modifiedBy: BoxUserRef | null;
}

export interface OnCallEntry {
  rank: number;
  role: RoleId;
  display_name: string;
}

/** The NeedsBody limits: at most 8 roles on call and 8 to notify. */
const MAX_ROLES = 8;

export function compilePlan(file: PlanFile | null): CompiledPlan | null {
  if (!file) return null;
  return { parse: parsePlanMd(file.text), sections: planSections(file.text), version: file.version ?? 0, modifiedBy: file.modifiedBy };
}

/** Structured sections present in plan.md, matched exactly as parsePlanMd() matches its headings. */
export function planSections(text: string): Set<PlanSection> {
  const found = new Set<PlanSection>();
  for (const raw of text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const h = /^##\s+(.+)$/.exec(raw.trim());
    const s = h && PLAN_SECTIONS.find((name) => name.toLowerCase() === h[1]!.trim().toLowerCase());
    if (s) found.add(s);
  }
  return found;
}

/**
 * Tonight's on-call order: plan.md's "## On call" entries whose roles are in the family roster, renumbered 1..n; or, if
 * there are none, the door's cached roster by rank. Names come from the family roster, so pages and the sheet agree.
 */
export function onCallTonight(incident: IncidentFile, plan: CompiledPlan | null): OnCallEntry[] {
  const names = new Map(incident.roster.map((m) => [m.role, m.display_name]));
  const fromPlan = structuredOnCall(incident, plan).slice(0, MAX_ROLES);
  if (fromPlan.length) return fromPlan.map((e, i) => ({ rank: i + 1, role: e.role, display_name: names.get(e.role)! }));
  return incident.roster
    .filter((m): m is typeof m & { rank: number } => m.rank !== null)
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_ROLES)
    .map((m, i) => ({ rank: i + 1, role: m.role, display_name: m.display_name }));
}

/** plan.md's "## On call" entries for roles in the family roster. Any at all: the structured order is tonight's (§3.6 step 1). */
export function structuredOnCall(incident: IncidentFile, plan: CompiledPlan | null): PlanParse["on_call"] {
  const roles = new Set(incident.roster.map((m) => m.role));
  return (plan?.parse.on_call ?? []).filter((e) => roles.has(e.role));
}

/**
 * The lines of plan.md that only a model can read (§3.6 step 2): everything but the structured headings and the entries
 * under them, found as parsePlanMd() finds them ("1. …" under "## On call", "- …" under the others). A sentence written
 * inside a structured section is prose too, since the parser skips it. Trailing spaces and blank lines are not prose.
 */
export function planProse(text: string): string {
  const out: string[] = [];
  let section: PlanSection | null = null;
  for (const raw of text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    const h = /^##\s+(.+)$/.exec(line);
    if (h) section = PLAN_SECTIONS.find((name) => name.toLowerCase() === h[1]!.trim().toLowerCase()) ?? null;
    const entry = section !== null && (h !== null || (section === "On call" ? /^[0-9]{1,2}\./ : /^[-*]\s+/).test(line));
    if (line && !entry) out.push(raw.trimEnd());
  }
  return out.join("\n");
}

/** What the desk may know about tonight: plan.md's structured sections and the clock. */
export function compileNeeds(incident: IncidentFile, plan: CompiledPlan | null, nowIso: string): NeedsBody {
  const roles = new Set(incident.roster.map((m) => m.role));
  const places = new Set(incident.places.map((p) => p.id));
  const onCall = onCallTonight(incident, plan).map((e) => e.role);
  const notify = (plan?.sections.has("Notify") ? plan.parse.notify : incident.roster.filter((m) => m.rank === null).map((m) => m.role))
    .filter((r) => roles.has(r) && !onCall.includes(r))
    .slice(0, MAX_ROLES);
  const er = plan?.parse.places.er;
  const needs = plan?.parse.needs ?? { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: false, parking: false, hotel_for: null };
  return {
    playbook_hint: incident.situation,
    local_time: localTime(nowIso, incident.tz),
    weekday: localWeekday(nowIso, incident.tz),
    on_call: onCall,
    notify,
    place: er !== undefined && places.has(er) ? er : null,
    needs: { ...needs, hotel_for: needs.hotel_for !== null && roles.has(needs.hotel_for) ? needs.hotel_for : null },
    allow_auto: plan?.sections.has("Agent may do alone") ? incident.allow_auto.filter((s) => plan.parse.allow_auto.includes(s)) : [...incident.allow_auto],
    plan_version: plan?.version ?? 0,
  };
}

/** The roster record: who is on call, and who made the plan.md version it came from. */
export function compileRoster(
  incident: IncidentFile,
  plan: CompiledPlan | null,
  agentUserId: string | null,
  source: RosterBody["source"],
): RosterBody {
  const by = plan?.modifiedBy ?? null;
  return {
    on_call: onCallTonight(incident, plan).map((e) => e.role),
    plan_version: plan?.version ?? 0,
    changed_by: by === null ? "unknown" : by.id === agentUserId ? "agent" : "human",
    source,
    edited_by: roleOfBoxUser(incident, by?.id ?? null),
  };
}

const BOX_USER_ID = new RegExp(TEXT_PATTERNS.boxUserId);

/** A Box user id as Box gave it, or null when it is not one (empty, or not the contract's pattern): then nobody is known. */
export function knownBoxUserId(id: string | null | undefined): string | null {
  return typeof id === "string" && BOX_USER_ID.test(id) ? id : null;
}

/** The roster role whose Box user id is `boxUserId`, or null. */
export function roleOfBoxUser(incident: IncidentFile, boxUserId: string | null): RoleId | null {
  if (boxUserId === null) return null;
  return incident.roster.find((m) => m.box_user_id === boxUserId)?.role ?? null;
}
