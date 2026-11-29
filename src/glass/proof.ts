/**
 * `glass proof box-delete` (PROOFS.box_delete_refused, run as FIXED_COMMANDS.box_delete in an exec session on the
 * glass): try to delete one of this incident's own timeline files (the first, Incidents/<id>/NNN-<type>.md) through the
 * glass's own Box, and print one JSON line for the proof terminal. The connector must refuse. The fake Box always
 * refuses, and the line then says "simulated". It never aims at the ER sheet: if a refusal ever failed, the family
 * would lose the page they are reading, where a timeline file costs one line of the record (V2P2S-12).
 *
 * It runs beside the glass service, so it keeps its own ledger (AGENT_HOME) in RAM next to the service's, and it reads
 * the same incident.json and (fake Box) the same persisted state.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BoxEntry, BoxPort, IncidentFile } from "../shared/contracts.ts";
import { parseIncident } from "./inbox.ts";

export interface ProofLine {
  refused: boolean | null;
  status: number | null;
  simulated?: true;
  error?: "incident_invalid" | "binder_root_missing" | "no_timeline_file" | "box_unreachable";
}

/** A timeline file's name (timelineFileName): NNN-<type>.md. The ER sheet, answers and the postmortem never match. */
const TIMELINE_FILE_RE = /^[0-9]{3}-[a-z0-9-]+\.md$/;

/** The proof result; exit code 0 when the delete was refused, 1 when it went through, 2 when it could not be tried. */
export async function proofBoxDelete(opts: { shm: string; boxFor: (incident: IncidentFile) => BoxPort }): Promise<{ line: ProofLine; code: number }> {
  const text = await readFile(join(opts.shm, "in", "incident.json"), "utf8").catch(() => "");
  const { incident } = parseIncident(text);
  if (!incident) return untried("incident_invalid");
  try {
    const box = opts.boxFor(incident);
    const root = await box.findRoot(incident.box.root);
    if (!root) return untried("binder_root_missing");
    const folder = await find(box, root.id, ["Incidents", incident.incident_id]);
    const target = folder
      ? (await box.list(folder.id)).filter((e) => e.type === "file" && TIMELINE_FILE_RE.test(e.name)).sort((a, b) => (a.name < b.name ? -1 : 1))[0]
      : undefined;
    if (!target) return untried("no_timeline_file");
    const r = await box.tryDelete(target.id);
    return { line: { refused: r.refused, status: r.status, ...(box.backend === "fake" ? { simulated: true as const } : {}) }, code: r.refused ? 0 : 1 };
  } catch {
    return untried("box_unreachable");
  }
}

function untried(error: NonNullable<ProofLine["error"]>): { line: ProofLine; code: number } {
  return { line: { refused: null, status: null, error }, code: 2 };
}

/** Walk names from a folder; null if any step is missing. */
async function find(box: BoxPort, folderId: string, names: readonly string[]): Promise<BoxEntry | null> {
  let at: BoxEntry | null = null;
  let id = folderId;
  for (const name of names) {
    at = (await box.list(id)).find((e) => e.name === name) ?? null;
    if (!at) return null;
    id = at.id;
  }
  return at;
}
