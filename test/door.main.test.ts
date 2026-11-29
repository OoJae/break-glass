/**
 * startDoor() end to end over HTTP (src/door/main.ts with W4's startServer): synthetic family files, a local desk,
 * the fake Fleet and webphones built through the pager option. /health answers, a demo births a -d- glass in the
 * background with the desk lease taken, /api/computers shows it, its public events are kept for the replay export,
 * the reaper (poked by the create) deletes it past its max age, a second door on the same BG_DOOR_HOME is refused
 * (door.lock, I-34), and stop() releases everything. The glass bundle is injected, so no build output is needed.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../src/core/schema.ts";
import { labelLinks, startDoor } from "../src/door/main.ts";
import { openOps } from "../src/door/opslog.ts";
import { createTokens, loadOrCreateKey } from "../src/door/tokens.ts";
import { createPager } from "../src/door/pager/index.ts";
import { API_SCHEMAS, validateReplay } from "../src/shared/contracts.ts";
import { ledger } from "../src/core/ledger.ts";
import { TEST_CAPABILITY, demoFamily, testFamily } from "./fixtures/door/families.ts";
import { fakeFleet } from "./fixtures/door/fake-fleet.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-main-ledger-"));

async function until(what: string, ms: number, ok: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms} ms`);
    await Bun.sleep(20);
  }
}

describe("startDoor", () => {
  test("serves health, births a demo glass, lists it, keeps its replay, reaps it past max age, refuses a second door, stops cleanly", async () => {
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
    let nowMs = Date.now();
    const now = () => new Date(nowMs);
    const fake = fakeFleet({ now });
    const errors = spyOn(console, "error");
    const pagers: string[] = [];
    const door = await startDoor({
      env,
      fleet: fake.fleet,
      port: 0,
      now,
      reapIntervalMs: 50,
      bundle: () => new TextEncoder().encode("// stub glass for the door's tests"),
      fakeSeed: () => new TextEncoder().encode("{}"),
      pager: (deps) => (pagers.push("built"), createPager("webphones", deps)),
    });
    try {
      expect(pagers).toEqual(["built"]);
      const health = await (await fetch(`${door.url}/health`)).json();
      expect(validate(API_SCHEMAS.Health, health)).toEqual([]);
      // A local desk is named without its directory (SEC-22), and the door's JSON is never cached (SEC-24).
      expect(health).toMatchObject({ ok: true, mode: "dev", version: "2.1.0", backends: { transport: "cli", desk: "local:" } });
      expect((await fetch(`${door.url}/health`)).headers.get("cache-control")).toBe("no-store");
      const demo = (await (await fetch(`${door.url}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ demo_pin: "4242" }) })).json()) as { incident_id: string };
      const glass = `bgx-glass-d-${demo.incident_id}`;
      await until("the glass service", 5_000, () => fake.sprites.get(glass)?.services.has("glass") ?? false);
      expect(fake.file(glass, "/home/sprite/bg/app/glass.js")).toBe("// stub glass for the door's tests");
      const rows = (await (await fetch(`${door.url}/api/computers`)).json()) as Array<{ name: string; role: string }>;
      expect(rows.map((r) => r.role)).toEqual(["door", "desk", "glass"]);
      expect(rows.at(-1)!.name).toBe(glass);
      expect(JSON.parse(readFileSync(join(dir, "desk", "in", ".lease.json"), "utf8"))).toMatchObject({ door: expect.stringMatching(/^laptop:/) });
      const replay = await (await fetch(`${door.url}/api/incidents/${demo.incident_id}/replay`)).json();
      expect(validateReplay(replay, () => true)).toEqual([]);
      expect([...new Set((replay as { events: Array<{ type: string }> }).events.map((e) => e.type))]).toEqual(expect.arrayContaining(["incident", "timeline", "page", "phone", "computer", "access", "airlock"]));
      await expect(startDoor({ env, fleet: fake.fleet, port: 0 })).rejects.toThrow(/another door/);
      // 5 bad PINs through startDoor's own wiring: 423, and lockout_alert (p-sys-NNN) to the on-call roster and the owner.
      const scan = (pin: string) => fetch(`${door.url}/api/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cap: TEST_CAPABILITY, pin }) });
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await scan("0000")).status);
      expect(statuses).toEqual([401, 401, 401, 401, 423]);
      await until("the lockout pages", 2_000, () => ledger().recent(200, "page").some((r) => JSON.stringify(r.data).includes('"template_id":"lockout_alert"')));
      const lockout = ledger().recent(200, "page").map((r) => (r.data as { family?: { page_id: string; template_id: string; role: string } }).family).filter((d) => d?.template_id === "lockout_alert");
      expect(lockout.every((d) => /^p-sys-\d{3}$/.test(d!.page_id))).toBe(true);
      expect(new Set(lockout.map((d) => d!.role))).toEqual(new Set(["child_b", "child_a", "spouse"]));
      nowMs += 11 * 60_000; // past the demo's 600 s max age: the reaper, poked by the create, resolves it
      await until("the reaper", 5_000, () => !fake.sprites.has(glass));
      const view = (await (await fetch(`${door.url}/api/incidents/${demo.incident_id}`)).json()) as { state: string };
      expect(view.state).toBe("resolved");
      // W4's emit refused none of the door's events.
      expect(errors.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("the UI refused"))).toEqual([]);
    } finally {
      errors.mockRestore();
      await door.stop();
    }
    expect(existsSync(join(dir, "home", "state", "door.lock"))).toBe(false);
  });
});

describe("label-links", () => {
  test("one signed /label/:token link per deck and labeler; each checks as a label token for that deck and role", () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-labels-"));
    writeFileSync(join(dir, "family.demo.json"), JSON.stringify(demoFamily()));
    const env = { BG_MODE: "dev", BG_DOOR_HOME: join(dir, "home"), BG_DEMO_FAMILY: join(dir, "family.demo.json"), BG_DOOR_URL: "http://door.test" };
    const ops = openOps(join(dir, "home", "state", "ops.db"));
    const state = { situation: "er_visit", local_time: "02:07", weekday: "Sun", on_call: ["child_b"], notify: ["aunt"], place: "hosp_02", needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: false, parking: false, hotel_for: null } } as const;
    ops.putDeck({ deck_id: "deck-01", purpose: "graduation", items: [{ item_id: "i-01-001", step: "notify_relative", p: 0.91, source: "tabletop", state: { ...state, on_call: [...state.on_call], notify: [...state.notify], needs: { ...state.needs } } }] });
    ops.close();
    const links = labelLinks({ env, roles: ["child_a", "child_b"] });
    expect(links.map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual(["deck-01 child_a", "deck-01 child_b"]);
    const tokens = createTokens(loadOrCreateKey(join(dir, "home", "secrets", "hmac.key")));
    const token = links[0]!.split(" ")[2]!.replace("http://door.test/label/", "");
    expect(tokens.check(token, ["label"])).toMatchObject({ ok: true, payload: { k: "deck-01", r: "child_a" } });
    expect(labelLinks({ env, deck: "deck-02", roles: ["child_a"] })).toEqual([]);
  });

  test("the CLI takes W5's flags: label-links --deck deck-01 --role child_a prints one line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-labels-cli-"));
    writeFileSync(join(dir, "family.demo.json"), JSON.stringify(demoFamily()));
    const env = { ...process.env, BG_MODE: "dev", BG_DOOR_HOME: join(dir, "home"), BG_DEMO_FAMILY: join(dir, "family.demo.json"), BG_DOOR_URL: "http://door.test" };
    const ops = openOps(join(dir, "home", "state", "ops.db"));
    ops.putDeck({ deck_id: "deck-01", purpose: "graduation", items: [{ item_id: "i-01-001", step: "notify_relative", p: 0.91, source: "tabletop", state: { situation: "er_visit", local_time: "02:07", weekday: "Sun", on_call: ["child_b"], notify: ["aunt"], place: "hosp_02", needs: { pet_care_by: null, school_pickup_by: null, overnight_bag: false, pharmacy_tonight: false, parking: false, hotel_for: null } } }] });
    ops.close();
    const p = Bun.spawn([process.execPath, "run", new URL("../src/door/main.ts", import.meta.url).pathname, "label-links", "--deck", "deck-01", "--role", "child_a"], { env, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toMatch(/^deck-01 child_a http:\/\/door\.test\/label\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\n$/);
  });
});
