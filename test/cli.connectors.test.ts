import { describe, expect, test } from "bun:test";
import { CONNECTOR_KEYS, CONNECTOR_POLICIES, connectorPatch } from "../src/cli/connectors.ts";
import { main } from "../src/cli/main.ts";
import { adminCallAllowed, type SpritesRequest, type SpritesTransport } from "../src/shared/contracts.ts";
import { memIo } from "./fixtures/cli/fakes.ts";

const ID = "y99oJRq6MNTBCXYLB8Y-Ow";

/** A transport with the admin guard W1's transports run, and the gateway's MEASURED replace-not-merge PATCH. */
function adminTransport(env: Record<string, string>) {
  const sent: SpritesRequest[] = [];
  const stored = new Map<string, unknown>([[ID, { allow_all: true }]]);
  const transport: SpritesTransport = {
    kind: "cli",
    async request(req) {
      const ok = adminCallAllowed("cli", req.method, req.path, { mode: env.BG_MODE === "prod" ? "prod" : "dev", approved: env.BG_APPROVED_ADMIN === "1" });
      if (!ok.ok) throw new Error(`refused: ${ok.reason}`);
      sent.push(req);
      stored.set(req.path.split("/").pop()!, (req.json as { access_policy: unknown }).access_policy);
      return { status: 200, headers: {}, body: new TextEncoder().encode("{}") };
    },
  };
  return { transport, sent, stored };
}

describe("connector PATCHes (user-run)", () => {
  test("every PATCH sends the complete policy from the table, with a restriction and never allow_all", () => {
    for (const key of CONNECTOR_KEYS) {
      const req = connectorPatch(key, ID);
      expect(req).toMatchObject({ method: "PATCH", path: `/v1/oauth/connections/${ID}` });
      expect(req.json.access_policy).toEqual(CONNECTOR_POLICIES[key]);
      expect(Object.keys(req.json.access_policy).length).toBeGreaterThan(0);
      expect(JSON.stringify(req.json)).not.toContain("allow_all");
    }
    expect(connectorPatch("box", ID).json.access_policy).toEqual({ name_prefix: "bgx-glass-" });
    expect(connectorPatch("anthropic", ID).json.access_policy).toEqual({ sprite_labels: ["bg-desk"] });
    expect(() => connectorPatch("box", "bad id!")).toThrow("not a connection id");
  });

  test("the stored policy after a PATCH is exactly what was sent (PATCH replaces; MEASURED)", async () => {
    const env = { BG_MODE: "prod", BG_APPROVED_ADMIN: "1" };
    const t = adminTransport(env);
    const io = memIo(env, { transport: t.transport });
    expect(await main(["connectors", "--patch", "pushover", "--id", ID], io)).toBe(0);
    expect(t.stored.get(ID)).toEqual({ name_prefix: "bg-door" });
    expect(io.lines.join("\n")).toContain('sent the whole policy {"name_prefix":"bg-door"}');
  });

  test("refused without the user's approval or outside prod, before anything is sent", async () => {
    for (const env of [{ BG_MODE: "prod" }, { BG_MODE: "dev", BG_APPROVED_ADMIN: "1" }] as Array<Record<string, string>>) {
      const t = adminTransport(env);
      const io = memIo(env, { transport: t.transport });
      expect(await main(["connectors", "--patch", "box", "--id", ID], io)).toBe(1);
      expect(io.errors.join("\n")).toContain("prod mode and the user's approval only");
      expect(t.sent).toEqual([]);
    }
  });

  test("without --patch it only prints the table", async () => {
    const io = memIo({}, {});
    expect(await main(["connectors"], io)).toBe(0);
    expect(io.lines[0]).toContain('anthropic   {"sprite_labels":["bg-desk"]}');
  });
});
