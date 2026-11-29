/**
 * The incident flow's test door (W1): createRuntime over a fake Fleet, a memFs desk and W6's webphones pager, with the
 * routes of createDoorApi. `wrap` replaces the Fleet the door sees (slow or failing calls); the fake's own state stays
 * reachable as `fake`.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fleetFs } from "../../../src/core/fleet.ts";
import { createDoorApi, createPageSender, type DoorContext } from "../../../src/door/api.ts";
import { createPinGate } from "../../../src/door/auth.ts";
import { createPhoneRegistry } from "../../../src/door/computers.ts";
import { DEMO_BUDGET_DEFAULTS, familyFor, type DoorConfig, type Families } from "../../../src/door/config.ts";
import { createCourier } from "../../../src/door/courier.ts";
import { openOps } from "../../../src/door/opslog.ts";
import { createPager } from "../../../src/door/pager/index.ts";
import { attachRuntime, createRuntime, type Runtime } from "../../../src/door/runtime.ts";
import { createTokens } from "../../../src/door/tokens.ts";
import { createInbox, createOutbox, memFs } from "../../../src/shared/airlock-io.ts";
import { DEV_PRESET, PATHS, newEpoch, type BodiesByDirection, type Fleet, type SpriteFs, type UiAudience } from "../../../src/shared/contracts.ts";
import { demoFamily, testFamily } from "./families.ts";
import { fakeFleet } from "./fake-fleet.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-runtime-ledger-"));
export const T0 = new Date("2026-11-29T08:07:16Z");

export const status = (phase: BodiesByDirection["glass_out"]["status"]["phase"]): BodiesByDirection["glass_out"]["status"] => ({
  phase,
  egress_ok: true,
  binder: { files: 9, bytes: 18_234, skipped: 0 },
  box: { reads: 12, writes: 3, bytes_out: 4096, er_sheet_file_id: null },
  provider_bytes_out: 0,
  model: "off",
  model_id: null,
  timings_ms: { self_check: 310, mount: 2100, er_sheet: 3900, model_ready: null },
  error: null,
});

export interface RuntimeSetupOptions {
  shelf?: DoorConfig["backends"]["shelf"];
  shelfDir?: string;
  holdAwake?: () => () => Promise<void>;
  /** Overrides of the door's config (backends are merged). */
  cfg?: Partial<Omit<DoorConfig, "backends">> & { backends?: Partial<DoorConfig["backends"]> };
  /** The Fleet the door sees, around the fake one. */
  wrap?: (fleet: Fleet) => Fleet;
  /** The desk's tree as the courier sees it, around the memFs desk. */
  wrapDesk?: (fs: SpriteFs) => SpriteFs;
  families?: Families;
}

export function setup(o: RuntimeSetupOptions = {}) {
  const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-runtime-")), "ops.db"));
  const families = o.families ?? { real: testFamily(), demo: demoFamily() };
  const cfg: DoorConfig = {
    mode: "dev",
    idKind: "dev",
    doorHome: "/nonexistent",
    doorUrl: "http://door.test",
    doorId: "laptop:test",
    port: 0,
    maxGlasses: 1,
    demoMaxAgeS: 600,
    boxConnections: { binder: null, demo: null },
    familyPath: null,
    demoFamilyPath: "demo/family.demo.json",
    demoBudget: { ...DEMO_BUDGET_DEFAULTS, mintedAtMs: null },
    ...o.cfg,
    backends: { ...DEV_PRESET, shelf: o.shelf ?? "off", ...o.cfg?.backends },
  };
  let nowMs = T0.getTime();
  const now = () => new Date(nowMs);
  const events: Array<{ type: string; payload: Record<string, unknown>; audience: UiAudience }> = [];
  const emit = (type: string, payload: Record<string, unknown>, audience: UiAudience = "public") => void events.push({ type, payload, audience });
  const fake = fakeFleet({ now, exec: () => ({ stdout: "usage_usec 140927\nuser_usec 33394\n", stderr: "", exitCode: 0, ms: 1 }) });
  const fleet = o.wrap ? o.wrap(fake.fleet) : fake.fleet;
  const deskFs = memFs(now);
  const tokens = createTokens(new Uint8Array(32).fill(5), now);
  const ctx = { cfg, ops, families, tokens, fleet, emit, now, phones: createPhoneRegistry() } as DoorContext;
  const ref: { r?: Runtime } = {};
  const pager = createPager("webphones", { emit, family: (m) => familyFor(families, m)!, modeOf: (id) => ops.incident(id)?.mode ?? null, now, escalationPage: (id, to, slots) => createPageSender(ctx).build(ops.incident(id)!, to, "escalation", slots), onEvent: (e) => ref.r?.onPagerEvent(e) });
  const errors: string[] = [];
  const courier = createCourier({
    ops,
    families,
    link: "off",
    glassFs: (sp) => fleetFs(fleet, sp),
    deskFs: o.wrapDesk ? o.wrapDesk(deskFs) : deskFs,
    emit,
    now,
    handlers: { onGlass: (i, e) => ref.r!.handlers.onGlass(i, e), onDesk: (e, i, d) => ref.r!.handlers.onDesk(e, i, d), onPolled: (i) => ref.r!.handlers.onPolled?.(i), onRejectCap: (i) => ref.r!.handlers.onRejectCap?.(i) },
    onError: (where, err) => void errors.push(`${where}: ${(err as Error).message}`),
  });
  Object.assign(ctx, { pins: createPinGate({ store: ops, onLockout: () => undefined }), pager, courier });
  const probes: string[] = [];
  const probe = async (_f: unknown, c: { incident_id: string | null; caller: "door" | "desk" | "glass"; sprite: string | null; phase: "before" | "during" | "after" }) => {
    probes.push(`${c.phase}:${c.caller}`);
    return { incident_id: c.incident_id, caller: c.caller, sprite: c.sprite, phase: c.phase, status: c.caller === "door" ? 0 : 404, body: c.caller === "door" ? "laptop: not a Sprite" : "no box connection configured for this organization", at: now().toISOString() };
  };
  const reaperPokes: Array<number | undefined> = [];
  const runtime = createRuntime(ctx, { cfg, families, bundle: () => new TextEncoder().encode("// glass"), fakeSeed: () => new TextEncoder().encode("{}"), probe, pokeReaper: (delayMs) => void reaperPokes.push(delayMs), holdAwake: o.holdAwake, shelfDir: o.shelfDir ?? null });
  ref.r = runtime;
  attachRuntime(ctx, runtime);
  const api = createDoorApi(ctx);
  const request = async (path: string, body?: unknown) => {
    const url = new URL(path, "http://door.test");
    const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = (await api.handle(new Request(url, init), url))!;
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const get = async (path: string) => (await request(path)).body;
  const post = async (path: string, body: unknown) => (await request(path, body)).body;
  const glassOut = (glass: string) => createOutbox({ fs: fleetFs(fake.fleet, glass), dir: PATHS.glass.out, direction: "glass_out", epoch: newEpoch(nowMs, () => 0.4), now });
  const deskIn = async () => {
    await courier.deskIdle(); // desk writes are queued, not awaited
    return (await createInbox({ fs: deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll()).items.map((i) => i.kind);
  };
  return { ops, fake, fleet, deskFs, courier, runtime, pager, events, errors, probes, reaperPokes, tokens, request, get, post, glassOut, deskIn, now, tick: (ms: number) => (nowMs += ms) };
}
