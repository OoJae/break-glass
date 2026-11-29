/**
 * The glass (BUILD_SPEC §5 W2): the one computer that may read the family binder, for one incident.
 *
 *   bun run glass.js serve                                              the service the door starts
 *   bun run glass.js proof box-delete                                   try to delete a timeline file; print the refusal
 *   bun run glass.js render --seed <seed.json> --incident <incident.json> [--now <iso>]
 *                                                                       print the ER sheet a fake-Box seed gives
 *
 * serve, in order: check incident.json (a process the service manager restarts after the incident ended finds its
 * terminal status in out/ and stops there, holding nothing); hold the Sprite awake; start the expiry timer (I-31); the binder gate (I-3);
 * mount the include-list into RAM (I-16); render the ER sheet with no model (I-18) and upload it through the write
 * guard (I-17); report status er_sheet; write needs and roster; then the loop (loop.ts) until resolve or expiry. Every
 * out/ file goes through airlock-io within the covert-channel caps. Family text stays under /dev/shm/bg; the ledger too
 * (AGENT_HOME).
 *
 * Statuses: with the shelf off or push, the first status the glass writes is er_sheet (or a failure). Earlier phases
 * are not written, because one status per 2 s means a status at boot would hold back the er_sheet record the door pages
 * on; their timings are in timings_ms. In registry-phase (demo only) one status comes first: phase self_check with the
 * model state once the pull settles, because the door locks egress on model loading|ready|failed (BUILD_SPEC §4.5).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ledger, type Ledger } from "../core/ledger.ts";
import { createFakeBox } from "../demo/fakebox.ts";
import { nodeFs } from "../shared/airlock-io.ts";
import {
  ENV,
  PATHS,
  RE,
  SHM_BUDGET_BYTES,
  V,
  type BoxPort,
  type Checked,
  type FakeBoxPort,
  type GlassError,
  type GlassPhase,
  type GlassStatus,
  type IncidentFile,
  type ModelId,
  type ModelState,
} from "../shared/contracts.ts";
import { createGatewayBox } from "./box-gateway.ts";
import { binderFromSeed, essentialPaths, mountBinder, MountError, type MountedBinder } from "./boxmount.ts";
import { erSheetInputFrom, renderErSheet } from "./ersheet.ts";
import { expiryDeadlineMs, startExpiry, type Expiry } from "./expiry.ts";
import { guardedWriter, meteredBox, type BoxMeter } from "./guard.ts";
import { spriteHold, type Hold } from "./hold.ts";
import { parseIncident, readIncident } from "./inbox.ts";
import { BOX_DEADLINE_MS, runLoop } from "./loop.ts";
import { createGlassOutbox, endedPhase, OUT_DIR, type GlassOutbox } from "./outbox.ts";
import { createShelf, type Shelf, type ShelfOptions } from "./shelf.ts";
import { proofBoxDelete } from "./proof.ts";
import { compileNeeds, compilePlan, compileRoster, knownBoxUserId } from "./plan.ts";
import { awaitEgressLock, REGISTRY_LOCK_WAIT_MS, REGISTRY_RECHECK_MS, selfCheck, systemResolver, type Resolver } from "./selfcheck.ts";

export { createGatewayBox } from "./box-gateway.ts";
export { renderErSheet, type ErSheetInput } from "./ersheet.ts";
export type { UnverifiedDiff } from "./unverified.ts";

export interface GlassOptions {
  /** Disk root for code and model weights (PATHS.glass.root). The glass never writes family text there. */
  root?: string;
  /** RAM root for everything that can hold family text (PATHS.glass.shm). */
  shm?: string;
  /** The Box to read and write. Default: the one incident.json names (incidentBox()). */
  box?: BoxPort;
  resolves?: Resolver;
  now?: () => Date;
  /** in/ poll interval and expiry tick (ms). Default 250. */
  pollMs?: number;
  /** The keep-awake hold. Default: the Sprite's Tasks API. */
  hold?: () => Hold;
  /** The running bundle, checked against incident.bundle_sha256 (serve passes it; runs from source leave it out). */
  bundlePath?: string;
  /** Where provider_bytes_out is counted (I-19). Default: this process's ledger, under AGENT_HOME in RAM. */
  ledger?: Ledger;
  /** The model shelf (default: createShelf, the local Ollama under <root>/ollama). */
  shelf?: (opts: ShelfOptions) => Shelf;
  /** Binder re-poll interval (ms). Default: incident.limits.poll_ms (5 s). */
  binderPollMs?: number;
  /** How long a binder re-poll, or the count of writes outside the window, may take before it is dropped (ms). */
  boxDeadlineMs?: number;
  /** How long to wait for incident.json (default 30 s: it only covers a slow fs/write). No hold is taken meanwhile. */
  incidentWaitMs?: number;
  /** A process restarted after its incident ended sleeps this long, with no hold, before it exits (default 30 s). */
  restartIdleMs?: number;
}

export interface GlassHandle {
  /** Resolves when the glass has stopped: expired, failed, or stop() was called. */
  done: Promise<void>;
  stop(): Promise<void>;
  readonly phase: GlassPhase;
}

const DEFAULT_POLL_MS = 250;
/** incident.json is written before the service starts; this only covers a slow fs/write. */
const INCIDENT_WAIT_MS = 30_000;
/**
 * The service manager starts `glass.js serve` again after the glass exits (MEASURED on bgx-glass-d-920002). That
 * process finds its incident over and does nothing, holding nothing; it sleeps before exiting so that a manager which
 * restarts at once cannot spin it (a sleeping service does not keep a Sprite awake: spike-fleet, cold with services up).
 */
const RESTART_IDLE_MS = 30_000;
/** How long the ER sheet waits past the mount for users/me (the gateway answers in 125–250 ms, during the mount). */
const AGENT_ID_GRACE_MS = 1_000;
const EXPIRY_TICK_MAX_MS = 1_000;
const AT_MOST_MS = 86_400_000;

export async function startGlass(opts: GlassOptions = {}): Promise<GlassHandle> {
  const shm = opts.shm ?? PATHS.glass.shm;
  process.env.AGENT_HOME ??= join(shm, "agent"); // the ledger is family-adjacent: RAM too (I-16)
  const now = opts.now ?? (() => new Date());
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  /** Taken only once the glass has a valid incident to serve (V2P2-07, V2P2S-08: a restart holds nothing). */
  let hold: Hold | null = null;
  const abort = new AbortController();
  const state = {
    phase: "booting" as GlassPhase,
    egressOk: null as boolean | null,
    binder: { files: 0, bytes: 0, skipped: 0 },
    erSheetFileId: null as string | null,
    model: "off" as ModelState,
    modelId: null as ModelId | null,
    timings: { self_check: null as number | null, mount: null as number | null, er_sheet: null as number | null, model_ready: null as number | null },
    error: null as GlassError | null,
  };
  let outbox: GlassOutbox | null = null;
  let meter: BoxMeter | null = null;
  let expiry: Expiry | null = null;
  let shelf: Shelf | null = null;
  let ended = false;
  let markDone!: () => void;
  const done = new Promise<void>((r) => (markDone = r));

  const status = (): GlassStatus => ({
    phase: state.phase,
    egress_ok: state.egressOk,
    binder: { ...state.binder },
    box: { reads: meter?.reads ?? 0, writes: meter?.writes ?? 0, bytes_out: meter?.bytesOut ?? 0, er_sheet_file_id: state.erSheetFileId },
    provider_bytes_out: providerBytesOut(opts.ledger),
    model: state.model,
    model_id: state.modelId,
    timings_ms: { ...state.timings },
    error: state.error,
  });
  const report = (phase: GlassPhase) => {
    state.phase = phase;
    outbox?.status(status());
  };
  /** Stop the glass. A terminal status (failed, expired) is written first; stop() drops a queued ordinary one. */
  const end = async (wipe: boolean, finalStatus: boolean) => {
    if (ended) return;
    ended = true;
    abort.abort();
    expiry?.stop();
    await shelf?.stop();
    if (finalStatus) await outbox?.flush();
    await outbox?.close(); // nothing reaches out/ after this, even from a step still in flight
    if (wipe) await wipeShm(shm);
    await hold?.release().catch((err: unknown) => console.error(`glass: releasing the hold: ${(err as Error).message}`));
    markDone();
  };
  const fail = async (code: GlassError, detail?: string) => {
    if (ended || abort.signal.aborted) return;
    state.error = code;
    if (detail) console.error(`glass: ${code}: ${detail}`);
    report("failed");
    await end(true, true);
  };
  const expire = async () => {
    if (ended || abort.signal.aborted) return;
    abort.abort();
    report("expired");
    await end(true, true);
  };

  const run = async (): Promise<void> => {
    const over = await endedPhase(nodeFs(), shm);
    if (over) {
      // An earlier process of this glass already ended its incident: no hold, no binder, nothing written.
      state.phase = over;
      console.error(`glass: this glass's incident is already ${over}; nothing to do`);
      await Bun.sleep(opts.restartIdleMs ?? RESTART_IDLE_MS);
      return end(false, false);
    }
    const read = await readIncident(join(shm, "in", "incident.json"), { waitMs: opts.incidentWaitMs ?? INCIDENT_WAIT_MS, pollMs, stopped: () => abort.signal.aborted });
    if (!read?.id) {
      console.error(`glass: no usable incident.json in ${join(shm, "in")}${read ? `: ${read.issues.slice(0, 3).join("; ")}` : ""}`);
      return end(false, false);
    }
    outbox = await createGlassOutbox({ fs: nodeFs(), shm, incidentId: read.id, now });
    const incident = read.incident;
    if (!incident) return fail("incident_invalid", read.issues.slice(0, 3).join("; "));
    const bundleIssue = opts.bundlePath ? await bundleMismatch(opts.bundlePath, incident.bundle_sha256) : null;
    if (bundleIssue) return fail("incident_invalid", bundleIssue);
    hold = (opts.hold ?? spriteHold)(); // from here to the end of the incident
    if (incident.shelf.backend !== "off") state.modelId = incident.shelf.model_id;
    shelf = (opts.shelf ?? createShelf)({
      backend: incident.shelf.backend,
      modelId: incident.shelf.model_id,
      root: opts.root ?? PATHS.glass.root,
      onChange: (model, error) => {
        state.model = model;
        // The reason a model failed goes out in the status (the phase stays as it was: the incident goes on).
        if (error) state.error ??= error;
        if (model === "ready") state.timings.model_ready = sinceStart();
        if (state.phase === "steady") report("steady");
      },
    });
    state.model = shelf.state;
    expiry = startExpiry({ deadlineMs: expiryDeadlineMs(incident), now, tickMs: Math.min(pollMs, EXPIRY_TICK_MAX_MS), onExpire: () => void expire() });

    state.phase = "self_check";
    if (incident.shelf.backend === "registry-phase") {
      await shelf.pull(); // egress is still open: runtime, server and model, before the binder is ever read
      if (abort.signal.aborted) return;
      report("self_check"); // the door locks egress on model loading|ready|failed
      void shelf.warm();
    }
    const resolves = opts.resolves ?? systemResolver();
    const gate =
      incident.shelf.backend === "registry-phase"
        ? await awaitEgressLock(resolves, { waitMs: REGISTRY_LOCK_WAIT_MS, intervalMs: REGISTRY_RECHECK_MS, stopped: () => abort.signal.aborted })
        : await selfCheck(resolves);
    state.timings.self_check = sinceStart();
    if (abort.signal.aborted) return;
    state.egressOk = gate.ok;
    if (!gate.ok) return fail("egress_unlocked", `resolved: ${gate.resolved.join(", ")}`);
    state.phase = "locked";

    let box: BoxPort;
    let fake: FakeBoxPort | null;
    try {
      const raw = opts.box ?? incidentBox(incident, shm, now);
      fake = raw.backend === "fake" && typeof (raw as Partial<FakeBoxPort>).applyEdit === "function" ? (raw as FakeBoxPort) : null;
      ({ box, meter } = meteredBox(raw));
    } catch (err) {
      return fail("box_unreachable", (err as Error).message);
    }
    // users/me runs while the binder mounts. An id that is not a Box user id is no id: then nothing counts as the agent's.
    const agentIdOf = box.whoami().then((u) => knownBoxUserId(u.id), () => null);
    const budgetBytes = Math.min(incident.limits.shm_budget_bytes, SHM_BUDGET_BYTES); // /dev/shm is 64 MiB in all
    const essential = essentialPaths(incident.subject.person);
    state.phase = "mounting";
    let binder: MountedBinder;
    try {
      binder = await mountBinder(box, { root: incident.box.root, dir: join(shm, "binder"), budgetBytes, essential, signal: abort.signal });
    } catch (err) {
      if (abort.signal.aborted) return;
      return fail(err instanceof MountError ? err.code : "box_unreachable", (err as Error).message);
    }
    state.binder = { files: binder.files.size, bytes: binder.bytes, skipped: binder.skipped.length };
    state.timings.mount = sinceStart();
    state.phase = "mounted";

    // The sheet checks who made the record when users/me has answered (it ran during the mount); it waits at most
    // AGENT_ID_GRACE_MS more, so a stalled users/me cannot hold the ER sheet back.
    const agentAtRender = await Promise.race([agentIdOf, Bun.sleep(AGENT_ID_GRACE_MS).then(() => null)]);
    let sheet: string;
    try {
      sheet = renderErSheet(erSheetInputFrom(binder.files, incident, incident.opened_at, agentAtRender));
    } catch (err) {
      return fail("render_failed", (err as Error).message);
    }
    const writer = guardedWriter(box, { rootId: binder.rootId, incidentId: incident.incident_id });
    try {
      state.erSheetFileId = (await writer.write(`Incidents/${incident.incident_id}/er-sheet.md`, sheet)).id;
    } catch (err) {
      return fail("box_write_failed", (err as Error).message);
    }
    if (abort.signal.aborted) return;
    state.timings.er_sheet = sinceStart();
    report("er_sheet");

    const planFile = binder.files.get("plan.md");
    const plan = compilePlan(planFile ? { text: planFile.text, version: planFile.entry.version_number, modifiedBy: planFile.entry.modified_by } : null);
    // The sheet is already in Box: a needs or roster record that fails its schema is logged, and the glass stays up.
    await outbox.send("needs", compileNeeds(incident, plan, now().toISOString())).catch(logError);
    const agentId = await agentIdOf; // the roster says whether the agent or a person made plan.md
    const roster = compileRoster(incident, plan, agentId, "initial");
    await outbox.send("roster", roster).catch(logError);
    if (abort.signal.aborted) return;
    report("steady");

    const resolved = await runLoop({
      incident,
      shm,
      box,
      fake,
      writer,
      outbox,
      binder,
      mountDir: join(shm, "binder"),
      budgetBytes,
      essential,
      agentId,
      roster,
      shelf,
      now,
      pollMs,
      binderPollMs: opts.binderPollMs ?? incident.limits.poll_ms,
      boxDeadlineMs: opts.boxDeadlineMs ?? BOX_DEADLINE_MS,
      signal: abort.signal,
      report,
      boxWrites: () => meter?.writes ?? 0,
      log: (m) => console.error(`glass: ${m}`),
    });
    if (!resolved || abort.signal.aborted) return;
    report("resolved");
    await end(true, true);
  };

  void run().catch((err: unknown) => fail(failCodeFor(state.phase), (err as Error).message));
  return {
    done,
    stop: () => end(false, false),
    get phase() {
      return state.phase;
    },
  };
}

/** Bytes this glass sent to anything but Box, from its own ledger (local Ollama is loopback and records 0). Must be 0. */
export function providerBytesOut(from: Ledger = ledger()): number {
  return from
    .totals()
    .filter((t) => t.provider !== "box")
    .reduce((n, t) => n + t.bytesOut, 0);
}

/** Remove everything under the RAM root except out/, where the last status must stay for the door. */
export async function wipeShm(shm: string): Promise<void> {
  for (const name of await readdir(shm).catch(() => [] as string[])) {
    if (name !== OUT_DIR) await rm(join(shm, name), { recursive: true, force: true });
  }
}

function logError(err: unknown): void {
  console.error(`glass: ${(err as Error).message}`);
}

function sinceStart(): number {
  return Math.min(Math.round(performance.now()), AT_MOST_MS);
}

function failCodeFor(phase: GlassPhase): GlassError {
  if (phase === "booting" || phase === "self_check") return "incident_invalid";
  if (phase === "mounted") return "render_failed";
  if (phase === "er_sheet" || phase === "steady" || phase === "resolving") return "box_write_failed";
  return "box_unreachable";
}

/**
 * The Box incident.json names: the gateway, called by its connection id, or the fake Box loaded from the seed the door
 * pushed into RAM (PATHS.glass.fakeSeed) and kept in RAM (PATHS.glass.fakebox).
 */
export function incidentBox(incident: IncidentFile, shm: string, now: () => Date): BoxPort {
  if (incident.box.backend === "gateway") {
    if (!incident.box.connection_id) throw new Error("the gateway Box needs box.connection_id");
    return createGatewayBox({ connectionId: incident.box.connection_id, actor: "glass" });
  }
  const inShm = (path: string) => join(shm, path.slice(PATHS.glass.shm.length + 1));
  const seed = V.fakeBoxSeed.parse(JSON.parse(readFileSync(inShm(PATHS.glass.fakeSeed), "utf8")));
  return createFakeBox({ seed, persistDir: inShm(PATHS.glass.fakebox), clock: now });
}

async function bundleMismatch(path: string, expected: string): Promise<string | null> {
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return `cannot read the running bundle ${path}`;
  const sha = createHash("sha256").update(bytes).digest("hex");
  return sha === expected ? null : `the running bundle's sha256 is ${sha}, not ${expected}`;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

const USAGE = "usage: glass serve | glass proof box-delete | glass render --seed <seed.json> --incident <incident.json> [--now <iso>]";

/**
 * The glass's two roots: code and weights on disk, family text in RAM. BG_GLASS_ROOT (BUILD_SPEC §2.5) moves both under
 * one directory, for a dev run or a test: <dir> for disk and <dir>/shm for RAM. Unset, they are PATHS.glass.root and .shm.
 */
export function glassDirs(env: Record<string, string | undefined> = process.env): { root: string; shm: string } {
  const dir = env[ENV.glassRoot];
  return dir ? { root: dir, shm: join(dir, "shm") } : { root: PATHS.glass.root, shm: PATHS.glass.shm };
}

async function serve(): Promise<number> {
  const handle = await startGlass({ ...glassDirs(), bundlePath: Bun.main.endsWith(".js") ? Bun.main : undefined });
  process.on("SIGTERM", () => void handle.stop());
  await handle.done;
  return handle.phase === "failed" || handle.phase === "booting" ? 1 : 0;
}

/** One JSON line for the proof terminal. It keeps its own RAM ledger, apart from the service's. */
async function proof(args: readonly string[]): Promise<number> {
  if (args[0] !== "box-delete" || args.length !== 1) return usage();
  const { shm } = glassDirs();
  process.env.AGENT_HOME ??= join(shm, "agent-proof");
  const { line, code } = await proofBoxDelete({ shm, boxFor: (incident) => incidentBox(incident, shm, () => new Date()) });
  console.log(JSON.stringify(line));
  return code;
}

/** Print the ER sheet for a seed and an incident. Exit 2 on bad input. */
async function render(args: readonly string[]): Promise<number> {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const seedPath = flag("--seed");
  const incidentPath = flag("--incident");
  const nowIso = flag("--now");
  if (!seedPath || !incidentPath) return usage();
  if (nowIso !== undefined && !RE.isoUtc.test(nowIso)) return usage(`--now ${nowIso} is not an ISO UTC time`);
  const seedText = await readFile(seedPath, "utf8").catch((err: Error) => err);
  if (seedText instanceof Error) return usage(`${seedPath}: ${seedText.message}`);
  const incidentText = await readFile(incidentPath, "utf8").catch((err: Error) => err);
  if (incidentText instanceof Error) return usage(`${incidentPath}: ${incidentText.message}`);
  const seed = jsonOf(seedText, V.fakeBoxSeed.check);
  if (!seed.ok) return usage(`${seedPath}: ${seed.issues.slice(0, 3).join("; ")}`);
  const checked = parseIncident(incidentText);
  if (!checked.incident) return usage(`${incidentPath}: ${checked.issues.slice(0, 3).join("; ")}`);
  if (seed.value.root !== checked.incident.box.root) return usage(`the seed is for "${seed.value.root}", the incident reads "${checked.incident.box.root}"`);
  // The fake Box's whoami is the seed's agent, so the glass and `render` check the record's author the same way.
  process.stdout.write(renderErSheet(erSheetInputFrom(binderFromSeed(seed.value), checked.incident, nowIso ?? checked.incident.opened_at, seed.value.agent.id)));
  return 0;
}

function jsonOf<T>(text: string, check: (v: unknown) => Checked<T>): Checked<T> {
  try {
    return check(JSON.parse(text));
  } catch (err) {
    return { ok: false, issues: [`not JSON: ${(err as Error).message.slice(0, 120)}`] };
  }
}

function usage(problem?: string): number {
  console.error(problem ? `glass: ${problem}\n${USAGE}` : USAGE);
  return 2;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const code = cmd === "serve" ? await serve() : cmd === "render" ? await render(rest) : cmd === "proof" ? await proof(rest) : usage();
  process.exit(code);
}
