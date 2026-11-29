/**
 * The timeline in Box (BUILD_SPEC §3.4): one file per event the door sends, Incidents/<id>/NNN-<type>.md. Front matter
 * (event, type, at, then each EVENT_FIELDS field the event carries, in that order) and one line of body,
 * renderEventText(), the same line the door shows on the UI. Pure.
 */
import { EVENT_FIELDS, MODE_RULES, renderEventText, timelineFileName, type IncidentFile, type RoleId, type TimelineEvent } from "../shared/contracts.ts";

export interface TimelineFile {
  /** Binder-relative path. */
  path: string;
  text: string;
}

/** The rendering context for an incident: the family's names for roles and places, its time zone and mode. */
export function eventContext(incident: IncidentFile) {
  return {
    mode: incident.mode,
    tz: incident.tz,
    subject_label: incident.subject.label,
    roles: new Map<RoleId, string>(incident.roster.map((m) => [m.role, m.display_name])),
    places: new Map(incident.places.map((p) => [p.id, p.name])),
  };
}

/** The Box file for one event. Throws RangeError for a role or place the family does not have. */
export function timelineFile(ev: TimelineEvent, incident: IncidentFile): TimelineFile {
  const fields = EVENT_FIELDS.flatMap((f) => (ev[f] === undefined ? [] : [`${f}: ${ev[f]}`]));
  const text = ["---", `event: ${ev.n}`, `type: ${ev.type}`, `at: ${ev.at}`, ...fields, "---", renderEventText(ev, eventContext(incident)), ""].join("\n");
  return { path: `Incidents/${incident.incident_id}/${timelineFileName(ev.n, ev.type)}`, text };
}

/** "Emergency", "Drill" or "Demo drill". */
export function modeLabel(incident: IncidentFile): string {
  return MODE_RULES[incident.mode].label;
}
