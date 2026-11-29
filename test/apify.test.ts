/**
 * Apify partner module against recorded response shapes. No network: fetch is replaced by a fixture
 * router, and the gateway base comes from GATEWAY_APIFY_BASE.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayError } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import {
  ApifyCapsError,
  ApifyRunError,
  ApifyWaitTimeoutError,
  datasetItems,
  runAndCollect,
  settleRunCost,
  startRun,
  storeSearch,
  waitForRun,
} from "../src/partners/apify.ts";

process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "apify-test-"));
process.env.GATEWAY_APIFY_BASE = "https://gateway.test/v1/gateway/apify/conn";

// --- fixture router ------------------------------------------------------------------------------
type Seen = { method: string; url: URL; headers: Headers; body: string };
type Handler = (req: Request) => Response | Promise<Response>;
const routes: Array<{ method: string; match: RegExp; handler: Handler }> = [];
const requests: Seen[] = [];
const everyRequest: Seen[] = [];
const realFetch = globalThis.fetch;
const on = (method: string, match: RegExp, handler: Handler) => routes.unshift({ method, match, handler });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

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

// --- fixtures (shapes as returned by the live gateway on 2026-11-29) ---------------------------------
function run(id: string, status: string, usageTotalUsd = 0.0012) {
  return {
    data: {
      id,
      actId: "aYG0l9s7dbB7j3gbS",
      status,
      statusMessage: status === "FAILED" ? "The Actor process exited with code 1" : null,
      startedAt: "2026-11-29T10:00:00.000Z",
      finishedAt: status === "RUNNING" || status === "READY" ? null : "2026-11-29T10:00:14.000Z",
      defaultDatasetId: "DS123",
      defaultKeyValueStoreId: "KV123",
      stats: { runTimeSecs: 14.2, computeUnits: 0.0039 },
      usageTotalUsd,
      options: { memoryMbytes: 1024, timeoutSecs: 120 },
    },
  };
}
const storeItem = {
  id: "aYG0l9s7dbB7j3gbS",
  title: "Website Content Crawler",
  name: "website-content-crawler",
  username: "apify",
  description: "Crawl websites and extract text content to feed AI models.",
  isVerified: true,
  currentPricingInfo: { pricingModel: "FREE" },
  stats: { totalUsers30Days: 11945, actorReviewRating: 4.592 },
  url: "https://apify.com/apify/website-content-crawler",
};
const caps = { maxTotalChargeUsd: 0.05, timeoutSecs: 120, memoryMbytes: 1024, maxItems: 1 };
const callRowsFor = (needle: string) =>
  ledger()
    .recent(10_000, "call")
    .filter((r) => r.provider === "apify" && r.endpoint.includes(needle));

describe("storeSearch", () => {
  test("falls back to the public Store API when the gateway refuses /v2/store, and remembers that", async () => {
    on("GET", /gateway\.test\/.*\/v2\/store/, () => json({ error: "endpoint is not supported by the Apify connector" }, 403));
    on("GET", /^https:\/\/api\.apify\.com\/v2\/store\?/, () => json({ data: { total: 1, items: [storeItem] } }));

    const found = await storeSearch("website crawler", { limit: 3 });
    expect(found).toEqual([
      {
        id: "aYG0l9s7dbB7j3gbS",
        fullName: "apify/website-content-crawler",
        title: "Website Content Crawler",
        description: "Crawl websites and extract text content to feed AI models.",
        isVerified: true,
        pricingModel: "FREE",
        users30d: 11945,
        rating: 4.592,
        url: "https://apify.com/apify/website-content-crawler",
      },
    ]);
    expect(requests.map((r) => r.url.host)).toEqual(["gateway.test", "api.apify.com"]);
    expect(requests[1]?.url.searchParams.get("search")).toBe("website crawler");
    expect(requests[1]?.url.searchParams.get("limit")).toBe("3");

    await storeSearch("rag web browser");
    expect(requests.map((r) => r.url.host)).toEqual(["gateway.test", "api.apify.com", "api.apify.com"]);
    const last = ledger().recent(1, "call")[0];
    expect(last?.summary).toBe('Apify Store: 1 Actor(s) for "rag web browser"; top: apify/website-content-crawler (FREE)');
  });
});

describe("startRun", () => {
  test("sends the caps as query parameters and the input as JSON", async () => {
    on("POST", /\/v2\/actors\/apify~website-content-crawler\/runs\?/, () => json(run("RUNS", "READY"), 201));
    const input = { startUrls: [{ url: "https://example.com" }], crawlerType: "cheerio", maxCrawlPages: 1 };
    const started = await startRun("apify/website-content-crawler", input, caps);

    expect(started).toMatchObject({ id: "RUNS", status: "READY", defaultDatasetId: "DS123", memoryMbytes: 1024 });
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(Object.fromEntries(req.url.searchParams)).toEqual({
      timeout: "120",
      memory: "1024",
      maxItems: "1",
      maxTotalChargeUsd: "0.05",
    });
    expect(JSON.parse(req.body)).toEqual(input);
    expect(req.headers.get("content-type")).toBe("application/json");
  });

  test("refuses missing, malformed or excessive caps before sending anything", async () => {
    const bad = [
      { ...caps, maxTotalChargeUsd: 5 },
      { ...caps, maxTotalChargeUsd: 0 },
      { ...caps, timeoutSecs: 0 },
      { ...caps, timeoutSecs: 1.5 },
      { ...caps, memoryMbytes: 1000 },
      { ...caps, maxItems: -1 },
    ];
    for (const c of bad) {
      await expect(startRun("apify/website-content-crawler", {}, c)).rejects.toBeInstanceOf(ApifyCapsError);
    }
    await expect(startRun("not a valid id!", {}, caps)).rejects.toThrow("Not an Apify Actor id");
    expect(requests).toHaveLength(0);
  });

  test("does not retry a failed start, since a retry could start a second paid run", async () => {
    on("POST", /\/runs\?/, () => json({ error: "bad gateway" }, 502));
    await expect(startRun("apify/website-content-crawler", {}, caps)).rejects.toBeInstanceOf(GatewayError);
    expect(requests).toHaveLength(1);
  });
});

describe("waitForRun", () => {
  test("long-polls until SUCCEEDED and books the run's cost exactly once", async () => {
    let polls = 0;
    on("GET", /\/v2\/actor-runs\/RUNOK\?/, () => json(run("RUNOK", ++polls < 2 ? "RUNNING" : "SUCCEEDED")));

    const done = await waitForRun("RUNOK", { pollMs: 1, timeoutMs: 120_000 });
    expect(done).toMatchObject({ id: "RUNOK", status: "SUCCEEDED", usageTotalUsd: 0.0012, computeUnits: 0.0039 });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url.searchParams.get("waitForFinish")).toBe("60");

    await waitForRun("RUNOK", { pollMs: 1, timeoutMs: 120_000 }); // already finished: no second charge
    const costs = callRowsFor("RUNOK").map((r) => r.costUsd);
    expect(costs).toEqual([0, 0.0012, 0]);
    expect(callRowsFor("RUNOK")[1]?.summary).toBe("Apify run RUNOK SUCCEEDED after 14.2 s · 0.0039 CU · $0.0012");
  });

  for (const status of ["FAILED", "TIMED-OUT", "ABORTED"] as const) {
    test(`throws ApifyRunError on ${status}, keeping the run and its cost`, async () => {
      const id = `RUN-${status}`;
      on("GET", new RegExp(`/v2/actor-runs/${id}\\?`), () => json(run(id, status, 0.0031)));
      const err = (await waitForRun(id, { pollMs: 1, timeoutMs: 10_000 }).catch((e: unknown) => e)) as ApifyRunError;
      expect(err).toBeInstanceOf(ApifyRunError);
      expect(err.status).toBe(status);
      expect(err.run.usageTotalUsd).toBe(0.0031);
      expect(callRowsFor(id).at(-1)?.costUsd).toBe(0.0031);
    });
  }

  test("gives up with ApifyWaitTimeoutError and says the run cannot be aborted", async () => {
    on("GET", /\/v2\/actor-runs\/RUNSLOW\?/, () => json(run("RUNSLOW", "RUNNING")));
    const err = (await waitForRun("RUNSLOW", { pollMs: 5, timeoutMs: 40 }).catch((e: unknown) => e)) as ApifyWaitTimeoutError;
    expect(err).toBeInstanceOf(ApifyWaitTimeoutError);
    expect(err.lastStatus).toBe("RUNNING");
    expect(err.message).toContain("cannot abort");
    expect(callRowsFor("RUNSLOW").every((r) => r.costUsd === 0)).toBe(true);
  });
});

describe("cost settlement", () => {
  test("settleRunCost books the difference once Apify's usage settles, and nothing after that", async () => {
    let usage = 0.0012;
    on("GET", /\/v2\/actor-runs\/RUNSET(\?|$)/, () => json(run("RUNSET", "SUCCEEDED", usage)));
    await waitForRun("RUNSET", { pollMs: 1, timeoutMs: 120_000 });
    usage = 0.0016; // measured: the figure at the end of a run was 12–38% low
    const s = await settleRunCost("RUNSET");
    expect(s).toMatchObject({ runId: "RUNSET", status: "SUCCEEDED", previousUsd: 0.0012, finalUsd: 0.0016 });
    expect(s.adjustmentUsd).toBeCloseTo(0.0004, 10);
    expect((await settleRunCost("RUNSET")).adjustmentUsd).toBe(0);

    const rows = callRowsFor("RUNSET");
    expect(rows.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(0.0016, 10);
    expect(rows.at(-2)?.summary).toBe("Settled Apify run RUNSET at $0.0016 (+$0.0004 vs booked)");
  });

  test("a dip of usageTotalUsd below its own per-item breakdown is not booked low", async () => {
    // Shape seen live 10 s after run wdaXEtXEwhpZ5aagt ended: total $0.0000685, items summing to $0.00045.
    const dipped = run("RUNDIP", "SUCCEEDED", 0.0000685);
    on("GET", /\/v2\/actor-runs\/RUNDIP\?/, () =>
      json({ data: { ...dipped.data, usageUsd: { ACTOR_COMPUTE_UNITS: 0.000275, KEY_VALUE_STORE_WRITES: 0.00015, DATASET_WRITES: 0.000005 } } }),
    );
    const done = await waitForRun("RUNDIP", { pollMs: 1, timeoutMs: 120_000 });
    expect(done.usageTotalUsd).toBeCloseTo(0.00043, 10);
  });
});

describe("datasetItems and runAndCollect", () => {
  const item = { url: "https://example.com/", text: "Example Domain", markdown: "# Example Domain" };

  test("reads clean JSON items with a limit", async () => {
    on("GET", /\/v2\/datasets\/DS123\/items\?/, () => json([item]));
    const items = await datasetItems("DS123", { limit: 5 });
    expect(items).toEqual([item]);
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ format: "json", clean: "true", limit: "5" });
  });

  test("start → wait → dataset, with the cost taken from the run's usage", async () => {
    on("POST", /\/v2\/actors\/apify~website-content-crawler\/runs\?/, () => json(run("RUNC", "READY"), 201));
    on("GET", /\/v2\/actor-runs\/RUNC\?/, () => json(run("RUNC", "SUCCEEDED", 0.0017)));
    on("GET", /\/v2\/datasets\/DS123\/items\?/, () => json([item]));

    const out = await runAndCollect("apify/website-content-crawler", { startUrls: [{ url: "https://example.com" }] }, caps, {
      pollMs: 1,
    });
    expect(out.run.status).toBe("SUCCEEDED");
    expect(out.items).toEqual([item]);
    expect(out.costUsd).toBe(0.0017);
    expect(out.ms).toBeGreaterThan(0);
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /v1/gateway/apify/conn/v2/actors/apify~website-content-crawler/runs",
      "GET /v1/gateway/apify/conn/v2/actor-runs/RUNC",
      "GET /v1/gateway/apify/conn/v2/datasets/DS123/items",
    ]);
    expect(requests[2]?.url.searchParams.get("limit")).toBe("1"); // defaults to caps.maxItems
  });
});

test("never sends an Authorization header, and ledger summaries are one human line", () => {
  expect(everyRequest.length).toBeGreaterThan(10);
  expect(everyRequest.filter((r) => r.headers.has("authorization"))).toEqual([]);
  for (const row of ledger().recent(10_000, "call").filter((r) => r.provider === "apify")) {
    expect(row.summary).not.toMatch(/^[[{]|\n/);
  }
});
