import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { deployApp, deployDesk, deskConfigFiles, deskServiceDef, type AppTarget, type Check } from "../src/cli/deploy.ts";
import { loadFamily } from "../src/cli/devhome.ts";
import { REPO_ROOT } from "../src/cli/io.ts";
import { hardenedService, isHardened, PATHS, type ServiceDef } from "../src/shared/contracts.ts";
import { fakeFleet, sprite } from "./fixtures/cli/fakes.ts";

const DEMO = loadFamily(join(REPO_ROOT, "test/fixtures/cli/family.demo.json"));
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);
const TARGET: AppTarget = { sprite: "hg-dev", service: "bg-desk", bundlePath: PATHS.desk.bundle, def: deskServiceDef("dev") };
const checks = (...results: boolean[]) => {
  let i = 0;
  return async (): Promise<Check> => ({ ok: results[Math.min(i++, results.length - 1)]!, detail: "check" });
};

describe("deployApp", () => {
  test("restores the previous bundle and restarts it when the check fails", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    fleet.files.set(`hg-dev:${PATHS.desk.bundle}`, enc("OLD"));
    const r = await deployApp(fleet, TARGET, enc("NEW"), checks(false, true), () => {});
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.detail).toContain("restored the previous bundle (it passes)");
    expect(dec(fleet.files.get(`hg-dev:${PATHS.desk.bundle}`))).toBe("OLD");
    expect(dec(fleet.files.get(`hg-dev:${PATHS.desk.bundle}.failed`))).toBe("NEW");
    const puts = fleet.calls.filter((c) => c.op === "service_put");
    expect(puts.length).toBe(2);
    expect(puts.every((c) => isHardened(c.ctx.def!))).toBe(true);
  });

  test("keeps the previous bundle as .prev when the check passes", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    fleet.files.set(`hg-dev:${PATHS.desk.bundle}`, enc("OLD"));
    const r = await deployApp(fleet, TARGET, enc("NEW"), checks(true), () => {});
    expect(r).toMatchObject({ ok: true, rolledBack: false });
    expect(dec(fleet.files.get(`hg-dev:${PATHS.desk.bundle}`))).toBe("NEW");
    expect(dec(fleet.files.get(`hg-dev:${PATHS.desk.bundle}.prev`))).toBe("OLD");
  });

  test("a first deploy that fails its check stops the service, since nothing can be restored", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const r = await deployApp(fleet, TARGET, enc("NEW"), checks(false), () => {});
    expect(r).toMatchObject({ ok: false, rolledBack: false });
    expect(fleet.calls.at(-1)).toMatchObject({ op: "service_stop", ctx: { service: "bg-desk" } });
  });

  test("an unhardened service is refused before anything is written", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const raw: ServiceDef = { cmd: PATHS.bun, args: ["run", PATHS.desk.bundle, "serve"], needs: [] };
    await expect(deployApp(fleet, { ...TARGET, def: raw }, enc("NEW"), checks(true), () => {})).rejects.toThrow("not hardened");
    expect(fleet.calls).toEqual([]);
  });
});

describe("the desk", () => {
  test("every service the CLI defines runs through SERVICE_HARDENING", () => {
    for (const def of [deskServiceDef("dev"), deskServiceDef("prod")]) {
      expect(isHardened(def)).toBe(true);
      expect(def.args).toContain(PATHS.bun);
    }
    expect(deskServiceDef("dev").env).toMatchObject({ BG_MODE: "dev", BG_JEV: "fixtures", AGENT_HOME: PATHS.desk.agentHome });
    expect(isHardened(hardenedService("x", []))).toBe(true);
  });

  test("deployDesk writes configs and the bundle, then reads both back", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const lines: string[] = [];
    const r = await deployDesk(fleet, { mode: "dev", families: [DEMO], bundle: enc("DESK"), log: (l) => lines.push(l) });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("1 configs read back");
    expect(dec(fleet.files.get(`hg-dev:${PATHS.desk.config}/demo.json`))).toBe(deskConfigFiles([DEMO])[0]!.text);
    expect(lines[0]).toBe("hg-dev: 1 desk configs (demo.json)");
  });

  test("the read-back catches a bundle that did not land", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const lossy = { ...fleet, readFile: async () => enc("TRUNCATED") };
    const r = await deployDesk(lossy, { mode: "dev", families: [DEMO], bundle: enc("DESK"), log: () => {} });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("does not read back");
  });

  test("deploying to the desk never touches anything outside the bg-desk tree", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    await deployDesk(fleet, { mode: "dev", families: [DEMO], bundle: enc("DESK"), log: () => {} });
    for (const c of fleet.calls) if (c.op.startsWith("fs_")) expect(c.ctx.path!.startsWith(`${PATHS.desk.root}/`)).toBe(true);
  });
});
