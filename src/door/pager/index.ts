/**
 * The door's pager (BUILD_SPEC §4.2, behind the frozen Pager port in contracts §11). One factory for both backends:
 *   webphones  a page reaches the UI only: its copy (every link replaced by [link], I-26) is emitted to the incident's
 *              audience and to each joined phone's phone:<id> audience. Acks come back through the door's routes.
 *   pushover   (bg-door only) the same UI copy, plus one Pushover message to each recipient with a user key: priority 2
 *              (retry 60, expire 1800, receipts polled every 10 s) only for emergency templates in a real incident,
 *              priority 0 otherwise. A recipient without a key gets the UI copy only (the Demo Family has no keys).
 *              validateUsers() asks Pushover about each key once (at door start). A key Pushover says does not exist
 *              ({"user":"invalid"}, and no device error) is reported and then treated as no key, so a typo never costs a
 *              real page a 400. Any other answer (a token 400, an account with no active device, no answer) is
 *              reported and the key stays in use: muting a valid key would send its real emergency pages to the UI only.
 * Escalation (escalation.ts) is the same for both: the door calls tick() about once a second, or run().
 * The pager is the only source of "page" UI events:
 *   - a re-ring re-emits the same page_id with a later sent_at (a new ring);
 *   - an ack re-emits it with acked_at set and sent_at unchanged;
 *   - a role escalated past re-emits its unacked ack pages with escalated: true.
 * Everything else the door records comes from onEvent(), whose events carry only the link-free PageView.
 * A `resolved` page, or close(), ends the incident's escalation: later pages are still delivered and shown, never re-rung.
 */
import {
  MODE_RULES,
  PAGE_MAX_CHARS,
  PAGE_TEMPLATES,
  audienceFor,
  validateApi,
  type Emit,
  type FamilyConfig,
  type IncidentMode,
  type OutgoingPage,
  type PageReceipt,
  type PageStatus,
  type PageView,
  type Pager,
  type PagerBackend,
  type RoleId,
} from "../../shared/contracts.ts";
import { pageCopyOf, pagePriority } from "./copy.ts";
import { ESCALATION, ackCounts, adoptOrder, dueActions, openIncident, type EscalationAction, type IncidentPages, type TrackedPage } from "./escalation.ts";
import { createPushover, pushoverMessage, pushoverReason, type PushoverCall, type PushoverClient } from "./pushover.ts";

export { pageCopyOf, pagePriority } from "./copy.ts";
export { ESCALATION } from "./escalation.ts";
export { PushoverRejectedError, createPushover, gatewayPushover, type PushoverCall } from "./pushover.ts";

/** A page's identity in an event. Never its text or url: those hold signed links (I-26), and events reach ledgers. */
export type PageRef = Pick<OutgoingPage, "page_id" | "incident_id" | "role" | "template_id" | "priority" | "drill">;
/** What the pager tells the door, for its ledger, timeline and phones panel. Pages appear only link-free. */
export type PagerEvent =
  | { kind: "sent"; page: PageRef; view: PageView; receipt: PageReceipt; attempt: number }
  | { kind: "send_failed"; page: PageRef; view: PageView; attempt: number; status: number; error: string }
  | { kind: "acked"; page: PageRef; view: PageView; latency_s: number }
  | { kind: "escalated"; incident_id: string; from: RoleId; to: RoleId; minutes: number }
  /** timeout: 30 min after the first page; cap: 60 pages; closed: resolved (close() or a `resolved` page). */
  | { kind: "stopped"; incident_id: string; reason: "timeout" | "cap" | "closed" }
  /**
   * Something inside tick() could not be done (e.g. the door's escalation page was refused); or validateUsers() found a
   * Pushover key unknown, or could not check it: then incident_id is the family_id, and the message names the role only.
   */
  | { kind: "error"; incident_id: string; message: string };

/**
 * validateUsers(): one roster member with a Pushover key. valid false: Pushover says the key does not exist. valid null:
 * Pushover did not say that (no answer, or a 4xx about something else, such as the app token or no active device), so
 * the key is still used.
 */
export interface PushoverUserCheck {
  role: RoleId;
  valid: boolean | null;
  devices: string[];
}

export interface PagerDeps {
  emit: Emit;
  /** The family for a mode (real and drill: the family; demo: the Demo Family). null or undefined: none configured. */
  family: (mode: IncidentMode) => FamilyConfig | null | undefined;
  now?: () => Date;
  /** The mode of an incident the door knows (an OutgoingPage says drill, not drill or demo). null: unknown. */
  modeOf: (incidentId: string) => IncidentMode | null;
  /** Which family a system page (incident_id null) is for. Default: "real" (the door's lockout alerts). */
  systemMode?: (page: OutgoingPage) => IncidentMode | null;
  /** The door's escalation page for `to`: a new page id and its own signed ack link, rendered with renderPage(). */
  escalationPage: (incidentId: string, to: RoleId, slots: { role: RoleId; minutes: number }) => OutgoingPage | Promise<OutgoingPage>;
  /** Joined phones for a role (incident null: system pages). Each gets the copy on its phone:<id> audience. */
  phonesFor?: (incidentId: string | null, role: RoleId) => readonly string[];
  /** Called for every PagerEvent. An exception here is logged and never stops a page. */
  onEvent?: (e: PagerEvent) => void;
  /** Pushover transport (default: the connector gateway). Tests pass a fake. */
  pushover?: PushoverCall;
}

export interface DoorPager extends Pager {
  /** A phone or a link acked this page (idempotent). null: the pager does not know the page. */
  ack(pageId: string, at?: Date): Promise<PageStatus | null>;
  /** A plan edit changed the on-call order. A new #1 is responsible from now; the door then pages it on_call_changed. */
  setOnCall(incidentId: string, order: readonly RoleId[]): void;
  /** Re-rings, escalations and receipt polls that are due. Overlapping calls are skipped. */
  tick(): Promise<void>;
  /** tick() every `everyMs` until the returned function is called. */
  run(everyMs?: number): () => void;
  /** Resolve: stop escalating and cancel Pushover receipts still ringing. The views stay; later pages are not re-rung. */
  close(incidentId: string): Promise<void>;
  /** The current UI view of every page of an incident, in send order. */
  views(incidentId: string): PageView[];
  /**
   * Pushover only (webphones: []): ask Pushover (/1/users/validate.json) about each member's key, once per key. An
   * unknown key, or one that could not be checked, is an `error` event; an unknown key then gets the UI copy only.
   */
  validateUsers(family: FamilyConfig): Promise<PushoverUserCheck[]>;
}

/** Pushover did not take a page (status 0: no answer). The UI copy was still shown; a 4xx is never re-sent. */
export class PageDeliveryError extends Error {
  readonly page_id: string;
  readonly status: number;
  constructor(pageId: string, status: number, message: string) {
    super(`page ${pageId} was not delivered by Pushover (${status || "no answer"}): ${message}`);
    this.name = "PageDeliveryError";
    this.page_id = pageId;
    this.status = status;
  }
}

/** Thrown before sending when an incident already had PUSHOVER.pageCap pages. */
export class PageCapError extends Error {
  constructor(incidentId: string) {
    super(`incident ${incidentId} reached the cap of ${ESCALATION.pageCap} pages; nothing more is sent`);
    this.name = "PageCapError";
  }
}

/**
 * The scan's pages (escalation rule 1): every on-call role at once, each with its rank. Notify-only members (rank null)
 * are not paged. `page` is the door's builder (page id, signed links, renderPage). One failure never hides the others.
 */
export async function pageOnCall(pager: Pager, family: FamilyConfig, page: (role: RoleId, rank: number) => OutgoingPage): Promise<Array<PromiseSettledResult<PageReceipt>>> {
  return Promise.allSettled(onCallOrder(family).map((m) => pager.send(page(m.role, m.rank!))));
}

const refOf = (p: OutgoingPage): PageRef => ({ page_id: p.page_id, incident_id: p.incident_id, role: p.role, template_id: p.template_id, priority: p.priority, drill: p.drill });
const onCallOrder = (family: FamilyConfig) => family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!);
const SYSTEM = "sys";

interface Entry {
  inc: IncidentPages;
  t: TrackedPage;
  mode: IncidentMode;
  family: FamilyConfig;
  view: PageView;
  receipt: PageReceipt;
  pushoverReceipt: string | null;
  polled_ms: number;
  expired: boolean;
}

export function createPager(backend: PagerBackend, deps: PagerDeps): DoorPager {
  const now = deps.now ?? (() => new Date());
  const ms = () => now().getTime();
  const iso = (t: number) => new Date(t).toISOString().replace(/\.000Z$/, "Z");
  const incidents = new Map<string, IncidentPages>();
  const entries = new Map<string, Entry>();
  const pushover: PushoverClient | null = backend === "pushover" ? createPushover(deps.pushover) : null;
  /** Keys Pushover said it does not know (validateUsers): treated as no key. */
  const unknownKeys = new Set<string>();
  const systemMode = deps.systemMode ?? (() => "real" as const);
  const notify = (e: PagerEvent): void => {
    try {
      deps.onEvent?.(e);
    } catch (err) {
      console.error(`pager: onEvent(${e.kind}) threw: ${(err as Error).message}`.slice(0, 300));
    }
  };
  let ticking = false;

  const modeOfPage = (page: OutgoingPage): IncidentMode => {
    const mode = page.incident_id === null ? systemMode(page) : deps.modeOf(page.incident_id);
    if (mode) return mode;
    throw new RangeError(page.incident_id === null ? `system page ${page.page_id}: the door did not say which family it is for` : `page ${page.page_id}: the door has no incident ${page.incident_id}`);
  };
  const familyFor = (page: OutgoingPage, mode: IncidentMode): FamilyConfig => {
    const family = deps.family(mode);
    if (family) return family;
    throw new RangeError(`page ${page.page_id}: no ${mode === "demo" ? "Demo Family" : "family"} is configured for ${mode} pages`);
  };
  const check = (page: OutgoingPage, mode: IncidentMode, family: FamilyConfig): void => {
    const drill = MODE_RULES[mode].drill;
    if (page.drill !== drill) throw new RangeError(`page ${page.page_id}: drill must be ${drill} for a ${page.incident_id === null ? `${mode} system` : mode} page`);
    const want = pagePriority(page.template_id, page.drill);
    if (page.priority !== want) throw new RangeError(`page ${page.page_id}: ${page.template_id} goes out at priority ${want}, not ${page.priority}`);
    if (page.text.length > PAGE_MAX_CHARS) throw new RangeError(`page ${page.page_id} is over ${PAGE_MAX_CHARS} characters`);
    if (!family.roster.some((m) => m.role === page.role)) throw new RangeError(`page ${page.page_id}: ${page.role} is not in the family`);
    if (page.url !== null && !/^https?:\/\/\S{3,500}$/.test(page.url)) throw new RangeError(`page ${page.page_id}: not a link: ${page.url.slice(0, 40)}`);
  };
  const incidentFor = (page: OutgoingPage, family: FamilyConfig): IncidentPages => {
    const key = page.incident_id ?? SYSTEM;
    let inc = incidents.get(key);
    if (!inc) {
      inc = openIncident(key, onCallOrder(family).map((m) => m.role), ms());
      incidents.set(key, inc);
    }
    return inc;
  };
  const assertSafe = (view: PageView): void => {
    const issues = validateApi("PageView", view);
    if (issues.length) throw new RangeError(`page ${view.page_id}: its UI copy is not safe to show (${issues[0]})`);
  };
  const show = (e: Entry): void => {
    assertSafe(e.view);
    const payload = { page: { ...e.view } };
    if (e.view.incident_id !== null) deps.emit("page", payload, audienceFor(e.mode, e.view.incident_id));
    for (const phone of deps.phonesFor?.(e.view.incident_id, e.view.role) ?? []) deps.emit("page", payload, `phone:${phone}`);
  };
  /** One delivery: Pushover when this pager has it and the recipient has a key, the UI copy always. */
  const deliver = async (e: Entry, attempt: number): Promise<void> => {
    const started = ms();
    // A re-ring is a new ring on every stream: the UI rings again and W7's beat checker counts it by its later sent_at.
    // The ack latency still counts from the first send (t.sent_ms).
    if (attempt > 1) e.view.sent_at = iso(started);
    const key = pushover ? (e.family.roster.find((m) => m.role === e.t.page.role)?.pushover_user ?? null) : null;
    const user = key !== null && !unknownKeys.has(key) ? key : null;
    e.view.backend = user ? "pushover" : "webphones";
    e.inc.sends++;
    show(e);
    if (!pushover || !user) {
      e.receipt = { page_id: e.t.page.page_id, backend: "webphones", receipt: null, accepted_at: iso(ms()), ms: ms() - started };
      notify({ kind: "sent", page: refOf(e.t.page), view: { ...e.view }, receipt: e.receipt, attempt });
      return;
    }
    try {
      const r = await pushover.send(pushoverMessage(e.t.page, user));
      e.pushoverReceipt = r.receipt;
      e.t.self_ringing = e.t.page.priority === 2 && r.receipt !== null;
      e.receipt = { page_id: e.t.page.page_id, backend: "pushover", receipt: r.receipt, accepted_at: iso(ms()), ms: ms() - started };
      notify({ kind: "sent", page: refOf(e.t.page), view: { ...e.view }, receipt: e.receipt, attempt });
    } catch (err) {
      const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 0;
      if (status >= 400 && status < 500) e.t.rejected = true;
      const message = (err as Error).message.slice(0, 200);
      notify({ kind: "send_failed", page: refOf(e.t.page), view: { ...e.view }, attempt, status, error: message });
      throw new PageDeliveryError(e.t.page.page_id, status, message);
    }
  };
  const statusOf = (e: Entry): PageStatus => ({ page_id: e.t.page.page_id, acked: e.t.acked_ms !== null, acked_at: e.view.acked_at, expired: e.expired });
  const markAcked = async (e: Entry, atMs: number): Promise<PageStatus> => {
    if (e.t.acked_ms !== null) return statusOf(e);
    e.t.acked_ms = atMs;
    e.view.acked_at = iso(atMs);
    show(e);
    notify({ kind: "acked", page: refOf(e.t.page), view: { ...e.view }, latency_s: Math.max(0, Math.round((atMs - e.t.sent_ms) / 1000)) });
    await cancelRinging(e);
    return statusOf(e);
  };
  const cancelRinging = async (e: Entry): Promise<void> => {
    if (!pushover || !e.pushoverReceipt || !e.t.self_ringing) return;
    e.t.self_ringing = false;
    await pushover.cancel(e.pushoverReceipt).catch(() => undefined);
  };
  const poll = async (e: Entry): Promise<void> => {
    if (!pushover || !e.pushoverReceipt) return;
    e.polled_ms = ms();
    const r = await pushover.receipt(e.pushoverReceipt);
    if (r.acknowledged) await markAcked(e, r.acknowledged_at ? Date.parse(r.acknowledged_at) : ms());
    else if (r.expired) {
      e.expired = true;
      e.t.self_ringing = false;
    }
  };
  /** The incident is resolved: no more re-rings or escalations, and Pushover stops ringing its pages. */
  const closeIncident = async (inc: IncidentPages): Promise<void> => {
    if (inc.stopped === "closed") return;
    inc.stopped = "closed";
    notify({ kind: "stopped", incident_id: inc.incident_id, reason: "closed" });
    for (const e of entries.values()) if (e.inc === inc) await cancelRinging(e);
  };
  const send = async (page: OutgoingPage): Promise<PageReceipt> => {
    if (entries.has(page.page_id)) throw new RangeError(`page ${page.page_id} was already sent; re-rings are the pager's job`);
    const mode = modeOfPage(page);
    const family = familyFor(page, mode);
    check(page, mode, family);
    const inc = incidentFor(page, family);
    // The cap is per incident; system pages (lockout_alert, glass_lingered) belong to none.
    if (page.incident_id !== null && inc.sends >= ESCALATION.pageCap) throw new PageCapError(inc.incident_id);
    const t0 = ms();
    const view: PageView = {
      page_id: page.page_id,
      incident_id: page.incident_id,
      role: page.role,
      template_id: page.template_id,
      text: pageCopyOf(page.template_id, page.text),
      backend: "webphones",
      priority: page.priority,
      drill: page.drill,
      sent_at: iso(t0),
      acked_at: null,
      escalated: false,
      decision_id: page.decision_id ?? null,
    };
    assertSafe(view);
    if (page.template_id === "resolved" && page.incident_id !== null) await closeIncident(inc);
    const t: TrackedPage = { page, sends: 1, sent_ms: t0, last_sent_ms: t0, acked_ms: null, rejected: false, self_ringing: false, escalated: false };
    const e: Entry = { inc, t, mode, family, view, receipt: { page_id: page.page_id, backend: "webphones", receipt: null, accepted_at: iso(t0), ms: 0 }, pushoverReceipt: null, polled_ms: t0, expired: false };
    inc.pages.push(t);
    entries.set(page.page_id, e);
    await deliver(e, 1);
    return e.receipt;
  };
  /** The passed-over role's unacked ack pages read "escalated" on every stream. */
  const markEscalated = (inc: IncidentPages, role: RoleId): void => {
    for (const t of inc.pages) {
      if (t.page.role !== role || !PAGE_TEMPLATES[t.page.template_id].ack || t.acked_ms !== null || t.escalated) continue;
      t.escalated = true;
      const e = entries.get(t.page.page_id)!;
      e.view.escalated = true;
      show(e);
    }
  };
  const perform = async (inc: IncidentPages, a: EscalationAction, nowMs: number): Promise<void> => {
    if (a.kind === "stop") {
      inc.stopped = a.reason;
      notify({ kind: "stopped", incident_id: inc.incident_id, reason: a.reason });
    } else if (a.kind === "re_ring") {
      const e = entries.get(a.page_id)!;
      e.t.sends++;
      e.t.last_sent_ms = nowMs;
      await deliver(e, e.t.sends);
    } else {
      inc.level++;
      inc.responsible_since_ms = nowMs;
      notify({ kind: "escalated", incident_id: inc.incident_id, from: a.from, to: a.to, minutes: a.minutes });
      try {
        const page = await deps.escalationPage(inc.incident_id, a.to, { role: a.from, minutes: a.minutes });
        await send(page);
        // `to` acked earlier in this chain: the page tells them #1 has not answered, and Pushover must not chase it.
        if (ackCounts(inc, a.to)) await cancelRinging(entries.get(page.page_id)!);
      } finally {
        markEscalated(inc, a.from);
      }
    }
  };
  const act = async (inc: IncidentPages, nowMs: number): Promise<void> => {
    for (const a of dueActions(inc, nowMs)) {
      try {
        await perform(inc, a, nowMs);
      } catch (err) {
        // A delivery failure was already reported as send_failed; anything else is the door's to see.
        if (!(err instanceof PageDeliveryError)) notify({ kind: "error", incident_id: inc.incident_id, message: (err as Error).message.slice(0, 200) });
      }
    }
  };

  const checkUser = async (family: FamilyConfig, role: RoleId, key: string): Promise<PushoverUserCheck> => {
    try {
      // valid: false only when Pushover said this key does not exist (pushover.ts unknownUserKey); every other failure throws.
      const r = await pushover!.validate(key);
      if (!r.valid) {
        unknownKeys.add(key);
        notify({ kind: "error", incident_id: family.family_id, message: `Pushover does not know the user key of ${role}: its pages reach the UI only until the key is fixed` });
      }
      return { role, valid: r.valid, devices: r.devices };
    } catch (err) {
      notify({ kind: "error", incident_id: family.family_id, message: `could not check the Pushover user key of ${role}, so its pages still go to Pushover: ${pushoverReason(err)}`.slice(0, 200) });
      return { role, valid: null, devices: [] };
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const nowMs = ms();
      for (const inc of incidents.values()) if (inc.incident_id !== SYSTEM && !inc.stopped) await act(inc, nowMs);
      // Pushover keeps ringing a priority-2 page until it is acked or expires, even after the door stops escalating.
      for (const e of entries.values()) {
        if (!e.t.self_ringing || e.t.acked_ms !== null) continue;
        if (nowMs - e.polled_ms >= ESCALATION.receiptPollS * 1000) await poll(e).catch(() => undefined);
      }
    } finally {
      ticking = false;
    }
  };

  return {
    backend,
    send,
    async status(receipt) {
      const e = entries.get(receipt.page_id);
      if (!e) throw new RangeError(`unknown page ${receipt.page_id}`);
      if (e.t.acked_ms === null && !e.expired) await poll(e);
      return statusOf(e);
    },
    async ack(pageId, at) {
      const e = entries.get(pageId);
      return e ? markAcked(e, at ? at.getTime() : ms()) : null;
    },
    setOnCall(incidentId, order) {
      const inc = incidents.get(incidentId);
      if (inc && !inc.stopped) adoptOrder(inc, order, ms());
    },
    tick,
    run(everyMs = 1000) {
      const timer = setInterval(() => void tick().catch((err: unknown) => console.error(`pager: tick failed: ${(err as Error).message}`.slice(0, 300))), everyMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    async close(incidentId) {
      let inc = incidents.get(incidentId);
      if (!inc) {
        // Never paged here (e.g. after a door restart): remember it, so a later page is not tracked as a new incident.
        inc = openIncident(incidentId, [], ms());
        incidents.set(incidentId, inc);
      }
      await closeIncident(inc);
    },
    views(incidentId) {
      return [...entries.values()].filter((e) => e.inc.incident_id === incidentId).map((e) => ({ ...e.view }));
    },
    async validateUsers(family) {
      if (!pushover) return [];
      const out: PushoverUserCheck[] = [];
      for (const m of family.roster) if (m.pushover_user) out.push(await checkUser(family, m.role, m.pushover_user));
      return out;
    },
  };
}
