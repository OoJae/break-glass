/**
 * startDoor() end to end over HTTP (src/door/main.ts with W4's startServer): synthetic family files, a local desk,
 * the fake Fleet and webphones. /health answers, a demo births a -d- glass in the background with the desk lease
 * taken, /api/computers shows it, a second door on the same BG_DOOR_HOME is refused (door.lock, I-34), and stop()
 * releases everything.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../src/core/schema.ts";
import { startDoor } from "../src/door/main.ts";
import { API_SCHEMAS } from "../src/shared/contracts.ts";
import { demoFamily, testFamily } from "./fixtures/door/families.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-main-ledger-"));

describe("startDoor", () => {
  test("serves health, births a demo glass, lists it, refuses a second door, and stops cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-main-"));
    writeFileSync(join(dir, "family.json"), JSON.stringify(testFamily()));
    writeFileSync(join(dir, "family.demo.json"), JSON.stringify(demoFamily()));
    const env = {
      BG_MODE: "dev",
      BG_DOOR_HOME: join(dir, "home"),
      BG_FAMILY: join(dir, "family.json"),
      BG_DEMO_FAMILY: join(dir, "family.demo.json"),
      BG_DESK: `local:${join(dir, "desk")}`,
      BG_DOOR_URL: "http://door.test",
    };
    const fake = fakeFleet();
    const door = await startDoor({ env, fleet: fake.fleet, port: 0 });
    try {
      const health = await (await fetch(`${door.url}/health`)).json();
      expect(validate(API_SCHEMAS.Health, health)).toEqual([]);
      expect(health).toMatchObject({ ok: true, mode: "dev", backends: { transport: "cli", desk: `local:${join(dir, "desk")}` } });
      const demo = (await (await fetch(`${door.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: "4242" }) })).json()) as { incident_id: string };
      const glass = `bgx-glass-d-${demo.incident_id}`;
      for (let i = 0; i < 50 && !fake.sprites.get(glass)?.services.has("glass"); i++) await Bun.sleep(20);
      expect(fake.sprites.get(glass)?.services.has("glass")).toBe(true);
      const rows = (await (await fetch(`${door.url}/api/computers`)).json()) as Array<{ name: string; role: string }>;
      expect(rows.map((r) => r.role)).toEqual(["door", "desk", "glass"]);
      expect(rows.at(-1)!.name).toBe(glass);
      expect(JSON.parse(readFileSync(join(dir, "desk", "in", ".lease.json"), "utf8"))).toMatchObject({ door: expect.stringMatching(/^laptop:/) });
      await expect(startDoor({ env, fleet: fake.fleet, port: 0 })).rejects.toThrow(/another door/);
    } finally {
      await door.stop();
    }
    expect(existsSync(join(dir, "home", "state", "door.lock"))).toBe(false);
  });
});
