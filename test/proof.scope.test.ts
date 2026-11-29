/**
 * I-27 for the door's own Box probe (SEC-01): bg-door probes the gateway at the PIN and at Resolve of every incident,
 * real and drill too. Each probe's ledger row must be a {family} row, so the anonymous routes (/events, /api/ledger,
 * /api/totals) never show that a family's emergency started or ended. The probe runs its real default path (no
 * gatewayGet) against a fake gateway on 127.0.0.1 that answers like the real one, and W4's real server serves the routes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { ledger, type LedgerRow } from "../src/core/ledger.ts";
import { DOOR_PROBE_ENDPOINT, probeAccess } from "../src/door/access.ts";
import { isFamilyRow, startServer } from "../src/ui/server.ts";
import type { AccessRow } from "../src/shared/contracts.ts";

const CONN = "AbCdEfGh12345678";
const REFUSED = `{"error":"sprite name must start with 'bgx-glass-'"}`;
let answer = { status: 403, body: REFUSED };
const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } }) });
const ROOT = `http://127.0.0.1:${gateway.port}/v1/gateway`;
const door = startServer({ port: 0 });
const DOOR = `http://127.0.0.1:${door.port}`;
afterAll(() => {
  gateway.stop(true);
  door.stop(true);
});

/** Run the door's probe of a real incident and return its row and every ledger row written meanwhile. */
async function probe(phase: AccessRow["phase"], root = ROOT): Promise<{ row: AccessRow; rows: LedgerRow[] }> {
  const rows: LedgerRow[] = [];
  const on = (r: LedgerRow) => void rows.push(r);
  ledger().on("row", on);
  try {
    const row = await probeAccess(null, { incident_id: "1207", caller: "door", sprite: "bg-door", phase, boxConnection: CONN }, { gatewayRoot: root });
    return { row, rows };
  } finally {
    ledger().off("row", on);
  }
}

const boxCalls = async () => ((await (await fetch(`${DOOR}/api/totals`)).json()) as Array<{ provider: string; calls: number }>).find((t) => t.provider === "box")?.calls ?? 0;
const publicHashes = async () => new Set(((await (await fetch(`${DOOR}/api/ledger?limit=2000`)).json()) as Array<{ hash: string }>).map((r) => r.hash));

describe("the door's own Box probe writes only {family} ledger rows (I-27, SEC-01)", () => {
  test("403 before and after the glass: one metered row, under data.family, absent from /api/ledger and /api/totals", async () => {
    const before = await boxCalls();
    for (const phase of ["before", "after"] as const) {
      const { row, rows } = await probe(phase);
      expect(row).toMatchObject({ caller: "door", sprite: "bg-door", phase, status: 403, body: REFUSED });
      expect(rows.map((r) => [r.kind, r.provider, r.endpoint, r.status])).toEqual([["call", "box", DOOR_PROBE_ENDPOINT, 403]]);
      expect(rows.every(isFamilyRow)).toBe(true);
      const shown = await publicHashes();
      expect(rows.filter((r) => shown.has(r.hash.slice(0, 12)))).toEqual([]);
    }
    expect(await boxCalls()).toBe(before);
  });

  test("200 and a gateway that does not answer are {family} rows too, and no row carries the answer's body", async () => {
    answer = { status: 200, body: JSON.stringify({ type: "user", id: "42", name: "Break Glass Agent", login: "agent@example.com" }) };
    try {
      const ok = await probe("during");
      expect(ok.row).toMatchObject({ status: 200, body: "Break Glass Agent" });
      expect(ok.rows.length).toBe(1);
      expect(ok.rows.every(isFamilyRow)).toBe(true);
      expect(JSON.stringify(ok.rows)).not.toContain("example.com");
    } finally {
      answer = { status: 403, body: REFUSED };
    }
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const deadRoot = `http://127.0.0.1:${closed.port}/v1/gateway`;
    closed.stop(true);
    const down = await probe("before", deadRoot);
    expect(down.row.status).toBe(0);
    expect(down.row.body).toStartWith("no answer from the gateway:");
    expect(down.rows.map((r) => [r.provider, r.status])).toEqual([["box", 0]]);
    expect(down.rows.every(isFamilyRow)).toBe(true);
  });

  test("an anonymous /events stream never gets the probe's row", async () => {
    const abort = new AbortController();
    const res = await fetch(`${DOOR}/events`, { signal: abort.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 5_000;
      while (!text.includes(needle)) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`no ${needle} on /events within 5 s`);
        const chunk = await Promise.race([reader.read(), Bun.sleep(left).then(() => null)]);
        if (!chunk || chunk.done) throw new Error("/events closed");
        text += decoder.decode(chunk.value, { stream: true });
      }
    };
    try {
      await readUntil("event: hello");
      const { rows } = await probe("before");
      // a public row written after the probe: once it has streamed, the probe's row would have streamed before it
      const sentinel = `sentinel ${crypto.randomUUID()}`;
      ledger().record({ kind: "system", actor: "test", summary: sentinel, data: { public: {} } });
      await readUntil(sentinel);
      expect(rows.length).toBe(1);
      expect(text).not.toContain(rows[0]!.hash.slice(0, 12));
      expect(text).not.toContain(DOOR_PROBE_ENDPOINT);
    } finally {
      abort.abort();
    }
  });
});
