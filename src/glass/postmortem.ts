/**
 * The resolve flow's files (BUILD_SPEC §3.6): Incidents/<id>/postmortem.md, a deterministic summary of the timeline
 * the door sent (first ack, ER sheet, asks and verdicts, escalations, lessons), and for drills and demos
 * Drills/<id>/review.md. Both are written by code; no model text is on either page. Pure, except
 * boxWritesOutsideWindow(), which lists the incident's folder in Box.
 *
 * box_writes_outside_window (M2): agent files under Incidents/<id>/ whose modified_at is before opened_at. Expected 0:
 * the glass exists only inside the window, so a non-zero count means something wrote there before the incident.
 */
import { renderEventText, type BoxEntry, type BoxPort, type IncidentFile, type ResolveBody, type TimelineEvent } from "../shared/contracts.ts";
import { eventContext, modeLabel } from "./timeline.ts";

export interface PostmortemInput {
  incident: IncidentFile;
  /** Every event the door sent, any order. */
  events: readonly TimelineEvent[];
  resolve: ResolveBody;
  resolvedAt: string;
  /** Questions the local model answered into answers/. */
  answers: number;
}

export function renderPostmortem(input: PostmortemInput): string {
  const { incident } = input;
  const events = [...input.events].sort((a, b) => a.n - b.n);
  const ctx = eventContext(incident);
  const lines = events.flatMap((ev) => {
    try {
      return [`- ${renderEventText(ev, ctx)}`];
    } catch {
      return []; // a role or place the family does not have was never written to Box either
    }
  });
  return [
    "---",
    "postmortem: v1",
    `incident: "${incident.incident_id}"`,
    `mode: ${incident.mode}`,
    `opened_at: ${incident.opened_at}`,
    `resolved_at: ${input.resolvedAt}`,
    `reason: ${input.resolve.reason}`,
    `generated_by: ${incident.sprite} · deterministic summary · no model`,
    "---",
    `# Postmortem · ${modeLabel(incident)} ${incident.incident_id}`,
    "",
    "> Written by code from the incident's timeline. No AI wrote this page.",
    "",
    "## Numbers",
    ...numbers(input, events).map((l) => `- ${l}`),
    "",
    "## What happened",
    ...(lines.length ? lines : ["- No timeline events reached the glass."]),
    "",
  ].join("\n");
}

/** Drills/<id>/review.md (drill and demo only): what to practise, from the same timeline. */
export function renderReview(input: PostmortemInput): string {
  const { incident } = input;
  const events = [...input.events].sort((a, b) => a.n - b.n);
  return [
    "---",
    "review: v1",
    `incident: "${incident.incident_id}"`,
    `mode: ${incident.mode}`,
    `generated_by: ${incident.sprite} · deterministic summary · no model`,
    "---",
    `# Drill review · ${incident.incident_id}`,
    "",
    "> Written by code from the drill's timeline. No AI wrote this page.",
    "",
    "## Timings",
    ...numbers(input, events).map((l) => `- ${l}`),
    "",
    "## To practise next",
    ...practise(events, incident).map((l) => `- ${l}`),
    "",
  ].join("\n");
}

/** How far Box's clock may run behind the door's before an agent file it dates before opened_at is counted. */
export const CLOCK_SKEW_MS = 60_000;

/**
 * M2 (BUILD_SPEC §3.6): agent files under Incidents/<id>/ (answers/ included) modified before the incident opened.
 * The files this glass wrote (`own`, Box file ids) are left out whatever Box's clock says: this glass was born after
 * opened_at. The rest are compared with opened_at less CLOCK_SKEW_MS.
 */
export async function boxWritesOutsideWindow(
  box: BoxPort,
  rootId: string,
  incident: IncidentFile,
  by: { agentId: string; own: ReadonlySet<string> },
): Promise<number> {
  const cutoff = Date.parse(incident.opened_at) - CLOCK_SKEW_MS;
  const folder = await childNamed(box, rootId, ["Incidents", incident.incident_id]);
  if (!folder) return 0;
  let n = 0;
  const walk = async (id: string): Promise<void> => {
    for (const e of await box.list(id)) {
      if (e.type === "folder") await walk(e.id);
      else if (!by.own.has(e.id) && e.modified_by?.id === by.agentId && e.modified_at !== null && Date.parse(e.modified_at) < cutoff) n++;
    }
  };
  await walk(folder.id);
  return n;
}

function numbers(input: PostmortemInput, events: readonly TimelineEvent[]): string[] {
  const names = eventContext(input.incident).roles;
  const of = (type: TimelineEvent["type"]) => events.filter((e) => e.type === type);
  const sheet = of("er_sheet_written")[0];
  const ack = of("page_acked")[0];
  const asks = of("ask_sent").length;
  const answered = of("ask_answered");
  const verdicts = (v: string) => answered.filter((e) => e.verdict === v).length;
  const lessons = of("lessons_kept").reduce((n, e) => n + (e.count ?? 0), 0);
  return [
    sheet ? `ER sheet: written ${sheet.latency_s} s after the scan.` : "ER sheet: no er_sheet_written event reached the glass.",
    ack?.role ? `First acknowledgement: ${names.get(ack.role) ?? ack.role} after ${ack.latency_s} s.` : "First acknowledgement: none.",
    `Escalations: ${of("page_escalated").length}.`,
    `Asks: ${asks} sent, ${answered.length} answered (${verdicts("yes")} yes, ${verdicts("no")} no, ${verdicts("timeout")} timed out).`,
    `Plan edits: ${of("plan_changed").length}.`,
    `Questions answered by the local model: ${input.answers}.`,
    `Lessons kept: ${lessons}.`,
  ];
}

function practise(events: readonly TimelineEvent[], incident: IncidentFile): string[] {
  const names = eventContext(incident).roles;
  const out: string[] = [];
  const acked = new Set(events.flatMap((e) => (e.type === "page_acked" && e.role ? [e.role] : [])));
  const paged = [...new Set(events.flatMap((e) => (e.type === "page_sent" && e.role ? [e.role] : [])))];
  for (const role of paged) if (!acked.has(role)) out.push(`${names.get(role) ?? role} was paged and never acknowledged.`);
  for (const e of events) if (e.type === "page_escalated" && e.role) out.push(`${names.get(e.role) ?? e.role} did not answer in time, so the next person was paged.`);
  const asked = events.filter((e) => e.type === "ask_sent").length;
  const answered = events.filter((e) => e.type === "ask_answered").length;
  if (asked > answered) out.push(`${asked - answered} of ${asked} asks went unanswered.`);
  return out.length ? out : ["Everyone paged acknowledged, and every ask was answered."];
}

async function childNamed(box: BoxPort, folderId: string, names: readonly string[]): Promise<BoxEntry | null> {
  let at: BoxEntry | null = null;
  let id = folderId;
  for (const name of names) {
    at = (await box.list(id)).find((e) => e.type === "folder" && e.name === name) ?? null;
    if (!at) return null;
    id = at.id;
  }
  return at;
}
