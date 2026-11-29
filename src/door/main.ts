/**
 * The door (BUILD_SPEC §1, §5 W1): `bun run src/door/main.ts serve | selftest [--stub-glass] | label-links`.
 *
 * startDoor() wires the door: door.lock, ops.db (plus the creates the ledger recorded, for the demo budget of
 * budget.ts), the HMAC key, the families, the Sprites fleet, the pager (W6), the desk link (lease, I-34), the courier,
 * the incident runtime (runtime.ts, which picks up the live incidents of a door that restarted), the reaper, the
 * keep-awake (bg-door) and W4's startServer with this door's routes and viewer hook.
 *   selftest     Setup B live check (M2): one demo glass in the org's one slot, its ER sheet, resolve, the 404.
 *   label-links  one signed /label/:token link per deck and labeler, for the person who hands them out.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleet, fleetFs, localFs, transportFromEnv } from "../core/fleet.ts";
import { ledger } from "../core/ledger.ts";
import { heartbeat } from "../core/sprite.ts";
import { PATHS, newEpoch, type Emit, type Fleet, type IncidentMode, type RoleId, type SpriteFs, type UiAudience, type UiEvent, type UiEventType } from "../shared/contracts.ts";
import { emit as emitUi, startServer } from "../ui/server.ts";
import { createDoorApi, createPageSender, type DoorContext } from "./api.ts";
import { createPinGate, lockoutAlertPages } from "./auth.ts";
import { importLedgerCreations } from "./budget.ts";
import { doorConfigFromEnv, doorPaths, familyFor, loadFamilies } from "./config.ts";
import { createPhoneRegistry } from "./computers.ts";
import { createCourier } from "./courier.ts";
import { startDeskLink } from "./desk.ts";
import { isLive, liveIncidents } from "./incidents.ts";
import { acquireDoorLock } from "./lock.ts";
import { openOps } from "./opslog.ts";
import { createPager, type DoorPager, type PagerDeps } from "./pager/index.ts";
import { startReaper } from "./reaper.ts";
import { attachRuntime, createRuntime, logError, type Runtime } from "./runtime.ts";
import { createTokens, loadOrCreateKey } from "./tokens.ts";

export interface DoorHandle {
  url: string;
  stop(): Promise<void>;
}

export interface StartDoorOptions {
  env?: Record<string, string | undefined>;
  fleet?: Fleet;
  /** The pager from W6's deps (default: createPager(BG_PAGER, deps)); its onEvent must reach the door. */
  pager?: (deps: PagerDeps) => DoorPager;
  now?: () => Date;
  port?: number;
  /** glass.js (default: PATHS.door.glassBundle on bg-door, dist/glass.js beside the repo in dev). */
  bundle?: () => Uint8Array;
  fakeSeed?: () => Uint8Array | null;
  /** The reaper's interval while any glass exists (tests). */
  reapIntervalMs?: number;
  /** Reap strays of this door's id range (default true; the selftest's throwaway door passes false). */
  reapStrays?: boolean;
  /** The model shelf to push from (default: PATHS.door.shelf on bg-door, none in dev). */
  shelfDir?: string | null;
}

/** The desk's tree as a SpriteFs: hg-dev or bgx-desk through the fleet, or a local directory (local:<dir>). */
function deskFsOf(desk: string, fleet: Fleet): { fs: SpriteFs; root: string } {
  if (desk.startsWith("local:")) return { fs: localFs(), root: desk.slice("local:".length) };
  return { fs: fleetFs(fleet, desk), root: PATHS.desk.root };
}

const repoFile = (rel: string) => new URL(`../../${rel}`, import.meta.url).pathname;

/** The incident a UI payload is about (replay export of demos). */
function payloadIncident(payload: Record<string, unknown>): string | null {
  const direct = payload.incident_id;
  if (typeof direct === "string") return direct;
  for (const k of ["incident", "page", "row", "crossing", "result"]) {
    const v = (payload[k] as { incident_id?: unknown } | undefined)?.incident_id;
    if (typeof v === "string") return v;
  }
  return null;
}

export async function startDoor(opts: StartDoorOptions = {}): Promise<DoorHandle> {
  const env = opts.env ?? process.env;
  const cfg = doorConfigFromEnv(env);
  const now = opts.now ?? (() => new Date());
  const paths = doorPaths(cfg.doorHome);
  process.env.AGENT_HOME ??= paths.agentHome;
  const lock = acquireDoorLock(paths.lock, now());
  const ops = openOps(paths.ops);
  // The creates this door's ledger recorded before ops.db kept them count against the token's reserve (budget.ts).
  try {
    importLedgerCreations(ops, ledger().db);
  } catch (err) {
    console.error(`door: the ledger's earlier creates were not read: ${(err as Error).message}`);
  }
  const families = loadFamilies(cfg);
  const tokens = createTokens(loadOrCreateKey(paths.hmacKey), now);
  const fleet = opts.fleet ?? createFleet(transportFromEnv(env), "door", { mode: cfg.mode });
  /** W4's emit (which drops an event that fails validateUiEvent: say so, it is a door bug), plus each public event of a demo kept for its replay. */
  const emit: Emit = (type: UiEventType, payload: Record<string, unknown>, audience: UiAudience = "public") => {
    if (!emitUi(type, payload, audience)) return console.error(`door: the UI refused a ${type} event (validateUiEvent)`);
    if (audience !== "public") return;
    // A phone row names no incident; a public one belongs to the one live demo (demos run one at a time).
    const id = type === "phone" ? (liveIncidents(ops).find((r) => r.mode === "demo")?.incident_id ?? null) : payloadIncident(payload);
    if (id && ops.incident(id)?.mode === "demo") ops.putReplayEvent(id, { type, t: now().getTime(), ...payload } as UiEvent);
  };
  const phones = createPhoneRegistry();
  // Filled in below: the pager, courier and runtime each need part of the context.
  const ctx = { cfg, ops, families, tokens, fleet, emit, now, phones } as DoorContext;
  const runtimeRef: { r?: Runtime } = {};
  const pagerDeps: PagerDeps = {
    emit,
    phonesFor: phones.phonesFor,
    family: (mode: IncidentMode) => familyFor(families, mode)!,
    modeOf: (id) => ops.incident(id)?.mode ?? null,
    now,
    escalationPage: (id, to, slots) => createPageSender(ctx).build(ops.incident(id)!, to, "escalation", slots),
    onEvent: (e) => runtimeRef.r?.onPagerEvent(e),
  };
  const pager = opts.pager ? opts.pager(pagerDeps) : createPager(cfg.backends.pager, pagerDeps);
  const pins = createPinGate({
    store: ops,
    onLockout: () => {
      if (families.real) void Promise.allSettled(lockoutAlertPages(families.real, () => ops.nextPageId(null), now()).map((p) => pager.send(p)));
    },
  });
  const desk = deskFsOf(cfg.backends.desk, fleet);
  const link = await startDeskLink({
    fs: desk.fs,
    path: `${desk.root}/in/.lease.json`,
    me: { door: cfg.doorId, epoch: newEpoch(now().getTime()) },
    now,
    onChange: (active, holder) => emit("banner", { text: active ? "desk courier on" : `desk courier off: the desk is leased by ${holder?.door ?? "another door"}`.slice(0, 200), level: active ? "info" : "warn" }, "public"),
  });
  const courier = createCourier({
    ops,
    families,
    link: cfg.backends.link,
    glassFs: (sprite) => fleetFs(fleet, sprite),
    deskFs: desk.fs,
    deskActive: link.active,
    deskRoot: desk.root,
    emit,
    now,
    handlers: {
      onGlass: (i, e) => runtimeRef.r!.handlers.onGlass(i, e),
      onDesk: (e, i, d) => runtimeRef.r!.handlers.onDesk(e, i, d),
      onPolled: (i) => runtimeRef.r!.handlers.onPolled?.(i),
      onRejectCap: (i) => runtimeRef.r!.handlers.onRejectCap?.(i),
    },
    onError: (where, err) => console.error(`courier ${where}: ${(err as Error).message}`),
  });
  Object.assign(ctx, { pins, pager, courier });
  const reaperRef: { poke?: (delayMs?: number) => void } = {};
  const bundlePath = cfg.mode === "prod" ? PATHS.door.glassBundle : repoFile("dist/glass.js");
  const seedPath = cfg.mode === "prod" ? PATHS.door.fakeSeed : repoFile("demo/binder.seed.json");
  const runtime = createRuntime(ctx, {
    cfg,
    families,
    bundle: opts.bundle ?? (() => new Uint8Array(readFileSync(bundlePath))),
    fakeSeed: opts.fakeSeed ?? (() => new Uint8Array(readFileSync(seedPath))),
    pokeReaper: (delayMs) => reaperRef.poke?.(delayMs),
    holdAwake: cfg.mode === "prod" ? () => heartbeat("bg-door") : undefined,
    shelfDir: opts.shelfDir !== undefined ? opts.shelfDir : cfg.mode === "prod" ? PATHS.door.shelf : null,
  });
  runtimeRef.r = runtime;
  attachRuntime(ctx, runtime);
  runtime.resume();
  // The public door stays awake between incidents: a cold bg-door took minutes to answer again (measured 2026-11-30),
  // and judges open the live demo cold. BG_ALWAYS_AWAKE=0 turns this off; incidents still hold their own task.
  const stopPublicAwake = cfg.mode === "prod" && process.env.BG_ALWAYS_AWAKE !== "0" ? heartbeat("bg-door-public") : null;
  const api = createDoorApi(ctx);
  const server = startServer({ port: opts.port ?? cfg.port, extraRoutes: [api.handle], viewer: api.viewer });
  const stopCourier = courier.start();
  const stopPager = pager.run();
  const reaper = startReaper({
    fleet,
    ops,
    idKind: cfg.idKind,
    now,
    intervalMs: opts.reapIntervalMs,
    strays: opts.reapStrays ?? true,
    expire: async (id) => {
      const row = ops.incident(id);
      return !row || !isLive(row) ? true : (await runtime.resolve(row, "max_age", null)).confirmed404;
    },
    onReap: (actions) => emit("banner", { text: `reaped ${actions.length} glass computer(s)`, level: "info" }, "public"),
    onError: logError("reaper"),
  });
  reaperRef.poke = reaper.poke;
  return {
    url: `http://localhost:${server.port}`,
    async stop() {
      reaper.stop();
      stopPager();
      await stopPublicAwake?.().catch(() => {});
      await stopCourier.stop();
      await runtime.pending();
      await courier.deskIdle();
      await link.stop();
      server.stop(true);
      ops.close();
      lock.release();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// CLI: serve | selftest [--stub-glass] | label-links
// ---------------------------------------------------------------------------------------------

/** The stub glass (test/fixtures/door/stub-glass.ts, SYNTHETIC) bundled for a real Sprite. */
async function stubGlassBundle(): Promise<Uint8Array> {
  const built = await Bun.build({ entrypoints: [repoFile("test/fixtures/door/stub-glass.ts")], target: "bun" });
  if (!built.success || !built.outputs[0]) throw new Error(`the stub glass did not build: ${built.logs.map(String).join("; ").slice(0, 300)}`);
  return new Uint8Array(await built.outputs[0].arrayBuffer());
}

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms / 1000} s`);
    await Bun.sleep(500);
  }
}

/** The selftest's wait for the model after a push (2.6 GB at 8 streams, the join and sha256 check, the warm-up chat). */
export const MODEL_WAIT_MS = 300_000;

/**
 * Setup B live check (M2): a laptop door births one demo glass in the org's one slot, waits for its ER sheet, resolves
 * it and checks the 404. Its own door home and a local desk by default, so it never touches ~/.bg/door or hg-dev's desk.
 * With `shelfDir` (a shelf from W5's `shelf build`) the door also pushes the model and the selftest waits for the
 * glass to report it ready (or failed) before resolving.
 */
export async function selftest(o: { bundle: Uint8Array; fakeSeed?: Uint8Array; shelfDir?: string; env?: Record<string, string | undefined> }): Promise<number> {
  const base = o.env ?? process.env;
  if ((base.BG_MODE ?? "dev") !== "dev") throw new Error("selftest runs with dev ids only (BG_MODE=dev)");
  const tmp = mkdtempSync(join(tmpdir(), "bg-selftest-"));
  const env = {
    ...base,
    BG_MODE: "dev",
    BG_DOOR_HOME: base.BG_DOOR_HOME ?? join(tmp, "home"),
    BG_DESK: base.BG_DESK ?? `local:${join(tmp, "desk")}`,
    BG_FAMILY: base.BG_FAMILY ?? "",
    ...(o.shelfDir ? { BG_SHELF: "push" } : {}),
  };
  const seed = o.fakeSeed;
  const door = await startDoor({ env, port: 0, bundle: () => o.bundle, reapStrays: false, shelfDir: o.shelfDir ?? null, ...(seed ? { fakeSeed: () => seed } : {}) });
  const fleet = createFleet(transportFromEnv(env), "door", { mode: "dev" });
  try {
    const pin = loadFamilies(doorConfigFromEnv(env)).demo.auth.demo_pin!;
    const res = await fetch(`${door.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: pin }) });
    const demo = (await res.json()) as { incident_id?: string; token?: string; error?: string };
    if (!demo.incident_id || !demo.token) throw new Error(`POST /api/demo: ${res.status} ${demo.error ?? ""}`);
    const view = () => fetch(`${door.url}/api/incidents/${demo.incident_id}?token=${demo.token}`).then((r) => r.json() as Promise<{ state: string; glass: string | null; t_er_sheet_ms: number | null; glass_status: { model: string; timings_ms: { model_ready: number | null } } | null }>);
    const live = await waitFor("the ER sheet", 120_000, async () => {
      const v = await view();
      if (v.state === "failed") throw new Error(`incident ${demo.incident_id} failed (glass ${v.glass ?? "none"})`);
      return v.state === "live" ? v : null;
    });
    console.log(`incident ${demo.incident_id}: glass ${live.glass}, PIN → ER sheet ${live.t_er_sheet_ms} ms`);
    if (o.shelfDir) {
      const t0 = Date.now();
      const model = await waitFor("the model", MODEL_WAIT_MS, async () => {
        const st = (await view()).glass_status;
        return st && (st.model === "ready" || st.model === "failed") ? st : null;
      });
      console.log(`incident ${demo.incident_id}: model ${model.model} ${Date.now() - t0} ms after the ER sheet (glass timings_ms.model_ready ${model.timings_ms.model_ready})`);
    }
    await fetch(`${door.url}/api/incidents/${demo.incident_id}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: demo.token }) });
    const done = await waitFor("the resolve", 120_000, async () => {
      const v = await view();
      return v.state === "resolved" || v.state === "failed" ? v : null;
    });
    const after = await fleet.get(live.glass!);
    console.log(`incident ${demo.incident_id}: ${done.state}; GET /v1/sprites/${live.glass} → ${after === null ? 404 : `still there (${after.status})`}`);
    return done.state === "resolved" && after === null ? 0 : 1;
  } finally {
    await door.stop();
  }
}

/**
 * door.js label-links [--deck deck-NN] [--role <role>]: one signed /label/:token link per deck the desk published (in
 * ops.db) and per labeler role (7 days, LINK_TTL_S), one line each: "<deck> <role> <url>". W5's `./break-glass
 * label-links` runs it where the door's HMAC key is. The link is a credential: it goes to that labeler only.
 */
export function labelLinks(o: { env?: Record<string, string | undefined>; deck?: string; roles?: readonly RoleId[] }): string[] {
  const cfg = doorConfigFromEnv(o.env ?? process.env);
  const paths = doorPaths(cfg.doorHome);
  const ops = openOps(paths.ops);
  try {
    const families = loadFamilies(cfg);
    const tokens = createTokens(loadOrCreateKey(paths.hmacKey));
    const roles = o.roles?.length ? o.roles : (families.real ?? families.demo).roster.map((m) => m.role);
    const decks = ops.decks().filter((d) => !o.deck || d.deck_id === o.deck);
    return decks.flatMap((d) => roles.map((r) => `${d.deck_id} ${r} ${cfg.doorUrl}/label/${tokens.issue("label", { k: d.deck_id, r })}`));
  } finally {
    ops.close();
  }
}

/** The values of a repeatable `--name value` flag. */
const flagValues = (argv: readonly string[], name: string): string[] => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]!] : []));

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "serve") {
    const door = await startDoor();
    console.log(`door listening on ${door.url}`);
    const quit = () => void door.stop().then(() => process.exit(0));
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  } else if (cmd === "selftest") {
    const bundle = rest.includes("--stub-glass") ? await stubGlassBundle() : new Uint8Array(readFileSync(repoFile("dist/glass.js")));
    process.exit(await selftest({ bundle }));
  } else if (cmd === "label-links") {
    const deck = flagValues(rest, "deck")[0];
    const links = labelLinks({ deck, roles: flagValues(rest, "role") as RoleId[] });
    if (!links.length) console.error(`no label deck${deck ? ` ${deck}` : "s"} in ops.db yet (the desk publishes them as desk_out.deck)`);
    for (const l of links) console.log(l);
    process.exit(links.length ? 0 : 1);
  } else {
    console.error("usage: bun run src/door/main.ts serve | selftest [--stub-glass] | label-links [--deck deck-NN] [--role <role>]");
    process.exit(2);
  }
}
