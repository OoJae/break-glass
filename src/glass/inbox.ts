/**
 * What the door hands the glass in /dev/shm/bg/in. incident.json is written once, before the service starts
 * (BUILD_SPEC §3.1), and checked here exactly as the door checks it: V.incident, then incidentIssues().
 */
import { readFile } from "node:fs/promises";
import { RE, V, incidentIssues, type IncidentFile } from "../shared/contracts.ts";

export interface IncidentCheck {
  /** The incident, or null when it failed a check. */
  incident: IncidentFile | null;
  /** The incident id when the file names a well-formed one (so a failure can still be reported), else null. */
  id: string | null;
  issues: string[];
}

export function checkIncident(raw: unknown): IncidentCheck {
  const named = (raw as { incident_id?: unknown } | null)?.incident_id;
  const id = typeof named === "string" && RE.incidentId.test(named) ? named : null;
  const shape = V.incident.check(raw);
  if (!shape.ok) return { incident: null, id, issues: shape.issues };
  const issues = incidentIssues(shape.value);
  return issues.length ? { incident: null, id, issues } : { incident: shape.value, id, issues: [] };
}

/** Parse and check incident.json text. Never throws. */
export function parseIncident(text: string): IncidentCheck {
  try {
    return checkIncident(JSON.parse(text));
  } catch (err) {
    return { incident: null, id: null, issues: [`incident.json is not JSON: ${(err as Error).message.slice(0, 120)}`] };
  }
}

/**
 * Wait for incident.json (the door writes it before it starts the service, so this is normally immediate), then check
 * it. null: no file within waitMs.
 */
export async function readIncident(path: string, opts: { waitMs: number; pollMs: number; stopped: () => boolean }): Promise<IncidentCheck | null> {
  const until = performance.now() + opts.waitMs;
  while (!opts.stopped()) {
    const text = await readFile(path, "utf8").catch(() => null);
    if (text !== null) return parseIncident(text);
    if (performance.now() >= until) return null;
    await Bun.sleep(opts.pollMs);
  }
  return null;
}
