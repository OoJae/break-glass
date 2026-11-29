/**
 * Link Agent Payments (Stripe's Link wallet) through the Sprites connector gateway.
 *
 * SPEC-UNVERIFIED: the Link connector is not connected to hg-dev yet, so none of this has been run
 * against the real API. The routes and fields come from two sources:
 *   - https://docs.fly.io/sprites/concepts/link-agent-payments.md
 *   - the HTTP client inside @stripe/link-cli 1.6.0, which those docs tell agents to point at the
 *     gateway (LINK_API_BASE_URL = gateway base)
 * The open questions are listed in docs/facts/world.md.
 *
 *   GET  /payment-details                       payment methods (a read-only connection check)
 *   POST /spend_requests                        create; request_approval:true pushes to the Link app
 *   GET  /spend_requests/{id}[?include=card]    status; the card only after a human approves
 *   POST /spend_requests/{id}/cancel
 *
 * Invariants enforced here and covered by test/link.test.ts:
 *  - The agent never approves its own spend. No `approve`, `use_approval_policy` or `approval_details`
 *    field is ever sent, and the delegated routes (/create_delegated, /update_delegated) are never called.
 *    A human approves in the Link app, within 30 minutes.
 *  - The card number and CVC exist only in memory, inside useCard(). They never reach the ledger,
 *    logs, disk or summaries. VirtualCard redacts itself in JSON, string and inspect output, and is
 *    wiped when the checkout callback returns.
 *  - No Authorization header is sent. The gateway injects and refreshes the real Link token.
 *    link-cli sends a placeholder; the docs' plain-HTTP example sends nothing.
 * Link's limits: $500 per request, $500 a day, $20,000 per 30 days. A card is single-use, capped at
 * the approved amount, and expires after 12 hours. US and Canada accounts only.
 */
import { inspect } from "node:util";
import { call, GatewayError, sleep } from "../core/gateway.ts";
import { ledger } from "../core/ledger.ts";

const PROVIDER = "link";
const DEFAULT_ACTOR = "agent";
export const LINK_LIMITS = {
  perRequestUsd: 500,
  perDayUsd: 500,
  per30DaysUsd: 20_000,
  approvalWindowMs: 30 * 60_000,
  cardLifetimeMs: 12 * 60 * 60_000,
  minPurposeChars: 100,
} as const;

export type SpendStatus =
  | "created"
  | "pending_approval"
  | "requires_action"
  | "approved"
  | "denied"
  | "expired"
  | "canceled"
  | "failed"
  | "submitted"
  | "succeeded";
const WAITING: ReadonlySet<string> = new Set(["created", "pending_approval"]);
const APPROVED: ReadonlySet<string> = new Set(["approved", "submitted", "succeeded"]);
const NOT_APPROVED: ReadonlySet<string> = new Set(["denied", "expired", "canceled", "failed"]);

export interface Merchant {
  name: string;
  /** https URL of the store or product page. The human sees it when approving. */
  url: string;
}

export interface LineItem {
  name: string;
  quantity?: number;
  unitAmountUsd?: number;
  url?: string;
  description?: string;
}

export interface SpendInput {
  amountUsd: number;
  merchant: Merchant;
  /** Why the agent wants to spend this. The human reads it in the Link app. At least 100 characters. */
  purpose: string;
  lineItems?: LineItem[];
  /** Test mode: Link issues a test card and charges nothing. */
  test?: boolean;
  /** Link payment method to fund the card. Default: the wallet's default method. */
  paymentMethodId?: string;
  /** Reuse only when retrying the same logical request. Default: a fresh UUID. */
  idempotencyKey?: string;
  metadata?: Record<string, string>;
  actor?: string;
}

export interface NextAction {
  type: string | null;
  message: string | null;
  url: string | null;
  /** The request resumes by itself once the human completes the action. */
  autoResume: boolean;
}

export interface SpendRequest {
  id: string;
  status: SpendStatus | (string & {});
  amountUsd: number | null;
  currency: string | null;
  merchantName: string | null;
  merchantUrl: string | null;
  /** Link-hosted page where the human approves (the Link app also gets a push). */
  approvalUrl: string | null;
  livemode: boolean | null;
  createdAt: string | null;
  expiresAt: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  nextAction: NextAction | null;
}

export interface PaymentMethod {
  id: string;
  type: string;
  name: string;
  isDefault: boolean;
}

export interface BillingAddress {
  name: string | null;
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string | null;
}

/** What a checkout form needs. Only ever produced by VirtualCard.reveal(). */
export interface CardSecrets {
  number: string;
  cvc: string;
  expMonth: number;
  expYear: number;
  billingAddress: BillingAddress | null;
}

/** The request was refused locally (amount, purpose, merchant). Nothing was sent. */
export class SpendPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpendPolicyError";
  }
}

/** The human declined, or the request expired, was canceled or failed. */
export class SpendNotApprovedError extends Error {
  constructor(readonly request: SpendRequest) {
    super(`Spend request ${request.id} was not approved (status: ${request.status})`);
    this.name = "SpendNotApprovedError";
  }
}

/** Link needs the human to do something first (e.g. verify identity); see request.nextAction. */
export class SpendActionRequiredError extends Error {
  constructor(readonly request: SpendRequest) {
    super(
      `Spend request ${request.id} needs action from the human: ${request.nextAction?.message ?? request.nextAction?.type ?? "see the Link app"}`,
    );
    this.name = "SpendActionRequiredError";
  }
}

/** Nobody approved within the wait window (Link allows 30 minutes). */
export class ApprovalTimeoutError extends Error {
  constructor(
    readonly id: string,
    readonly lastStatus: string,
    readonly waitedMs: number,
  ) {
    super(`No approval for spend request ${id} after ${Math.round(waitedMs / 1000)} s (status: ${lastStatus})`);
    this.name = "ApprovalTimeoutError";
  }
}

/** Link refused a duplicate of a request that already exists; resume `existing` instead. */
export class DuplicateSpendError extends Error {
  constructor(readonly existing: SpendRequest) {
    super(`A matching spend request already exists: ${existing.id} (status: ${existing.status})`);
    this.name = "DuplicateSpendError";
  }
}

/** No card to collect: the request is not approved, or the card was not issued. */
export class CardUnavailableError extends Error {
  constructor(readonly request: SpendRequest) {
    super(`No card for spend request ${request.id} (status: ${request.status})`);
    this.name = "CardUnavailableError";
  }
}

/**
 * A single-use virtual card held only in memory. The number and CVC live in private fields.
 * JSON.stringify, String() and console.log all print the redacted form (brand and last 4, the same
 * fields link-cli shows). reveal() is the only way to read the secrets, and it stops working once
 * useCard() wipes the card.
 */
export class VirtualCard {
  readonly spendRequestId: string;
  readonly brand: string;
  readonly last4: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly validUntil: string | null;
  #number: string;
  #cvc: string;
  #billing: BillingAddress | null;

  constructor(spendRequestId: string, raw: RawCard) {
    this.spendRequestId = spendRequestId;
    this.#number = String(raw.number ?? "");
    this.#cvc = String(raw.cvc ?? "");
    this.brand = String(raw.brand ?? "card");
    this.last4 = this.#number.slice(-4);
    this.expMonth = Number(raw.exp_month ?? 0);
    this.expYear = Number(raw.exp_year ?? 0);
    this.validUntil = isoTime(raw.valid_until);
    this.#billing = raw.billing_address ? toAddress(raw.billing_address) : null;
  }

  /** For the checkout form only. Never log, persist or summarize the result. */
  reveal(): CardSecrets {
    if (!this.#number) throw new Error(`The card for ${this.spendRequestId} has been wiped`);
    return { number: this.#number, cvc: this.#cvc, expMonth: this.expMonth, expYear: this.expYear, billingAddress: this.#billing };
  }

  get wiped(): boolean {
    return this.#number === "";
  }

  wipe(): void {
    this.#number = "";
    this.#cvc = "";
    this.#billing = null;
  }

  toString(): string {
    return `${this.brand} ••••${this.last4}`;
  }

  toJSON(): Record<string, unknown> {
    return {
      spendRequestId: this.spendRequestId,
      brand: this.brand,
      last4: this.last4,
      expMonth: this.expMonth,
      expYear: this.expYear,
      validUntil: this.validUntil,
      redacted: true,
    };
  }

  [inspect.custom](): string {
    return `VirtualCard(${this.toString()}, redacted)`;
  }
}

// ---------------------------------------------------------------------------------------------
// Raw Link shapes (from @stripe/link-cli 1.6.0)
// ---------------------------------------------------------------------------------------------

interface RawCard {
  number?: string;
  cvc?: string;
  brand?: string;
  exp_month?: number;
  exp_year?: number;
  valid_until?: string | number | null;
  billing_address?: RawAddress | null;
}
interface RawAddress {
  name?: string | null;
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
  country?: string | null;
}
interface RawSpendRequest {
  id: string;
  status: string;
  amount?: number | null;
  currency?: string | null;
  merchant_name?: string | null;
  merchant_url?: string | null;
  approval_url?: string | null;
  livemode?: boolean | null;
  created_at?: string | null;
  expires_at?: number | string | null;
  card_brand?: string | null;
  card_last4?: string | null;
  status_details?: {
    requires_action?: {
      next_action?: { type?: string; display_message?: string; action_url?: string; resolution?: string } | null;
    } | null;
  } | null;
  card?: RawCard | null;
}

// ---------------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------------

/** Read-only connection check: the wallet's payment methods (no card numbers are returned). */
export async function listPaymentMethods(opts: { actor?: string } = {}): Promise<PaymentMethod[]> {
  const r = await call<{ payment_details?: Array<Record<string, unknown>> }>(PROVIDER, "/payment-details", {
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: "link payment methods",
    summarize: (p) => {
      const list = (p as { payment_details?: Array<{ is_default?: boolean }> }).payment_details ?? [];
      return `Link wallet has ${list.length} payment method(s)${list.some((m) => m.is_default) ? ", one is default" : ""}`;
    },
  });
  return (r.data.payment_details ?? []).map((m) => ({
    id: String(m.id ?? ""),
    type: String(m.type ?? ""),
    name: String(m.name ?? ""),
    isDefault: m.is_default === true,
  }));
}

/**
 * Ask the human to approve a one-time card for one purchase. Link pushes the request to the Link
 * app. Resolves with status "pending_approval" (or "requires_action"). Nothing is spent yet.
 */
export async function requestSpend(input: SpendInput): Promise<SpendRequest> {
  const actor = input.actor ?? DEFAULT_ACTOR;
  const body = spendBody(input);
  const what = `${usd(body.amount)} at ${input.merchant.name.trim()}${input.test ? " (test mode)" : ""}`;
  let raw: RawSpendRequest;
  try {
    const r = await call<RawSpendRequest>(PROVIDER, "/spend_requests", {
      method: "POST",
      json: body,
      retries: 0, // a retried create could put a second request on the human's phone
      actor,
      label: "link create spend request",
      summarize: (p) => `Spend request ${(p as RawSpendRequest).id} for ${what} → ${(p as RawSpendRequest).status}`,
    });
    raw = r.data;
  } catch (err) {
    const existing = duplicateOf(err);
    if (existing) throw new DuplicateSpendError(existing);
    throw err;
  }
  const request = toSpendRequest(raw);
  ledger().record({
    kind: "payment",
    actor,
    provider: PROVIDER,
    summary: `Asked the human to approve ${what}; only a tap in the Link app can approve it (${request.id})`,
    data: {
      spendRequestId: request.id,
      status: request.status,
      amountUsd: body.amount / 100,
      merchant: input.merchant.name.trim(),
      merchantUrl: input.merchant.url,
      test: input.test === true,
    },
  });
  return request;
}

/** Current state of a spend request (never includes the card). null if Link has no such request. */
export async function getSpendRequest(id: string, opts: { actor?: string } = {}): Promise<SpendRequest | null> {
  const r = await call<RawSpendRequest>(PROVIDER, `/spend_requests/${spendId(id)}`, {
    allowStatus: [404],
    actor: opts.actor ?? DEFAULT_ACTOR,
    label: `link spend request ${id}`,
    summarize: (p, status) => (status === 404 ? `Spend request ${id} not found` : `Spend request ${id} is ${(p as RawSpendRequest).status}`),
  });
  return r.status === 404 ? null : toSpendRequest(r.data);
}

/**
 * Poll until the human decides. Resolves once Link reports the request approved. Throws
 * SpendNotApprovedError (declined, expired, canceled or failed), SpendActionRequiredError, or
 * ApprovalTimeoutError. The agent cannot speed this up: approval happens only in the Link app.
 */
export async function waitForApproval(
  id: string,
  opts: { timeoutMs?: number; pollMs?: number; actor?: string } = {},
): Promise<SpendRequest> {
  const timeoutMs = opts.timeoutMs ?? LINK_LIMITS.approvalWindowMs;
  const pollMs = opts.pollMs ?? 5_000;
  const t0 = Date.now();
  for (;;) {
    const request = await getSpendRequest(id, opts);
    if (!request) throw new Error(`Spend request ${id} not found`);
    if (APPROVED.has(request.status)) {
      recordHuman(request, "approved", opts.actor);
      return request;
    }
    if (NOT_APPROVED.has(request.status)) {
      if (request.status === "denied") recordHuman(request, "declined", opts.actor);
      throw new SpendNotApprovedError(request);
    }
    const resumes = request.status === "requires_action" && request.nextAction?.autoResume === true;
    if (!WAITING.has(request.status) && !resumes) throw new SpendActionRequiredError(request);
    const elapsed = Date.now() - t0;
    if (elapsed >= timeoutMs) throw new ApprovalTimeoutError(id, request.status, elapsed);
    await sleep(Math.min(pollMs, timeoutMs - elapsed));
  }
}

/**
 * Collect the approved single-use card and hand it to `checkout`, in memory only. The card is
 * wiped when `checkout` returns or throws. Neither the number nor the CVC is logged, persisted,
 * summarized or returned; only brand and last 4 reach the ledger.
 */
export async function useCard<T>(
  spendRequestId: string,
  checkout: (card: VirtualCard) => Promise<T> | T,
  opts: { actor?: string } = {},
): Promise<T> {
  const actor = opts.actor ?? DEFAULT_ACTOR;
  const r = await call<RawSpendRequest>(PROVIDER, `/spend_requests/${spendId(spendRequestId)}`, {
    query: { include: "card" },
    actor,
    label: `link collect card ${spendRequestId}`,
    summarize: (p) => {
      const s = p as RawSpendRequest;
      return s.card?.number
        ? `Collected the single-use card for ${s.id} (${s.card.brand ?? "card"} ••••${String(s.card.number).slice(-4)}, kept in memory)`
        : `Spend request ${s.id} is ${s.status}; no card issued`;
    },
  });
  const raw = r.data;
  const rawCard = raw.card;
  delete raw.card; // drop the parsed response's reference to the secrets
  if (raw.status !== "approved" || !rawCard?.number) throw new CardUnavailableError(toSpendRequest(raw));
  const card = new VirtualCard(raw.id, rawCard);
  rawCard.number = "";
  rawCard.cvc = "";
  let outcome = "threw";
  try {
    const result = await checkout(card);
    outcome = "finished";
    return result;
  } finally {
    card.wipe();
    ledger().record({
      kind: "payment",
      actor,
      provider: PROVIDER,
      summary: `Checkout ${outcome} with the single-use card for ${raw.id} (${card}); the card was held in memory only and is now wiped`,
      data: { spendRequestId: raw.id, brand: card.brand, last4: card.last4, outcome },
    });
  }
}

/** Withdraw a spend request (e.g. the agent no longer needs the purchase). */
export async function cancelSpend(id: string, opts: { actor?: string } = {}): Promise<SpendRequest> {
  const actor = opts.actor ?? DEFAULT_ACTOR;
  const r = await call<RawSpendRequest>(PROVIDER, `/spend_requests/${spendId(id)}/cancel`, {
    method: "POST",
    retries: 1,
    actor,
    label: `link cancel ${id}`,
    summarize: (p) => `Spend request ${id} canceled → ${(p as RawSpendRequest).status}`,
  });
  const request = toSpendRequest(r.data);
  ledger().record({
    kind: "payment",
    actor,
    provider: PROVIDER,
    summary: `Canceled spend request ${id}`,
    data: { spendRequestId: id, status: request.status },
  });
  return request;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

interface SpendBody {
  credential_type: "card";
  amount: number;
  currency: "usd";
  merchant_name: string;
  merchant_url: string;
  context: string;
  request_approval: true;
  idempotency_key: string;
  line_items?: Array<Record<string, string | number>>;
  test?: true;
  payment_details?: string;
  metadata?: Record<string, string>;
}

/** Validate and build the create body. There is deliberately no field that approves anything. */
function spendBody(input: SpendInput): SpendBody {
  const amount = Math.round(input.amountUsd * 100);
  if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0 || Math.abs(input.amountUsd * 100 - amount) > 1e-6) {
    throw new SpendPolicyError(`amountUsd must be a positive amount in whole cents; got ${input.amountUsd}`);
  }
  if (amount > LINK_LIMITS.perRequestUsd * 100) {
    throw new SpendPolicyError(`Link caps a spend request at ${usd(LINK_LIMITS.perRequestUsd * 100)}; got ${usd(amount)}`);
  }
  const purpose = input.purpose.trim();
  if (purpose.length < LINK_LIMITS.minPurposeChars) {
    throw new SpendPolicyError(
      `purpose must be at least ${LINK_LIMITS.minPurposeChars} characters (the human reads it when approving); got ${purpose.length}`,
    );
  }
  const name = input.merchant.name.trim();
  if (!name) throw new SpendPolicyError("merchant.name is required");
  let url: URL;
  try {
    url = new URL(input.merchant.url);
  } catch {
    throw new SpendPolicyError(`merchant.url is not a URL: "${input.merchant.url}"`);
  }
  if (url.protocol !== "https:") throw new SpendPolicyError(`merchant.url must be https: "${input.merchant.url}"`);
  const meta = Object.entries(input.metadata ?? {});
  if (meta.length > 50 || meta.some(([k, v]) => k.length > 40 || v.length > 500)) {
    throw new SpendPolicyError("metadata allows at most 50 keys, keys up to 40 and values up to 500 characters");
  }
  const body: SpendBody = {
    credential_type: "card",
    amount,
    currency: "usd",
    merchant_name: name,
    merchant_url: url.toString(),
    context: purpose,
    request_approval: true,
    idempotency_key: input.idempotencyKey ?? crypto.randomUUID(),
  };
  if (input.lineItems?.length) body.line_items = input.lineItems.map(lineItem);
  if (input.test) body.test = true;
  if (input.paymentMethodId) body.payment_details = input.paymentMethodId;
  if (meta.length) body.metadata = Object.fromEntries(meta);
  return body;
}

function lineItem(li: LineItem): Record<string, string | number> {
  const out: Record<string, string | number> = { name: li.name };
  if (li.quantity !== undefined) out.quantity = li.quantity;
  if (li.unitAmountUsd !== undefined) out.unit_amount = Math.round(li.unitAmountUsd * 100);
  if (li.url) out.url = li.url;
  if (li.description) out.description = li.description;
  return out;
}

/** Copy only non-secret fields. The card, if present, is never copied. */
function toSpendRequest(raw: RawSpendRequest): SpendRequest {
  const na = raw.status_details?.requires_action?.next_action;
  const currency = raw.currency ?? null;
  return {
    id: String(raw.id),
    status: raw.status,
    // `amount` is in minor units. It maps to dollars only for USD; a CAD request keeps amountUsd null.
    amountUsd: typeof raw.amount === "number" && (currency === null || currency === "usd") ? raw.amount / 100 : null,
    currency,
    merchantName: raw.merchant_name ?? null,
    merchantUrl: raw.merchant_url ?? null,
    approvalUrl: raw.approval_url ?? null,
    livemode: typeof raw.livemode === "boolean" ? raw.livemode : null,
    createdAt: raw.created_at ?? null,
    expiresAt: isoTime(raw.expires_at),
    cardBrand: raw.card_brand ?? null,
    cardLast4: raw.card_last4 ?? null,
    nextAction: na
      ? {
          type: na.type ?? null,
          message: na.display_message ?? null,
          url: na.action_url ?? null,
          autoResume: na.resolution === "auto_resume",
        }
      : null,
  };
}

function toAddress(a: RawAddress): BillingAddress {
  return {
    name: a.name ?? null,
    line1: a.line1 ?? null,
    line2: a.line2 ?? null,
    city: a.city ?? null,
    state: a.state ?? null,
    postalCode: a.postal_code ?? null,
    country: a.country ?? null,
  };
}

function recordHuman(request: SpendRequest, verdict: "approved" | "declined", actor = DEFAULT_ACTOR): void {
  const what = request.amountUsd !== null ? ` (${usd(Math.round(request.amountUsd * 100))}${request.merchantName ? ` at ${request.merchantName}` : ""})` : "";
  ledger().record({
    kind: "human",
    actor,
    provider: PROVIDER,
    summary: `The human ${verdict} spend request ${request.id}${what} in the Link app`,
    data: { spendRequestId: request.id, status: request.status },
  });
}

/** Link reports a duplicate request with the existing one attached (error.duplicate_spend_request). */
function duplicateOf(err: unknown): SpendRequest | null {
  if (!(err instanceof GatewayError) || !err.body) return null;
  try {
    const dup = (JSON.parse(err.body) as { error?: { duplicate_spend_request?: RawSpendRequest } }).error
      ?.duplicate_spend_request;
    return dup?.id ? toSpendRequest(dup) : null;
  } catch {
    return null;
  }
}

function isoTime(v: string | number | null | undefined): string | null {
  if (typeof v === "number") return new Date(v * 1000).toISOString();
  return v ?? null;
}

function spendId(id: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(id)) throw new Error(`Not a Link spend request id: "${id}"`);
  return id;
}

function usd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
