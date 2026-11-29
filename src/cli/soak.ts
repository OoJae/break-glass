/**
 * `./break-glass soak --births N --slot A [--door <url>]` (BUILD_SPEC §5 W5, I-12): N demo births in a row through the
 * running laptop door (Setup B), each one born, live (ER sheet), resolved and confirmed gone. Then the timings come
 * from the door's own ledger: confirm_404 rows and PIN → ER sheet p50/p95. N ≤ 60 (§0 rule 8). Setup A's door URL stays
 * private until review, so soak drives the laptop door only.
 *
 * Slot A (§2.4, the builders' lock) is taken for one birth at a time and held for at most 15 minutes:
 *   - taken only when the lock is free and no bgx-glass-* is alive (a glass that is not ours counts as busy);
 *   - released while the door asks to wait (429: one demo per client per 5 minutes, or a demo already live), so the
 *     waits between births never hold the org's one slot;
 *   - released only once none of the incident's glasses is alive: the door's resolve and reaper get GONE_WAIT_MS, then
 *     soak destroys what is left and needs the 404. A list that stalls is tried again within that wait, and a destroy
 *     gets a second try. A glass that cannot be confirmed gone keeps the lock: soak names it and exits 1;
 *   - a POST /api/demo that threw after it may have reached the door (anything but a refused connection) may still have
 *     started a birth: a demo the door's public list shows opened in this hold, or a dev-range demo glass alive now
 *     (none was when the hold was taken), is waited for and confirmed gone the same way before the lock goes back.
 * One hold is two phases of PHASE_TIMEOUT_MS, the wait for the glass to go and its destroy: under SLOT_HOLD_MAX_MS.
 */
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV, GLASS_ANY_PREFIX, incidentIdKind, parseGlassName, type DemoResponse, type Fleet, type IncidentState, type IncidentSummary } from "../shared/contracts.ts";
import { flagValue, intFlag, UsageError } from "./args.ts";
import { DEMO_FAMILY_SOURCE, loadFamily } from "./devhome.ts";
import { doorLedger } from "./door-ledger.ts";
import { userPath, type CliIo, type Command } from "./io.ts";
import { readLedger, rowsOf } from "./ledger-rows.ts";
import { nearestRank, round } from "./stats.ts";
import { SLOT_LOCK } from "./status.ts";

export const SOAK_MAX_BIRTHS = 60;
/** The door's birth deadline is 60 s (§6); allow the resolve its 60 s postmortem window too. */
export const PHASE_TIMEOUT_MS = 90_000;
const POLL_MS = 1_000;
/** The slot lock is held for at most 15 minutes at a time (builders' rule). */
export const SLOT_HOLD_MAX_MS = 15 * 60_000;
/** After a birth, how long the door's resolve and reaper get to delete the incident's glass before soak deletes it. */
export const GONE_WAIT_MS = 120_000;
const GONE_POLL_MS = 2_000;
/** How long soak waits for slot A (the lock, or a glass that is not ours) before it stops. */
export const SLOT_WAIT_MAX_MS = 15 * 60_000;
const SLOT_RETRY_MS = 30_000;
/** 429s in a row before a birth gives up. */
const MAX_DEMO_TRIES = 10;
/** The door and soak share the laptop's clock; this much slack covers rounding in opened_at. */
const CLOCK_SLACK_MS = 5_000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** fetch's refused connection (Bun 1.4.5: ECONNREFUSED; older: ConnectionRefused): the request never reached the door. */
const refused = (e: unknown) => ["ECONNREFUSED", "ConnectionRefused"].includes(String((e as { code?: unknown } | null)?.code));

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

export interface SoakDeps {
  http: DoorHttp;
  fleet: Fleet;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
  /** The slot lock directory: SLOT_LOCK, or a test's temp dir. */
  lock: string;
}

interface Hold {
  release: () => void;
  takenAt: number;
}

/**
 * The lock, then the list: a glass alive (anyone's) gives the lock back. A string says why the slot is busy. A list
 * that stalls is tried once more after a short pause; if that stalls too, the lock goes back and the slot counts as
 * busy, so holdSlot tries again later (MEASURED 15:14 UTC: one list stalled twice inside the Fleet and ended a soak).
 */
async function tryHold(d: SoakDeps): Promise<Hold | string> {
  const takenAt = d.now().getTime();
  let release: () => void;
  try {
    release = takeSlot(d.lock, "W5 soak", d.now());
  } catch (e) {
    return message(e);
  }
  let busy: string[] | null = null;
  let failure = "";
  for (let tries = 1; tries <= 2 && busy === null; tries++) {
    try {
      busy = (await d.fleet.list(GLASS_ANY_PREFIX)).map((s) => s.name);
    } catch (e) {
      failure = message(e);
      if (tries === 1) await d.sleep(GONE_POLL_MS);
    }
  }
  if (busy?.length === 0) return { release, takenAt };
  release();
  return busy === null ? `the glass list did not answer twice (${failure})` : `a glass is alive: ${busy.join(", ")}`;
}

/** Take slot A, retrying every SLOT_RETRY_MS for up to SLOT_WAIT_MAX_MS. */
export async function holdSlot(d: SoakDeps): Promise<Hold> {
  const deadline = d.now().getTime() + SLOT_WAIT_MAX_MS;
  for (;;) {
    const h = await tryHold(d);
    if (typeof h !== "string") return h;
    if (d.now().getTime() + SLOT_RETRY_MS > deadline) throw new Error(`slot A stayed busy for ${SLOT_WAIT_MAX_MS / 60_000} min (${h})`);
    d.log(`  slot A is busy (${h}); trying again in ${SLOT_RETRY_MS / 1000} s`);
    await d.sleep(SLOT_RETRY_MS);
  }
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

/** The names of the live glasses of these incidents. */
export async function glassesOf(fleet: Fleet, ids: readonly string[]): Promise<string[]> {
  return (await fleet.list(GLASS_ANY_PREFIX)).map((s) => s.name).filter((n) => ids.includes(parseGlassName(n)?.incident_id ?? ""));
}

export interface BirthResult {
  incident_id: string | null;
  ok: boolean;
  detail: string;
}

/** Live, resolved, and no glass left at "resolved". Never throws: an error is a failed birth that keeps its incident id. */
async function liveAndResolved(d: SoakDeps, demo: DemoResponse): Promise<BirthResult> {
  const fail = (detail: string): BirthResult => ({ incident_id: demo.incident_id, ok: false, detail });
  try {
    const live = await waitFor(d, demo.incident_id, demo.token, ["live"]);
    if (live !== "live") return fail(`never live (${live})`);
    const resolve = await d.http.post(`/api/incidents/${demo.incident_id}/resolve`, { token: demo.token });
    if (resolve.status !== 202) return fail(`resolve → ${resolve.status}`);
    const done = await waitFor(d, demo.incident_id, demo.token, ["resolved"]);
    const left = await glassesOf(d.fleet, [demo.incident_id]);
    return { incident_id: demo.incident_id, ok: done === "resolved" && left.length === 0, detail: `${done}${left.length ? `, ${left.join(", ")} still exists` : ", glass gone"}` };
  } catch (e) {
    return fail(message(e));
  }
}

const retryAfterMs = (json: unknown) => Math.min(SLOT_HOLD_MAX_MS, Math.max(1_000, (Number((json as { retry_after_s?: unknown } | null)?.retry_after_s) || 5) * 1000));

/**
 * One demo inside its own hold of slot A, which is returned still held. A 429 waits out retry_after_s with the slot
 * released. `uncertain`: the POST threw after it may have reached the door, so a birth may have started anyway.
 */
export async function birthInSlot(d: SoakDeps, demoPin: string): Promise<{ hold: Hold; result: BirthResult; uncertain: boolean }> {
  for (let tries = 1; ; tries++) {
    const hold = await holdSlot(d);
    let r: { status: number; json: unknown };
    try {
      r = await d.http.post("/api/demo", { demo_pin: demoPin });
    } catch (e) {
      return { hold, result: { incident_id: null, ok: false, detail: `POST /api/demo: ${message(e)}` }, uncertain: !refused(e) };
    }
    if (r.status === 429 && tries < MAX_DEMO_TRIES) {
      hold.release(); // no birth started: nothing of ours is alive
      const ms = retryAfterMs(r.json);
      d.log(`  the door answered 429 (${(r.json as { error?: unknown } | null)?.error ?? "?"}): waiting ${ms / 1000} s with slot A released`);
      await d.sleep(ms);
      continue;
    }
    if (r.status !== 200) return { hold, result: { incident_id: null, ok: false, detail: `POST /api/demo → ${r.status} ${JSON.stringify(r.json).slice(0, 120)}` }, uncertain: false };
    return { hold, result: await liveAndResolved(d, r.json as DemoResponse), uncertain: false };
  }
}

/**
 * The incidents a POST /api/demo that threw may have opened: the demos the door's public list shows opened since the
 * hold was taken, else (the door does not answer) the dev-range demo glasses alive now. Each is waited for while its
 * birth may still be running (a demo is public: no token needed), so leftAlive() sees its glass. null: neither list read.
 */
export async function openedInHold(d: SoakDeps, takenAt: number): Promise<string[] | null> {
  let ids: string[] | null = null;
  try {
    const r = await d.http.get("/api/incidents");
    if (r.status === 200 && Array.isArray(r.json)) {
      ids = (r.json as Array<Partial<IncidentSummary>>).filter((s) => s.mode === "demo" && typeof s.incident_id === "string" && Date.parse(s.opened_at ?? "") >= takenAt - CLOCK_SLACK_MS).map((s) => s.incident_id!);
    }
  } catch {
    ids = null;
  }
  if (ids === null) {
    try {
      const demos = (await d.fleet.list(GLASS_ANY_PREFIX)).map((s) => parseGlassName(s.name)).filter((g) => g?.letter === "d" && incidentIdKind(g.incident_id) === "dev");
      return [...new Set(demos.map((g) => g!.incident_id))];
    } catch {
      return null;
    }
  }
  for (const id of ids) {
    d.log(`  POST /api/demo threw, but the door opened incident ${id} in this hold: waiting for its birth to end`);
    await waitFor(d, id, "", ["live", "resolved"]).catch(() => "timeout");
  }
  return ids;
}

/**
 * Before the lock goes back: wait up to GONE_WAIT_MS for the incident's glasses to go, then destroy what is left (the
 * cli actor may delete glasses; a destroy that is not confirmed gets a second try) and keep only those whose 404 is
 * still not confirmed. A list that fails is tried again until the deadline; if none answers, the glass counts as alive.
 */
export async function leftAlive(d: SoakDeps, incident: string): Promise<string[]> {
  const deadline = d.now().getTime() + GONE_WAIT_MS;
  // null until a list answers: one that stalls is tried again (MEASURED today: 24 laptop calls needed a retry in 6 min)
  let left: string[] | null = null;
  let failure = "";
  for (;;) {
    try {
      left = await glassesOf(d.fleet, [incident]);
      if (left.length === 0) return [];
    } catch (e) {
      failure = message(e);
    }
    if (d.now().getTime() >= deadline) break;
    await d.sleep(GONE_POLL_MS);
  }
  if (left === null) {
    d.log(`  incident ${incident}: its glasses could not be listed for ${GONE_WAIT_MS / 1000} s (${failure})`);
    return [`bgx-glass-?-${incident} (not listed)`];
  }
  const stuck: string[] = [];
  for (const name of left) {
    let r = await d.fleet.destroy(name).catch(() => null);
    if (!r?.confirmed404) {
      await d.sleep(GONE_POLL_MS);
      r = await d.fleet.destroy(name).catch(() => null);
    }
    d.log(`  ${name}: still alive after ${GONE_WAIT_MS / 1000} s, destroyed by soak: ${r?.confirmed404 ? "404 confirmed" : "404 NOT confirmed"}`);
    if (!r?.confirmed404) stuck.push(name);
  }
  return stuck;
}

export interface SoakRun {
  ids: string[];
  ok: number;
  /** Glasses whose 404 could not be confirmed: slot A is still held, and soak exits 1. */
  stuck: string[];
  /** The longest single hold of slot A, ms. */
  longestHoldMs: number;
  /** Why soak stopped before N births, if it did. */
  stopped: string | null;
}

export async function runSoak(d: SoakDeps, demoPin: string, n: number): Promise<SoakRun> {
  const run: SoakRun = { ids: [], ok: 0, stuck: [], longestHoldMs: 0, stopped: null };
  for (let i = 1; i <= n; i++) {
    let held: Awaited<ReturnType<typeof birthInSlot>>;
    try {
      held = await birthInSlot(d, demoPin);
    } catch (e) {
      run.stopped = message(e);
      return run;
    }
    const { hold, result: b, uncertain } = held;
    if (b.incident_id) run.ids.push(b.incident_id);
    if (b.ok) run.ok++;
    d.log(`birth ${i}/${n}: incident ${b.incident_id ?? "none"}: ${b.ok ? "ok" : "FAILED"} (${b.detail})`);
    const ours = b.incident_id ? [b.incident_id] : uncertain ? await openedInHold(d, hold.takenAt) : [];
    for (const id of ours ?? []) if (!run.ids.includes(id)) run.ids.push(id);
    run.stuck = [];
    if (ours === null) run.stuck.push("an incident the failed POST /api/demo may have opened (neither the door nor the fleet could be listed)");
    for (const id of ours ?? []) run.stuck.push(...(await leftAlive(d, id)));
    run.longestHoldMs = Math.max(run.longestHoldMs, d.now().getTime() - hold.takenAt);
    if (run.stuck.length) {
      run.stopped = `${run.stuck.join(", ")} not confirmed gone: slot A stays taken (${d.lock})`;
      return run;
    }
    hold.release();
    if (!b.ok) {
      run.stopped = `birth ${i} failed`;
      return run;
    }
  }
  return run;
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
  return { births: ids.length, ok: okCount, confirmed404: births.filter((r) => r.payload.step === "confirm_404").length, erSheetP50: p(50), erSheetP95: p(95), glassesLeft: await glassesOf(fleet, ids) };
}

export const soakCommand: Command = {
  summary: "N demo births through the running laptop door, slot A held per birth; confirm_404 and PIN → ER sheet p50 from its ledger",
  usage: "soak --births <1-60> --slot A [--door <url>] [--ledger <db>]",
  async run(args, io) {
    const n = intFlag(args, "births", 1, SOAK_MAX_BIRTHS);
    if (flagValue(args, "slot") !== "A") throw new UsageError("--slot A is the only slot");
    const base = flagValue(args, "door") ?? io.env[ENV.doorUrl] ?? "http://127.0.0.1:8080";
    const demoPath = io.env[ENV.demoFamily] ? userPath(io, io.env[ENV.demoFamily]!) : DEMO_FAMILY_SOURCE;
    const pin = loadFamily(demoPath).auth.demo_pin;
    if (!pin) throw new Error(`${demoPath} has no demo PIN`);
    const fleet = io.fleet();
    const run = await runSoak({ http: doorHttp(base), fleet, sleep: (ms) => io.sleep(ms), now: () => io.now(), log: io.out, lock: SLOT_LOCK }, pin, n);
    if (run.stuck.length) {
      io.err(`soak: ${run.stopped}. Delete each with sprite destroy --force -s <name>, confirm the 404, then remove ${SLOT_LOCK}.`);
      return 1;
    }
    if (run.stopped) io.err(`soak: stopped: ${run.stopped}`);
    const ledger = await doorLedger(io, "dev", flagValue(args, "ledger"));
    try {
      const s = await summarize(fleet, ledger.path, run.ids, run.ok);
      io.out(`births ${s.births}, ok ${s.ok}, confirm_404 rows ${s.confirmed404}, PIN → ER sheet p50 ${s.erSheetP50 ?? "–"} s, p95 ${s.erSheetP95 ?? "–"} s, glasses left: ${s.glassesLeft.length ? s.glassesLeft.join(", ") : "none"}, slot A held at most ${round(run.longestHoldMs / 60_000, 1)} min at a time`);
      return s.ok === n && s.confirmed404 === n && s.glassesLeft.length === 0 ? 0 : 1;
    } finally {
      ledger.cleanup();
    }
  },
};
