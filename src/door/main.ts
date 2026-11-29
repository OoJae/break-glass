/**
 * The door (BUILD_SPEC §1, §5 W1): `bun run src/door/main.ts serve`.
 *
 * createRuntime() is the incident flow behind the routes and the courier:
 *   birth     after the scan's pages: the glass slot (a real or drill scan preempts this door's demo glass; a busy
 *             slot is retried until the birth deadline), then birth() in §6 order, then the courier is attached.
 *   glass     status er_sheet → live (t_er_sheet_ms) and er_sheet_ready to #1 · expired → resolve · failed → failed ·
 *             postmortem_ready → the waiting resolve · roster → roster rules · answer_ready → the UI.
 *   desk      decisions → pages: AUTO sends the action page, an ASK is recorded and sent with its yes/no links.
 * startDoor() wires the rest: door.lock, ops.db, the HMAC key, the families, the Sprites fleet, W6's pager, the
 * desk lease (I-34), the courier, the reaper and W4's startServer with this door's routes and viewer hook.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFleet, fleetFs, localFs, transportFromEnv } from "../core/fleet.ts";
import { ledger } from "../core/ledger.ts";
import {
  GLASS_ANY_PREFIX,
  PATHS,
  audienceFor,
  ledgerData,
  ledgerScopeFor,
  newEpoch,
  type AnyEnvelope,
  type DecisionRecord,
  type Emit,
  type Fleet,
  type IncidentMode,
  type ResolveBody,
  type RoleId,
  type SpriteFs,
  type TimelineEvent,
} from "../shared/contracts.ts";
import { emit as emitUi, startServer } from "../ui/server.ts";
import { createDoorApi, createPageSender, type DoorContext } from "./api.ts";
import { createPinGate, lockoutAlertPages } from "./auth.ts";
import { birth, incidentTemplate, BIRTH_DEADLINE_MS } from "./birth.ts";
import { doorConfigFromEnv, doorPaths, familyFor, loadFamilies, onCallOf, type DoorConfig, type Families } from "./config.ts";
import { createPhoneRegistry } from "./computers.ts";
import { createCourier, type CourierHandlers } from "./courier.ts";
import { planSlot, summaryOf, transition } from "./incidents.ts";
import { acquireDoorLock, takeLease, LEASE_RENEW_MS } from "./lock.ts";
import { openOps, type IncidentRow } from "./opslog.ts";
import { createPager } from "./pager/index.ts";
import { startReaper } from "./reaper.ts";
import { resolveIncident, type ResolveResult } from "./resolve.ts";
import { currentOnCall, onRoster, type RosterDeps } from "./roster.ts";
import { createTokens, loadOrCreateKey } from "./tokens.ts";

export const SLOT_RETRY_MS = 2_000;

export interface RuntimeInput {
  cfg: DoorConfig;
  families: Families;
  /** glass.js (W5 bundle) and the fake Box seed (demo + fake Box only). */
  bundle: () => Uint8Array;
  fakeSeed: () => Uint8Array | null;
}

export interface Runtime {
  startBirth(incident: IncidentRow): void;
  handlers: CourierHandlers;
  resolve(incident: IncidentRow, reason: ResolveBody["reason"], by: RoleId | null): Promise<ResolveResult>;
  rosterDeps(incident: IncidentRow): RosterDeps;
  /** Births in flight (tests and stop()). */
  pending(): Promise<void>;
}

/** The incident flow over a DoorContext (ctx.startBirth and ctx.rosterDeps are filled in from it). */
export function createRuntime(ctx: DoorContext, input: RuntimeInput): Runtime {
  const { ops, fleet } = ctx;
  const pages = createPageSender(ctx);
  const waiters = new Map<string, () => void>();
  const inFlight = new Set<Promise<void>>();

  const timeline = async (incident: IncidentRow, type: TimelineEvent["type"], fields: Partial<TimelineEvent> = {}): Promise<TimelineEvent> => {
    const ev: TimelineEvent = { n: ops.nextSeq(`event:${incident.incident_id}`), type, at: ctx.now().toISOString(), ...fields };
    ops.putEvent(incident.incident_id, ev);
    if (ops.incident(incident.incident_id)?.glass) await ctx.courier.writeGlass(incident.incident_id, "event", ev).catch(() => undefined);
    return ev;
  };
  const rosterDeps = (incident: IncidentRow): RosterDeps => ({
    ops,
    family: familyFor(input.families, incident.mode)!,
    pages,
    writeDesk: (id, body) => ctx.courier.writeDesk("roster", id, body),
    timeline: async (i, type, fields) => void (await timeline(i, type, fields)),
  });
  const failIncident = (incident: IncidentRow, why: string) => {
    const audience = audienceFor(incident.mode, incident.incident_id);
    const failed = transition(ops, incident.incident_id, "failed");
    ctx.emit("incident", { incident: summaryOf(failed) }, audience);
    ctx.emit("banner", { text: `incident ${incident.incident_id}: ${why}`.slice(0, 200), level: "warn" }, audience);
    ledger().record({ kind: "incident", actor: "door", summary: `incident ${incident.incident_id} failed: ${why}`.slice(0, 240), data: ledgerData(ledgerScopeFor(incident.mode), { incident_id: incident.incident_id, mode: incident.mode, event: "failed", situation: incident.situation, t_ms: null }) });
  };
  const resolve = (incident: IncidentRow, reason: ResolveBody["reason"], by: RoleId | null) =>
    resolveIncident(incident, reason, by, {
      ops,
      fleet,
      courier: ctx.courier,
      pages,
      emit: ctx.emit,
      now: ctx.now,
      onCall: (i) => currentOnCall(ops, i, familyFor(input.families, i.mode)!),
      postmortem: (id, timeoutMs) =>
        new Promise<boolean>((done) => {
          const timer = setTimeout(() => (waiters.delete(id), done(false)), timeoutMs);
          waiters.set(id, () => (clearTimeout(timer), waiters.delete(id), done(true)));
        }),
    });

  /** Wait for a glass slot. A real or drill incident preempts this door's demo glass; a busy slot is retried. */
  async function slotFor(incident: IncidentRow, deadline: number): Promise<boolean> {
    for (;;) {
      const plan = planSlot(ops, incident.mode, await fleet.list(GLASS_ANY_PREFIX), ctx.cfg.maxGlasses);
      if (plan.kind === "free") return true;
      if (plan.kind === "preempt") {
        const demo = ops.incident(plan.incident_id)!;
        ctx.emit("banner", { text: `demo ${demo.incident_id} was stopped: a family emergency needs its glass`, level: "info" }, "public");
        await resolve(demo, "preempted", null);
        continue;
      }
      if (ctx.now().getTime() + SLOT_RETRY_MS > deadline) return false;
      await Bun.sleep(SLOT_RETRY_MS);
    }
  }

  async function birthFor(incident: IncidentRow): Promise<void> {
    const family = familyFor(input.families, incident.mode)!;
    const pinAtMs = Date.parse(incident.opened_at);
    const birthing = transition(ops, incident.incident_id, "birthing");
    ctx.emit("incident", { incident: summaryOf(birthing) }, audienceFor(incident.mode, incident.incident_id));
    if (!(await slotFor(birthing, pinAtMs + BIRTH_DEADLINE_MS))) return failIncident(birthing, "no free glass slot");
    const queued: TimelineEvent[] = [
      { n: ops.nextSeq(`event:${incident.incident_id}`), type: "incident_opened", at: incident.opened_at },
      ...ctx.pager.views(incident.incident_id).map((p): TimelineEvent => ({ n: ops.nextSeq(`event:${incident.incident_id}`), type: "page_sent", at: p.sent_at, role: p.role })),
    ];
    for (const ev of queued) ops.putEvent(incident.incident_id, ev);
    const connection = incident.mode === "demo" ? ctx.cfg.boxConnections.demo : ctx.cfg.boxConnections.binder;
    const result = await birth(
      {
        incident: incidentTemplate({ row: birthing, family, box: ctx.cfg.backends.box, connectionId: connection, shelf: ctx.cfg.backends.shelf === "push" ? "push" : "off" }),
        bundle: input.bundle(),
        fakeSeed: incident.mode === "demo" && ctx.cfg.backends.box === "fake" ? input.fakeSeed() : null,
        queued,
        event: (type, at) => {
          const ev: TimelineEvent = { n: ops.nextSeq(`event:${incident.incident_id}`), type, at: at.toISOString() };
          ops.putEvent(incident.incident_id, ev);
          return ev;
        },
        pinAtMs,
      },
      { fleet, now: ctx.now },
    );
    if (!result.ok) return failIncident(birthing, `${result.error}: ${result.detail}`);
    ops.updateIncident(incident.incident_id, { glass: result.sprite });
    ctx.courier.attachGlass(incident.incident_id, result.outbox);
  }

  const handlers: CourierHandlers = {
    async onGlass(incident, env: AnyEnvelope<"glass_out">) {
      const audience = audienceFor(incident.mode, incident.incident_id);
      if (env.kind === "status") {
        ops.noteProviderBytes(incident.incident_id, env.body.provider_bytes_out);
        ops.putStatus(incident.incident_id, env.body);
        ctx.emit("glass_status", { incident_id: incident.incident_id, status: env.body }, audience);
        if (env.body.phase === "er_sheet" && incident.state === "birthing") {
          const t = ctx.now().getTime() - Date.parse(incident.opened_at);
          const live = transition(ops, incident.incident_id, "live", { t_er_sheet_ms: t });
          ctx.emit("incident", { incident: summaryOf(live) }, audience);
          const fileId = env.body.box.er_sheet_file_id;
          const first = currentOnCall(ops, live, familyFor(input.families, live.mode)!)[0]!;
          await pages.send(live, first, "er_sheet_ready", {}, ctx.cfg.backends.box === "gateway" && fileId ? { sheet_url: `https://app.box.com/file/${fileId}` } : {});
          await timeline(live, "er_sheet_written", { latency_s: Math.round(t / 1000) });
        }
        if (env.body.phase === "expired") await resolve(incident, "max_age", null);
        else if (env.body.phase === "failed" && incident.state !== "failed") failIncident(incident, `the glass failed (${env.body.error ?? "unknown"})`);
      } else if (env.kind === "postmortem_ready") waiters.get(incident.incident_id)?.();
      else if (env.kind === "roster") await onRoster(incident, env.body, rosterDeps(incident));
      else if (env.kind === "answer_ready") {
        const a = env.body;
        ops.putAnswerReady(incident.incident_id, a);
        ctx.emit("answer", { incident_id: incident.incident_id, q_id: a.q_id, ok: a.ok, ms: a.ms, version: a.version, box_file_id: a.box_file_id }, audience);
      }
    },
    async onDesk(env, incident, decisions: DecisionRecord[]) {
      if (env.kind === "logistics_answer") {
        ops.putAnswer(env.body);
        ctx.emit("logistics", { answer: env.body }, incident ? audienceFor(incident.mode, incident.incident_id) : "public");
        return;
      }
      if (env.kind === "deck") return ops.putDeck(env.body);
      if (env.kind !== "decisions" || !incident) return;
      const audience = audienceFor(incident.mode, incident.incident_id);
      for (const d of decisions) {
        ops.putDecision(incident.incident_id, d);
        ctx.emit("decision", { incident_id: incident.incident_id, decision: d }, audience);
        if (d.decision === "skip" || !d.template_id) continue;
        const links = d.query_id ? { query_id: d.query_id } : {};
        if (d.decision === "auto") {
          await Promise.allSettled(d.to.map((role) => pages.send(incident, role, d.template_id!, d.slots, links)));
          await timeline(incident, "decision_auto", { step: d.step });
          continue;
        }
        const to = d.to[0]!;
        const pageId = await pages.send(incident, to, d.template_id, d.slots, { ...links, decision_id: d.decision_id });
        if (d.on_yes) ops.putAsk({ decision_id: d.decision_id, incident_id: incident.incident_id, step: d.step, to_role: to, page_id: pageId, verdict: null, decision: d });
        await timeline(incident, "ask_sent", { role: to, step: d.step });
      }
    },
  };

  return {
    startBirth(incident) {
      const p = birthFor(incident).catch((err: unknown) => failIncident(ops.incident(incident.incident_id) ?? incident, (err as Error).message));
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
    },
    handlers,
    resolve,
    rosterDeps,
    pending: async () => void (await Promise.all([...inFlight])),
  };
}

export interface DoorHandle {
  url: string;
  stop(): Promise<void>;
}

/** The desk's tree as a SpriteFs: hg-dev or bgx-desk through the fleet, or a local directory (local:<dir>). */
function deskFsOf(desk: string, fleet: Fleet): { fs: SpriteFs; root: string } {
  if (desk.startsWith("local:")) return { fs: localFs(), root: desk.slice("local:".length) };
  return { fs: fleetFs(fleet, desk), root: PATHS.desk.root };
}

export async function startDoor(opts: { env?: Record<string, string | undefined>; fleet?: Fleet; now?: () => Date; port?: number } = {}): Promise<DoorHandle> {
  const env = opts.env ?? process.env;
  const cfg = doorConfigFromEnv(env);
  const now = opts.now ?? (() => new Date());
  const paths = doorPaths(cfg.doorHome);
  process.env.AGENT_HOME ??= paths.agentHome;
  const lock = acquireDoorLock(paths.lock, now());
  const ops = openOps(paths.ops);
  const families = loadFamilies(cfg);
  const tokens = createTokens(loadOrCreateKey(paths.hmacKey), now);
  const fleet = opts.fleet ?? createFleet(transportFromEnv(env), "door", { mode: cfg.mode });
  const emit: Emit = (type, payload, audience) => void emitUi(type, payload, audience);
  // Filled in below: the pager, courier and runtime each need part of the context.
  const phones = createPhoneRegistry();
  const ctx = { cfg, ops, families, tokens, fleet, emit, now, phones } as DoorContext;
  const pager = createPager(cfg.backends.pager, {
    emit,
    phonesFor: phones.phonesFor,
    family: (mode: IncidentMode) => familyFor(families, mode)!,
    modeOf: (id) => ops.incident(id)?.mode ?? null,
    now,
    escalationPage: (id, to, slots) => createPageSender(ctx).build(ops.incident(id)!, to, "escalation", slots),
  });
  const pins = createPinGate({
    store: ops,
    onLockout: () => {
      if (families.real) void Promise.allSettled(lockoutAlertPages(families.real, () => ops.nextPageId(null), now()).map((p) => pager.send(p)));
    },
  });
  const desk = deskFsOf(cfg.backends.desk, fleet);
  const epoch = newEpoch(now().getTime());
  const lease = await takeLease(desk.fs, `${desk.root}/in/.lease.json`, { door: cfg.doorId, epoch }, now()).catch((err: unknown) => ({ ok: false as const, holder: { door: `unreachable: ${(err as Error).message}`.slice(0, 120), epoch: "", until: "" } }));
  if (!lease.ok) emit("banner", { text: `desk courier off: the desk is leased by ${lease.holder.door}`.slice(0, 200), level: "warn" }, "public");
  const runtimeRef: { r?: Runtime } = {};
  const courier = createCourier({
    ops,
    families,
    link: cfg.backends.link,
    glassFs: (sprite) => fleetFs(fleet, sprite),
    deskFs: lease.ok ? desk.fs : null,
    deskRoot: desk.root,
    emit,
    now,
    handlers: { onGlass: (i, e) => runtimeRef.r!.handlers.onGlass(i, e), onDesk: (e, i, d) => runtimeRef.r!.handlers.onDesk(e, i, d) },
    onError: (where, err) => console.error(`courier ${where}: ${(err as Error).message}`),
  });
  Object.assign(ctx, { pins, pager, courier });
  const runtime = createRuntime(ctx, {
    cfg,
    families,
    bundle: () => new Uint8Array(readFileSync(cfg.mode === "prod" ? join(PATHS.door.app, "glass.js") : "dist/glass.js")),
    fakeSeed: () => new Uint8Array(readFileSync(cfg.mode === "prod" ? join(PATHS.door.app, "binder.seed.json") : "demo/binder.seed.json")),
  });
  runtimeRef.r = runtime;
  Object.assign(ctx, { startBirth: runtime.startBirth, rosterDeps: runtime.rosterDeps, resolve: runtime.resolve });
  const api = createDoorApi(ctx);
  const server = startServer({ port: opts.port ?? cfg.port, extraRoutes: [api.handle], viewer: api.viewer });
  const stopCourier = courier.start();
  const stopPager = pager.run();
  const reaper = startReaper({
    fleet,
    ops,
    idKind: cfg.idKind,
    now,
    onReap: (actions) => {
      emit("banner", { text: `reaped ${actions.length} glass computer(s)`, level: "info" }, "public");
      for (const a of actions) {
        const row = a.reason === "max_age" && a.incident_id ? ops.incident(a.incident_id) : null;
        if (row) void runtime.resolve(row, "max_age", null).catch((err: unknown) => console.error(`resolve ${row.incident_id}: ${(err as Error).message}`));
      }
    },
    onError: (err) => console.error(`reaper: ${(err as Error).message}`),
  });
  const renew = lease.ok ? setInterval(() => void takeLease(desk.fs, `${desk.root}/in/.lease.json`, { door: cfg.doorId, epoch }, now()).catch(() => undefined), LEASE_RENEW_MS) : null;
  return {
    url: `http://localhost:${server.port}`,
    async stop() {
      if (renew) clearInterval(renew);
      reaper.stop();
      stopPager();
      stopCourier.stop();
      await runtime.pending();
      server.stop(true);
      ops.close();
      lock.release();
    },
  };
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "serve") {
    const door = await startDoor();
    console.log(`door listening on ${door.url}`);
    const quit = () => void door.stop().then(() => process.exit(0));
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  } else {
    console.error("usage: bun run src/door/main.ts serve");
    process.exit(2);
  }
}
