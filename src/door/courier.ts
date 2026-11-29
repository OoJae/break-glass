/**
 * The courier (BUILD_SPEC §3.2): the only path between a glass, the door and the desk. It reads with airlock-io and
 * writes with airlock-io; it never builds an envelope name itself.
 *
 *   glass  polled every POLL_MS while its incident is live: /dev/shm/bg/out on the glass.
 *   desk   polled every POLL_MS while any incident is live and for DESK_AFTER_WRITE_MS after a desk_in write;
 *          otherwise not at all, so bgx-desk can sleep.
 *
 * Each file read gets one `airlock` ledger row and UI event (bytes, field names, sha256, verdict, issues), then:
 *   reject      parseEnvelope failed, a role or place is not the family's (domainIssues), the incident is not the
 *               glass's own, or a glass_out cap or the status rate is exceeded (I-28): quarantined. The cursor moves on,
 *               nothing is forwarded, and the UI gets a banner.
 *   pass        glass_out needs go on to desk_in.needs (same body, new seq); everything else goes to the handlers
 *               (roster rules, pages, UI). desk_out decisions are split one by one with splitDecisions(): each bad
 *               decision is dropped and logged on its own, and the rest are forwarded.
 * Gaps get reject rows too. Cursors are kept in ops.db, so a restarted door resumes where it stopped.
 * The door's own writes (desk_in, glass_in) get pass rows as well; their sha256 is of the body, since the outbox
 * builds the file. The question is the exception: free family text leaves no row and no hash (I-8).
 */
import { createHash } from "node:crypto";
import { ledger } from "../core/ledger.ts";
import { createInbox, createOutbox, type Inbox, type InboxGap, type InboxItem, type Outbox } from "../shared/airlock-io.ts";
import {
  BODY_SCHEMAS,
  DIRECTION_FROM,
  DIRECTION_TO,
  GLASS_OUT_CAPS,
  PATHS,
  STATUS_MIN_INTERVAL_MS,
  audienceFor,
  domainIssues,
  fieldPaths,
  ledgerData,
  ledgerScopeFor,
  sanitizeIssues,
  splitDecisions,
  type AirlockCrossing,
  type AnyEnvelope,
  type BodiesByDirection,
  type DecisionRecord,
  type Direction,
  type Domain,
  type Emit,
  type FamilyConfig,
  type KindOf,
  type LinkBackend,
  type SpriteFs,
  type StepId,
} from "../shared/contracts.ts";
import { familyFor, type Families } from "./config.ts";
import { isLive, liveIncidents } from "./incidents.ts";
import type { IncidentRow, Ops } from "./opslog.ts";

export const POLL_MS = 500;
export const DESK_AFTER_WRITE_MS = 60_000;
/** How far ahead of the door's clock a status may be dated (the rate is checked on the envelope's own `at`). */
export const CLOCK_SKEW_MS = 5_000;
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const bodySha = (body: unknown) => createHash("sha256").update(JSON.stringify(body)).digest("hex");

export interface CourierHandlers {
  /** A glass_out envelope that passed every check. needs has already been forwarded to the desk. */
  onGlass(incident: IncidentRow, env: AnyEnvelope<"glass_out">): Promise<void>;
  /** A desk_out envelope that passed. For decisions, `decisions` holds only the ones that passed splitDecisions. */
  onDesk(env: AnyEnvelope<"desk_out">, incident: IncidentRow | null, decisions: DecisionRecord[]): Promise<void>;
}

export interface CourierDeps {
  ops: Ops;
  families: Families;
  link: LinkBackend;
  /** The glass's tree, e.g. fleetFs(fleet, sprite). */
  glassFs: (sprite: string) => SpriteFs;
  /** The desk's tree (fleetFs(fleet, "hg-dev" | "bgx-desk") or nodeFs() for local:<dir>); null when there is no desk. */
  deskFs: SpriteFs | null;
  deskRoot?: string;
  emit: Emit;
  handlers: CourierHandlers;
  now?: () => Date;
  nowMs?: () => number;
  onError?: (where: string, err: unknown) => void;
}

export interface Courier {
  /** One pass over one incident's glass outbox. */
  pollGlass(incident: IncidentRow): Promise<void>;
  /** One pass over the desk outbox. */
  pollDesk(): Promise<void>;
  /** Write a desk_in envelope (desk polling then stays on for DESK_AFTER_WRITE_MS). */
  writeDesk<K extends KindOf<"desk_in">>(kind: K, incidentId: string | null, body: BodiesByDirection["desk_in"][K]): Promise<void>;
  /** The glass_in outbox of an incident (from birth). */
  attachGlass(incidentId: string, outbox: Outbox<"glass_in">): void;
  writeGlass<K extends KindOf<"glass_in">>(incidentId: string, kind: K, body: BodiesByDirection["glass_in"][K]): Promise<void>;
  deskPolling(): boolean;
  /** Poll every POLL_MS until stop(). */
  start(): { stop(): void };
}

function domainsOf(families: readonly (FamilyConfig | null)[]): Partial<Record<Domain, ReadonlySet<string>>> {
  const fams = families.filter((f): f is FamilyConfig => f !== null);
  return { role: new Set(fams.flatMap((f) => f.roster.map((m) => m.role))), place: new Set(fams.flatMap((f) => f.places.map((p) => p.id))) };
}

export function createCourier(deps: CourierDeps): Courier {
  const { ops } = deps;
  const now = deps.now ?? (() => new Date());
  const nowMs = deps.nowMs ?? (() => now().getTime());
  const deskRoot = deps.deskRoot ?? PATHS.desk.root;
  const glassInboxes = new Map<string, Inbox<"glass_out">>();
  const glassOutboxes = new Map<string, Outbox<"glass_in">>();
  let deskInbox: Inbox<"desk_out"> | null = null;
  let deskOutbox: Promise<Outbox<"desk_in">> | null = null;
  let lastDeskWriteMs = Number.NEGATIVE_INFINITY;

  function record(direction: Direction, x: { kind: string; seq: number; bytes: number; sha256: string; body: unknown }, verdict: "pass" | "reject", issues: string[], incident: IncidentRow | null): void {
    const c: AirlockCrossing = {
      at: now().toISOString(),
      incident_id: incident?.incident_id ?? null,
      from: DIRECTION_FROM[direction],
      to: DIRECTION_TO[direction],
      kind: x.kind.slice(0, 24) || "unknown",
      seq: Math.max(1, x.seq),
      bytes: x.bytes,
      fields: x.body === undefined ? [] : fieldPaths(x.body).slice(0, 200),
      sha256: x.sha256,
      verdict,
      issues: sanitizeIssues(issues),
    };
    const mode = incident?.mode ?? null;
    ledger().record({ kind: "airlock", actor: "door", summary: `${c.from}→${c.to} ${c.kind} #${c.seq}: ${verdict}`, bytesIn: x.bytes, data: ledgerData(ledgerScopeFor(mode), c) });
    const audience = incident ? audienceFor(incident.mode, incident.incident_id) : "public";
    deps.emit("airlock", { crossing: c }, audience);
    if (verdict === "reject") deps.emit("banner", { text: `airlock rejected ${c.kind}`, level: "warn" }, audience);
  }

  const itemOf = <D extends Direction>(item: InboxItem<D>) => ({
    kind: item.kind,
    seq: item.seq,
    bytes: item.bytes,
    sha256: item.sha256,
    body: item.result.ok ? (item.result.value as { body: unknown }).body : undefined,
  });

  function recordGaps(direction: Direction, gaps: InboxGap[], incident: IncidentRow | null): void {
    for (const g of gaps) record(direction, { kind: "gap", seq: g.seq, bytes: 0, sha256: EMPTY_SHA, body: undefined }, "reject", [`missing seq ${g.seq} of epoch ${g.epoch} (${g.reason})`], incident);
  }

  /** I-28: per-kind caps per incident, and one status per STATUS_MIN_INTERVAL_MS by the envelopes' own clock. */
  function capIssues(incident: IncidentRow, env: AnyEnvelope<"glass_out">): string[] {
    const cap = GLASS_OUT_CAPS[env.kind];
    const seen = ops.glassOut(incident.incident_id, env.kind);
    if (seen.n >= cap) return [`${env.kind}: the cap of ${cap} per incident is reached`];
    if (env.kind !== "status") return [];
    const at = Date.parse(env.at);
    if (at > nowMs() + CLOCK_SKEW_MS) return ["status: dated in the future"];
    if (seen.lastMs !== null && at - seen.lastMs < STATUS_MIN_INTERVAL_MS) return [`status: ${at - seen.lastMs} ms after the last one; at least ${STATUS_MIN_INTERVAL_MS} ms apart`];
    return [];
  }

  async function onGlassItem(incident: IncidentRow, item: InboxItem<"glass_out">): Promise<void> {
    const issues: string[] = [];
    if (!item.result.ok) issues.push(...item.result.issues);
    else {
      const env = item.result.value;
      if (env.incident_id !== incident.incident_id) issues.push(`$.incident_id: ${env.incident_id} is not this glass's incident ${incident.incident_id}`);
      issues.push(...domainIssues(BODY_SCHEMAS.glass_out[env.kind], env.body, domainsOf([familyFor(deps.families, incident.mode)])));
      if (!issues.length) issues.push(...capIssues(incident, env));
    }
    record("glass_out", itemOf(item), issues.length ? "reject" : "pass", issues, incident);
    if (issues.length || !item.result.ok) return;
    const env = item.result.value;
    ops.acceptGlassOut(incident.incident_id, env.kind, Date.parse(env.at));
    if (env.kind === "needs") {
      ops.putNeeds(incident.incident_id, env.body);
      await courier.writeDesk("needs", incident.incident_id, env.body);
    }
    await deps.handlers.onGlass(incident, env);
  }

  async function onDeskItem(item: InboxItem<"desk_out">): Promise<void> {
    if (!item.result.ok) return record("desk_out", itemOf(item), "reject", item.result.issues, null);
    const env = item.result.value;
    const incident = env.incident_id ? ops.incident(env.incident_id) : null;
    if (env.incident_id && (!incident || !isLive(incident))) return record("desk_out", itemOf(item), "reject", [`$.incident_id: ${env.incident_id} is not a live incident of this door`], incident);
    const family = incident ? familyFor(deps.families, incident.mode) : null;
    const domains = domainsOf(incident ? [family] : [deps.families.real, deps.families.demo]);
    if (env.kind !== "decisions") {
      const issues = domainIssues(BODY_SCHEMAS.desk_out[env.kind], env.body, domains);
      record("desk_out", itemOf(item), issues.length ? "reject" : "pass", issues, incident);
      if (!issues.length) await deps.handlers.onDesk(env, incident, []);
      return;
    }
    const needs = incident ? ops.needs(incident.incident_id) : null;
    const allowAuto: StepId[] = (family?.allow_auto ?? []).filter((s) => needs?.allow_auto.includes(s) ?? false);
    const { pass, drop } = splitDecisions(env.body as BodiesByDirection["desk_out"]["decisions"], { allowAuto, link: deps.link, domains });
    record("desk_out", itemOf(item), pass.length ? "pass" : "reject", drop.map((d) => `${d.decision_id} dropped`), incident);
    const byId = new Map((env.body as BodiesByDirection["desk_out"]["decisions"]).decisions.map((d) => [d.decision_id, d]));
    for (const d of drop) record("desk_out", { kind: "decisions", seq: item.seq, bytes: 0, sha256: item.sha256, body: byId.get(d.decision_id) }, "reject", [`${d.decision_id}: ${d.issues.join("; ")}`], incident);
    if (pass.length) await deps.handlers.onDesk(env, incident, pass);
  }

  const courier: Courier = {
    async pollGlass(incident) {
      if (!incident.glass || !isLive(incident)) return;
      let inbox = glassInboxes.get(incident.glass);
      const key = `glass:${incident.incident_id}`;
      if (!inbox) {
        inbox = createInbox({ fs: deps.glassFs(incident.glass), dir: PATHS.glass.out, direction: "glass_out", cursor: ops.cursor(key) ?? undefined, nowMs });
        glassInboxes.set(incident.glass, inbox);
      }
      const { items, gaps } = await inbox.poll();
      recordGaps("glass_out", gaps, incident);
      for (const item of items) await onGlassItem(incident, item);
      ops.setCursor(key, inbox.cursor());
    },

    async pollDesk() {
      if (!deps.deskFs) return;
      deskInbox ??= createInbox({ fs: deps.deskFs, dir: `${deskRoot}/out`, direction: "desk_out", cursor: ops.cursor("desk") ?? undefined, nowMs });
      const { items, gaps } = await deskInbox.poll();
      recordGaps("desk_out", gaps, null);
      for (const item of items) await onDeskItem(item);
      ops.setCursor("desk", deskInbox.cursor());
    },

    async writeDesk(kind, incidentId, body) {
      if (!deps.deskFs) throw new Error("no desk is configured");
      const fs = deps.deskFs;
      deskOutbox ??= createOutbox({ fs, dir: `${deskRoot}/in`, direction: "desk_in", now });
      const w = await (await deskOutbox).write(kind, incidentId, body);
      lastDeskWriteMs = nowMs();
      const incident = incidentId ? ops.incident(incidentId) : null;
      record("desk_in", { kind, seq: w.seq, bytes: w.bytes, sha256: bodySha(body), body }, "pass", [], incident);
    },

    attachGlass(incidentId, outbox) {
      glassOutboxes.set(incidentId, outbox);
    },

    async writeGlass(incidentId, kind, body) {
      const outbox = glassOutboxes.get(incidentId);
      if (!outbox) throw new Error(`incident ${incidentId} has no glass outbox`);
      const w = await outbox.write(kind, incidentId, body);
      // The question is free family text: it is written to the glass's RAM and leaves no trace on the door (I-8).
      if (kind !== "question") record("glass_in", { kind, seq: w.seq, bytes: w.bytes, sha256: bodySha(body), body }, "pass", [], ops.incident(incidentId));
    },

    deskPolling() {
      return deps.deskFs !== null && (liveIncidents(ops).length > 0 || nowMs() - lastDeskWriteMs < DESK_AFTER_WRITE_MS);
    },

    start() {
      let busy = false;
      const tick = async () => {
        if (busy) return;
        busy = true;
        try {
          for (const incident of liveIncidents(ops)) await courier.pollGlass(incident).catch((err: unknown) => deps.onError?.(`glass ${incident.incident_id}`, err));
          if (courier.deskPolling()) await courier.pollDesk().catch((err: unknown) => deps.onError?.("desk", err));
        } finally {
          busy = false;
        }
      };
      const timer = setInterval(() => void tick(), POLL_MS);
      return { stop: () => clearInterval(timer) };
    },
  };
  return courier;
}
