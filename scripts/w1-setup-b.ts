/**
 * W1 M2/M3 live check, Setup B: the laptop door (cli transport, `sprite api`) with hg-dev's desk and W2's current glass.
 *
 *   bun run scripts/w1-setup-b.ts            (holding /tmp/bg-slots/A; BG_MODE=dev)
 *
 * It bundles src/glass/main.ts (W2) for the glass, starts a door in-process with its own temporary BG_DOOR_HOME (never
 * ~/.bg/door) and BG_DESK=hg-dev, opens one demo, and waits for: the ER sheet (PIN → ER sheet), the desk's first
 * decision page (PIN → first desk page), then resolves and checks the glass's 404. It prints one JSON line of
 * measurements. The door hands hg-dev's desk lease back when it stops.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleet, transportFromEnv } from "../src/core/fleet.ts";
import { doorConfigFromEnv, loadFamilies } from "../src/door/config.ts";
import { startDoor } from "../src/door/main.ts";
import type { DecisionRecord, IncidentView } from "../src/shared/contracts.ts";

const DESK_WAIT_MS = 120_000;

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms / 1000} s`);
    await Bun.sleep(500);
  }
}

async function glassBundle(): Promise<Uint8Array> {
  const built = await Bun.build({ entrypoints: [new URL("../src/glass/main.ts", import.meta.url).pathname], target: "bun" });
  if (!built.success || !built.outputs[0]) throw new Error(`W2's glass did not build: ${built.logs.map(String).join("; ").slice(0, 300)}`);
  return new Uint8Array(await built.outputs[0].arrayBuffer());
}

async function main(): Promise<number> {
  if ((process.env.BG_MODE ?? "dev") !== "dev") throw new Error("Setup B only (BG_MODE=dev)");
  const tmp = mkdtempSync(join(tmpdir(), "bg-setup-b-"));
  const env = { ...process.env, BG_MODE: "dev", BG_DOOR_HOME: join(tmp, "home"), BG_DESK: "hg-dev", BG_FAMILY: "" };
  const bundle = await glassBundle();
  const door = await startDoor({ env, port: 0, bundle: () => bundle, reapStrays: false });
  const fleet = createFleet(transportFromEnv(env), "door", { mode: "dev" });
  const out: Record<string, unknown> = { check: "w1-setup-b", started_at: new Date().toISOString(), glass_bundle_bytes: bundle.byteLength, desk: "hg-dev", synthetic: false };
  try {
    const pin = loadFamilies(doorConfigFromEnv(env)).demo.auth.demo_pin!;
    const res = await fetch(`${door.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: pin }) });
    const demo = (await res.json()) as { incident_id?: string; token?: string; error?: string };
    if (!demo.incident_id || !demo.token) throw new Error(`POST /api/demo: ${res.status} ${demo.error ?? ""}`);
    out.incident_id = demo.incident_id;
    const view = () => fetch(`${door.url}/api/incidents/${demo.incident_id}?token=${demo.token}`).then((r) => r.json() as Promise<IncidentView>);
    const live = await waitFor("the ER sheet", 120_000, async () => {
      const v = await view();
      if (v.state === "failed") throw new Error(`incident failed: ${JSON.stringify(v.glass_status)}`);
      return v.state === "live" ? v : null;
    });
    out.glass = live.glass;
    out.pin_to_er_sheet_ms = live.t_er_sheet_ms;
    const opened = Date.parse(live.opened_at);
    const withDesk = await waitFor("a desk decision", DESK_WAIT_MS, async () => {
      const v = await view();
      return v.decisions.length && v.pages.some((p) => p.page_id > `p-${demo.incident_id}-004` && p.template_id !== "er_sheet_ready") ? v : null;
    }).catch((err: Error) => (out.desk_error = err.message, null));
    if (withDesk) {
      const deskPages = withDesk.pages.filter((p) => !["incident_open", "er_sheet_ready", "escalation"].includes(p.template_id)).sort((a, b) => a.page_id.localeCompare(b.page_id));
      out.pin_to_first_desk_page_ms = Date.parse(deskPages[0]!.sent_at) - opened;
      out.decisions = withDesk.decisions.map((d: DecisionRecord) => `${d.step}:${d.decision}:${d.template_id ?? "-"}`);
      out.desk_pages = deskPages.map((p) => `${p.template_id}→${p.role}`);
      out.timeline = withDesk.timeline.map((t) => t.event.type);
      out.glass_status = withDesk.glass_status && { phase: withDesk.glass_status.phase, model: withDesk.glass_status.model, binder_files: withDesk.glass_status.binder.files, timings_ms: withDesk.glass_status.timings_ms };
    }
    const t0 = Date.now();
    await fetch(`${door.url}/api/incidents/${demo.incident_id}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: demo.token }) });
    const done = await waitFor("the resolve", 120_000, async () => {
      const v = await view();
      return v.state === "resolved" || v.state === "failed" ? v : null;
    });
    out.resolve_ms = Date.now() - t0;
    out.state = done.state;
    out.postmortem = done.postmortem ?? null;
    out.after_404 = (await fleet.get(live.glass!)) === null;
    return done.state === "resolved" && out.after_404 === true ? 0 : 1;
  } finally {
    await door.stop();
    out.finished_at = new Date().toISOString();
    console.log(JSON.stringify(out));
  }
}

process.exit(await main());
