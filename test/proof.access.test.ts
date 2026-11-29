import { describe, expect, test } from "bun:test";
import { boxMeUrl, LAPTOP_DOOR_BODY, NO_BOX_CONNECTION, parseBoxAccess, probeAccess } from "../src/door/access.ts";
import { FIXED_COMMANDS, validateApi, validateLedgerData, ledgerData } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, sprite } from "./fixtures/cli/fakes.ts";

const NOW = () => new Date("2026-11-29T08:00:00.000Z");
const CONN = "AbCdEfGh12345678";
const NO_CONNECTION = '{"error":"no box connection configured for this organization"}';

describe("probeAccess", () => {
  test("desk on hg-dev today: the gateway's own 404 words, through the fixed box_access command", async () => {
    const seen: Array<{ name: string; env: Record<string, string> }> = [];
    const fleet = fakeFleet({
      sprites: [sprite("hg-dev")],
      exec: (name, argv, env) => {
        expect(argv).toEqual(FIXED_COMMANDS.box_access.argv);
        seen.push({ name, env: { ...env } });
        return execOk(`status=404\n${NO_CONNECTION}\n`);
      },
    });
    const row = await probeAccess(fleet, { incident_id: null, caller: "desk", sprite: "hg-dev", phase: "before", boxConnection: null }, { now: NOW });
    expect(row).toEqual({ incident_id: null, caller: "desk", sprite: "hg-dev", phase: "before", status: 404, body: NO_CONNECTION, at: "2026-11-29T08:00:00.000Z" });
    expect(seen).toEqual([{ name: "hg-dev", env: { BG_BOX_CONN: NO_BOX_CONNECTION } }]);
    expect(validateApi("AccessRow", row)).toEqual([]);
  });

  test("glass at 200: only the Box user's name, never the rest of the answer", async () => {
    const fleet = fakeFleet({ exec: () => execOk('status=200\n"name":"Break Glass Agent"\n') });
    const row = await probeAccess(fleet, { incident_id: "1207", caller: "glass", sprite: "bgx-glass-r-1207", phase: "during", boxConnection: CONN });
    expect(row.status).toBe(200);
    expect(row.body).toBe("Break Glass Agent");
    expect(validateLedgerData("access", ledgerData("family", row))).toEqual([]);
  });

  test("the laptop door answers status 0 without calling anything", async () => {
    const fleet = fakeFleet();
    let gatewayCalls = 0;
    const row = await probeAccess(fleet, { incident_id: null, caller: "door", sprite: null, phase: "before", boxConnection: CONN }, {
      gatewayGet: async () => {
        gatewayCalls++;
        return { status: 200, text: "{}" };
      },
    });
    expect(row.status).toBe(0);
    expect(row.body).toBe(LAPTOP_DOOR_BODY);
    expect(fleet.calls).toEqual([]);
    expect(gatewayCalls).toBe(0);
  });

  test("bg-door calls the gateway directly by connection id and shows its refusal", async () => {
    const urls: string[] = [];
    const words = `{"error":"sprite name must start with 'bgx-glass-'"}`;
    const row = await probeAccess(null, { incident_id: "1207", caller: "door", sprite: "bg-door", phase: "after", boxConnection: CONN }, {
      gatewayGet: async (url) => {
        urls.push(url);
        return { status: 403, text: `${words}\n` };
      },
    });
    expect(urls).toEqual([boxMeUrl(CONN)]);
    expect(urls[0]).toEndWith(`/box/${CONN}/2.0/users/me`);
    expect(row).toMatchObject({ caller: "door", sprite: "bg-door", phase: "after", status: 403, body: words });
  });

  test("a 200 from the gateway yields the name, never the login (an email address)", async () => {
    const row = await probeAccess(null, { incident_id: "1207", caller: "door", sprite: "bg-door", phase: "during", boxConnection: CONN }, {
      gatewayGet: async () => ({ status: 200, text: JSON.stringify({ type: "user", id: "42", name: "Break Glass Agent", login: "agent@example.com" }) }),
    });
    expect(row.body).toBe("Break Glass Agent");
    expect(JSON.stringify(row)).not.toContain("example.com");
  });

  test("a Sprite that does not answer gives status 0 and the reason, not an exception", async () => {
    const fleet = fakeFleet({
      exec: () => {
        throw new Error("exec timed out after 3000 ms");
      },
    });
    const row = await probeAccess(fleet, { incident_id: "1207", caller: "glass", sprite: "bgx-glass-r-1207", phase: "during", boxConnection: CONN });
    expect(row.status).toBe(0);
    expect(row.body).toContain("exec timed out");
  });

  test("hostile gateway text is cut to display grade (≤ 160, no < or >, no control characters)", async () => {
    const evil = `<img src=x onerror=alert(1)>\u0007${"A".repeat(500)}`;
    const fleet = fakeFleet({ exec: () => execOk(`status=502\n${evil}\n`) });
    const row = await probeAccess(fleet, { incident_id: "1207", caller: "glass", sprite: "bgx-glass-d-1207", phase: "during", boxConnection: CONN });
    expect(row.body.length).toBeLessThanOrEqual(160);
    expect(row.body).not.toMatch(/[<>\u0000-\u001f]/);
    expect(validateApi("AccessRow", row)).toEqual([]);
  });

  test("a glass or desk probe without a fleet is a programming error", async () => {
    await expect(probeAccess(null, { incident_id: null, caller: "desk", sprite: "hg-dev", phase: "before", boxConnection: null })).rejects.toThrow("needs a fleet");
  });
});

describe("parseBoxAccess", () => {
  test("curl failures print status=000 and read as no HTTP answer", () => {
    expect(parseBoxAccess("status=000\ncurl: (28) Operation timed out after 5001 milliseconds\n")).toEqual({
      status: 0,
      body: "curl: (28) Operation timed out after 5001 milliseconds",
    });
  });

  test("output without a status line is reported, not guessed", () => {
    expect(parseBoxAccess("bash: curl: command not found\n").status).toBe(0);
    expect(parseBoxAccess("").body).toContain("(empty)");
  });

  test("a 200 with no name says so", () => {
    expect(parseBoxAccess("status=200\n\n")).toEqual({ status: 200, body: "(no name in the answer)" });
  });

  test("a code that is not an HTTP status reads as 0, with the line quoted, so the row still validates", async () => {
    expect(parseBoxAccess("status=999\nwhatever\n")).toEqual({ status: 0, body: "bad status line: status=999" });
    expect(parseBoxAccess("status=042\n").status).toBe(0);
    const fleet = fakeFleet({ exec: () => execOk("status=999\nwhatever\n") });
    const row = await probeAccess(fleet, { incident_id: "1207", caller: "glass", sprite: "bgx-glass-d-1207", phase: "during", boxConnection: CONN });
    expect(validateApi("AccessRow", row)).toEqual([]);
  });
});

describe("probeAccess rows always validate", () => {
  test("a gateway that throws gives the door status 0 and the reason", async () => {
    const row = await probeAccess(null, { incident_id: "1207", caller: "door", sprite: "bg-door", phase: "before", boxConnection: CONN }, {
      gatewayGet: async () => {
        throw new Error("The operation timed out.");
      },
    });
    expect(row).toMatchObject({ status: 0, body: "no answer from the gateway: The operation timed out." });
    expect(validateApi("AccessRow", row)).toEqual([]);
  });

  test("a bad incident id is the caller's error and throws before a row is returned", async () => {
    const fleet = fakeFleet({ exec: () => execOk(`status=404\n${NO_CONNECTION}\n`) });
    await expect(probeAccess(fleet, { incident_id: "12x", caller: "desk", sprite: "hg-dev", phase: "before", boxConnection: null })).rejects.toThrow("fails its schema");
  });
});
