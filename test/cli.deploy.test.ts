import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployApp, type AppTarget, type Check } from "../src/cli/deploy.ts";
import { deckFiles, deployDesk, DESK_ENV_FILE, deskConfigFiles, deskServiceDef, jevFixtureFiles, DESK_JEV_FIXTURES } from "../src/cli/desk.ts";
import { deskSettings } from "../src/cli/deploy-cmd.ts";
import { parseArgs } from "../src/cli/args.ts";
import { loadFamily } from "../src/cli/devhome.ts";
import { CLI_FLEET_TIMING, cliFleet, REPO_ROOT } from "../src/cli/io.ts";
import { TransportError } from "../src/core/fleet.ts";
import { hardenedService, isHardened, PATHS, V, type ServiceDef, type SpritesTransport } from "../src/shared/contracts.ts";
import { main } from "../src/cli/main.ts";
import { fakeFleet, memIo, sprite } from "./fixtures/cli/fakes.ts";

const DEMO = loadFamily(join(REPO_ROOT, "test/fixtures/cli/family.demo.json"));
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);
const CONFIG = `${PATHS.desk.config}/demo.json`;
const NEW_FILE = `${PATHS.desk.decks}/deck-new.json`;
const TARGET: AppTarget = {
  sprite: "hg-dev",
  service: "bg-desk",
  bundlePath: PATHS.desk.bundle,
  def: deskServiceDef("dev"),
  files: [
    { path: CONFIG, data: enc("NEW CONFIG") },
    { path: NEW_FILE, data: enc("NEW DECK") },
  ],
};
const quiet = { log: () => {}, settleMs: 0, sleep: async () => {} };
/** A probe that answers from a list (the last answer repeats). */
const probes = (...results: boolean[]) => {
  let i = 0;
  return async (): Promise<Check> => ({ ok: results[Math.min(i++, results.length - 1)]!, detail: "probe" });
};
function deskWithOld(opts: Parameters<typeof fakeFleet>[0] = {}) {
  const fleet = fakeFleet({ sprites: [sprite("hg-dev")], ...opts });
  fleet.files.set(`hg-dev:${PATHS.desk.bundle}`, enc("OLD"));
  fleet.files.set(`hg-dev:${CONFIG}`, enc("OLD CONFIG"));
  return fleet;
}
const at = (fleet: ReturnType<typeof fakeFleet>, path: string) => dec(fleet.files.get(`hg-dev:${path}`));

describe("deployApp", () => {
  test("a passing deploy keeps the previous bundle as .prev and leaves the new files", async () => {
    const fleet = deskWithOld();
    const r = await deployApp(fleet, { ...TARGET, probe: probes(true) }, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: true, rolledBack: false });
    expect(r.detail).toContain("2 files read back");
    expect([at(fleet, PATHS.desk.bundle), at(fleet, `${PATHS.desk.bundle}.prev`), at(fleet, CONFIG), at(fleet, NEW_FILE)]).toEqual(["NEW", "OLD", "NEW CONFIG", "NEW DECK"]);
  });

  test("deploy restores on a failed health check: previous bundle and files back, restarted, the same check passes", async () => {
    const fleet = deskWithOld();
    const r = await deployApp(fleet, { ...TARGET, probe: probes(false, true) }, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.detail).toBe("check failed (probe); restored the previous bundle (it passes the same check)");
    expect([at(fleet, PATHS.desk.bundle), at(fleet, `${PATHS.desk.bundle}.failed`), at(fleet, CONFIG), at(fleet, NEW_FILE)]).toEqual(["OLD", "NEW", "OLD CONFIG", undefined]);
    const puts = fleet.calls.filter((c) => c.op === "service_put");
    expect(puts.length).toBe(2);
    expect(puts.every((c) => isHardened(c.ctx.def!))).toBe(true);
  });

  test("every restart is PUT, stop, then start: a PUT over an existing service changes nothing (MEASURED on bg-door), so it goes first and a stalled PUT never stops the service", async () => {
    const fleet = deskWithOld();
    await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(fleet.calls.filter((c) => c.op.startsWith("service_")).map((c) => c.op)).toEqual(["service_put", "service_stop", "service_start"]);
  });

  test("a PUT that throws on both tries rolls back too: the previous bundle is restored and restarted; one that throws once is tried again", async () => {
    const fleet = deskWithOld({ failOps: { service_put: 2 } });
    const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.detail).toBe("deploy failed (fake fleet: service_put hg-dev → 500); restored the previous bundle (it passes the same check)");
    expect([at(fleet, PATHS.desk.bundle), at(fleet, CONFIG), at(fleet, NEW_FILE)]).toEqual(["OLD", "OLD CONFIG", undefined]);
    expect(fleet.calls.filter((c) => c.op === "service_put").length).toBe(3);
    expect(fleet.services.get("hg-dev:bg-desk")).toBeDefined();
    const once = deskWithOld({ failOps: { service_put: 1 } });
    expect(await deployApp(once, TARGET, enc("NEW"), quiet)).toMatchObject({ ok: true, rolledBack: false });
  });

  test("a stop that throws on both tries rolls back before the new bundle ever runs", async () => {
    const fleet = deskWithOld({ failOps: { service_stop: 2 } });
    const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.detail).toStartWith("deploy failed (fake fleet: service_stop hg-dev → 500)");
    expect(at(fleet, PATHS.desk.bundle)).toBe("OLD");
  });

  test("after a rollback the check expects the previous sha256, so a restore that worked is reported as working", async () => {
    const fleet = deskWithOld();
    let reads = 0;
    const lossy = {
      ...fleet,
      readFile: async (name: string, path: string) => (path === PATHS.desk.bundle && ++reads === 2 ? enc("TRUNCATED") : fleet.readFile(name, path)),
    };
    const r = await deployApp(lossy, TARGET, enc("NEW"), quiet);
    expect(r.detail).toContain("reads back as sha256");
    expect(r.detail).toEndWith("restored the previous bundle (it passes the same check)");
    expect(at(fleet, PATHS.desk.bundle)).toBe("OLD");
  });

  test("a first deploy that fails stops the service and removes the files it added", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const r = await deployApp(fleet, { ...TARGET, probe: probes(false) }, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: false });
    expect(r.detail).toEndWith("nothing to restore, so bg-desk is stopped");
    expect(fleet.calls.at(-1)).toMatchObject({ op: "service_stop", ctx: { service: "bg-desk" } });
    expect([at(fleet, CONFIG), at(fleet, NEW_FILE)]).toEqual([undefined, undefined]);
  });

  test("with serviceStatus, a service that is not running, not hardened or restarting fails the check", async () => {
    const cases: Array<[string, (pid: number) => { status: string; pid: number; hardened: boolean }]> = [
      ["service bg-desk is exited", (pid) => ({ status: "exited", pid, hardened: true })],
      ["runs without SERVICE_HARDENING", (pid) => ({ status: "running", pid, hardened: false })],
      ["restarted while settling", (pid) => ({ status: "running", pid, hardened: true })],
    ];
    for (const [want, state] of cases) {
      let pid = 7; // a new pid on every read: only the third case gets far enough to see it
      const fleet = fakeFleet({ sprites: [sprite("hg-dev")], serviceStatus: (_n, _s, def) => (def ? { ...state(pid++), started_at: null } : null) });
      const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
      expect(r.ok).toBe(false);
      expect(r.detail).toContain(want);
    }
    const steady = fakeFleet({ sprites: [sprite("hg-dev")], serviceStatus: true });
    const ok = await deployApp(steady, TARGET, enc("NEW"), quiet);
    expect(ok.ok).toBe(true);
    expect(ok.detail).toContain("bg-desk running as pid 101, hardened");
  });

  test("a service that reads stopped right after its PUT is given time to start (MEASURED on bg-door)", async () => {
    let reads = 0;
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")], serviceStatus: (_n, _s, def) => (def ? { status: ++reads < 3 ? "stopped" : "running", pid: 9, started_at: null, hardened: true } : null) });
    const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(r.ok).toBe(true);
    expect(reads).toBe(4);
  });

  test("a stop answered 409 (not running) counts as stopped, on the deploy and on the rollback", async () => {
    const fleet = deskWithOld({ failOps: { service_stop: 2 }, failStatus: 409 });
    const r = await deployApp(fleet, { ...TARGET, probe: probes(false, true) }, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.detail).toEndWith("restored the previous bundle (it passes the same check)");
  });

  test("a status read or a read-back that stalls is tried again instead of failing the deploy (MEASURED from the laptop)", async () => {
    let reads = 0;
    const fleet = fakeFleet({
      sprites: [sprite("hg-dev")],
      serviceStatus: (_n, _s, def) => {
        if (++reads <= 2) throw new Error("GET /v1/sprites/hg-dev/services/bg-desk: no answer within 3000 ms");
        return def ? { status: "running", pid: 5, started_at: null, hardened: true } : null;
      },
    });
    let stalls = 0;
    const flaky = { ...fleet, readFile: async (n: string, p: string) => (p === PATHS.desk.bundle && stalls++ === 1 ? Promise.reject(new Error("no answer within 5000 ms")) : fleet.readFile(n, p)) };
    const r = await deployApp(flaky, TARGET, enc("NEW"), quiet);
    expect(r.ok).toBe(true);
    const never = fakeFleet({
      sprites: [sprite("hg-dev")],
      serviceStatus: () => {
        throw new Error("stalled");
      },
    });
    expect((await deployApp(never, TARGET, enc("NEW"), quiet)).detail).toContain("could not be read (every GET stalled)");
  });

  test("a write that times out is tried again: the first .next write or the first file write stalling does not stop the deploy (MEASURED 16:25-17:02 UTC)", async () => {
    for (const which of [`${PATHS.desk.bundle}.next`, CONFIG]) {
      const fleet = deskWithOld();
      let stalled = 0;
      const flaky = {
        ...fleet,
        writeFile: async (name: string, path: string, data: Uint8Array | string, o?: { mode?: string; mkdir?: boolean }) => {
          if (path === which && stalled++ === 0) throw new TransportError(`PUT /v1/sprites/${name}/fs/write: no answer within 3774 ms (2 attempts)`, true);
          return fleet.writeFile(name, path, data, o);
        },
      };
      const r = await deployApp(flaky, TARGET, enc("NEW"), quiet);
      expect(r).toMatchObject({ ok: true, rolledBack: false });
      expect(stalled).toBe(2);
      expect([at(fleet, PATHS.desk.bundle), at(fleet, CONFIG)]).toEqual(["NEW", "NEW CONFIG"]);
    }
  });

  test("a .next write that fails on both tries changes nothing else and says the previous version still runs", async () => {
    const fleet = deskWithOld({ failOps: { fs_write: 2 } });
    const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: false });
    expect(r.detail).toBe(`${PATHS.desk.bundle}.next could not be written (fake fleet: fs_write hg-dev → 500); nothing else was changed, and bg-desk still runs the previous version`);
    expect(fleet.calls.filter((c) => c.op.startsWith("service_") || c.op === "fs_rename" || c.op === "fs_delete")).toEqual([]);
    expect([at(fleet, PATHS.desk.bundle), at(fleet, CONFIG)]).toEqual(["OLD", "OLD CONFIG"]);
  });

  test("W3's 15:36 failure: the .prev DELETE and then the rollback's PUT stall on every try, and bg-desk is never stopped", async () => {
    const fleet = deskWithOld({ failOps: { fs_delete: 2, service_put: 2 } });
    fleet.files.set(`hg-dev:${PATHS.desk.bundle}.prev`, enc("OLDER"));
    const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: false });
    expect(r.detail).toStartWith("deploy failed (fake fleet: fs_delete hg-dev → 500); the rollback failed too: fake fleet: service_put hg-dev → 500");
    expect(r.detail).toEndWith("bg-desk was not stopped");
    expect(fleet.calls.some((c) => c.op === "service_stop")).toBe(false);
    expect([at(fleet, PATHS.desk.bundle), at(fleet, CONFIG), at(fleet, NEW_FILE)]).toEqual(["OLD", "OLD CONFIG", undefined]);
  });

  test("a start that fails on every try of the deploy and of its rollback: the service is started again at the end", async () => {
    const fleet = deskWithOld({ failOps: { service_start: 4 } });
    const r = await deployApp(fleet, TARGET, enc("NEW"), quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: false });
    expect(r.detail).toEndWith("bg-desk started again");
    const service = fleet.calls.filter((c) => c.op.startsWith("service_")).map((c) => c.op);
    expect(service.at(-1)).toBe("service_start");
    expect(service.filter((op) => op === "service_start").length).toBe(5);
    const never = deskWithOld({ failOps: { service_start: 99 } });
    expect((await deployApp(never, TARGET, enc("NEW"), quiet)).detail).toEndWith("bg-desk may be stopped (start: fake fleet: service_start hg-dev → 500): run the deploy again");
  });

  test("the CLI's Fleet gives a 200 KB body at least 5 s per attempt and keeps 3 s for a call without a body", async () => {
    const budgets: Array<{ method: string; path: string; timeoutMs: number | undefined }> = [];
    const transport: SpritesTransport = {
      kind: "cli",
      async request(req) {
        budgets.push({ method: req.method, path: req.path, timeoutMs: req.timeoutMs });
        return { status: 200, headers: { "content-type": "application/json" }, body: enc(JSON.stringify({ name: "bgx-desk", status: "warm", created_at: "2026-11-29T16:23:00Z" })) };
      },
    };
    const fleet = cliFleet(transport, {});
    await fleet.writeFile("bgx-desk", PATHS.desk.bundle, new Uint8Array(200_000));
    await fleet.get("bgx-desk");
    expect(budgets.map((b) => b.method)).toEqual(["PUT", "GET"]);
    expect(budgets[0]!.timeoutMs).toBeGreaterThanOrEqual(5_000);
    expect(budgets[1]!.timeoutMs).toBe(3_000);
    expect(CLI_FLEET_TIMING.bodyBytesPerS).toBeLessThanOrEqual(110_000); // the laptop measured 60-110 KB/s
  });

  test("an unhardened service is refused before anything is read or written", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const raw: ServiceDef = { cmd: PATHS.bun, args: ["run", PATHS.desk.bundle, "serve"], needs: [] };
    await expect(deployApp(fleet, { ...TARGET, def: raw }, enc("NEW"), quiet)).rejects.toThrow("not hardened");
    expect(fleet.calls).toEqual([]);
  });
});

describe("the desk", () => {
  test("every desk service the CLI defines runs through SERVICE_HARDENING; prod's one fixed definition sources desk.env", () => {
    for (const def of [deskServiceDef("dev"), deskServiceDef("prod")]) expect(isHardened(def)).toBe(true);
    // hg-dev keeps the definition it has had all day (a PUT over an existing service changes nothing)
    expect(deskServiceDef("dev").args).toContain(PATHS.bun);
    expect(deskServiceDef("dev").env).toEqual({ BG_MODE: "dev", BG_JEV: "fixtures", BG_DESK_ROOT: PATHS.desk.root, AGENT_HOME: PATHS.desk.agentHome });
    const prod = deskServiceDef("prod");
    expect(prod.env).toBeUndefined();
    expect(prod.args.slice(-3)).toEqual(["bash", "-c", `set -a && . ${DESK_ENV_FILE} && exec ${PATHS.bun} run ${PATHS.desk.bundle} serve`]);
    expect(isHardened(hardenedService("x", []))).toBe(true);
  });

  test("deploy desk --prod: desk.env holds the Jev backend (fixtures until --jev live), read back and rolled back with the bundle", async () => {
    const flags = new Set(["prod"]);
    expect(deskSettings(parseArgs(["desk", "--prod"], flags))).toEqual({ jev: "fixtures" });
    expect(deskSettings(parseArgs(["desk", "--prod", "--jev", "live", "--city", "off"], flags))).toEqual({ jev: "live", city: "off" });
    expect(() => deskSettings(parseArgs(["desk", "--prod", "--jev", "typesafe"], flags))).toThrow("--jev must be fixtures | live");
    const fleet = fakeFleet({ sprites: [sprite("bgx-desk")] });
    const desk = (b: string) => dec(fleet.files.get(`bgx-desk:${b}`));
    const lines: string[] = [];
    const first = await deployDesk(fleet, { mode: "prod", families: [DEMO], bundle: enc("DESK"), jevDir: join(REPO_ROOT, "test/fixtures/none") }, { ...quiet, log: (l) => lines.push(l) });
    expect(first.ok).toBe(true);
    expect(desk(DESK_ENV_FILE)).toBe(`BG_MODE=prod\nBG_JEV=fixtures\nBG_DESK_ROOT=${PATHS.desk.root}\nAGENT_HOME=${PATHS.desk.agentHome}\n`);
    expect(lines[0]).toContain(`Jev fixtures (${DESK_ENV_FILE})`);
    // the switch to live is a redeploy: the same definition, a new desk.env
    const live = await deployDesk(fleet, { mode: "prod", families: [DEMO], bundle: enc("DESK 2"), settings: { jev: "live" }, jevDir: join(REPO_ROOT, "test/fixtures/none") }, quiet);
    expect(live.ok).toBe(true);
    expect(desk(DESK_ENV_FILE)).toContain("BG_JEV=live\n");
    const puts = fleet.calls.filter((c) => c.op === "service_put").map((c) => c.ctx.def);
    expect(puts).toEqual([deskServiceDef("prod"), deskServiceDef("prod")]);
    // a check that fails puts the previous desk.env back with the previous bundle
    const failing = { ...fleet, readFile: async (name: string, path: string) => (path === PATHS.desk.bundle && dec(fleet.files.get(`bgx-desk:${path}`)) === "DESK 3" ? enc("TRUNCATED") : fleet.readFile(name, path)) };
    const back = await deployDesk(failing, { mode: "prod", families: [DEMO], bundle: enc("DESK 3"), settings: { jev: "fixtures" } }, quiet);
    expect(back).toMatchObject({ ok: false, rolledBack: true });
    expect(desk(DESK_ENV_FILE)).toContain("BG_JEV=live\n");
    expect(desk(PATHS.desk.bundle)).toBe("DESK 2");
  });

  test("--jev and --city with --dev are refused before any call, not ignored: hg-dev's bg-desk definition cannot change", async () => {
    for (const argv of [
      ["deploy", "desk", "--dev", "--jev", "live"],
      ["deploy", "desk", "--dev", "--city", "off"],
      ["init", "--dev", "--jev", "live"],
    ]) {
      const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
      const home = mkdtempSync(join(tmpdir(), "bg-devjev-"));
      const io = memIo({ HOME: home, BG_DOOR_HOME: join(home, "door") }, { fleet });
      expect(await main(argv, io)).toBe(2);
      expect(io.errors[0]).toContain("works with --prod only: hg-dev's bg-desk keeps Jev fixtures");
      expect(fleet.calls).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
    }
  });

  test("W6's decks are validated and deployed under their deck_id; anything not named deck-*.json is left out", () => {
    const decks = deckFiles();
    expect(decks.map((d) => d.path)).toEqual(["deck-01", "deck-02", "deck-03"].map((id) => `${PATHS.desk.decks}/${id}.json`));
    for (const d of decks) expect(V.deck.check(JSON.parse(dec(d.data)!)).ok).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "bg-decks-"));
    writeFileSync(join(dir, "deck-bad.json"), JSON.stringify({ deck_id: "deck-bad" }));
    expect(() => deckFiles(dir)).toThrow();
  });

  test("recorded Jev answers go to the desk's fixtures directory by their key", () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-jev-"));
    writeFileSync(join(dir, "0123456789abcdef-fedcba9876543210.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "x");
    expect(jevFixtureFiles(dir).map((f) => f.path)).toEqual([`${DESK_JEV_FIXTURES}/0123456789abcdef-fedcba9876543210.json`]);
    expect(jevFixtureFiles(join(dir, "missing"))).toEqual([]);
  });

  test("deployDesk writes configs and decks with the bundle, then reads them all back", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const lines: string[] = [];
    const r = await deployDesk(fleet, { mode: "dev", families: [DEMO], bundle: enc("DESK"), jevDir: join(REPO_ROOT, "test/fixtures/none") }, { log: (l) => lines.push(l), settleMs: 0 });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("4 files read back");
    expect(at(fleet, CONFIG)).toBe(dec(deskConfigFiles([DEMO])[0]!.data));
    expect(lines[0]).toBe("hg-dev: 1 desk configs (demo.json), 3 decks (deck-01.json, deck-02.json, deck-03.json), 0 recorded Jev answers, Jev fixtures");
    expect(lines[1]).toContain('the fixtures backend answers synthetically (model "fixtures")');
  });

  test("the read-back catches a bundle that did not land", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    const lossy = { ...fleet, readFile: async (name: string, path: string) => (path === PATHS.desk.bundle ? enc("TRUNCATED") : fleet.readFile(name, path)) };
    const r = await deployDesk(lossy, { mode: "dev", families: [DEMO], bundle: enc("DESK") }, quiet);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("reads back as sha256");
  });

  test("deploying to hg-dev touches only the bg-desk tree and the bg-desk service: no policy, no checkpoint", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")] });
    await deployDesk(fleet, { mode: "dev", families: [DEMO], bundle: enc("DESK") }, quiet);
    for (const c of fleet.calls) {
      if (c.op.startsWith("fs_")) expect(c.ctx.path!.startsWith(`${PATHS.desk.root}/`)).toBe(true);
      if (c.op.startsWith("service_")) expect(c.ctx.service).toBe("bg-desk");
      expect(["policy_set", "checkpoint", "restore", "create", "destroy"]).not.toContain(c.op);
    }
  });
});
