/**
 * `./break-glass soak --births N --slot A [--door <url>]` (BUILD_SPEC §5 W5, I-12): N demo births in a row through the
 * running laptop door (Setup B), each one born, live (ER sheet), resolved and confirmed gone, while this CLI holds the
 * builders' slot lock. Then the timings come from the door's own ledger: confirm_404 rows and PIN → ER sheet p50/p95.
 * N ≤ 60 (§0 rule 8). Setup A's door URL stays private until review, so soak drives the laptop door only.
 */
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV, GLASS_ANY_PREFIX, parseGlassName, type DemoResponse, type Fleet, type IncidentState } from "../shared/contracts.ts";
import { findGlass } from "./access.ts";
import { flagValue, intFlag, UsageError } from "./args.ts";
import { DEMO_FAMILY_SOURCE, loadFamily } from "./devhome.ts";
import { doorLedger } from "./door-ledger.ts";
import { userPath, type CliIo, type Command } from "./io.ts";
import { readLedger, rowsOf } from "./ledger-rows.ts";
import { nearestRank, round } from "./stats.ts";
import { SLOT_LOCK } from "./status.ts";

export const SOAK_MAX_BIRTHS = 60;
/** The door's birth deadline is 60 s (§6); allow the resolve its 60 s postmortem window too. */
const PHASE_TIMEOUT_MS = 90_000;
const POLL_MS = 1_000;
/** The slot lock is held for at most 15 minutes at a time (builders' rule). */
export const SLOT_HOLD_MAX_MS = 15 * 60_000;

export interface DoorHttp {
  post(path: string, body: unknown): Promise<{ status: number; json: unknown }>;
  get(path: string): Promise<{ status: number; json: unknown }>;
}

export function doorHttp(base: string): DoorHttp {
  const call = async (path: string, init: RequestInit) => {
    const r = await fetch(`${base.replace(/\/+$/, "")}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return {
    post: (path, body) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    get: (path) => call(path, { method: "GET" }),
  };
}

/** mkdir is atomic: the lock is ours only if we made the directory. The owner file says who and until when. */
export function takeSlot(lock: string, who: string, now: Date): () => void {
  try {
    mkdirSync(lock, { recursive: false });
  } catch {
    const owner = existsSync(join(lock, "owner")) ? readFileSync(join(lock, "owner"), "utf8").trim() : "no owner file";
    throw new Error(`slot A is taken (${owner.slice(0, 160)}); try again later`);
  }
  writeFileSync(join(lock, "owner"), `${who} pid ${process.pid} since ${now.toISOString()} until ${new Date(now.getTime() + SLOT_HOLD_MAX_MS).toISOString()}\n`);
  return () => {
    rmSync(join(lock, "owner"), { force: true });
    rmdirSync(lock);
  };
}

interface SoakDeps {
  http: DoorHttp;
  fleet: Fleet;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
}

async function waitFor(d: SoakDeps, id: string, token: string, want: readonly IncidentState[]): Promise<IncidentState | "timeout"> {
  const deadline = d.now().getTime() + PHASE_TIMEOUT_MS;
  for (;;) {
    const r = await d.http.get(`/api/incidents/${id}?token=${encodeURIComponent(token)}`);
    const state = (r.json as { state?: IncidentState } | null)?.state;
    if (state && (want.includes(state) || state === "failed")) return state;
    if (d.now().getTime() >= deadline) return "timeout";
    await d.sleep(POLL_MS);
  }
}

/** One demo: born and live, resolved, its glass gone. A 429 (one demo at a time) waits out retry_after_s. */
export async function oneBirth(d: SoakDeps, demoPin: string): Promise<{ incident_id: string | null; ok: boolean; detail: string }> {
  let r = await d.http.post("/api/demo", { demo_pin: demoPin });
  for (let tries = 0; r.status === 429 && tries < 10; tries++) {
    await d.sleep(Math.min(60, Number((r.json as { retry_after_s?: unknown } | null)?.retry_after_s) || 5) * 1000);
    r = await d.http.post("/api/demo", { demo_pin: demoPin });
  }
  if (r.status !== 200) return { incident_id: null, ok: false, detail: `POST /api/demo → ${r.status} ${JSON.stringify(r.json).slice(0, 120)}` };
  const demo = r.json as DemoResponse;
  const live = await waitFor(d, demo.incident_id, demo.token, ["live"]);
  if (live !== "live") return { incident_id: demo.incident_id, ok: false, detail: `never live (${live})` };
  const resolve = await d.http.post(`/api/incidents/${demo.incident_id}/resolve`, { token: demo.token });
  if (resolve.status !== 202) return { incident_id: demo.incident_id, ok: false, detail: `resolve → ${resolve.status}` };
  const done = await waitFor(d, demo.incident_id, demo.token, ["resolved"]);
  const left = await findGlass(d.fleet, demo.incident_id);
  return { incident_id: demo.incident_id, ok: done === "resolved" && left === null, detail: `${done}${left ? `, ${left} still exists` : ", glass gone"}` };
}

export interface SoakSummary {
  births: number;
  ok: number;
  confirmed404: number;
  erSheetP50: number | null;
  erSheetP95: number | null;
  glassesLeft: string[];
}

/** From the door's ledger: confirm_404 rows and PIN → ER sheet (s) for these incidents, and the glasses still alive. */
export async function summarize(fleet: Fleet, ledgerDb: string, ids: readonly string[], okCount: number): Promise<SoakSummary> {
  const births = rowsOf(readLedger(ledgerDb), "birth").filter((r) => ids.includes(r.payload.incident_id) && r.payload.ok);
  const er = births.filter((r) => r.payload.step === "er_sheet").map((r) => r.payload.t_ms / 1000);
  const p = (q: number) => {
    const v = nearestRank(er, q);
    return v === null ? null : round(v, 2);
  };
  const left = (await fleet.list(GLASS_ANY_PREFIX)).map((s) => s.name).filter((n) => ids.includes(parseGlassName(n)?.incident_id ?? ""));
  return { births: ids.length, ok: okCount, confirmed404: births.filter((r) => r.payload.step === "confirm_404").length, erSheetP50: p(50), erSheetP95: p(95), glassesLeft: left };
}

export const soakCommand: Command = {
  summary: "N demo births through the running laptop door, holding slot A; confirm_404 and PIN → ER sheet p50 from its ledger",
  usage: "soak --births <1-60> --slot A [--door <url>] [--ledger <db>]",
  async run(args, io) {
    const n = intFlag(args, "births", 1, SOAK_MAX_BIRTHS);
    if (flagValue(args, "slot") !== "A") throw new UsageError("--slot A is the only slot");
    const base = flagValue(args, "door") ?? io.env[ENV.doorUrl] ?? "http://127.0.0.1:8080";
    const demoPath = io.env[ENV.demoFamily] ? userPath(io, io.env[ENV.demoFamily]!) : DEMO_FAMILY_SOURCE;
    const pin = loadFamily(demoPath).auth.demo_pin;
    if (!pin) throw new Error(`${demoPath} has no demo PIN`);
    const fleet = io.fleet();
    const busy = (await fleet.list(GLASS_ANY_PREFIX)).map((s) => s.name);
    if (busy.length) throw new Error(`a glass is alive (${busy.join(", ")}): the one slot is busy`);
    const release = takeSlot(SLOT_LOCK, "W5 soak", io.now());
    const deps: SoakDeps = { http: doorHttp(base), fleet, sleep: (ms) => io.sleep(ms), now: () => io.now(), log: io.out };
    const ids: string[] = [];
    let ok = 0;
    try {
      for (let i = 1; i <= n; i++) {
        const b = await oneBirth(deps, pin);
        if (b.incident_id) ids.push(b.incident_id);
        if (b.ok) ok++;
        io.out(`birth ${i}/${n}: incident ${b.incident_id ?? "none"}: ${b.ok ? "ok" : "FAILED"} (${b.detail})`);
        if (!b.ok) break;
      }
    } finally {
      release();
    }
    const ledger = await doorLedger(io, "dev", flagValue(args, "ledger"));
    try {
      const s = await summarize(fleet, ledger.path, ids, ok);
      io.out(`births ${s.births}, ok ${s.ok}, confirm_404 rows ${s.confirmed404}, PIN → ER sheet p50 ${s.erSheetP50 ?? "–"} s, p95 ${s.erSheetP95 ?? "–"} s, glasses left: ${s.glassesLeft.length ? s.glassesLeft.join(", ") : "none"}`);
      return s.ok === n && s.confirmed404 === n && s.glassesLeft.length === 0 ? 0 : 1;
    } finally {
      ledger.cleanup();
    }
  },
};
