/**
 * The door (BUILD_SPEC §1, §5 W1): `bun run src/door/main.ts serve | selftest [--stub-glass] | label-links`.
 *
 * createRuntime() is the incident flow behind the routes and the courier:
 *   timeline  every §3.4 event goes to ops.db, the UI (`timeline`, audience by mode) and, while the glass is up and
 *             has not sent its postmortem, to glass_in (one Box file each). Events from before the glass wait in ops.db.
 *   birth     after the scan's pages: the glass slot (a real or drill scan preempts this door's demo glass, a real
 *             scan its drill glass; a busy slot is retried until the birth deadline), then birth() in §6 order. The
 *             glass is attached to the courier as soon as its service is PUT; the queued events follow in order.
 *             Each glass change is a `computer` UI row: born → locked → ready → dying → gone.
 *   glass     the first status and er_sheet get birth ledger rows; er_sheet → live, er_sheet_ready to #1 and the
 *             access probe "during" · expired → resolve · failed → failed and the glass deleted · postmortem_ready →
 *             the waiting resolve and the UI · roster → roster rules · answer_ready → the UI.
 *   desk      decisions → pages (AUTO: the action page; ASK: recorded and sent with yes/no links) · logistics
 *             answers · lessons_stored → the UI · decks.
 *   pager     W6's onEvent: page and ack ledger rows, `ack` and `phone` UI events, page_sent/page_acked/page_escalated.
 * startDoor() wires the rest: door.lock, ops.db, the HMAC key, the families, the Sprites fleet, the pager, the desk
 * link (lease, I-34), the courier, the reaper, the keep-awake (bg-door) and W4's startServer with this door's routes.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleet, fleetFs, localFs, transportFromEnv } from "../core/fleet.ts";
import { ledger } from "../core/ledger.ts";
import { heartbeat } from "../core/sprite.ts";
import {
  COMPUTER_TRANSITIONS,
  DOOR_SPRITE,
  GLASS_ANY_PREFIX,
  MODE_RULES,
  PAGE_TEMPLATES,
  PATHS,
  audienceFor,
  canTransition,
  ledgerData,
  ledgerScopeFor,
  newEpoch,
  parseGlassName,
  renderEventText,
  type AnyEnvelope,
  type BirthStep,
  type ComputerState,
  type DecisionRecord,
  type Emit,
  type Fleet,
  type GlassStatus,
  type IncidentMode,
  type PageView,
  type ResolveBody,
  type RoleId,
  type ShelfBackend,
  type ShelfManifest,
  type SpriteFs,
  type TimelineEvent,
  type UiAudience,
  type UiEvent,
  type UiEventType,
} from "../shared/contracts.ts";
import { emit as emitUi, startServer } from "../ui/server.ts";
import { probeAccess } from "./access.ts";
import { createDoorApi, createPageSender, type DoorContext } from "./api.ts";
import { createPinGate, lockoutAlertPages } from "./auth.ts";
import { birth, incidentTemplate, lockEgress, recordBirthRow, BIRTH_DEADLINE_MS } from "./birth.ts";
import { doorConfigFromEnv, doorPaths, familyFor, loadFamilies, renderContextOf, type DoorConfig, type Families } from "./config.ts";
import { createPhoneRegistry, glassRow, phoneRows, type AccessSeen } from "./computers.ts";
import { createCourier, type CourierHandlers } from "./courier.ts";
import { startDeskLink } from "./desk.ts";
import { isLive, liveIncidents, planSlot, summaryOf, transition } from "./incidents.ts";
import { opsLessons } from "./lessons.ts";
import { acquireDoorLock } from "./lock.ts";
import { openOps, type IncidentRow } from "./opslog.ts";
import { createPager, type DoorPager, type PagerDeps, type PagerEvent } from "./pager/index.ts";
import { startReaper } from "./reaper.ts";
import { deleteGlass, resolveIncident, type ResolveResult } from "./resolve.ts";
import { currentOnCall, onRoster, type RosterDeps } from "./roster.ts";
import { pushShelf, readManifest } from "./shelf.ts";
import { createTokens, loadOrCreateKey } from "./tokens.ts";

export const SLOT_RETRY_MS = 2_000;
/** Registry-phase (demos only, §4.5 step 5): lock egress once the model is loading, ready or failed, or after this. */
export const REGISTRY_LOCK_MS = 150_000;
/** Timeline events are numbered 1..999 per incident (the NNN of their Box file). */
export const MAX_EVENTS = 999;
const MODEL_LOCK_STATES: ReadonlySet<string> = new Set(["loading", "ready", "failed"]);

export interface RuntimeInput {
  cfg: DoorConfig;
  families: Families;
  /** glass.js (W5 bundle, or the stub glass) and the fake Box seed (demo + fake Box only). */
  bundle: () => Uint8Array;
  fakeSeed: () => Uint8Array | null;
  /** The reaper must run again: after a create, and after a delete that was not confirmed. */
  pokeReaper?: () => void;
  /** Keep the door's own Sprite awake while any glass exists (bg-door: the Tasks API); returns the release. */
  holdAwake?: () => () => Promise<void>;
  /** The model shelf to push (PATHS.door.shelf on bg-door); null: none. */
  shelfDir?: string | null;
  /** W5's probeAccess (tests replace it). */
  probe?: typeof probeAccess;
}

export interface Runtime {
  startBirth(incident: IncidentRow): void;
  handlers: CourierHandlers;
  resolve(incident: IncidentRow, reason: ResolveBody["reason"], by: RoleId | null): Promise<ResolveResult>;
  rosterDeps(incident: IncidentRow): RosterDeps;
  timeline(incident: IncidentRow, type: TimelineEvent["type"], fields?: Partial<TimelineEvent>): void;
  ack(pageId: string, at: Date): Promise<boolean>;
  views(incidentId: string): PageView[];
  probe(incident: IncidentRow, phase: "before" | "during" | "after"): Promise<void>;
  accessSeen(computer: string): AccessSeen | null;
  /** W6's PagerDeps.onEvent. */
  onPagerEvent(e: PagerEvent): void;
  /** Births, pushes and cleanups in flight (tests and stop()). */
  pending(): Promise<void>;
}

const logError = (what: string) => (err: unknown) => console.error(`door: ${what}: ${(err as Error).message}`);

/** The incident of a page id p-<id>-NNN (null for system pages p-sys-NNN). */
export const incidentOfPage = (pageId: string): string | null => /^p-([0-9]{4,6})-[0-9]{3}$/.exec(pageId)?.[1] ?? null;

/** The incident flow over a DoorContext (ctx.startBirth, ctx.timeline… are filled in from it). */
export function createRuntime(ctx: DoorContext, input: RuntimeInput): Runtime {
  const { ops, fleet } = ctx;
  const pages = createPageSender(ctx);
  const waiters = new Map<string, () => void>();
  const inFlight = new Set<Promise<unknown>>();
  const glassStates = new Map<string, { bornAt: string; state: ComputerState }>();
  const serviceAt = new Map<string, number>();
  const access = new Map<string, AccessSeen>();
  const silentAcks = new Set<string>();
  const ackLatency = new Map<string, number>();
  const failedRoles = new Map<string, RoleId[]>();
  const registryLocks = new Map<string, ReturnType<typeof setTimeout>>();
  let awake: (() => Promise<void>) | null = null;

  const familyOf = (row: IncidentRow) => familyFor(input.families, row.mode)!;
  const summary = (row: IncidentRow) => summaryOf(row, familyOf(row).tz);
  const audienceOf = (row: IncidentRow): UiAudience => audienceFor(row.mode, row.incident_id);
  const track = <T>(p: Promise<T>): Promise<T> => {
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p)).catch(() => undefined);
    return p;
  };
  const sinceOpen = (row: IncidentRow) => Math.max(0, ctx.now().getTime() - Date.parse(row.opened_at));

  function timeline(incident: IncidentRow, type: TimelineEvent["type"], fields: Partial<TimelineEvent> = {}): void {
    const id = incident.incident_id;
    const n = ops.nextSeq(`event:${id}`);
    if (n > MAX_EVENTS) return console.error(`door: incident ${id} has ${MAX_EVENTS} timeline events; ${type} is not kept`);
    const ev: TimelineEvent = { n, type, at: ctx.now().toISOString(), ...fields };
    ops.putEvent(id, ev);
    ctx.emit("timeline", { incident_id: id, event: ev, text: renderEventText(ev, renderContextOf(familyOf(incident), incident.mode, id)) }, audienceOf(incident));
    // Once the glass sent its postmortem it is done with Box; later events stay on the door.
    if (ctx.courier.glassAttached(id) && !ops.postmortem(id)) void ctx.courier.writeGlass(id, "event", ev).catch(logError(`event ${type} of ${id}`));
  }

  /** A glass's computer row, only along COMPUTER_TRANSITIONS (the UI animates nothing else). */
  function computer(incident: IncidentRow, sprite: string, state: ComputerState, costUsd: number | null = null): void {
    const now = ctx.now();
    const g = glassStates.get(sprite) ?? { bornAt: now.toISOString(), state: "unknown" as ComputerState };
    if (!canTransition(COMPUTER_TRANSITIONS, g.state, state)) return;
    glassStates.set(sprite, { ...g, state });
    const row = glassRow({ incident, sprite, state, bornAt: g.bornAt, goneAt: state === "gone" ? now.toISOString() : null, now, costUsd, access: access.get(sprite) ?? null });
    ctx.emit("computer", { row }, audienceOf(incident));
  }

  function phones(incident: IncidentRow, role?: RoleId): void {
    const family = familyOf(incident);
    const rows = phoneRows(family, views(incident.incident_id), ctx.phones.joined(incident.incident_id), currentOnCall(ops, incident, family));
    for (const row of rows) if (!role || row.role === role) ctx.emit("phone", { row }, audienceOf(incident));
  }

  function views(incidentId: string): PageView[] {
    const live = ctx.pager.views(incidentId);
    return live.length ? live : ops.pageViews(incidentId);
  }

  async function closePages(incident: IncidentRow): Promise<void> {
    const id = incident.incident_id;
    const current = ctx.pager.views(id);
    if (current.length) ops.putPageViews(id, current);
    await ctx.pager.close(id);
  }

  function syncAwake(): void {
    if (!input.holdAwake) return;
    const any = liveIncidents(ops).some((r) => r.glass !== null);
    if (any && !awake) awake = input.holdAwake();
    else if (!any && awake) {
      void awake().catch(logError("keep-awake release"));
      awake = null;
    }
  }

  function birthRow(incident: IncidentRow, step: BirthStep, ok: boolean): void {
    const sprite = incident.glass;
    if (!sprite) return;
    const since = serviceAt.get(incident.incident_id);
    recordBirthRow(incident.mode, { incident_id: incident.incident_id, sprite, step, attempt: parseGlassName(sprite)?.attempt ?? 1, ms: since ? Math.max(0, ctx.now().getTime() - since) : 0, t_ms: sinceOpen(incident), ok, error: ok ? null : "other" });
  }

  async function probe(incident: IncidentRow, phase: "before" | "during" | "after"): Promise<void> {
    const run = input.probe ?? probeAccess;
    const desk = ctx.cfg.backends.desk;
    const boxConnection = incident.mode === "demo" ? ctx.cfg.boxConnections.demo : ctx.cfg.boxConnections.binder;
    const callers: Array<{ caller: "door" | "desk" | "glass"; sprite: string | null; key: string }> = [];
    if (phase === "during") {
      if (incident.glass) callers.push({ caller: "glass", sprite: incident.glass, key: incident.glass });
    } else {
      if (!desk.startsWith("local:")) callers.push({ caller: "desk", sprite: desk, key: desk });
      callers.push({ caller: "door", sprite: ctx.cfg.mode === "prod" ? DOOR_SPRITE : null, key: "door" });
    }
    await Promise.all(
      callers.map(async (c) => {
        const row = await run(fleet, { incident_id: incident.incident_id, caller: c.caller, sprite: c.sprite, phase, boxConnection }, { now: ctx.now });
        access.set(c.key, { row, root: MODE_RULES[incident.mode].root });
        ledger().record({ kind: "access", actor: "door", summary: `access ${phase} ${c.caller}: ${row.status}`, data: ledgerData(ledgerScopeFor(incident.mode), row) });
        ctx.emit("access", { row }, audienceOf(incident));
        if (c.caller === "glass") computer(incident, c.key, glassStates.get(c.key)?.state ?? "unknown");
      }),
    );
  }

  const rosterDeps = (incident: IncidentRow): RosterDeps => ({
    ops,
    family: familyOf(incident),
    pages,
    writeDesk: (id, body) => ctx.courier.writeDesk("roster", id, body),
    timeline,
    onOrder: (i, order) => {
      ctx.pager.setOnCall(i.incident_id, order);
      phones(i);
    },
  });

  const cleanup = (incident: IncidentRow) => track(deleteGlass(incident, { ops, fleet, courier: ctx.courier, now: ctx.now, computer, pokeReaper: () => input.pokeReaper?.() }).then(syncAwake));

  /**
   * A failed incident: the banner, the ledger row and its glass deleted (W2's glass exits on a failure). Demo and
   * drill pages stop; a real incident's pages keep ringing until acked (an emergency is not over because its glass failed).
   */
  function failIncident(incident: IncidentRow, why: string): void {
    const row = ops.incident(incident.incident_id) ?? incident;
    if (!isLive(row)) return;
    const failed = transition(ops, row.incident_id, "failed");
    ctx.emit("incident", { incident: summary(failed) }, audienceOf(failed));
    ctx.emit("banner", { text: `incident ${failed.incident_id}: ${why}`.slice(0, 200), level: "warn" }, audienceOf(failed));
    ledger().record({ kind: "incident", actor: "door", summary: `incident ${failed.incident_id} failed: ${why}`.slice(0, 240), data: ledgerData(ledgerScopeFor(failed.mode), { incident_id: failed.incident_id, mode: failed.mode, event: "failed", situation: failed.situation, t_ms: null }) });
    clearTimeout(registryLocks.get(failed.incident_id));
    if (failed.mode !== "real") void closePages(failed).catch(logError(`pager close ${failed.incident_id}`));
    void cleanup(failed);
  }

  /** One resolve per incident: a second request (a person and the max age at once) joins the one in progress. */
  const resolving = new Map<string, Promise<ResolveResult>>();
  const resolve = (incident: IncidentRow, reason: ResolveBody["reason"], by: RoleId | null): Promise<ResolveResult> => {
    const id = incident.incident_id;
    const running = resolving.get(id);
    if (running) return running;
    clearTimeout(registryLocks.get(id));
    const p = track(
      resolveIncident(incident, reason, by, {
        ops,
        fleet,
        courier: ctx.courier,
        pages,
        emit: ctx.emit,
        now: ctx.now,
        onCall: (i) => currentOnCall(ops, i, familyOf(i)),
        postmortem: (id, timeoutMs) =>
          new Promise<boolean>((done) => {
            const timer = setTimeout(() => (waiters.delete(id), done(false)), timeoutMs);
            waiters.set(id, () => (clearTimeout(timer), waiters.delete(id), done(true)));
          }),
        timeline,
        computer,
        lessons: (i) => opsLessons({ pages: views(i.incident_id), asks: ops.asks(i.incident_id), onCall: currentOnCall(ops, i, familyOf(i)), failedRoles: failedRoles.get(i.incident_id) ?? [], ackLatencyS: ackLatency }),
        closePages,
        probeAfter: (i) => probe(i, "after"),
        pokeReaper: () => input.pokeReaper?.(),
        summary,
      }).finally(() => {
        resolving.delete(id);
        syncAwake();
      }),
    );
    resolving.set(id, p);
    return p;
  };

  /** Wait for a glass slot. A real or drill incident preempts this door's demo glass, a real one its drill glass. */
  async function slotFor(incident: IncidentRow, deadline: number): Promise<boolean> {
    for (;;) {
      const plan = planSlot(ops, incident.mode, await fleet.list(GLASS_ANY_PREFIX), ctx.cfg.maxGlasses);
      if (plan.kind === "free") return true;
      if (plan.kind === "preempt") {
        const victim = ops.incident(plan.incident_id)!;
        ctx.emit("banner", { text: `This ${victim.mode === "demo" ? "demo" : "drill"} was stopped early to free the glass slot. Please start another later.`, level: "info" }, audienceOf(victim));
        await resolve(victim, "preempted", null);
        continue;
      }
      if (ctx.now().getTime() + SLOT_RETRY_MS > deadline) return false;
      await Bun.sleep(SLOT_RETRY_MS);
    }
  }

  /**
   * The shelf an incident gets: BG_SHELF if its mode allows it (I-30), and push only when W5's `shelf build` left a
   * valid manifest on this door (else incident.json would promise a shelf_ready that never comes).
   */
  async function shelfFor(mode: IncidentMode): Promise<{ backend: ShelfBackend; manifest: ShelfManifest | null }> {
    const want = ctx.cfg.backends.shelf;
    if (!MODE_RULES[mode].shelves.includes(want)) return { backend: "off", manifest: null };
    if (want !== "push") return { backend: want, manifest: null };
    const manifest = input.shelfDir ? await readManifest(input.shelfDir).catch((err: unknown) => (logError("shelf manifest")(err), null)) : null;
    return manifest ? { backend: "push", manifest } : { backend: "off", manifest: null };
  }

  const stepper = (incident: IncidentRow) => (step: BirthStep, sprite: string, ok: boolean) => {
    if (!ok) return;
    if (step === "create") {
      computer(incident, sprite, "born");
      timeline(incident, "glass_born");
    } else if (step === "egress_readback") {
      computer(incident, sprite, "locked");
      timeline(incident, "egress_locked");
    } else if (step === "delete") computer(incident, sprite, "dying");
    else if (step === "confirm_404") computer(incident, sprite, "gone");
  };

  /** The push (§4.5): chunks, then shelf_ready. The glass checks every sha256 (model verifying → ready or failed), so sha_ok stays null here. */
  async function pushTo(incident: IncidentRow, sprite: string, dir: string, manifest: ShelfManifest): Promise<void> {
    const id = incident.incident_id;
    const t0 = ctx.now().getTime();
    let done = { chunks_done: 0, chunks_total: 0, bytes: 0 };
    try {
      const r = await pushShelf({ fleet, sprite, shelfDir: dir, manifest, onProgress: (p) => ((done = p), ctx.emit("shelf", { incident_id: id, ...p, model_id: manifest.model_id }, audienceOf(incident))) });
      await ctx.courier.writeGlass(id, "shelf_ready", r.ready);
    } catch (err) {
      ctx.emit("banner", { text: `the model shelf push to ${sprite} stopped at chunk ${done.chunks_done} of ${done.chunks_total}`, level: "warn" }, audienceOf(incident));
      logError(`shelf push ${sprite}`)(err);
    }
    ledger().record({ kind: "shelf", actor: "door", summary: `shelf push ${sprite}: ${done.chunks_done}/${done.chunks_total} chunks`, ms: ctx.now().getTime() - t0, data: ledgerData(ledgerScopeFor(incident.mode), { incident_id: id, sprite, backend: "push", ...done, ms: Math.min(86_400_000, ctx.now().getTime() - t0), sha_ok: null }) });
  }

  /** Registry-phase (§4.5 step 5): lock and read back egress now; a mismatch fails the incident. */
  async function lockRegistry(incident: IncidentRow, sprite: string): Promise<void> {
    if (!registryLocks.has(incident.incident_id)) return;
    clearTimeout(registryLocks.get(incident.incident_id));
    registryLocks.delete(incident.incident_id);
    const ok = await lockEgress(fleet, sprite).catch(() => false);
    const row = ops.incident(incident.incident_id) ?? incident;
    if (!ok) return failIncident(row, "egress could not be locked and read back after the model pull");
    computer(row, sprite, "locked");
    timeline(row, "egress_locked");
  }

  async function birthFor(incident: IncidentRow): Promise<void> {
    const id = incident.incident_id;
    const family = familyOf(incident);
    const pinAtMs = Date.parse(incident.opened_at);
    const birthing = transition(ops, id, "birthing");
    ctx.emit("incident", { incident: summary(birthing) }, audienceOf(birthing));
    if (!(await slotFor(birthing, pinAtMs + BIRTH_DEADLINE_MS))) return failIncident(birthing, "no free glass slot");
    const { backend: shelf, manifest } = await shelfFor(incident.mode);
    const connection = incident.mode === "demo" ? ctx.cfg.boxConnections.demo : ctx.cfg.boxConnections.binder;
    const result = await birth(
      {
        incident: incidentTemplate({ row: birthing, family, box: ctx.cfg.backends.box, connectionId: connection, shelf }),
        bundle: input.bundle(),
        fakeSeed: incident.mode === "demo" && ctx.cfg.backends.box === "fake" ? input.fakeSeed() : null,
        pinAtMs,
      },
      { fleet, now: ctx.now, onStep: stepper(birthing) },
    );
    if (!result.ok) return failIncident(birthing, `${result.error}: ${result.detail}`);
    const current = ops.incident(id)!;
    input.pokeReaper?.();
    if (!isLive(current)) return void (await cleanup({ ...current, glass: result.sprite }));
    ops.updateIncident(id, { glass: result.sprite });
    serviceAt.set(id, result.serviceAtMs);
    ctx.courier.attachGlass(id, result.sprite);
    for (const ev of ops.events(id)) void ctx.courier.writeGlass(id, "event", ev).catch(logError(`event ${ev.type} of ${id}`));
    syncAwake();
    if (manifest && input.shelfDir) void track(pushTo(current, result.sprite, input.shelfDir, manifest).catch(logError(`shelf ${id}`)));
    if (shelf === "registry-phase") registryLocks.set(id, setTimeout(() => void lockRegistry(current, result.sprite), REGISTRY_LOCK_MS));
  }

  async function onStatus(incident: IncidentRow, status: GlassStatus): Promise<void> {
    const id = incident.incident_id;
    const audience = audienceOf(incident);
    ops.noteProviderBytes(id, status.provider_bytes_out);
    ops.putStatus(id, status);
    ctx.emit("glass_status", { incident_id: id, status }, audience);
    if (ops.glassOut(id, "status").n === 1) birthRow(incident, "first_status", status.phase !== "failed");
    if (status.model === "ready" && ops.nextSeq(`model_ready:${id}`) === 1) {
      birthRow(incident, "model_ready", true);
      timeline(incident, "model_ready");
    }
    if (incident.glass && MODEL_LOCK_STATES.has(status.model)) await lockRegistry(incident, incident.glass);
    if (status.phase === "er_sheet" && incident.state === "birthing") {
      const live = transition(ops, id, "live", { t_er_sheet_ms: sinceOpen(incident) });
      ctx.emit("incident", { incident: summary(live) }, audience);
      birthRow(live, "er_sheet", true);
      if (live.glass) computer(live, live.glass, "ready");
      timeline(live, "er_sheet_written", { latency_s: Math.round(live.t_er_sheet_ms! / 1000) });
      const fileId = status.box.er_sheet_file_id;
      const first = currentOnCall(ops, live, familyOf(live))[0]!;
      await pages.send(live, first, "er_sheet_ready", {}, ctx.cfg.backends.box === "gateway" && fileId ? { sheet_url: `https://app.box.com/file/${fileId}` } : {});
      void probe(live, "during").catch(logError(`access probe during ${id}`));
    }
    if (status.phase === "expired") await resolve(ops.incident(id) ?? incident, "max_age", null);
    else if (status.phase === "failed") failIncident(incident, `the glass failed (${status.error ?? "unknown"})`);
  }

  const handlers: CourierHandlers = {
    async onGlass(incident, env: AnyEnvelope<"glass_out">) {
      const audience = audienceOf(incident);
      if (env.kind === "status") return onStatus(incident, env.body);
      if (env.kind === "postmortem_ready") {
        ops.putPostmortem(incident.incident_id, env.body);
        ctx.emit("postmortem", { incident_id: incident.incident_id, result: env.body }, audience);
        timeline(incident, "postmortem_written");
        waiters.get(incident.incident_id)?.();
      } else if (env.kind === "roster") await onRoster(incident, env.body, rosterDeps(incident));
      else if (env.kind === "answer_ready") {
        const a = env.body;
        ops.putAnswerReady(incident.incident_id, a);
        ctx.emit("answer", { incident_id: incident.incident_id, q_id: a.q_id, ok: a.ok, ms: a.ms, version: a.version, box_file_id: a.box_file_id }, audience);
        timeline(incident, "question_answered");
      }
    },
    async onDesk(env, incident, decisions: DecisionRecord[]) {
      if (env.kind === "logistics_answer") {
        ops.putAnswer(env.body);
        ctx.emit("logistics", { answer: env.body }, incident ? audienceOf(incident) : "public");
        if (incident && isLive(incident)) timeline(incident, "logistics_found", { need: env.body.need, place: env.body.place });
        return;
      }
      if (env.kind === "lessons_stored") {
        const stored = env.body;
        if (incident) {
          ops.putLessons(incident.incident_id, stored);
          ctx.emit("lessons", { incident_id: incident.incident_id, stored }, audienceOf(incident));
          timeline(incident, "lessons_kept", { count: stored.kept });
        } else if (stored.namespace === "demo") ctx.emit("lessons", { incident_id: null, stored }, "public");
        return;
      }
      if (env.kind === "deck") return ops.putDeck(env.body);
      if (env.kind === "dial_state") return env.body.namespace ? ops.putDialState(env.body) : console.error("door: a dial_state with no namespace is not kept (D39)");
      if (env.kind !== "decisions" || !incident) return;
      const audience = audienceOf(incident);
      for (const d of decisions) {
        ops.putDecision(incident.incident_id, d);
        ctx.emit("decision", { incident_id: incident.incident_id, decision: d }, audience);
        if (d.decision === "skip" || !d.template_id) continue;
        const links = d.query_id ? { query_id: d.query_id } : {};
        if (d.decision === "auto") {
          await Promise.allSettled(d.to.map((role) => pages.send(incident, role, d.template_id!, d.slots, links)));
          timeline(incident, "decision_auto", { step: d.step });
          continue;
        }
        const to = d.to[0]!;
        const pageId = await pages.send(incident, to, d.template_id, d.slots, { ...links, decision_id: d.decision_id });
        if (d.on_yes) ops.putAsk({ decision_id: d.decision_id, incident_id: incident.incident_id, step: d.step, to_role: to, page_id: pageId, verdict: null, decision: d });
        timeline(incident, "ask_sent", { role: to, step: d.step });
      }
    },
  };

  function onPagerEvent(e: PagerEvent): void {
    if (e.kind === "stopped" || e.kind === "error") {
      const row = ops.incident(e.incident_id);
      if (e.kind === "error") console.error(`door: pager for ${e.incident_id}: ${e.message}`);
      // "closed" is the door's own close at resolve; a timeout or the cap is news.
      if (row && !(e.kind === "stopped" && e.reason === "closed")) ctx.emit("banner", { text: e.kind === "stopped" ? `paging stopped (${e.reason})` : "the pager could not send an escalation", level: "warn" }, audienceOf(row));
      return;
    }
    if (e.kind === "escalated") {
      const row = ops.incident(e.incident_id);
      if (row) {
        timeline(row, "page_escalated", { role: e.from });
        phones(row, e.from);
      }
      return;
    }
    const page = e.page;
    const row = page.incident_id ? ops.incident(page.incident_id) : null;
    // System pages (lockout_alert) are about the real family: family scope, like its incidents.
    const scope = row ? ledgerScopeFor(row.mode) : "family";
    if (e.kind === "acked") {
      ackLatency.set(page.page_id, e.latency_s);
      ledger().record({ kind: "ack", actor: "door", summary: `ack ${page.page_id} by ${page.role} after ${e.latency_s} s`, data: ledgerData(scope, { incident_id: page.incident_id, page_id: page.page_id, role: page.role, latency_ms: e.latency_s * 1000 }) });
      if (!row) return;
      if (!silentAcks.delete(page.page_id)) {
        ctx.emit("ack", { incident_id: row.incident_id, page_id: page.page_id, role: page.role, latency_s: e.latency_s }, audienceOf(row));
        timeline(row, "page_acked", { role: page.role, latency_s: e.latency_s });
      }
      return phones(row, page.role);
    }
    const ok = e.kind === "sent";
    const t_ms = row ? sinceOpen(row) : 0;
    ledger().record({
      kind: "page",
      actor: "door",
      summary: `page ${page.page_id} ${page.template_id} to ${page.role}: ${ok ? "sent" : `failed (${e.status})`}`,
      data: ledgerData(scope, { incident_id: page.incident_id, page_id: page.page_id, role: page.role, template_id: page.template_id, backend: e.view.backend, priority: page.priority, ms: ok ? e.receipt.ms : 0, t_ms, ok }),
    });
    if (!row) return;
    if (!ok) failedRoles.set(row.incident_id, [...(failedRoles.get(row.incident_id) ?? []), page.role]);
    if (ok && e.attempt === 1 && PAGE_TEMPLATES[page.template_id].ack) timeline(row, "page_sent", { role: page.role });
    phones(row, page.role);
  }

  /**
   * One person's ack covers their earlier unacked ack pages of the incident (page ids are sent in order; a re-ring
   * restamps sent_at, so ids decide): one `ack` event, one page_acked line.
   */
  async function ack(pageId: string, at: Date): Promise<boolean> {
    const id = incidentOfPage(pageId);
    const before = id ? ctx.pager.views(id) : [];
    if (!(await ctx.pager.ack(pageId, at))) return false;
    const page = before.find((v) => v.page_id === pageId);
    if (!page) return true;
    for (const v of before) {
      if (v.page_id >= pageId || v.role !== page.role || v.acked_at !== null || !PAGE_TEMPLATES[v.template_id].ack) continue;
      silentAcks.add(v.page_id);
      await ctx.pager.ack(v.page_id, at);
    }
    return true;
  }

  return {
    startBirth(incident) {
      void track(birthFor(incident).catch((err: unknown) => failIncident(incident, (err as Error).message)));
    },
    handlers,
    resolve,
    rosterDeps,
    timeline,
    ack,
    views,
    probe,
    accessSeen: (computerName) => access.get(computerName) ?? null,
    onPagerEvent,
    pending: async () => {
      while (inFlight.size) await Promise.allSettled([...inFlight]);
    },
  };
}

/** Fill in the parts of a DoorContext the runtime provides (the routes call them). */
export function attachRuntime(ctx: DoorContext, r: Runtime): void {
  Object.assign(ctx, { startBirth: r.startBirth, rosterDeps: r.rosterDeps, resolve: r.resolve, timeline: r.timeline, ack: r.ack, views: r.views, probe: r.probe, accessSeen: r.accessSeen });
}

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
  const families = loadFamilies(cfg);
  const tokens = createTokens(loadOrCreateKey(paths.hmacKey), now);
  const fleet = opts.fleet ?? createFleet(transportFromEnv(env), "door", { mode: cfg.mode });
  /** W4's emit, plus each public event of a demo kept for its replay. */
  const emit: Emit = (type: UiEventType, payload: Record<string, unknown>, audience: UiAudience = "public") => {
    if (!emitUi(type, payload, audience) || audience !== "public") return;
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
    handlers: { onGlass: (i, e) => runtimeRef.r!.handlers.onGlass(i, e), onDesk: (e, i, d) => runtimeRef.r!.handlers.onDesk(e, i, d) },
    onError: (where, err) => console.error(`courier ${where}: ${(err as Error).message}`),
  });
  Object.assign(ctx, { pins, pager, courier });
  const reaperRef: { poke?: () => void } = {};
  const bundlePath = cfg.mode === "prod" ? PATHS.door.glassBundle : repoFile("dist/glass.js");
  const seedPath = cfg.mode === "prod" ? PATHS.door.fakeSeed : repoFile("demo/binder.seed.json");
  const runtime = createRuntime(ctx, {
    cfg,
    families,
    bundle: opts.bundle ?? (() => new Uint8Array(readFileSync(bundlePath))),
    fakeSeed: opts.fakeSeed ?? (() => new Uint8Array(readFileSync(seedPath))),
    pokeReaper: () => reaperRef.poke?.(),
    holdAwake: cfg.mode === "prod" ? () => heartbeat("bg-door") : undefined,
    shelfDir: cfg.mode === "prod" ? PATHS.door.shelf : null,
  });
  runtimeRef.r = runtime;
  attachRuntime(ctx, runtime);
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
      await stopCourier.stop();
      await runtime.pending();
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

/**
 * Setup B live check (M2): a laptop door births one demo glass in the org's one slot, waits for its ER sheet, resolves
 * it and checks the 404. Its own door home and a local desk by default, so it never touches ~/.bg/door or hg-dev's desk.
 */
export async function selftest(o: { stub: boolean; env?: Record<string, string | undefined> }): Promise<number> {
  const base = o.env ?? process.env;
  if ((base.BG_MODE ?? "dev") !== "dev") throw new Error("selftest runs on the laptop door only (BG_MODE=dev)");
  const tmp = mkdtempSync(join(tmpdir(), "bg-selftest-"));
  const env = { ...base, BG_MODE: "dev", BG_DOOR_HOME: base.BG_DOOR_HOME ?? join(tmp, "home"), BG_DESK: base.BG_DESK ?? `local:${join(tmp, "desk")}`, BG_FAMILY: base.BG_FAMILY ?? "" };
  const bundle = o.stub ? await stubGlassBundle() : new Uint8Array(readFileSync(repoFile("dist/glass.js")));
  const door = await startDoor({ env, port: 0, bundle: () => bundle });
  const fleet = createFleet(transportFromEnv(env), "door", { mode: "dev" });
  try {
    const pin = loadFamilies(doorConfigFromEnv(env)).demo.auth.demo_pin!;
    const res = await fetch(`${door.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: pin }) });
    const demo = (await res.json()) as { incident_id?: string; token?: string; error?: string };
    if (!demo.incident_id || !demo.token) throw new Error(`POST /api/demo: ${res.status} ${demo.error ?? ""}`);
    const view = () => fetch(`${door.url}/api/incidents/${demo.incident_id}?token=${demo.token}`).then((r) => r.json() as Promise<{ state: string; glass: string | null; t_er_sheet_ms: number | null }>);
    const live = await waitFor("the ER sheet", 120_000, async () => {
      const v = await view();
      if (v.state === "failed") throw new Error(`incident ${demo.incident_id} failed (glass ${v.glass ?? "none"})`);
      return v.state === "live" ? v : null;
    });
    console.log(`incident ${demo.incident_id}: glass ${live.glass}, PIN → ER sheet ${live.t_er_sheet_ms} ms`);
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

/** door.js label-links: one signed /label/:token link per deck in ops.db and per labeler role (7 days, LINK_TTL_S). */
export function labelLinks(o: { env?: Record<string, string | undefined>; roles?: readonly RoleId[] }): string[] {
  const cfg = doorConfigFromEnv(o.env ?? process.env);
  const paths = doorPaths(cfg.doorHome);
  const ops = openOps(paths.ops);
  try {
    const families = loadFamilies(cfg);
    const tokens = createTokens(loadOrCreateKey(paths.hmacKey));
    const roles = o.roles?.length ? o.roles : (families.real ?? families.demo).roster.map((m) => m.role);
    return ops.decks().flatMap((d) => roles.map((r) => `${d.deck_id} ${r} ${cfg.doorUrl}/label/${tokens.issue("label", { k: d.deck_id, r })}`));
  } finally {
    ops.close();
  }
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "serve") {
    const door = await startDoor();
    console.log(`door listening on ${door.url}`);
    const quit = () => void door.stop().then(() => process.exit(0));
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  } else if (cmd === "selftest") {
    process.exit(await selftest({ stub: rest.includes("--stub-glass") }));
  } else if (cmd === "label-links") {
    const links = labelLinks({ roles: rest.filter((a) => !a.startsWith("--")) as RoleId[] });
    if (!links.length) console.error("no label decks in ops.db yet (the desk publishes them as desk_out.deck)");
    for (const l of links) console.log(l);
    process.exit(links.length ? 0 : 1);
  } else {
    console.error("usage: bun run src/door/main.ts serve | selftest [--stub-glass] | label-links [role…]");
    process.exit(2);
  }
}
