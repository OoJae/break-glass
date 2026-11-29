/**
 * Link Agent Payments module against the request/response shapes of @stripe/link-cli 1.6.0.
 * No network: fetch is replaced by a fixture router, and the gateway base comes from GATEWAY_LINK_BASE.
 *
 * The redaction test is the point of this file: a card number handed to the agent must never land
 * in the ledger (rows or raw SQLite bytes), in logs, on disk or in a summary.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import {
  ApprovalTimeoutError,
  cancelSpend,
  CardUnavailableError,
  DuplicateSpendError,
  getSpendRequest,
  listPaymentMethods,
  requestSpend,
  SpendActionRequiredError,
  SpendNotApprovedError,
  SpendPolicyError,
  useCard,
  VirtualCard,
  waitForApproval,
} from "../src/partners/link.ts";

const AGENT_HOME = mkdtempSync(join(tmpdir(), "link-test-"));
process.env.AGENT_HOME = AGENT_HOME;
process.env.GATEWAY_LINK_BASE = "https://gateway.test/v1/gateway/link/conn";

// --- fixture router ------------------------------------------------------------------------------
type Seen = { method: string; url: URL; headers: Headers; body: string };
type Handler = (req: Request) => Response | Promise<Response>;
const routes: Array<{ method: string; match: RegExp; handler: Handler }> = [];
const requests: Seen[] = [];
const everyRequest: Seen[] = [];
const realFetch = globalThis.fetch;
const on = (method: string, match: RegExp, handler: Handler) => routes.unshift({ method, match, handler });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const seen = { method: req.method, url: new URL(req.url), headers: req.headers, body: await req.clone().text() };
    requests.push(seen);
    everyRequest.push(seen);
    const route = routes.find((r) => r.method === req.method && r.match.test(req.url));
    return route ? route.handler(req) : json({ error: `no fixture for ${req.method} ${req.url}` }, 418);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  routes.length = 0;
  requests.length = 0;
});

// --- fixtures (field names from @stripe/link-cli 1.6.0) ----------------------------------------------
const PAN = "4000009990001984"; // Link's documented test card
const CVC = "917";
const PURPOSE =
  "Buying 'Working in Public' from press.stripe.com for the user, who asked for this book in today's session and set a 40 USD budget.";
const merchant = { name: "Stripe Press", url: "https://press.stripe.com" };
function spendRequest(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    status,
    amount: 3500,
    currency: "usd",
    credential_type: "card",
    merchant_name: "Stripe Press",
    merchant_url: "https://press.stripe.com/",
    context: PURPOSE,
    approval_url: `https://app.link.com/spend/${id}`,
    livemode: false,
    created_at: "2026-11-29T10:00:00Z",
    updated_at: "2026-11-29T10:00:00Z",
    expires_at: 1796551200, // 2026-12-06T10:00:00Z (Link sends Unix seconds)
    ...extra,
  };
}
const card = {
  number: PAN,
  cvc: CVC,
  brand: "visa",
  exp_month: 12,
  exp_year: 2027,
  valid_until: "2026-11-29T22:00:00Z",
  billing_address: { name: "Jae Doe", line1: "1 Main St", city: "Austin", state: "TX", postal_code: "78701", country: "US" },
};
const linkRows = () => ledger().recent(100_000).filter((r) => r.provider === "link");

describe("requestSpend", () => {
  test("creates a card spend request that only a human can approve", async () => {
    on("POST", /\/spend_requests$/, () => json(spendRequest("lsrq_new", "pending_approval")));
    const sr = await requestSpend({ amountUsd: 35, merchant, purpose: PURPOSE, test: true, metadata: { order: "book-1" } });

    expect(sr).toMatchObject({
      id: "lsrq_new",
      status: "pending_approval",
      amountUsd: 35,
      currency: "usd",
      merchantName: "Stripe Press",
      approvalUrl: "https://app.link.com/spend/lsrq_new",
      livemode: false,
      expiresAt: "2026-12-06T10:00:00.000Z",
    });
    const req = requests[0]!;
    expect(req.url.pathname).toBe("/v1/gateway/link/conn/spend_requests");
    const body = JSON.parse(req.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      credential_type: "card",
      amount: 3500,
      currency: "usd",
      merchant_name: "Stripe Press",
      merchant_url: "https://press.stripe.com/",
      context: PURPOSE,
      request_approval: true,
      test: true,
      metadata: { order: "book-1" },
    });
    expect(body.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    // The agent can never approve its own spend: no self-approval field is ever sent.
    for (const k of ["approve", "use_approval_policy", "approval_details"]) expect(body).not.toHaveProperty(k);

    const row = linkRows().at(-1);
    expect(row?.kind).toBe("payment");
    expect(row?.summary).toBe(
      "Asked the human to approve $35.00 at Stripe Press (test mode); only a tap in the Link app can approve it (lsrq_new)",
    );
  });

  test("refuses bad requests locally, before anything is sent", async () => {
    const cases = [
      { amountUsd: 0, merchant, purpose: PURPOSE },
      { amountUsd: 500.01, merchant, purpose: PURPOSE },
      { amountUsd: 10.005, merchant, purpose: PURPOSE },
      { amountUsd: Number.NaN, merchant, purpose: PURPOSE },
      { amountUsd: 10, merchant, purpose: "too short" },
      { amountUsd: 10, merchant: { name: "Shop", url: "http://shop.example.com" }, purpose: PURPOSE },
      { amountUsd: 10, merchant: { name: " ", url: "https://shop.example.com" }, purpose: PURPOSE },
    ];
    for (const c of cases) await expect(requestSpend(c)).rejects.toBeInstanceOf(SpendPolicyError);
    expect(requests).toHaveLength(0);
  });

  test("a duplicate request surfaces the existing one so the agent resumes it", async () => {
    on("POST", /\/spend_requests$/, () =>
      json(
        {
          error: {
            code: "spend_request_rate_limited",
            message: "A matching spend request already exists",
            duplicate_spend_request: spendRequest("lsrq_dup", "pending_approval"),
          },
        },
        400,
      ),
    );
    const err = (await requestSpend({ amountUsd: 35, merchant, purpose: PURPOSE }).catch((e: unknown) => e)) as DuplicateSpendError;
    expect(err).toBeInstanceOf(DuplicateSpendError);
    expect(err.existing.id).toBe("lsrq_dup");
    expect(requests).toHaveLength(1); // a create is never retried
  });
});

describe("getSpendRequest and waitForApproval", () => {
  test("getSpendRequest returns null for an unknown id", async () => {
    on("GET", /\/spend_requests\/lsrq_missing$/, () => json({ error: { message: "No such spend request" } }, 404));
    expect(await getSpendRequest("lsrq_missing")).toBeNull();
  });

  test("polls until the human approves, and records the human's decision", async () => {
    let n = 0;
    on("GET", /\/spend_requests\/lsrq_wait$/, () => json(spendRequest("lsrq_wait", ++n < 3 ? "pending_approval" : "approved")));
    const sr = await waitForApproval("lsrq_wait", { pollMs: 1, timeoutMs: 5_000 });
    expect(sr.status).toBe("approved");
    expect(requests).toHaveLength(3);
    expect(requests.every((r) => !r.url.searchParams.has("include"))).toBe(true);
    const human = ledger().recent(1, "human")[0];
    expect(human?.summary).toBe("The human approved spend request lsrq_wait ($35.00 at Stripe Press) in the Link app");
  });

  test("a declined request throws SpendNotApprovedError", async () => {
    on("GET", /\/spend_requests\/lsrq_no$/, () => json(spendRequest("lsrq_no", "denied")));
    const err = (await waitForApproval("lsrq_no", { pollMs: 1 }).catch((e: unknown) => e)) as SpendNotApprovedError;
    expect(err).toBeInstanceOf(SpendNotApprovedError);
    expect(err.request.status).toBe("denied");
    expect(ledger().recent(1, "human")[0]?.summary).toContain("declined spend request lsrq_no");
  });

  test("expired and canceled requests are not approvals either", async () => {
    for (const status of ["expired", "canceled", "failed"]) {
      on("GET", /\/spend_requests\/lsrq_end$/, () => json(spendRequest("lsrq_end", status)));
      await expect(waitForApproval("lsrq_end", { pollMs: 1 })).rejects.toBeInstanceOf(SpendNotApprovedError);
    }
  });

  test("requires_action stops the wait unless Link says it resumes by itself", async () => {
    const action = (resolution: string) => ({
      status_details: {
        requires_action: { next_action: { type: "identity_verification", display_message: "Verify your identity in Link", resolution } },
      },
    });
    on("GET", /\/spend_requests\/lsrq_act$/, () => json(spendRequest("lsrq_act", "requires_action", action("manual"))));
    const err = (await waitForApproval("lsrq_act", { pollMs: 1 }).catch((e: unknown) => e)) as SpendActionRequiredError;
    expect(err).toBeInstanceOf(SpendActionRequiredError);
    expect(err.message).toContain("Verify your identity in Link");

    let n = 0;
    on("GET", /\/spend_requests\/lsrq_resume$/, () =>
      json(n++ < 2 ? spendRequest("lsrq_resume", "requires_action", action("auto_resume")) : spendRequest("lsrq_resume", "approved")),
    );
    expect((await waitForApproval("lsrq_resume", { pollMs: 1 })).status).toBe("approved");
  });

  test("gives up after the timeout with ApprovalTimeoutError", async () => {
    on("GET", /\/spend_requests\/lsrq_slow$/, () => json(spendRequest("lsrq_slow", "pending_approval")));
    const err = (await waitForApproval("lsrq_slow", { pollMs: 5, timeoutMs: 30 }).catch((e: unknown) => e)) as ApprovalTimeoutError;
    expect(err).toBeInstanceOf(ApprovalTimeoutError);
    expect(err.lastStatus).toBe("pending_approval");
  });
});

describe("useCard", () => {
  test("never collects a card for a request that is not approved", async () => {
    on("GET", /\/spend_requests\/lsrq_pending\?include=card$/, () => json(spendRequest("lsrq_pending", "pending_approval")));
    let called = false;
    const err = await useCard("lsrq_pending", () => {
      called = true;
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardUnavailableError);
    expect(called).toBe(false);
  });

  test("REDACTION: the card number and CVC stay in memory; never in the ledger, logs, disk or summaries", async () => {
    on("POST", /\/spend_requests$/, () => json(spendRequest("lsrq_redact", "pending_approval")));
    on("GET", /\/spend_requests\/lsrq_redact$/, () => json(spendRequest("lsrq_redact", "approved", { card_brand: "visa", card_last4: "1984" })));
    on("GET", /\/spend_requests\/lsrq_redact\?include=card$/, () => json(spendRequest("lsrq_redact", "approved", { card })));

    const logs: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logs.push(args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" "));
      }),
    );
    let held: VirtualCard | null = null;
    try {
      const sr = await requestSpend({ amountUsd: 35, merchant, purpose: PURPOSE, test: true });
      await waitForApproval(sr.id, { pollMs: 1 });
      const order = await useCard(sr.id, (c) => {
        held = c;
        // What a checkout form receives:
        expect(c.reveal()).toMatchObject({ number: PAN, cvc: CVC, expMonth: 12, expYear: 2027 });
        expect(c.reveal().billingAddress?.postalCode).toBe("78701");
        // Every accidental way to print or serialize the card is redacted:
        console.log(c);
        console.log("card:", `${c}`, JSON.stringify({ c }));
        for (const shown of [Bun.inspect(c), String(c), JSON.stringify(c), JSON.stringify([c]), Object.keys(c).join(",")]) {
          expect(shown).not.toContain(PAN);
          expect(shown).not.toContain(CVC);
        }
        expect(JSON.parse(JSON.stringify(c))).toEqual({
          spendRequestId: "lsrq_redact",
          brand: "visa",
          last4: "1984",
          expMonth: 12,
          expYear: 2027,
          validUntil: "2026-11-29T22:00:00Z",
          redacted: true,
        });
        return "order-42";
      });
      expect(order).toBe("order-42");
    } finally {
      for (const s of spies) s.mockRestore();
    }

    // Wiped once checkout returns.
    const after = held as VirtualCard | null;
    expect(after?.wiped).toBe(true);
    expect(() => after?.reveal()).toThrow("wiped");

    // Exactly one request asked for the card, and it went to the gateway with no Authorization header.
    const cardReqs = everyRequest.filter((r) => r.url.searchParams.get("include") === "card" && r.url.pathname.endsWith("lsrq_redact"));
    expect(cardReqs).toHaveLength(1);

    // Logs: only the redacted form was printed.
    expect(logs.join("\n")).toContain("visa ••••1984");
    expect(logs.join("\n")).not.toContain(PAN);
    expect(logs.join("\n")).not.toContain(CVC);

    // Ledger rows: no PAN anywhere; no CVC in any Link row's summary, endpoint or data.
    const rows = ledger().recent(100_000);
    expect(JSON.stringify(rows)).not.toContain(PAN);
    for (const r of linkRows()) expect(`${r.summary} ${r.endpoint} ${JSON.stringify(r.data)}`).not.toMatch(new RegExp(`\\b${CVC}\\b`));
    expect(linkRows().map((r) => r.summary)).toEqual(
      expect.arrayContaining([
        "Collected the single-use card for lsrq_redact (visa ••••1984, kept in memory)",
        "Checkout finished with the single-use card for lsrq_redact (visa ••••1984); the card was held in memory only and is now wiped",
      ]),
    );

    // Disk: the raw SQLite files (db + WAL) and everything under AGENT_HOME. A canary row proves
    // the byte scan does see what the ledger writes, so "not found" means something.
    const canary = `canary-${crypto.randomUUID()}`;
    ledger().record({ kind: "system", actor: "test", summary: canary });
    const dbFile = ledger().db.filename;
    const files = new Set([dbFile, `${dbFile}-wal`, `${dbFile}-shm`, ...walk(AGENT_HOME), ...walk(dirname(dbFile))]);
    let sawCanary = false;
    for (const f of files) {
      let buf: Buffer;
      try {
        buf = readFileSync(f);
      } catch {
        continue; // e.g. no -shm file
      }
      sawCanary ||= buf.includes(canary);
      expect(buf.includes(PAN)).toBe(false);
    }
    expect(sawCanary).toBe(true);
  });

  test("the card is wiped even when checkout throws, and the failure is recorded without card data", async () => {
    on("GET", /\/spend_requests\/lsrq_boom\?include=card$/, () => json(spendRequest("lsrq_boom", "approved", { card })));
    let held: VirtualCard | null = null;
    const err = await useCard("lsrq_boom", (c) => {
      held = c;
      throw new Error("merchant form rejected the card");
    }).catch((e: unknown) => e);
    expect((err as Error).message).toBe("merchant form rejected the card");
    expect((held as VirtualCard | null)?.wiped).toBe(true);
    expect(linkRows().at(-1)?.summary).toStartWith("Checkout threw with the single-use card for lsrq_boom (visa ••••1984)");
    expect(JSON.stringify(ledger().recent(100_000))).not.toContain(PAN);
  });
});

describe("other calls", () => {
  test("listPaymentMethods reads /payment-details", async () => {
    on("GET", /\/payment-details$/, () =>
      json({ payment_details: [{ id: "csmrpd_1", type: "card", name: "Visa", is_default: true, card_details: { brand: "visa", last4: "4242" } }] }),
    );
    expect(await listPaymentMethods()).toEqual([{ id: "csmrpd_1", type: "card", name: "Visa", isDefault: true }]);
    expect(ledger().recent(1, "call")[0]?.summary).toBe("Link wallet has 1 payment method(s), one is default");
  });

  test("cancelSpend posts to /cancel", async () => {
    on("POST", /\/spend_requests\/lsrq_x\/cancel$/, () => json(spendRequest("lsrq_x", "canceled")));
    expect((await cancelSpend("lsrq_x")).status).toBe("canceled");
  });

  test("ids are validated before they reach a URL", async () => {
    await expect(getSpendRequest("../payment-details")).rejects.toThrow("Not a Link spend request id");
    expect(requests).toHaveLength(0);
  });
});

test("never sends an Authorization header and never calls a delegated (self-approval) route", () => {
  expect(everyRequest.length).toBeGreaterThan(15);
  expect(everyRequest.filter((r) => r.headers.has("authorization"))).toEqual([]);
  expect(everyRequest.filter((r) => /delegated|request_approval/.test(r.url.pathname))).toEqual([]);
  for (const r of everyRequest.filter((x) => x.body)) {
    const body = JSON.parse(r.body) as Record<string, unknown>;
    expect(body).not.toHaveProperty("approve");
    expect(body).not.toHaveProperty("use_approval_policy");
  }
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
