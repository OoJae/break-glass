/**
 * The door's pager (BUILD_SPEC §4.2, behind the frozen Pager port in contracts §11). One factory for both backends:
 *   webphones  a page reaches the UI only: its copy (every link replaced by [link], I-26) is emitted to the incident's
 *              audience and to each joined phone's phone:<id> audience. Acks come back through the door's routes.
 *   pushover   (bg-door only) the same UI copy, plus one Pushover message to each recipient with a user key: priority 2
 *              (retry 60, expire 1800, receipts polled every 10 s) only for emergency templates in a real incident,
 *              priority 0 otherwise. A recipient without a key gets the UI copy only (the Demo Family has no keys).
 * Escalation (escalation.ts) is the same for both: the door calls tick() about once a second, or run().
 * The pager is the only source of "page" UI events. Everything else the door records comes from onEvent().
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
import { ESCALATION, adoptOrder, dueActions, type IncidentPages, type TrackedPage } from "./escalation.ts";
import { createPushover, pushoverMessage, type PushoverCall, type PushoverClient } from "./pushover.ts";

export { pageCopyOf, pagePriority } from "./copy.ts";
export { ESCALATION } from "./escalation.ts";
export { PushoverRejectedError, createPushover, gatewayPushover, type PushoverCall } from "./pushover.ts";

/** What the pager tells the door, for its ledger, timeline and phones panel. */
export type PagerEvent =
  | { kind: "sent"; page: OutgoingPage; view: PageView; receipt: PageReceipt; attempt: number }
  | { kind: "send_failed"; page: OutgoingPage; view: PageView; attempt: number; status: number; error: string }
  | { kind: "acked"; page: OutgoingPage; view: PageView; latency_s: number }
  | { kind: "escalated"; incident_id: string; from: RoleId; to: RoleId; minutes: number }
  | { kind: "stopped"; incident_id: string; reason: "timeout" | "cap" }
  /** Something inside tick() could not be done (e.g. the door's escalation page was refused). */
  | { kind: "error"; incident_id: string; message: string };

export interface PagerDeps {
  emit: Emit;
  /** The family config for a mode (real and drill: the family; demo: the Demo Family). */
  family: (mode: IncidentMode) => FamilyConfig;
  now?: () => Date;
  /** The mode of an incident the door knows (an OutgoingPage says drill, not drill or demo). null: unknown. */
  modeOf: (incidentId: string) => IncidentMode | null;
  /** The door's escalation page for `to`: a new page id and its own signed ack link, rendered with renderPage(). */
  escalationPage: (incidentId: string, to: RoleId, slots: { role: RoleId; minutes: number }) => OutgoingPage | Promise<OutgoingPage>;
  /** Joined phones for a role (incident null: system pages). Each gets the copy on its phone:<id> audience. */
  phonesFor?: (incidentId: string | null, role: RoleId) => readonly string[];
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
  /** Resolve: stop escalating, cancel Pushover receipts still ringing, forget the incident. */
  close(incidentId: string): Promise<void>;
  /** The current UI view of every page of an incident, in send order. */
  views(incidentId: string): PageView[];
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
  const onCall = family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!);
  return Promise.allSettled(onCall.map((m) => pager.send(page(m.role, m.rank!))));
}

const SYSTEM = "sys";

interface Entry {
  inc: IncidentPages;
  t: TrackedPage;
  mode: IncidentMode;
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
  const notify = (e: PagerEvent) => deps.onEvent?.(e);
  let ticking = false;

  const modeOfPage = (page: OutgoingPage): IncidentMode => {
    if (page.incident_id === null) return "real";
    const mode = deps.modeOf(page.incident_id);
    if (!mode) throw new RangeError(`page ${page.page_id}: the door has no incident ${page.incident_id}`);
    return mode;
  };
  const check = (page: OutgoingPage, mode: IncidentMode): void => {
    const drill = page.incident_id === null ? false : MODE_RULES[mode].drill;
    if (page.drill !== drill) throw new RangeError(`page ${page.page_id}: drill must be ${drill} for a ${page.incident_id === null ? "system" : mode} page`);
    const want = pagePriority(page.template_id, page.drill);
    if (page.priority !== want) throw new RangeError(`page ${page.page_id}: ${page.template_id} goes out at priority ${want}, not ${page.priority}`);
    if (page.text.length > PAGE_MAX_CHARS) throw new RangeError(`page ${page.page_id} is over ${PAGE_MAX_CHARS} characters`);
    if (!deps.family(mode).roster.some((m) => m.role === page.role)) throw new RangeError(`page ${page.page_id}: ${page.role} is not in the family`);
    if (page.url !== null && !/^https?:\/\/\S{3,500}$/.test(page.url)) throw new RangeError(`page ${page.page_id}: not a link: ${page.url.slice(0, 40)}`);
  };
  const incidentFor = (page: OutgoingPage, mode: IncidentMode): IncidentPages => {
    const key = page.incident_id ?? SYSTEM;
    let inc = incidents.get(key);
    if (!inc) {
      const order = deps
        .family(mode)
        .roster.filter((m) => m.rank !== null)
        .sort((a, b) => a.rank! - b.rank!)
        .map((m) => m.role);
      const t = ms();
      inc = { incident_id: key, opened_ms: t, order, level: 0, responsible_since_ms: t, pages: [], sends: 0, stopped: null };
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
  const userKey = (page: OutgoingPage, mode: IncidentMode): string | null => deps.family(mode).roster.find((m) => m.role === page.role)?.pushover_user ?? null;
  /** One delivery: Pushover when this pager has it and the recipient has a key, the UI copy always. */
  const deliver = async (e: Entry, attempt: number): Promise<void> => {
    const started = ms();
    const user = pushover ? userKey(e.t.page, e.mode) : null;
    e.view.backend = user ? "pushover" : "webphones";
    e.inc.sends++;
    show(e);
    if (!pushover || !user) {
      e.receipt = { page_id: e.t.page.page_id, backend: "webphones", receipt: null, accepted_at: iso(ms()), ms: ms() - started };
      notify({ kind: "sent", page: e.t.page, view: { ...e.view }, receipt: e.receipt, attempt });
      return;
    }
    try {
      const r = await pushover.send(pushoverMessage(e.t.page, user));
      e.pushoverReceipt = r.receipt;
      e.t.self_ringing = e.t.page.priority === 2 && r.receipt !== null;
      e.receipt = { page_id: e.t.page.page_id, backend: "pushover", receipt: r.receipt, accepted_at: iso(ms()), ms: ms() - started };
      notify({ kind: "sent", page: e.t.page, view: { ...e.view }, receipt: e.receipt, attempt });
    } catch (err) {
      const status = typeof (err as { status?: unknown }).status === "number" ? ((err as { status: number }).status) : 0;
      if (status >= 400 && status < 500) e.t.rejected = true;
      const message = (err as Error).message.slice(0, 200);
      notify({ kind: "send_failed", page: e.t.page, view: { ...e.view }, attempt, status, error: message });
      throw new PageDeliveryError(e.t.page.page_id, status, message);
    }
  };
  const statusOf = (e: Entry): PageStatus => ({ page_id: e.t.page.page_id, acked: e.t.acked_ms !== null, acked_at: e.view.acked_at, expired: e.expired });
  const markAcked = async (e: Entry, atMs: number): Promise<PageStatus> => {
    if (e.t.acked_ms !== null) return statusOf(e);
    e.t.acked_ms = atMs;
    e.view.acked_at = iso(atMs);
    show(e);
    notify({ kind: "acked", page: e.t.page, view: { ...e.view }, latency_s: Math.max(0, Math.round((atMs - e.t.sent_ms) / 1000)) });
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
  const send = async (page: OutgoingPage): Promise<PageReceipt> => {
    if (entries.has(page.page_id)) throw new RangeError(`page ${page.page_id} was already sent; re-rings are the pager's job`);
    const mode = modeOfPage(page);
    check(page, mode);
    const inc = incidentFor(page, mode);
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
    };
    assertSafe(view);
    const t: TrackedPage = { page, sends: 1, sent_ms: t0, last_sent_ms: t0, acked_ms: null, rejected: false, self_ringing: false, escalated: false };
    const e: Entry = { inc, t, mode, view, receipt: { page_id: page.page_id, backend: "webphones", receipt: null, accepted_at: iso(t0), ms: 0 }, pushoverReceipt: null, polled_ms: t0, expired: false };
    inc.pages.push(t);
    entries.set(page.page_id, e);
    await deliver(e, 1);
    return e.receipt;
  };
  const act = async (inc: IncidentPages, nowMs: number): Promise<void> => {
    for (const a of dueActions(inc, nowMs)) {
      if (a.kind === "stop") {
        inc.stopped = a.reason;
        notify({ kind: "stopped", incident_id: inc.incident_id, reason: a.reason });
      } else if (a.kind === "re_ring") {
        const e = entries.get(a.page_id)!;
        e.t.sends++;
        e.t.last_sent_ms = nowMs;
        await deliver(e, e.t.sends).catch(() => undefined);
      } else {
        for (const t of inc.pages) {
          if (t.page.role !== a.from || !PAGE_TEMPLATES[t.page.template_id].ack || t.acked_ms !== null || t.escalated) continue;
          t.escalated = true;
          const e = entries.get(t.page.page_id)!;
          e.view.escalated = true;
          show(e);
        }
        inc.level++;
        inc.responsible_since_ms = nowMs;
        notify({ kind: "escalated", incident_id: inc.incident_id, from: a.from, to: a.to, minutes: a.minutes });
        try {
          await send(await deps.escalationPage(inc.incident_id, a.to, { role: a.from, minutes: a.minutes }));
        } catch (err) {
          // A delivery failure was already reported as send_failed; anything else is the door's to see.
          if (!(err instanceof PageDeliveryError)) notify({ kind: "error", incident_id: inc.incident_id, message: (err as Error).message.slice(0, 200) });
        }
      }
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const nowMs = ms();
      for (const inc of incidents.values()) {
        if (inc.incident_id === SYSTEM || inc.stopped) continue;
        await act(inc, nowMs);
      }
      for (const e of entries.values()) {
        if (e.inc.stopped || !e.t.self_ringing || e.t.acked_ms !== null) continue;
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
      if (inc) adoptOrder(inc, order, ms());
    },
    tick,
    run(everyMs = 1000) {
      const timer = setInterval(() => void tick(), everyMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    async close(incidentId) {
      const inc = incidents.get(incidentId);
      if (!inc) return;
      inc.stopped = "closed";
      for (const [id, e] of entries) {
        if (e.inc !== inc) continue;
        await cancelRinging(e);
        entries.delete(id);
      }
      incidents.delete(incidentId);
    },
    views(incidentId) {
      return [...entries.values()].filter((e) => e.inc.incident_id === incidentId).map((e) => ({ ...e.view }));
    },
  };
}
