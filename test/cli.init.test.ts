import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/cli/bundle.ts";
import { devHomePaths, initDevHome, loadFamily, TEST_FAMILY_ID } from "../src/cli/devhome.ts";
import { REPO_ROOT } from "../src/cli/io.ts";
import { main } from "../src/cli/main.ts";
import { scanUrl } from "../src/cli/qr.ts";
import { deskConfigPath, PATHS, V } from "../src/shared/contracts.ts";
import { fakeFleet, memIo, sprite } from "./fixtures/cli/fakes.ts";

const DEMO = join(REPO_ROOT, "test/fixtures/cli/family.demo.json");
const tmp = () => mkdtempSync(join(tmpdir(), "bg-init-"));
const mode = (p: string) => statSync(p).mode & 0o777;
const text = (p: string) => readFileSync(p, "utf8").trim();

describe("initDevHome", () => {
  test("writes the secrets with owner-only modes and a test family the door accepts", async () => {
    const root = tmp();
    const r = await initDevHome(root, { force: false, demoSource: DEMO });
    const h = devHomePaths(root);
    expect(mode(h.secrets)).toBe(0o700);
    expect(mode(h.hmacKey)).toBe(0o400);
    expect(readFileSync(h.hmacKey).byteLength).toBe(32);
    expect(mode(h.family)).toBe(0o600);
    expect(mode(h.capability)).toBe(0o400);
    expect(mode(h.devPin)).toBe(0o400);
    const family = loadFamily(h.family);
    expect(family).toMatchObject({ family_id: TEST_FAMILY_ID, box_root: "Family Binder", cors_origins: [], box_shared_url: null });
    expect(family.auth.demo_pin).toBeNull();
    expect(family.roster.every((m) => m.pushover_user === null)).toBe(true);
    expect(r.capability).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(family.auth.capability_sha256).toBe(sha256Hex(r.capability));
    expect(await Bun.password.verify(text(h.devPin), family.auth.pin_hash)).toBe(true);
    expect(loadFamily(h.demoFamily).family_id).toBe("demo");
    expect(r.families.map((f) => f.family_id)).toEqual([TEST_FAMILY_ID, "demo"]);
  });

  test("a second run keeps the key, the capability and the PIN", async () => {
    const root = tmp();
    const first = await initDevHome(root, { force: false, demoSource: DEMO });
    const h = devHomePaths(root);
    const key = readFileSync(h.hmacKey);
    const again = await initDevHome(root, { force: false, demoSource: DEMO });
    expect(again.capability).toBe(first.capability);
    expect(readFileSync(h.hmacKey).equals(key)).toBe(true);
    expect(again.kept).toEqual([h.hmacKey, h.family, h.capability]);
  });

  test("a new PIN needs --force, which also replaces the capability and drops the stored PIN", async () => {
    const root = tmp();
    const first = await initDevHome(root, { force: false, demoSource: DEMO });
    await expect(initDevHome(root, { force: false, pin: "2468", demoSource: DEMO })).rejects.toThrow("pass --force");
    const forced = await initDevHome(root, { force: true, pin: "2468", demoSource: DEMO });
    const h = devHomePaths(root);
    expect(forced.capability).not.toBe(first.capability);
    expect(await Bun.password.verify("2468", loadFamily(h.family).auth.pin_hash)).toBe(true);
    expect(() => statSync(h.devPin)).toThrow();
  });

  test("a demo family that breaks familyIssues is refused", async () => {
    const bad = join(tmp(), "family.demo.json");
    const f = JSON.parse(readFileSync(DEMO, "utf8"));
    f.auth.demo_pin = null;
    writeFileSync(bad, JSON.stringify(f));
    await expect(initDevHome(tmp(), { force: false, demoSource: bad })).rejects.toThrow("needs a demo_pin");
  });

  test("the scan URL keeps the capability in the fragment", () => {
    expect(scanUrl("http://192.168.1.20:8080/", "c".repeat(22))).toBe(`http://192.168.1.20:8080/#c=${"c".repeat(22)}`);
  });
});

describe("./break-glass init --dev", () => {
  async function runInit() {
    const root = tmp();
    const bundle = join(tmp(), "desk.js");
    writeFileSync(bundle, "console.log('desk')");
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const io = memIo({ HOME: tmp(), BG_DOOR_HOME: root, BG_DEMO_FAMILY: DEMO, BG_DOOR_URL: "http://192.168.1.20:8080" }, { fleet });
    const code = await main(["init", "--dev", "--bundle", bundle], io);
    return { code, io, fleet, root };
  }

  test("makes no admin write: only the bg-desk tree and the bg-desk service on hg-dev", async () => {
    const { code, io, fleet } = await runInit();
    expect(io.errors).toEqual([]);
    expect(code).toBe(0);
    const ops = new Set(fleet.calls.map((c) => c.op));
    for (const forbidden of ["create", "destroy", "policy_set", "checkpoint", "restore", "exec"] as const) expect(ops.has(forbidden)).toBe(false);
    for (const c of fleet.calls) {
      expect(c.name).toBe("hg-dev");
      if (c.op.startsWith("fs_")) expect(c.ctx.path!.startsWith(`${PATHS.desk.root}/`)).toBe(true);
      if (c.op.startsWith("service_")) expect(c.ctx.service).toBe("bg-desk");
    }
  });

  test("prints the QR without the capability in plain text, and never the PIN", async () => {
    const { io, root } = await runInit();
    const h = devHomePaths(root);
    const out = io.lines.join("\n");
    expect(out).toContain("fridge card: http://192.168.1.20:8080/#c=…");
    expect(out).toMatch(/[▀▄█]/);
    expect(out).not.toContain(text(h.capability));
    expect(out).not.toContain(`: ${text(h.devPin)}`);
  });

  test("deploys one desk config per namespace, with no names, keys or auth", async () => {
    const { fleet } = await runInit();
    for (const ns of [TEST_FAMILY_ID, "demo"]) {
      const raw = fleet.files.get(`hg-dev:${deskConfigPath(ns)}`);
      expect(raw).toBeDefined();
      const config = JSON.parse(new TextDecoder().decode(raw));
      expect(V.deskConfig.check(config).ok).toBe(true);
      expect(JSON.stringify(config)).not.toMatch(/display_name|Ben|pin_hash|capability|box_user_id|pushover/);
    }
  });

  test("--prod without the user's BG_APPROVED_ADMIN=1 is refused before any call", async () => {
    const fleet = fakeFleet();
    expect(await main(["init", "--prod"], memIo({}, { fleet }))).toBe(2);
    expect(fleet.calls).toEqual([]);
  });
});
