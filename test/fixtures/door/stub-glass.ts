/**
 * SYNTHETIC: the stub glass for the door's live selftest (`bun run src/door/main.ts selftest --stub-glass`, W1 M2).
 * It is not W2's glass: it reads no binder and writes no ER sheet. It runs as the glass service on a real test Sprite,
 * so the door's birth, courier and resolve can be checked end to end before W2's bundle is used:
 *   1. wait for incident.json (the door writes it before the service starts) and check it with V.incident;
 *   2. write one status, phase er_sheet, through the airlock (synthetic counts, model off);
 *   3. watch in/ for resolve and answer postmortem_ready (no Box files: files [], 0 writes); or at max age write
 *      phase expired; then idle until the door deletes the Sprite.
 * Built by the selftest with Bun.build (target bun), so it carries airlock-io and the contracts with it.
 */
import { createInbox, createOutbox, nodeFs } from "../../../src/shared/airlock-io.ts";
import { PATHS, V, incidentIssues, type GlassStatus } from "../../../src/shared/contracts.ts";

export const SYNTHETIC = true;
const POLL_MS = 500;

function status(phase: GlassStatus["phase"], erSheetMs: number | null): GlassStatus {
  return {
    phase,
    egress_ok: true,
    binder: { files: 0, bytes: 0, skipped: 0 },
    box: { reads: 0, writes: 0, bytes_out: 0, er_sheet_file_id: null },
    provider_bytes_out: 0,
    model: "off",
    model_id: null,
    timings_ms: { self_check: null, mount: null, er_sheet: erSheetMs, model_ready: null },
    error: null,
  };
}

async function readIncident(deadlineMs: number) {
  for (;;) {
    const text = await Bun.file(PATHS.glass.incident).text().catch(() => null);
    if (text !== null) {
      const checked = V.incident.check(JSON.parse(text));
      if (!checked.ok || incidentIssues(checked.value).length) throw new Error(`incident.json refused: ${[...checked.issues].slice(0, 3).join("; ")}`);
      return checked.value;
    }
    if (Date.now() > deadlineMs) throw new Error("no incident.json");
    await Bun.sleep(POLL_MS);
  }
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const incident = await readIncident(t0 + 30_000);
  const fs = nodeFs();
  const out = await createOutbox({ fs, dir: PATHS.glass.out, direction: "glass_out" });
  await out.write("status", incident.incident_id, status("er_sheet", Date.now() - t0));
  const inbox = createInbox({ fs, dir: PATHS.glass.in, direction: "glass_in" });
  const endMs = Date.parse(incident.opened_at) + incident.limits.max_age_s * 1000;
  for (;;) {
    const { items } = await inbox.poll();
    if (items.some((i) => i.result.ok && i.result.value.kind === "resolve")) {
      await out.write("postmortem_ready", incident.incident_id, { ok: true, files: [], box_writes_total: 0, box_writes_outside_window: 0, error: null });
      return;
    }
    if (Date.now() > endMs) {
      await Bun.sleep(2_100); // one status per 2 s (I-28)
      await out.write("status", incident.incident_id, status("expired", null));
      return;
    }
    await Bun.sleep(POLL_MS);
  }
}

if (process.argv.includes("serve")) {
  await main();
  // Stay up until the door deletes the Sprite: a restart by the service manager would answer twice.
  await new Promise<never>(() => undefined);
}
