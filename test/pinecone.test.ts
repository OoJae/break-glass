/**
 * Unit tests for src/partners/pinecone.ts. No network: `fetch` is replaced by a fake gateway whose responses are
 * recorded from the real connector on 2026-11-29 (index host anonymised) or taken from Pinecone's OpenAPI examples.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import {
  PINECONE_API_VERSION,
  deleteRecords,
  describeIndex,
  embed,
  ensureIndex,
  fetchRecords,
  rerank,
  search,
  upsertRecords,
  type PineconeRecord,
} from "../src/partners/pinecone.ts";

// ---------- fixtures (recorded through the gateway; host anonymised) ----------
const READY_INDEX = {
  name: "hg-scratch",
  vector_type: "dense",
  metric: "cosine",
  dimension: 1024,
  status: { ready: true, state: "Ready" },
  host: "hg-scratch-abc1234.svc.aped-0000-0000.pinecone.io",
  spec: { serverless: { region: "us-east-1", cloud: "aws", read_capacity: { mode: "OnDemand", status: { state: "Ready" } } } },
  deletion_protection: "disabled",
  tags: { owner: "hacksgiving", purpose: "scratch" },
  embed: {
    model: "llama-text-embed-v2",
    field_map: { text: "text" },
    dimension: 1024,
    metric: "cosine",
    write_parameters: { truncate: "END", dimension: 1024, input_type: "passage" },
    read_parameters: { truncate: "END", dimension: 1024, input_type: "query" },
    vector_type: "dense",
  },
};
const INITIALIZING_INDEX = { ...READY_INDEX, status: { ready: false, state: "Initializing" } };
const NOT_FOUND = { error: { code: "NOT_FOUND", message: "Resource hg-scratch not found" }, status: 404 };
const SEARCH_RESPONSE = {
  usage: { embed_total_tokens: 8, read_units: 1, egress_bytes: 177 },
  result: {
    hits: [
      { _id: "probe-2", _score: 0.5617521405220032, fields: { kind: "pref", text: "Grandma prefers pecan pie over pumpkin." } },
      { _id: "probe-1", _score: 0.07771340757608414, fields: { kind: "note", text: "The turkey goes in the oven at 6am." } },
    ],
  },
  namespace: "probe",
};
const GATEWAY_403 = { error: "endpoint is not supported by the Pinecone connector" };

// ---------- fake gateway ----------
interface Seen {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Headers;
  body: string;
}
let seen: Seen[] = [];
let route: (req: Seen) => Response;
const realFetch = globalThis.fetch;
const BASE = "/v1/gateway/pinecone/conn";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const parsed = (s: Seen) => JSON.parse(s.body) as Record<string, unknown>;
const only = (method: string, path: string) => seen.filter((s) => s.method === method && s.path === path);

beforeAll(() => {
  process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "pinecone-test-"));
  process.env.GATEWAY_PINECONE_BASE = `http://gateway.test${BASE}`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const req: Seen = {
      method: init?.method ?? "GET",
      path: url.pathname.slice(BASE.length),
      search: url.searchParams,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    seen.push(req);
    return route(req);
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  seen = [];
  route = () => json(500, { error: "no route" });
});

describe("every request", () => {
  test("carries the pinned API version and no credentials", async () => {
    route = () => json(200, READY_INDEX);
    await describeIndex("hg-scratch");
    const h = seen[0]?.headers as Headers;
    expect(h.get("x-pinecone-api-version")).toBe(PINECONE_API_VERSION);
    expect(h.get("authorization")).toBeNull();
    expect(h.get("api-key")).toBeNull();
  });
  test("gateway 403s surface as errors with the gateway's message", async () => {
    route = () => json(403, GATEWAY_403);
    await expect(search("hg-scratch", "ns", { text: "q", topK: 1 })).rejects.toThrow(/not supported by the Pinecone connector/);
  });
});

describe("ensureIndex", () => {
  const spec = { model: "llama-text-embed-v2", fieldMap: { text: "text" }, pollMs: 1 } as const;

  test("returns an existing Ready index without creating anything", async () => {
    route = () => json(200, READY_INDEX);
    const idx = await ensureIndex("hg-scratch", spec);
    expect(idx).toMatchObject({ name: "hg-scratch", ready: true, created: false, dimension: 1024 });
    expect(idx.embed).toEqual({ model: "llama-text-embed-v2", fieldMap: { text: "text" } });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /indexes/hg-scratch"]);
  });

  test("creates for the model on 404, then waits until Ready", async () => {
    let describes = 0;
    route = (req) => {
      if (req.method === "POST" && req.path === "/indexes/create-for-model") return json(201, INITIALIZING_INDEX);
      describes++;
      return describes === 1 ? json(404, NOT_FOUND) : describes === 2 ? json(200, INITIALIZING_INDEX) : json(200, READY_INDEX);
    };
    const idx = await ensureIndex("hg-scratch", { ...spec, tags: { purpose: "scratch" } });
    expect(idx.created).toBe(true);
    expect(idx.ready).toBe(true);
    const create = only("POST", "/indexes/create-for-model")[0] as Seen;
    expect(parsed(create)).toEqual({
      name: "hg-scratch",
      cloud: "aws",
      region: "us-east-1",
      embed: { model: "llama-text-embed-v2", field_map: { text: "text" } },
      tags: { purpose: "scratch" },
    });
    expect(describes).toBe(3);
  });

  test("treats 409 as created by someone else and keeps waiting", async () => {
    let describes = 0;
    route = (req) =>
      req.method === "POST" ? json(409, { error: { code: "ALREADY_EXISTS" } }) : ++describes === 1 ? json(404, NOT_FOUND) : json(200, READY_INDEX);
    const idx = await ensureIndex("hg-scratch", spec);
    expect(idx.created).toBe(false);
    expect(only("POST", "/indexes/create-for-model")).toHaveLength(1); // not retried
  });

  test("refuses an existing index with a different model or text field", async () => {
    route = () => json(200, READY_INDEX);
    await expect(ensureIndex("hg-scratch", { ...spec, model: "multilingual-e5-large" })).rejects.toThrow(/multilingual-e5-large/);
    await expect(ensureIndex("hg-scratch", { ...spec, fieldMap: { text: "chunk_text" } })).rejects.toThrow(/chunk_text/);
  });

  test("validates index names locally", async () => {
    await expect(ensureIndex("Bad_Name", spec)).rejects.toThrow(RangeError);
    expect(seen).toHaveLength(0);
  });
});

describe("upsertRecords", () => {
  test("sends NDJSON in batches of at most 96 to the records path, and logs one memory row", async () => {
    route = () => new Response(null, { status: 201 });
    const records: PineconeRecord[] = Array.from({ length: 200 }, (_, i) => ({
      _id: `r-${i}`,
      text: `note ${i}`,
      kind: "note",
      n: i,
      pinned: i % 2 === 0,
      tags: ["a", "b"],
    }));
    const r = await upsertRecords("hg-scratch", "user mem", records);
    expect(r).toMatchObject({ upserted: 200, requests: 3 });
    const sent = only("POST", "/indexes/hg-scratch/records/namespaces/user%20mem/upsert");
    expect(sent).toHaveLength(3);
    expect(sent.map((s) => s.body.trim().split("\n").length).sort((a, b) => a - b)).toEqual([8, 96, 96]);
    expect(sent[0]?.headers.get("content-type")).toBe("application/x-ndjson");
    expect(JSON.parse(sent[0]?.body.split("\n")[0] ?? "")).toMatchObject({ _id: expect.stringMatching(/^r-/), text: expect.any(String) });
    const mem = ledger().recent(1, "memory")[0];
    expect(mem?.data).toMatchObject({ index: "hg-scratch", namespace: "user mem", count: 200 });
  });

  test("rejects nested or null metadata, missing text and an id field before sending", async () => {
    const bad = [
      { _id: "a", text: "t", meta: { nested: true } },
      { _id: "a", text: "t", n: null },
      { _id: "a", text: "t", nums: [1, 2] },
      { _id: "a", text: "t", n: Number.POSITIVE_INFINITY },
      { _id: "a", body: "no text field" },
      { _id: "a", id: "a", text: "t" },
      { _id: "", text: "t" },
    ];
    for (const r of bad) {
      await expect(upsertRecords("hg-scratch", "ns", [r as unknown as PineconeRecord])).rejects.toThrow();
    }
    expect(seen).toHaveLength(0);
  });
});

describe("search", () => {
  test("builds a records search with filter, fields and integrated rerank, and maps hits and usage", async () => {
    route = () => json(200, SEARCH_RESPONSE);
    const r = await search("hg-scratch", "probe", {
      text: "what pie does grandma like",
      topK: 2,
      filter: { $and: [{ kind: { $in: ["pref", "note"] } }, { run: "r1" }] },
      fields: ["text", "kind"],
      rerank: { model: "bge-reranker-v2-m3", rankFields: ["text"], topN: 1 },
    });
    const req = only("POST", "/indexes/hg-scratch/records/namespaces/probe/search")[0] as Seen;
    expect(parsed(req)).toEqual({
      query: { inputs: { text: "what pie does grandma like" }, top_k: 2, filter: { $and: [{ kind: { $in: ["pref", "note"] } }, { run: "r1" }] } },
      fields: ["text", "kind"],
      rerank: { model: "bge-reranker-v2-m3", rank_fields: ["text"], top_n: 1 },
    });
    expect(r.hits[0]).toEqual({ id: "probe-2", score: 0.5617521405220032, fields: { kind: "pref", text: "Grandma prefers pecan pie over pumpkin." } });
    expect(r.usage).toEqual({ readUnits: 1, embedTokens: 8, rerankUnits: 0 });
  });

  test("validates topK and text locally", async () => {
    await expect(search("hg-scratch", "ns", { text: "  ", topK: 1 })).rejects.toThrow(RangeError);
    await expect(search("hg-scratch", "ns", { text: "q", topK: 0 })).rejects.toThrow(RangeError);
    expect(seen).toHaveLength(0);
  });
});

describe("vectors API by index name", () => {
  test("fetch uses repeated ids and returns stored fields only", async () => {
    route = () =>
      json(200, {
        vectors: { "probe-1": { id: "probe-1", values: [0.1, 0.2], metadata: { kind: "note", text: "The turkey goes in the oven at 6am." } } },
        namespace: "probe",
        usage: { readUnits: 1 },
      });
    const r = await fetchRecords("hg-scratch", "probe", ["probe-1", "missing"]);
    const req = seen[0] as Seen;
    expect(req.path).toBe("/indexes/hg-scratch/vectors/fetch");
    expect(req.search.getAll("ids")).toEqual(["probe-1", "missing"]);
    expect(req.search.get("namespace")).toBe("probe");
    expect([...r.records.keys()]).toEqual(["probe-1"]);
    expect(r.records.get("probe-1")).toEqual({ kind: "note", text: "The turkey goes in the oven at 6am." });
  });

  test("delete posts ids and namespace", async () => {
    route = () => json(200, {});
    await deleteRecords("hg-scratch", "probe", ["a", "b"]);
    expect(parsed(seen[0] as Seen)).toEqual({ ids: ["a", "b"], namespace: "probe" });
    expect(seen[0]?.path).toBe("/indexes/hg-scratch/vectors/delete");
  });
});

describe("inference", () => {
  test("embed batches 96 inputs per request and sends input_type", async () => {
    route = (req) => {
      const inputs = parsed(req).inputs as unknown[];
      return json(200, {
        model: "llama-text-embed-v2",
        vector_type: "dense",
        data: inputs.map(() => ({ vector_type: "dense", values: [0.1, 0.2, 0.3] })),
        usage: { total_tokens: inputs.length * 3 },
      });
    };
    const r = await embed(Array.from({ length: 100 }, (_, i) => `text ${i}`), { inputType: "query" });
    expect(r).toMatchObject({ requests: 2, dimension: 3, totalTokens: 300, model: "llama-text-embed-v2" });
    expect(r.vectors).toHaveLength(100);
    const first = parsed(seen[0] as Seen);
    expect(first).toMatchObject({ model: "llama-text-embed-v2", parameters: { input_type: "query", truncate: "END" } });
    expect((first.inputs as unknown[]).length).toBe(96);
    expect(seen.every((s) => s.path === "/embed")).toBe(true);
  });

  test("rerank sends strings as {text} and maps results back to the documents passed", async () => {
    // Shape from Pinecone's inference OpenAPI (RerankResult).
    route = () => json(200, { model: "bge-reranker-v2-m3", data: [{ index: 2, score: 0.91 }, { index: 0, score: 0.12 }], usage: { rerank_units: 1 } });
    const docs = ["Turkey at 6am.", "Gravy is in the fridge.", "Grandma prefers pecan pie."];
    const r = await rerank("what pie does grandma like", docs, { topN: 2 });
    const body = parsed(seen[0] as Seen);
    expect(seen[0]?.path).toBe("/rerank");
    expect(body).toEqual({
      model: "bge-reranker-v2-m3",
      query: "what pie does grandma like",
      documents: docs.map((text) => ({ text })),
      return_documents: false,
      top_n: 2,
    });
    expect(r.results.map((x) => x.document)).toEqual(["Grandma prefers pecan pie.", "Turkey at 6am."]);
    expect(r.rerankUnits).toBe(1);
  });

  test("rerank of nothing makes no request (and spends no rerank quota)", async () => {
    expect((await rerank("q", [])).results).toEqual([]);
    expect(seen).toHaveLength(0);
  });
});

describe("gateway discovery", () => {
  test("parallel first calls share one /v1/gateway/list fetch, and a search after a timeout is retried when asked", async () => {
    // A fresh process, so core/gateway.ts's discovery cache is empty (the state right after a desk restart).
    const script = `
      let lists = 0;
      let searches = 0;
      globalThis.fetch = async (input, init) => {
        const url = String(typeof input === "string" ? input : input.url);
        const reply = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
        if (url.endsWith("/v1/gateway/list")) {
          lists++;
          await Bun.sleep(50);
          return reply({ available: [], connections: [{ id: "c1", provider: "pinecone", gateway_base_url: "http://gateway.test/v1/gateway/pinecone/c1" }] });
        }
        if (++searches === 6) {
          // The 6th search stalls past its 200 ms timeout; with retryNetwork the same search is sent once more.
          await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));
        }
        return reply({ result: { hits: [] }, usage: { read_units: 1 } });
      };
      const { search } = await import(${JSON.stringify(join(import.meta.dir, "../src/partners/pinecone.ts"))});
      await Promise.all(Array.from({ length: 5 }, () => search("bg-city-dense", "demo", { text: "q", topK: 1 })));
      const retried = await search("bg-city-dense", "demo", { text: "q", topK: 1 }, { timeoutMs: 200, retries: 1, retryNetwork: true }).then(() => "answered", (e) => e.message);
      console.log(JSON.stringify({ lists, searches, retried }));
    `;
    const p = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, GATEWAY_PINECONE_BASE: "", AGENT_HOME: mkdtempSync(join(tmpdir(), "pinecone-discover-")) }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect([await p.exited, err.trim().split("\n").at(-1) ?? ""]).toEqual([0, ""]);
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ lists: 1, searches: 7, retried: "answered" });
  });
});
