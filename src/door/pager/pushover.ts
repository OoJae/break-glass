/**
 * Pushover through the Sprites connector gateway (bg-door only: the grant is name_prefix "bg-door"). The gateway injects
 * the app token, so requests carry no `token` field. VERIFIED from pushover.net/api; priority 2 through the gateway is
 * UNVERIFIED until the connector exists (docs/facts/w6-pushover.md records what we measure).
 *   POST /1/messages.json                 one message; priority 2 answers with a receipt
 *   GET  /1/receipts/<receipt>.json       acknowledged / expired, polled every 10 s
 *   POST /1/receipts/<receipt>/cancel.json stop Pushover re-ringing after an ack through our own link
 *   POST /1/users/validate.json           enrolment (DoorPager.validateUsers): is this user key real, on which devices.
 *                                         Only {"user":"invalid"} with no device error means "no such key" (unknownUserKey)
 * Every call goes out once (retries: 0). A request that got a 4xx is remembered and never sent again unchanged:
 * Pushover blocks the gateway's shared IP after repeated failures. The pager's own 60 s cadence is the only retry.
 */
import { createHash } from "node:crypto";
import { call } from "../../core/gateway.ts";
import { stableStringify } from "../../core/schema.ts";
import { PAGE_TEMPLATES, PUSHOVER, type OutgoingPage } from "../../shared/contracts.ts";

export const PUSHOVER_TITLE = "Break Glass";
/** Pushover's own limits (pushover.net/api). */
export const PUSHOVER_LIMITS = { message: 1024, title: 250, url: 512, url_title: 100 } as const;

/** One request through the gateway: resolves with the parsed body, rejects with an error carrying the HTTP `status`. */
export type PushoverCall = (path: string, opts: { method: "GET" | "POST"; json?: unknown }) => Promise<unknown>;

export interface PushoverMessage {
  user: string;
  title: string;
  message: string;
  priority: 0 | 2;
  retry?: number;
  expire?: number;
  url?: string;
  url_title?: string;
}

/** This exact request got a 4xx before, so it is not sent again. */
export class PushoverRejectedError extends Error {
  readonly status: number;
  /** Pushover's answer that first time (as core's GatewayError carries it), so this refusal reads the same as that one. */
  readonly body: unknown;
  constructor(path: string, status: number, body?: unknown) {
    super(`Pushover refused this exact ${path} request before (HTTP ${status}); not sending it again unchanged`);
    this.name = "PushoverRejectedError";
    this.status = status;
    this.body = body;
  }
}

/** Pushover's JSON answer on a failed call: core's GatewayError carries the response text as .body (fakes may pass an object). */
function answerOf(err: unknown): Record<string, unknown> | null {
  let body = (err as { body?: unknown } | null)?.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

const statusOf = (err: unknown): number => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : 0;
};

/**
 * Did Pushover say that this user key does not exist? pushover.net/api: a 4xx names each invalid input
 * ({"user":"invalid","errors":["user identifier is invalid"]}). But a real key fails validation too when its account
 * has no active device, and a bad app token is also a 4xx. So only a 4xx that names the user, and nothing else, as
 * invalid, with no error about devices, counts. Anything else (another 4xx, a body that cannot be read) says nothing
 * against the key.
 */
export function unknownUserKey(err: unknown): boolean {
  const status = statusOf(err);
  const body = answerOf(err);
  if (status < 400 || status >= 500 || body?.user !== "invalid") return false;
  if (Object.entries(body).some(([field, v]) => field !== "user" && v === "invalid")) return false;
  const errors = Array.isArray(body.errors) ? body.errors.map(String) : [];
  return !errors.some((e) => /devic/i.test(e));
}

/** Why a Pushover call failed, short and in Pushover's own words when it gave any ("HTTP 400: user key is invalid"). */
export function pushoverReason(err: unknown): string {
  const errors = answerOf(err)?.errors;
  const said = Array.isArray(errors) ? errors.map(String).join("; ").slice(0, 120) : "";
  if (!said) return String((err as Error | null)?.message ?? err);
  return `HTTP ${statusOf(err)}: ${said}${err instanceof PushoverRejectedError ? " (its answer before; not asked again)" : ""}`;
}

/**
 * How long one Pushover call may take. The gateway hop is 125-250 ms (MEASURED), but about 4% of Sprites calls stall
 * 9-11.5 s, so 15 s lets a stalled call finish. A call that runs out counts as no answer (status 0) and is not retried:
 * the message may have gone out, so only the pager's 60 s re-ring sends it again. core's default (110 s) would hold
 * the door's tick loop for minutes.
 */
export const PUSHOVER_TIMEOUT_MS = 15_000;

/** The default transport: the connector gateway, one attempt, no network retry. */
export function gatewayPushover(opts: { timeoutMs?: number } = {}): PushoverCall {
  const timeoutMs = opts.timeoutMs ?? PUSHOVER_TIMEOUT_MS;
  return async (path, o) =>
    (await call("pushover", path, { method: o.method, json: o.json, retries: 0, retryNetwork: false, timeoutMs, actor: "door", label: `pushover ${o.method} ${path.split("/").slice(0, 3).join("/")}` })).data;
}

/** The Pushover message for a page. Priority 2 carries retry 60 and expire 1800; the ack link becomes the message URL. */
export function pushoverMessage(page: OutgoingPage, user: string): PushoverMessage {
  if (page.priority === 1) throw new RangeError(`page ${page.page_id}: priority 1 is never used`);
  const msg: PushoverMessage = { user, title: PUSHOVER_TITLE, message: page.text, priority: page.priority };
  if (page.priority === 2) Object.assign(msg, { retry: PUSHOVER.emergency.retry, expire: PUSHOVER.emergency.expire });
  if (page.url) Object.assign(msg, { url: page.url, url_title: PAGE_TEMPLATES[page.template_id].ack ? "Acknowledge" : "Open" });
  if (msg.message.length > PUSHOVER_LIMITS.message) throw new RangeError(`page ${page.page_id} is over ${PUSHOVER_LIMITS.message} characters`);
  if ((msg.url?.length ?? 0) > PUSHOVER_LIMITS.url) throw new RangeError(`page ${page.page_id}: its link is over ${PUSHOVER_LIMITS.url} characters`);
  return msg;
}

export interface PushoverClient {
  send(msg: PushoverMessage): Promise<{ request: string; receipt: string | null }>;
  receipt(id: string): Promise<{ acknowledged: boolean; acknowledged_at: string | null; expired: boolean }>;
  cancel(id: string): Promise<void>;
  validate(user: string): Promise<{ valid: boolean; devices: string[] }>;
}

export function createPushover(transport: PushoverCall = gatewayPushover()): PushoverClient {
  /** Each request that got a 4xx, with Pushover's answer: the same request again gets that answer, never the network. */
  const rejected = new Map<string, { status: number; body: unknown }>();
  const request = async (path: string, method: "GET" | "POST", json?: unknown): Promise<Record<string, unknown>> => {
    const key = createHash("sha256").update(stableStringify({ path, method, json: json ?? null })).digest("hex");
    const before = rejected.get(key);
    if (before !== undefined) throw new PushoverRejectedError(path, before.status, before.body);
    try {
      const body = await transport(path, json === undefined ? { method } : { method, json });
      if (body === null || typeof body !== "object" || (body as { status?: unknown }).status !== 1) throw new Error(`Pushover ${path}: unexpected answer`);
      return body as Record<string, unknown>;
    } catch (err) {
      const status = statusOf(err);
      if (status >= 400 && status < 500) rejected.set(key, { status, body: (err as { body?: unknown } | null)?.body });
      throw err;
    }
  };
  const receiptPath = (id: string) => {
    if (!/^[A-Za-z0-9]{1,64}$/.test(id)) throw new RangeError(`not a Pushover receipt id: ${id}`);
    return `/1/receipts/${id}`;
  };
  return {
    async send(msg) {
      const r = await request("/1/messages.json", "POST", msg);
      return { request: String(r.request ?? ""), receipt: typeof r.receipt === "string" ? r.receipt : null };
    },
    async receipt(id) {
      const r = await request(`${receiptPath(id)}.json`, "GET");
      const at = Number(r.acknowledged_at ?? 0);
      return { acknowledged: r.acknowledged === 1, acknowledged_at: at > 0 ? new Date(at * 1000).toISOString().replace(/\.000Z$/, "Z") : null, expired: r.expired === 1 };
    },
    async cancel(id) {
      await request(`${receiptPath(id)}/cancel.json`, "POST", {});
    },
    async validate(user) {
      try {
        const r = await request("/1/users/validate.json", "POST", { user });
        return { valid: true, devices: Array.isArray(r.devices) ? r.devices.map(String) : [] };
      } catch (err) {
        // Only Pushover's "this user key does not exist" is valid: false. The refusal is remembered with its answer, so
        // asking again gives the same verdict without sending the request again. Any other failure is thrown: the
        // pager reports it and keeps using the key, because a valid key muted by mistake loses real emergency pages.
        if (unknownUserKey(err)) return { valid: false, devices: [] };
        throw err;
      }
    },
  };
}
