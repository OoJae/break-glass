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
 *               nothing is forwarded, and the UI gets a banner. The row names fixed issue classes and known field paths
 *               only, with no sha256 and "unknown" for a kind the direction does not have (rejectIssues, SEC-13), so a
 *               refused file carries none of its writer's text. At GLASS_OUT_REJECTS_MAX refused files the glass is not
 *               read again and the runtime fails the incident.
 *   pass        glass_out needs go on to desk_in.needs (same body, new seq); everything else goes to the handlers
 *               (roster rules, pages, UI). desk_out decisions are split one by one with splitDecisions(): each bad
 *               decision is dropped and logged on its own, and the rest are forwarded.
 * Gaps get reject rows too. Cursors are kept in ops.db after each item, so a restarted door resumes where it stopped.
 * One item that fails in its handler is reported (onError and a banner) and the rest of the poll goes on. A poll whose
 * read fails drops its reader, so the next poll reads again from the ops.db cursor and nothing read before the
 * failure is lost. A poll reads at most INBOX_MAX_PER_POLL files, so a failed read costs only the few before it.
 * The door's own writes (desk_in, glass_in) get pass rows as well; their sha256 is of the body, since the outbox
 * builds the file. The question is the exception: free family text leaves no row and no hash (I-8).
 *
 * desk_in writes go through one queue, in order. A write that fails stays at the head and is retried on the next poll,
 * so a desk that is briefly unreachable loses nothing. With no desk (no lease, or none configured) nothing is queued:
 * the door works without one and says so once. writeDesk() returns once the record is queued: nothing the door does
 * for a glass or a person waits on a desk write (MEASURED live: a 13.4 s rename into hg-dev held the glass's roster).
 *
 * glass_in writes go through one lane per glass, one write at a time (each is a write and a rename on the glass).
 *   fake_edit, question, shelf_ready  go before any timeline event still waiting, so a plan edit never waits behind
 *                                     the timeline (MEASURED live: 24.6 s behind it, docs/facts/w7-beats.md). The glass
 *                                     names Box files by event n, so these may pass events.
 *   event, resolve                    in the order they were queued. The glass writes its postmortem from the events it
 *                                     read before in/resolve and then reads nothing more, so the resolve goes last:
 *                                     after it the lane takes no event (dropped: the glass would never read it) and no
 *                                     other record (refused).
 * A lane whose outbox could not open (its first list of the glass's in/ failed) opens it again, in a new epoch, for
 * the next record. An event, fake_edit or shelf_ready whose write failed in transit is written again (GLASS_WRITE_TRIES).
 * Records still waiting when the glass goes are not written: events quietly (one log line), the others are refused, so
 * their callers know.
 */
import { createHash } from "node:crypto";
import { ledger } from "../core/ledger.ts";
import { AirlockWriteError, createInbox, createOutbox, type Inbox, type InboxGap, type InboxItem, type Outbox } from "../shared/airlock-io.ts";
import {
  AIRLOCK_KINDS,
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
  type JsonSchema,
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
/**
 * Files read per poll of a glass or the desk. A poll whose read fails drops what it read (see the header), so a small
 * batch keeps the cost of one failed read to a few reads and moves the ops.db cursor batch by batch. MEASURED live
 * (800950, a 112-file desk out/ on the laptop link): with airlock-io's default of 50, one poll completed in 4 minutes.
 */
export const INBOX_MAX_PER_POLL = 8;
/**
 * A glass_in event, fake_edit or shelf_ready whose write failed in transit is written again, this many times in all,
 * after GLASS_RETRY_PAUSE_MS (MEASURED live, 800962: 5 of 22 events lost to fs_write timeouts on both attempts). The
 * glass ignores an event n it already has, and the outbox reuses the seq it never published. A record the airlock
 * refuses (AirlockWriteError) is never sent again, nor is an event once the resolve is queued (it would only delay it).
 * question and resolve are not retried here: the /ask route answers its caller, and the resolve flow has its own retry.
 */
export const GLASS_WRITE_TRIES = 3;
export const GLASS_RETRY_PAUSE_MS = 1_000;
const RETRIED_IN_LANE: ReadonlySet<string> = new Set(["event", "fake_edit", "shelf_ready"]);
/**
 * Files of one glass the airlock refused (rejects and gaps). At this count the incident fails (its glass is deleted)
 * and the glass is not read again: a glass that keeps writing refused files is broken or hostile (I-4, I-28), and
 * W2's glass keeps to its caps and rate, so it sends none.
 */
export const GLASS_OUT_REJECTS_MAX = 20;
/** The ops.db glass_out counter of an incident's refused files (not an airlock kind). */
const REJECTS = "_rejects";

/** Every property name the schemas of a direction know (envelope keys included): only these may name a path in a reject row. */
function knownFields(direction: Direction): ReadonlySet<string> {
  const names = new Set(["v", "epoch", "seq", "kind", "incident_id", "from", "at", "body"]);
  const walk = (s: JsonSchema | undefined): void => {
    if (!s || typeof s !== "object") return;
    for (const [k, sub] of Object.entries(s.properties ?? {})) {
      names.add(k);
      walk(sub);
    }
    walk(s.items);
    if (typeof s.additionalProperties === "object") walk(s.additionalProperties);
    for (const alt of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) walk(alt);
  };
  for (const schema of Object.values(BODY_SCHEMAS[direction]) as JsonSchema[]) walk(schema);
  return names;
}
const KNOWN_FIELDS: { readonly [D in Direction]?: ReadonlySet<string> } = { glass_out: knownFields("glass_out"), desk_out: knownFields("desk_out") };

/** The part of a validator path made of known field names and indices ("$.body.on_call[0]"); it stops at anything else. */
function safePath(path: string, known: ReadonlySet<string>): string {
  let out = "$";
  for (const m of path.slice(1).matchAll(/\.([^.[]+)|\[(\d+)\]|(.)/g)) {
    if (m[2] !== undefined) out += "[]";
    else if (m[1] !== undefined && known.has(m[1])) out += `.${m[1]}`;
    else break;
  }
  return out;
}

/** The validator's message as one fixed word or phrase (src/core/schema.ts): never a value or a name from the file. */
function issueClass(msg: string): string {
  if (/not allowed$/.test(msg)) return "not allowed";
  if (/^required/.test(msg)) return "required";
  if (/^expected one of/.test(msg)) return "not an allowed value";
  if (/^expected /.test(msg)) return "wrong type or value";
  if (/^(shorter|longer) than/.test(msg)) return "wrong length";
  if (/^does not match/.test(msg)) return "wrong format";
  if (/^(below minimum|above maximum|must be above|must be below)/.test(msg)) return "out of range";
  if (/^(fewer|more) than/.test(msg)) return "wrong count";
  if (/^duplicate item/.test(msg)) return "duplicate";
  if (/^matched /.test(msg)) return "matches no alternative";
  return "invalid";
}

/**
 * A refused file's issues as fixed classes (size, name, schema, incident, domain, cap) with known field paths only
 * (SEC-13): an unknown property name, a value or Bun's JSON parser text chosen by the writer never reaches ledger.db or
 * the UI. `parse` issues come from parseEnvelope(); the others are the door's own checks.
 */
export function rejectIssues(direction: Direction, source: "parse" | "incident" | "domain", issues: readonly string[]): string[] {
  const known = KNOWN_FIELDS[direction] ?? new Set<string>();
  const split = (issue: string) => {
    const at = issue.lastIndexOf(": ");
    return at < 0 ? { path: issue, msg: "" } : { path: issue.slice(0, at), msg: issue.slice(at + 2) };
  };
  const out = issues.map((issue) => {
    if (source === "incident") return "incident: not this glass's incident";
    const { path, msg } = split(issue);
    if (source === "domain") return `domain: ${issue.startsWith("$") ? safePath(path, known) : "$"} is not the family's`;
    if (/^envelope is \d+ bytes/.test(issue)) return "size: over the byte limit";
    if (/^not UTF-8 JSON/.test(issue)) return "schema: not UTF-8 JSON";
    if (/^file name /.test(issue)) return "name: the file name and the envelope disagree";
    if (/^\$\.kind: /.test(issue)) return "name: the kind is not allowed here";
    if (issue.startsWith("$")) return `schema: ${safePath(path, known)} ${issueClass(msg)}`;
    return "schema: invalid";
  });
  return [...new Set(out)];
}
/** How far ahead of the door's clock a status may be dated (the rate is checked on the envelope's own `at`). */
export const CLOCK_SKEW_MS = 5_000;
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/** When the writer of an envelope started: newEpoch() puts the ms clock in its first 9 base-36 characters. */
export const epochStartMs = (epoch: string): number => parseInt(epoch.slice(0, 9), 36);
const bodySha = (body: unknown) => createHash("sha256").update(JSON.stringify(body)).digest("hex");

export interface CourierHandlers {
  /** A glass_out envelope that passed every check. needs has already been forwarded to the desk. */
  onGlass(incident: IncidentRow, env: AnyEnvelope<"glass_out">): Promise<void>;
  /** A desk_out envelope that passed. For decisions, `decisions` holds only the ones that passed splitDecisions. */
  onDesk(env: AnyEnvelope<"desk_out">, incident: IncidentRow | null, decisions: DecisionRecord[]): Promise<void>;
  /** After each poll of an incident's glass, read or not (the runtime checks the first-status deadline there). */
  onPolled?(incident: IncidentRow): void;
  /** The glass's refused files reached GLASS_OUT_REJECTS_MAX: it is not read again (the runtime fails the incident). */
  onRejectCap?(incident: IncidentRow): void;
}

export interface CourierDeps {
  ops: Ops;
  families: Families;
  link: LinkBackend;
  /** The glass's tree, e.g. fleetFs(fleet, sprite). */
  glassFs: (sprite: string) => SpriteFs;
  /** The desk's tree (fleetFs(fleet, "hg-dev" | "bgx-desk") or nodeFs() for local:<dir>); null when there is no desk. */
  deskFs: SpriteFs | null;
  /** False while this door does not hold the desk lease (I-34): no desk polling, and desk writes wait in the queue. */
  deskActive?: () => boolean;
  deskRoot?: string;
  emit: Emit;
  handlers: CourierHandlers;
  now?: () => Date;
  nowMs?: () => number;
  onError?: (where: string, err: unknown) => void;
  /** The pause before a glass_in record is written again (default GLASS_RETRY_PAUSE_MS; tests pass 0). */
  retryPauseMs?: number;
}

export interface Courier {
  /** One pass over one incident's glass outbox. */
  pollGlass(incident: IncidentRow): Promise<void>;
  /** One pass over the desk outbox (after retrying any queued desk_in writes). */
  pollDesk(): Promise<void>;
  /**
   * Queue a desk_in envelope and start writing the queue in order (desk polling then stays on for DESK_AFTER_WRITE_MS).
   * Resolves once queued, never waiting on the desk. Never throws: a failed write is retried on the next poll; with no
   * desk the record is not sent (logged once).
   */
  writeDesk<K extends KindOf<"desk_in">>(kind: K, incidentId: string | null, body: BodiesByDirection["desk_in"][K]): Promise<void>;
  /** Resolves when the desk writes started so far are done (written, or kept for the next poll). */
  deskIdle(): Promise<void>;
  /** desk_in records waiting for the desk. */
  deskBacklog(): number;
  /**
   * The incident's glass is up: open its glass_in outbox in a new epoch (its files sort after any earlier door's, so a
   * restarted door attaches again).
   */
  attachGlass(incidentId: string, sprite: string): void;
  /**
   * The glass is gone: later glass_in writes are refused. Records still waiting are not written (logged once): waiting
   * events resolve, the others reject.
   */
  detachGlass(incidentId: string): void;
  glassAttached(incidentId: string): boolean;
  /**
   * Queue a glass_in record (see the lanes in the header); resolves once it is written. After a resolve, an event
   * resolves without being written and any other record but another resolve rejects.
   */
  writeGlass<K extends KindOf<"glass_in">>(incidentId: string, kind: K, body: BodiesByDirection["glass_in"][K]): Promise<void>;
  deskPolling(): boolean;
  /**
   * Poll every POLL_MS until stop(): each glass and the desk on their own, at most one poll of each in flight, so a
   * slow desk listing never delays a glass's ER-sheet status (in Setup B every call is a `sprite api` spawn).
   * stop() resolves once the polls in flight are done.
   */
  start(): { stop(): Promise<void> };
}

function domainsOf(families: readonly (FamilyConfig | null)[]): Partial<Record<Domain, ReadonlySet<string>>> {
  const fams = families.filter((f): f is FamilyConfig => f !== null);
  return { role: new Set(fams.flatMap((f) => f.roster.map((m) => m.role))), place: new Set(fams.flatMap((f) => f.places.map((p) => p.id))) };
}

interface GlassJob {
  kind: KindOf<"glass_in">;
  body: unknown;
  /** Writes tried so far (at most GLASS_WRITE_TRIES for the kinds in RETRIED_IN_LANE). */
  tries: number;
  done(err?: unknown): void;
}
/** One glass's glass_in writes, one at a time (see the header). */
interface GlassLane {
  sprite: string;
  outbox: Promise<Outbox<"glass_in">>;
  /** fake_edit, question, shelf_ready: written before any waiting event. */
  first: GlassJob[];
  /** Timeline events and the resolve, in order. */
  inOrder: GlassJob[];
  draining: boolean;
  /** A resolve is queued: the glass reads nothing after it. */
  resolving: boolean;
}

export function createCourier(deps: CourierDeps): Courier {
  const { ops } = deps;
  const now = deps.now ?? (() => new Date());
  const nowMs = deps.nowMs ?? (() => now().getTime());
  const deskRoot = deps.deskRoot ?? PATHS.desk.root;
  const glassInboxes = new Map<string, Inbox<"glass_out">>();
  const glassLanes = new Map<string, GlassLane>();
  let deskInbox: Inbox<"desk_out"> | null = null;
  let deskOutbox: Promise<Outbox<"desk_in">> | null = null;
  let lastDeskWriteMs = Number.NEGATIVE_INFINITY;
  type DeskWrite = { [K in KindOf<"desk_in">]: { kind: K; incidentId: string | null; body: BodiesByDirection["desk_in"][K] } }[KindOf<"desk_in">];
  const deskQueue: DeskWrite[] = [];
  let deskChain: Promise<void> = Promise.resolve();
  let saidNoDesk = false;

  function record(direction: Direction, x: { kind: string; seq: number; bytes: number; sha256: string; body: unknown }, verdict: "pass" | "reject", issues: string[], incident: IncidentRow | null): void {
    // A file name's kind is the writer's choice ([a-z_]{2,24}): only the direction's own kinds are named (SEC-13).
    const kind = x.kind === "gap" || (AIRLOCK_KINDS[direction] as readonly string[]).includes(x.kind) ? x.kind : "unknown";
    const c: AirlockCrossing = {
      at: now().toISOString(),
      incident_id: incident?.incident_id ?? null,
      from: DIRECTION_FROM[direction],
      to: DIRECTION_TO[direction],
      kind,
      seq: Math.max(1, x.seq),
      bytes: x.bytes,
      fields: x.body === undefined ? [] : fieldPaths(x.body).slice(0, 200),
      // A refused file's hash would let its writer signal through the ledger (V2S-17): rejects carry none.
      sha256: verdict === "reject" ? EMPTY_SHA : x.sha256,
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
    for (const g of gaps) {
      if (direction === "glass_out" && incident && !noteReject(incident)) return;
      record(direction, { kind: "gap", seq: g.seq, bytes: 0, sha256: EMPTY_SHA, body: undefined }, "reject", [`gap: a missing seq (${g.reason})`], incident);
    }
  }

  /**
   * I-28: per-kind caps per incident, and one status per STATUS_MIN_INTERVAL_MS by the envelopes' own clock. The clock
   * is bounded on both sides: no later than the door's now (+ skew), and no earlier than the incident's opening or the
   * writer's own start (its epoch), so a burst of backdated statuses cannot pass. The count is then at most
   * (now − opened_at + skew) / 2 s.
   */
  function capIssues(incident: IncidentRow, env: AnyEnvelope<"glass_out">): string[] {
    const cap = GLASS_OUT_CAPS[env.kind];
    const seen = ops.glassOut(incident.incident_id, env.kind);
    if (seen.n >= cap) return [`cap: ${env.kind} has reached its ${cap} per incident`];
    if (env.kind !== "status") return [];
    const at = Date.parse(env.at);
    if (at > nowMs() + CLOCK_SKEW_MS) return ["cap: status dated in the future"];
    const floor = Math.max(Date.parse(incident.opened_at), epochStartMs(env.epoch)) - CLOCK_SKEW_MS;
    if (at < floor) return ["cap: status dated before the incident opened or before its writer started"];
    if (seen.lastMs !== null && at - seen.lastMs < STATUS_MIN_INTERVAL_MS) return [`cap: status less than ${STATUS_MIN_INTERVAL_MS} ms after the last one`];
    return [];
  }

  /** Count one refused file of the incident's glass; true while it may still be logged (below GLASS_OUT_REJECTS_MAX). */
  function noteReject(incident: IncidentRow): boolean {
    const id = incident.incident_id;
    if (ops.glassOut(id, REJECTS).n >= GLASS_OUT_REJECTS_MAX) return false;
    ops.acceptGlassOut(id, REJECTS, nowMs());
    if (ops.glassOut(id, REJECTS).n === GLASS_OUT_REJECTS_MAX) {
      deps.onError?.(`glass ${id}`, new Error(`${GLASS_OUT_REJECTS_MAX} files refused by the airlock: the glass is not read again`));
      deps.handlers.onRejectCap?.(incident);
    }
    return true;
  }

  async function onGlassItem(incident: IncidentRow, item: InboxItem<"glass_out">): Promise<void> {
    const issues: string[] = [];
    if (!item.result.ok) issues.push(...rejectIssues("glass_out", "parse", item.result.issues));
    else {
      const env = item.result.value;
      if (env.incident_id !== incident.incident_id) issues.push(...rejectIssues("glass_out", "incident", ["$.incident_id"]));
      const domain = domainIssues(BODY_SCHEMAS.glass_out[env.kind], env.body, domainsOf([familyFor(deps.families, incident.mode)]));
      issues.push(...rejectIssues("glass_out", "domain", domain.map((i) => i.replace(/^\$/, "$.body"))));
      if (!issues.length) issues.push(...capIssues(incident, env));
    }
    if (issues.length && !noteReject(incident)) return; // past the cap: nothing more is logged or forwarded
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
    if (!item.result.ok) return record("desk_out", itemOf(item), "reject", rejectIssues("desk_out", "parse", item.result.issues), null);
    const env = item.result.value;
    const incident = env.incident_id ? ops.incident(env.incident_id) : null;
    // lessons_stored and dial_state answer the resolve, so they may arrive after the incident closed.
    const afterClose = env.kind === "lessons_stored" || env.kind === "dial_state";
    if (env.incident_id && (!incident || (!isLive(incident) && !afterClose))) return record("desk_out", itemOf(item), "reject", [`$.incident_id: ${env.incident_id} is not a live incident of this door`], incident);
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

  /** Handle each item on its own: a failure is reported and the cursor still moves past that item only. */
  async function handleEach<D extends Direction>(items: InboxItem<D>[], key: string, handle: (item: InboxItem<D>) => Promise<void>, incident: IncidentRow | null): Promise<void> {
    for (const item of items) {
      try {
        await handle(item);
      } catch (err) {
        deps.onError?.(`${key} ${item.kind} #${item.seq}`, err);
        deps.emit("banner", { text: `the door could not handle ${item.kind.slice(0, 24)} #${item.seq}`, level: "warn" }, incident ? audienceFor(incident.mode, incident.incident_id) : "public");
      }
      ops.setCursor(key, { epoch: item.epoch, seq: item.seq });
    }
  }

  async function writeOne(w: DeskWrite, fs: SpriteFs): Promise<void> {
    deskOutbox ??= createOutbox({ fs, dir: `${deskRoot}/in`, direction: "desk_in", now });
    const outbox = await deskOutbox.catch((err: unknown) => {
      deskOutbox = null; // listing the desk failed: open it again next time
      throw err;
    });
    const r = await outbox.write(w.kind, w.incidentId, w.body as never);
    lastDeskWriteMs = nowMs();
    record("desk_in", { kind: w.kind, seq: r.seq, bytes: r.bytes, sha256: bodySha(w.body), body: w.body }, "pass", [], w.incidentId ? ops.incident(w.incidentId) : null);
  }

  const deskOn = () => deps.deskFs !== null && (deps.deskActive?.() ?? true);

  /** A glass_in outbox (it lists the glass's in/ first); a failure surfaces on the next write. */
  function openGlassOutbox(sprite: string): Promise<Outbox<"glass_in">> {
    const outbox = createOutbox({ fs: deps.glassFs(sprite), dir: PATHS.glass.in, direction: "glass_in", now });
    outbox.catch(() => undefined);
    return outbox;
  }

  async function writeGlassJob(incidentId: string, lane: GlassLane, job: GlassJob): Promise<void> {
    // An outbox that could not open is opened again for this record, in a new epoch (it sorts after the old one).
    const outbox = await lane.outbox.catch(() => (lane.outbox = openGlassOutbox(lane.sprite)));
    const w = await outbox.write(job.kind, incidentId, job.body as never);
    // The question is free family text: it is written to the glass's RAM and leaves no trace on the door (I-8).
    if (job.kind !== "question") record("glass_in", { kind: job.kind, seq: w.seq, bytes: w.bytes, sha256: bodySha(job.body), body: job.body }, "pass", [], ops.incident(incidentId));
  }

  /** A failed write of this job goes again (see GLASS_WRITE_TRIES): a transport failure, not a refusal, while it may still matter. */
  const writeAgain = (lane: GlassLane, job: GlassJob, err: unknown) =>
    RETRIED_IN_LANE.has(job.kind) && !(err instanceof AirlockWriteError) && job.tries < GLASS_WRITE_TRIES && !(job.kind === "event" && lane.resolving);

  /**
   * Write a lane's records one at a time until it is empty or detached. A record whose write failed in transit goes
   * back to the head of its queue and is tried again after a pause (a fake_edit that arrives meanwhile still goes first).
   */
  async function drainGlass(incidentId: string, lane: GlassLane): Promise<void> {
    if (lane.draining) return;
    lane.draining = true;
    try {
      while (glassLanes.get(incidentId) === lane) {
        const queue = lane.first.length ? lane.first : lane.inOrder;
        const job = queue.shift();
        if (!job) return;
        job.tries++;
        try {
          await writeGlassJob(incidentId, lane, job);
          job.done();
        } catch (err) {
          if (!writeAgain(lane, job, err) || glassLanes.get(incidentId) !== lane) {
            job.done(err ?? new Error("glass_in write failed"));
            continue;
          }
          deps.onError?.(`glass_in ${job.kind} of ${incidentId} (try ${job.tries} of ${GLASS_WRITE_TRIES}, sent again)`, err);
          queue.unshift(job);
          await Bun.sleep(deps.retryPauseMs ?? GLASS_RETRY_PAUSE_MS);
        }
      }
    } finally {
      lane.draining = false;
    }
  }

  /**
   * Write the queue in order. A failed write stops the flush and stays at the head for the next poll (the desk was
   * unreachable); a record the airlock refuses (AirlockWriteError: it fails its schema or size) can never pass, so it
   * is dropped and logged instead of holding up everything behind it.
   */
  function flushDesk(): Promise<void> {
    const fs = deps.deskFs;
    if (!fs || !deskOn()) return Promise.resolve();
    deskChain = deskChain.then(async () => {
      while (deskQueue.length) {
        try {
          await writeOne(deskQueue[0]!, fs);
        } catch (err) {
          const refused = err instanceof AirlockWriteError;
          deps.onError?.(`desk_in ${deskQueue[0]!.kind} (${refused ? "refused by the airlock, dropped" : `kept for the next poll, ${deskQueue.length} waiting`})`, err);
          if (!refused) return;
        }
        deskQueue.shift();
      }
    });
    return deskChain;
  }

  const courier: Courier = {
    async pollGlass(incident) {
      if (!incident.glass || !isLive(incident)) return;
      if (ops.glassOut(incident.incident_id, REJECTS).n >= GLASS_OUT_REJECTS_MAX) return; // see GLASS_OUT_REJECTS_MAX
      let inbox = glassInboxes.get(incident.glass);
      const key = `glass:${incident.incident_id}`;
      if (!inbox) {
        inbox = createInbox({ fs: deps.glassFs(incident.glass), dir: PATHS.glass.out, direction: "glass_out", cursor: ops.cursor(key) ?? undefined, maxPerPoll: INBOX_MAX_PER_POLL, nowMs });
        glassInboxes.set(incident.glass, inbox);
      }
      try {
        const { items, gaps } = await inbox.poll().catch((err: unknown) => {
          // The reader's cursor may have moved past files it read before the failure: read again from ops.db's.
          glassInboxes.delete(incident.glass!);
          throw err;
        });
        recordGaps("glass_out", gaps, incident);
        await handleEach(items, key, (item) => onGlassItem(incident, item), incident);
        ops.setCursor(key, inbox.cursor());
      } finally {
        deps.handlers.onPolled?.(incident);
      }
    },

    async pollDesk() {
      if (!deps.deskFs || !deskOn()) return;
      if (deskQueue.length) await flushDesk();
      const inbox = (deskInbox ??= createInbox({ fs: deps.deskFs, dir: `${deskRoot}/out`, direction: "desk_out", cursor: ops.cursor("desk") ?? undefined, maxPerPoll: INBOX_MAX_PER_POLL, nowMs }));
      const { items, gaps } = await inbox.poll().catch((err: unknown) => {
        deskInbox = null; // as for a glass: read again from ops.db's cursor
        throw err;
      });
      recordGaps("desk_out", gaps, null);
      await handleEach(items, "desk", onDeskItem, null);
      ops.setCursor("desk", inbox.cursor());
    },

    async writeDesk(kind, incidentId, body) {
      if (!deps.deskFs) {
        if (!saidNoDesk) deps.onError?.("desk_in", new Error(`no desk: ${kind} and later desk records are not sent`));
        saidNoDesk = true;
        return;
      }
      deskQueue.push({ kind, incidentId, body } as DeskWrite);
      lastDeskWriteMs = nowMs();
      void flushDesk();
    },

    deskIdle: () => deskChain,

    deskBacklog: () => deskQueue.length,

    attachGlass(incidentId, sprite) {
      glassLanes.set(incidentId, { sprite, outbox: openGlassOutbox(sprite), first: [], inOrder: [], draining: false, resolving: false });
    },

    detachGlass(incidentId) {
      const lane = glassLanes.get(incidentId);
      if (!lane) return;
      glassLanes.delete(incidentId);
      const waiting = [...lane.first.splice(0), ...lane.inOrder.splice(0)];
      if (waiting.length) deps.onError?.(`glass_in ${incidentId}`, new Error(`${waiting.length} record(s) not written: the glass is gone`));
      for (const job of waiting) job.done(job.kind === "event" ? undefined : new Error(`${job.kind} not written: the glass of ${incidentId} is gone`));
    },

    glassAttached: (incidentId) => glassLanes.has(incidentId),

    async writeGlass(incidentId, kind, body) {
      const lane = glassLanes.get(incidentId);
      if (!lane) throw new Error(`incident ${incidentId} has no glass outbox`);
      if (lane.resolving && kind === "event") return; // the glass reads nothing after its resolve
      if (lane.resolving && kind !== "resolve") throw new Error(`${kind} not written: the glass of ${incidentId} is resolving`);
      if (kind === "resolve") lane.resolving = true;
      await new Promise<void>((resolve, reject) => {
        (kind === "event" || kind === "resolve" ? lane.inOrder : lane.first).push({ kind, body, tries: 0, done: (err) => (err === undefined ? resolve() : reject(err)) });
        void drainGlass(incidentId, lane);
      });
    },

    deskPolling() {
      return deskOn() && (deskQueue.length > 0 || liveIncidents(ops).length > 0 || nowMs() - lastDeskWriteMs < DESK_AFTER_WRITE_MS);
    },

    start() {
      const inFlight = new Map<string, Promise<void>>();
      const run = (key: string, poll: () => Promise<void>) => {
        if (inFlight.has(key)) return;
        const p = poll()
          .catch((err: unknown) => deps.onError?.(key, err))
          .finally(() => inFlight.delete(key));
        inFlight.set(key, p);
      };
      const tick = () => {
        for (const incident of liveIncidents(ops)) run(`glass ${incident.incident_id}`, () => courier.pollGlass(incident));
        if (courier.deskPolling()) run("desk", () => courier.pollDesk());
      };
      const timer = setInterval(tick, POLL_MS);
      return {
        async stop() {
          clearInterval(timer);
          await Promise.allSettled([...inFlight.values()]);
        },
      };
    },
  };
  return courier;
}
