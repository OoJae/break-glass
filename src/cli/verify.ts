/**
 * `./break-glass verify-access --incident <id> --dev|--prod [--ledger <db>]` (I-1): from the door's ledger, the
 * incident's access rows must read refused before, 200 for the glass during and refused after (the report's own rule,
 * accessWindowOk), and the glass must be gone now. Prints the rows by phase and the verdict.
 */
import { RE, type Fleet } from "../shared/contracts.ts";
import { flagValue, targetMode, UsageError } from "./args.ts";
import { findGlass } from "./access.ts";
import { doorLedger } from "./door-ledger.ts";
import type { Command } from "./io.ts";
import { readLedger, rowsOf, type BgRow } from "./ledger-rows.ts";
import { accessWindowOk } from "./report.ts";

export interface AccessVerdict {
  ok: boolean;
  lines: string[];
}

export async function verifyAccess(fleet: Fleet, ledgerDb: string, incident: string): Promise<AccessVerdict> {
  const rows = rowsOf(readLedger(ledgerDb), "access").filter((r) => r.payload.incident_id === incident);
  const glass = await findGlass(fleet, incident);
  const line = (r: BgRow<"access">) => `  ${r.payload.phase.padEnd(6)} ${r.payload.caller.padEnd(5)} ${(r.payload.sprite ?? "laptop").padEnd(20)} status=${String(r.payload.status).padEnd(3)} ${r.payload.body}`;
  const window = rows.length > 0 && accessWindowOk(rows);
  const order = ["before", "during", "after"];
  const lines = [
    `incident ${incident}: ${rows.length} access rows`,
    ...[...rows].sort((a, b) => order.indexOf(a.payload.phase) - order.indexOf(b.payload.phase) || a.id - b.id).map(line),
    `  window: ${window ? "refused → 200 → refused (I-1 holds)" : "NOT refused → 200 → refused"}`,
    `  glass: ${glass ? `${glass} still exists` : "gone (no bgx-glass-?-" + incident + " Sprite)"}`,
  ];
  return { ok: window && glass === null, lines };
}

export const verifyAccessCommand: Command = {
  summary: "I-1 for one incident: its access rows read refused → 200 → refused, and its glass is gone",
  usage: "verify-access --incident <id> --dev|--prod [--ledger <db>]",
  async run(args, io) {
    const incident = flagValue(args, "incident");
    if (!incident || !RE.incidentId.test(incident)) throw new UsageError("--incident <id> is required");
    const ledger = await doorLedger(io, targetMode(args), flagValue(args, "ledger"));
    try {
      const v = await verifyAccess(io.fleet(), ledger.path, incident);
      for (const l of v.lines) io.out(l);
      return v.ok ? 0 : 1;
    } finally {
      ledger.cleanup();
    }
  },
};
