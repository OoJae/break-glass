/**
 * Box partner module against Box API v2 response shapes. No network: fetch is replaced by a
 * fixture router, and the gateway base comes from GATEWAY_BOX_BASE.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayError } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import {
  BoxLimitError,
  BoxRouteRefusedError,
  BoxStaleWriteError,
  changedSince,
  downloadText,
  ensureFolderPath,
  listVersions,
  me,
  moveFile,
  parseMarkdown,
  readJson,
  resetBoxCache,
  toMarkdown,
  UPLOAD_LIMIT_BYTES,
  uploadText,
  writeMarkdown,
} from "../src/partners/box.ts";

process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "box-test-"));
process.env.GATEWAY_BOX_BASE = "https://gateway.test/v1/gateway/box/conn";

// --- fixture router ------------------------------------------------------------------------------
type Seen = {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  form: Array<[string, FormDataEntryValue]> | null;
};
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
    const multipart = (req.headers.get("content-type") ?? "").startsWith("multipart/form-data");
    const seen: Seen = {
      method: req.method,
      url: new URL(req.url),
      headers: req.headers,
      body: multipart ? "" : await req.clone().text(),
      form: multipart ? [...(await req.clone().formData()).entries()] : null,
    };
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

// --- Box-shaped fixtures -------------------------------------------------------------------------
const AGENT = { type: "user", id: "1001", name: "Hacksgiving Agent", login: "agent@example.com" };
const PHONE_USER = { type: "user", id: "2002", name: "Jae", login: "jae@example.com" };
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const folder = (id: string, name: string) => ({ type: "folder", id, name, etag: "0", sequence_id: "0" });
function file(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    type: "file",
    id,
    name,
    etag: "1",
    sha1: "aaaa",
    size: 12,
    file_version: { type: "file_version", id: `${id}0`, sha1: "aaaa" },
    modified_at: "2026-11-29T10:00:00-08:00",
    modified_by: AGENT,
    parent: { type: "folder", id: "101" },
    version_number: "1",
    ...extra,
  };
}
const listing = (...entries: unknown[]) => json({ total_count: entries.length, entries, offset: 0, limit: 1000 });
/** An upload handler that answers like Box: the new file, with the SHA-1 of what was sent. */
const uploaded = (id: string, version: string) => async (req: Request) => {
  const form = await req.formData();
  const attrs = JSON.parse(String(form.get("attributes"))) as { name: string };
  const text = await (form.get("file") as File).text();
  return json(
    { total_count: 1, entries: [file(id, attrs.name, { sha1: sha1(text), size: text.length, version_number: version, file_version: { id: `${id}${version}`, sha1: sha1(text) } })] },
    201,
  );
};
const errorBody = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json({ type: "error", status, code, message: code.replaceAll("_", " "), ...extra }, status);

describe("account and folders", () => {
  test("me() reads the connector's Box user once", async () => {
    on("GET", /\/2\.0\/users\/me\?/, () => json({ ...AGENT, space_amount: 10737418240, space_used: 1048576, max_upload_size: 262144000 }));
    const u = await me();
    expect(u).toEqual({ id: "1001", name: "Hacksgiving Agent", login: "agent@example.com", spaceUsed: 1048576, spaceAmount: 10737418240, maxUploadSize: 262144000 });
    await me();
    expect(requests).toHaveLength(1);
    expect(ledger().recent(1, "call")[0]?.summary).toBe("Box account ok (user 1001, 1.0 MiB of 10.0 GiB used)");
  });

  test("ensureFolderPath creates missing segments under root 0 and caches the ids", async () => {
    on("GET", /\/2\.0\/folders\/0\/items\?/, () => listing(folder("55", "Photos")));
    on("GET", /\/2\.0\/folders\/100\/items\?/, () => listing());
    let made = 100;
    on("POST", /\/2\.0\/folders\?/, () => json(folder(String(made++), "x"), 201));

    expect(await ensureFolderPath("Agent/Inbox")).toBe("101");
    const posts = requests.filter((r) => r.method === "POST").map((r) => JSON.parse(r.body));
    expect(posts).toEqual([
      { name: "Agent", parent: { id: "0" } },
      { name: "Inbox", parent: { id: "100" } },
    ]);

    requests.length = 0;
    expect(await ensureFolderPath("/Agent/Inbox/")).toBe("101");
    expect(requests).toHaveLength(0);
    expect(await ensureFolderPath("Agent/Outbox")).toBe("102");
    expect(requests.map((r) => `${r.method} ${r.url.pathname.replace(/.*\/conn/, "")}`)).toEqual([
      "GET /2.0/folders/100/items",
      "POST /2.0/folders",
    ]);
  });

  test("a folder-create race (409 item_name_in_use) resolves to the existing folder", async () => {
    resetBoxCache();
    on("GET", /\/2\.0\/folders\/0\/items\?/, () => listing());
    on("POST", /\/2\.0\/folders\?/, () =>
      errorBody(409, "item_name_in_use", { context_info: { conflicts: [folder("100", "Agent")] } }),
    );
    expect(await ensureFolderPath("Agent")).toBe("100");
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1); // a 409 is not retried
  });

  test("rejects names Box would refuse", async () => {
    await expect(ensureFolderPath("Agent/../etc")).rejects.toThrow("Not a valid Box item name");
    await expect(ensureFolderPath("Agent", { root: "abc" })).rejects.toThrow("Not a Box id");
  });
});

describe("uploadText", () => {
  test("a new name uploads a new file: attributes part first, SHA-1 header, ledger memory row", async () => {
    on("GET", /\/2\.0\/folders\/101\/items\?/, () => listing(file("9000", "other.md")));
    on("POST", /\/upload\/files\/content\?/, uploaded("9001", "1"));
    const content = "# Plan\n\n- buy pie\n";

    const out = await uploadText("101", "plan.md", content);
    expect(out.created).toBe(true);
    expect(out.file).toMatchObject({ id: "9001", name: "plan.md", sha1: sha1(content), versionNumber: "1" });

    const up = requests.find((r) => r.url.pathname.endsWith("/upload/files/content"))!;
    expect(up.form?.map(([k]) => k)).toEqual(["attributes", "file"]);
    expect(JSON.parse(String(up.form?.[0]?.[1]))).toEqual({ name: "plan.md", parent: { id: "101" } });
    const sent = up.form?.[1]?.[1] as File;
    expect(sent.name).toBe("plan.md");
    expect(await sent.text()).toBe(content);
    expect(sent.type).toStartWith("text/markdown");
    expect(up.headers.get("content-md5")).toBe(sha1(content));

    const mem = ledger().recent(1, "memory")[0];
    expect(mem?.summary).toBe('Created "plan.md" in Box folder 101 (v1)');
    expect(mem?.data).toMatchObject({ fileId: "9001", folderId: "101", sha1: sha1(content), created: true });
  });

  test("an existing name uploads a NEW VERSION of that file", async () => {
    on("GET", /\/2\.0\/folders\/101\/items\?/, () => listing(file("9001", "plan.md")));
    on("POST", /\/upload\/files\/9001\/content\?/, uploaded("9001", "2"));

    const out = await uploadText("101", "plan.md", "# Plan v2\n");
    expect(out.created).toBe(false);
    expect(out.file.versionNumber).toBe("2");
    const up = requests.find((r) => r.method === "POST")!;
    expect(up.url.pathname).toEndWith("/upload/files/9001/content");
    expect(JSON.parse(String(up.form?.[0]?.[1]))).toEqual({ name: "plan.md" });
  });

  test("an upload race (409 with the conflicting file) becomes a new version of it", async () => {
    on("GET", /\/2\.0\/folders\/101\/items\?/, () => listing());
    on("POST", /\/upload\/files\/content\?/, () =>
      errorBody(409, "item_name_in_use", { context_info: { conflicts: file("9002", "race.md") } }),
    );
    on("POST", /\/upload\/files\/9002\/content\?/, uploaded("9002", "2"));
    const out = await uploadText("101", "race.md", "hello");
    expect(out).toMatchObject({ created: false, file: { id: "9002", versionNumber: "2" } });
    expect(requests.filter((r) => r.url.pathname.endsWith("/upload/files/content"))).toHaveLength(1);
  });

  test("ifMatch refuses to clobber a file that changed since (412)", async () => {
    on("GET", /\/2\.0\/folders\/101\/items\?/, () => listing(file("9001", "plan.md", { etag: "7" })));
    on("POST", /\/upload\/files\/9001\/content\?/, () => errorBody(412, "precondition_failed"));
    const err = await uploadText("101", "plan.md", "agent rewrite", { ifMatch: "6" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BoxStaleWriteError);
    expect(requests.find((r) => r.method === "POST")?.headers.get("if-match")).toBe("6");
  });

  test("content over the 50 MiB connector cap is refused before any request", async () => {
    const err = await uploadText("101", "huge.txt", "x".repeat(UPLOAD_LIMIT_BYTES)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BoxLimitError);
    expect(requests).toHaveLength(0);
  });
});

describe("reading", () => {
  test("downloadText returns the stored text exactly, even when it looks like JSON", async () => {
    on("GET", /\/2\.0\/files\/9003\/content$/, () => new Response('{"pie": "pumpkin"}\n', { headers: { "content-type": "application/json" } }));
    expect(await downloadText("9003")).toBe('{"pie": "pumpkin"}\n');
    expect(await readJson<{ pie: string }>("9003")).toEqual({ pie: "pumpkin" });
  });

  test("downloadText surfaces a refused or missing file as GatewayError", async () => {
    on("GET", /\/2\.0\/files\/9004\/content$/, () => errorBody(404, "not_found"));
    const err = (await downloadText("9004").catch((e: unknown) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.status).toBe(404);
  });

  test("listVersions puts the current version first, then previous versions newest first", async () => {
    on("GET", /\/2\.0\/files\/9001\?/, () =>
      json(file("9001", "plan.md", { file_version: { id: "v3", sha1: "c3" }, sha1: "c3", modified_at: "2026-11-29T12:00:00-08:00" })),
    );
    on("GET", /\/2\.0\/files\/9001\/versions\?/, () =>
      json({
        total_count: 2,
        entries: [
          { type: "file_version", id: "v1", sha1: "c1", size: 10, modified_at: "2026-11-29T10:00:00-08:00", modified_by: AGENT },
          { type: "file_version", id: "v2", sha1: "c2", size: 11, modified_at: "2026-11-29T11:00:00-08:00", modified_by: PHONE_USER },
        ],
      }),
    );
    const h = await listVersions("9001");
    expect(h.historyAvailable).toBe(true);
    expect(h.versions.map((v) => [v.id, v.current])).toEqual([
      ["v3", true],
      ["v2", false],
      ["v1", false],
    ]);
    expect(h.versions[1]?.modifiedBy).toEqual({ id: "2002", name: "Jae" });
  });

  test("listVersions degrades to the current version when Box (not the connector) refuses history", async () => {
    on("GET", /\/2\.0\/files\/9001\?/, () => json(file("9001", "plan.md")));
    on("GET", /\/2\.0\/files\/9001\/versions\?/, () => errorBody(403, "access_denied_insufficient_permissions"));
    const h = await listVersions("9001");
    expect(h).toMatchObject({ historyAvailable: false, versions: [{ current: true }] });
  });

  test("listVersions does not hide a connector refusal", async () => {
    on("GET", /\/2\.0\/files\/9001\?/, () => json(file("9001", "plan.md")));
    on("GET", /\/2\.0\/files\/9001\/versions\?/, () => json({ error: "endpoint is not supported by the Box connector" }, 403));
    await expect(listVersions("9001")).rejects.toBeInstanceOf(GatewayError);
  });
});

describe("moveFile", () => {
  test("moves with PUT /2.0/files/{id} and a new parent", async () => {
    on("PUT", /\/2\.0\/files\/9001\?/, () => json(file("9001", "plan.md", { parent: { type: "folder", id: "103" } })));
    const moved = await moveFile("9001", "103");
    expect(moved.parentId).toBe("103");
    expect(JSON.parse(requests[0]!.body)).toEqual({ parent: { id: "103" } });
  });

  test("a route the connector does not forward becomes BoxRouteRefusedError", async () => {
    on("PUT", /\/2\.0\/files\/9001\?/, () => json({ error: "endpoint is not supported by the Box connector" }, 403));
    await expect(moveFile("9001", "103")).rejects.toBeInstanceOf(BoxRouteRefusedError);
  });
});

describe("changedSince", () => {
  test("separates human edits from the agent's own writes, even on a shared Box account", async () => {
    on("GET", /\/2\.0\/folders\/200\/items\?/, () => listing());
    on("POST", /\/upload\/files\/content\?/, async (req) => {
      const name = JSON.parse(String((await req.clone().formData()).get("attributes"))).name as string;
      return uploaded(name === "notes.md" ? "7001" : "7002", "1")(req);
    });
    await uploadText("200", "notes.md", "agent notes");
    await uploadText("200", "todo.md", "agent todo");

    const since = "2026-11-29T09:00:00-08:00";
    on("GET", /\/2\.0\/folders\/200\/items\?/, () =>
      listing(
        file("7001", "notes.md", { sha1: sha1("agent notes"), modified_at: "2026-11-29T09:30:00-08:00" }),
        file("7002", "todo.md", { sha1: sha1("todo, edited on the phone"), modified_at: "2026-11-29T09:40:00-08:00" }),
        file("7003", "idea.md", { modified_by: PHONE_USER, modified_at: "2026-11-29T09:35:00-08:00" }),
        file("7004", "old.md", { modified_at: "2026-11-29T08:00:00-08:00" }),
        folder("300", "Archive"),
      ),
    );
    const changes = await changedSince("200", since, { agentUserId: "1001" });
    expect(changes.map((c) => [c.file.name, c.by, c.reason])).toEqual([
      ["notes.md", "agent", "content matches a version the agent wrote"],
      ["idea.md", "human", "modified by Jae, not the agent's Box user"],
      ["todo.md", "human", "content differs from every version the agent wrote"],
    ]);
  });

  test("a file the agent never wrote, under the agent's own user, counts as human", async () => {
    on("GET", /\/2\.0\/folders\/201\/items\?/, () => listing(file("7100", "dropped.md", { modified_at: "2026-11-29T10:00:00Z" })));
    const [c] = await changedSince("201", "2026-11-29T09:00:00Z", { agentUserId: "1001" });
    expect(c).toMatchObject({ by: "human", reason: "the agent never wrote this file" });
    await expect(changedSince("201", "yesterday")).rejects.toThrow("not an ISO timestamp");
  });
});

describe("markdown helpers", () => {
  test("front matter round-trips and survives a phone edit (CRLF, BOM, spacing)", () => {
    const md = toMarkdown({ title: "Pie order", fields: { status: "draft", budget: 40 }, body: "Two pumpkin pies.\n" });
    expect(md).toBe("---\nstatus: draft\nbudget: 40\n---\n\n# Pie order\n\nTwo pumpkin pies.\n");
    expect(parseMarkdown(md)).toEqual({ fields: { status: "draft", budget: "40" }, title: "Pie order", body: "# Pie order\n\nTwo pumpkin pies.\n" });

    const edited = `﻿${md.replace("status: draft", "status:   approved ").replaceAll("\n", "\r\n")}`;
    expect(parseMarkdown(edited).fields.status).toBe("approved");
    expect(parseMarkdown("no front matter").fields).toEqual({});
    expect(() => toMarkdown({ fields: { "bad key": 1 }, body: "" })).toThrow("Front-matter key");
  });

  test("writeMarkdown re-resolves a folder a human deleted and recreated", async () => {
    resetBoxCache();
    on("GET", /\/2\.0\/folders\/0\/items\?/, () => listing(folder("100", "Agent")));
    on("GET", /\/2\.0\/folders\/100\/items\?/, () => listing(folder("104", "Memory")));
    on("GET", /\/2\.0\/folders\/104\/items\?/, () => listing());
    on("POST", /\/upload\/files\/content\?/, uploaded("9100", "1"));
    await writeMarkdown("Agent/Memory", "prefs", { fields: { tone: "brief" }, body: "Prefers short answers." });

    // The human deletes Agent/Memory and makes a new one: the cached id 104 now 404s.
    on("GET", /\/2\.0\/folders\/104\/items\?/, () => errorBody(404, "not_found"));
    on("GET", /\/2\.0\/folders\/100\/items\?/, () => listing(folder("105", "Memory")));
    on("GET", /\/2\.0\/folders\/105\/items\?/, () => listing());
    on("POST", /\/upload\/files\/content\?/, uploaded("9101", "1"));
    const out = await writeMarkdown("Agent/Memory", "prefs.md", "Prefers short answers.\n");
    expect(out.file.id).toBe("9101");
    const attrs = requests.filter((r) => r.form).map((r) => JSON.parse(String(r.form?.[0]?.[1])));
    expect(attrs.at(-1)).toEqual({ name: "prefs.md", parent: { id: "105" } });
  });
});

test("never sends an Authorization header, and ledger summaries are one human line", () => {
  expect(everyRequest.length).toBeGreaterThan(20);
  expect(everyRequest.filter((r) => r.headers.has("authorization"))).toEqual([]);
  for (const row of ledger().recent(10_000).filter((r) => r.provider === "box")) {
    expect(row.summary).not.toMatch(/^[[{]|\n/);
    expect(row.summary).not.toContain("@example.com");
  }
});
