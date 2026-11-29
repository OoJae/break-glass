import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseBackends,
  demoMaxAgeFlag,
  deployDoor,
  DOOR_ENV_FILE,
  doorEnv,
  doorFiles,
  doorHealth,
  doorServiceDef,
  HEALTH_ARGV,
  parseHealth,
  SHELF_MANIFEST_PATH,
  withBoxUsers,
  type DoorBackendChoice,
  type DoorSources,
} from "../src/cli/door.ts";
import { parseArgs } from "../src/cli/args.ts";
import { envFileText } from "../src/cli/deploy.ts";
import { DEMO_SEED_SOURCE, loadFamily } from "../src/cli/devhome.ts";
import { REPO_ROOT } from "../src/cli/io.ts";
import { main } from "../src/cli/main.ts";
import { doorConfigFromEnv } from "../src/door/config.ts";
import { backendsFromEnv, isHardened, MODE_RULES, PATHS, type ExecResult } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, memIo, sprite } from "./fixtures/cli/fakes.ts";

const DEMO = loadFamily(join(REPO_ROOT, "test/fixtures/cli/family.demo.json"));
const DOOR_URL = "https://bg-door-b642d.sprites.app";
const TODAY: DoorBackendChoice = { pager: "webphones", box: "fake", shelf: "off", boxConnections: null, family: false, doorUrl: DOOR_URL, maxGlasses: 1, demoMaxAgeS: null };
const CONN = "AbCdEfGh12345678";
const enc = (s: string) => new TextEncoder().encode(s);
const HEALTHY = `${JSON.stringify({ ok: true, role: "door", mode: "prod", version: "2.1.0", uptime_s: 3, ledger_ok: true })}\n200`;
const quiet = { log: () => {}, settleMs: 0, sleep: async () => {} };

function sources(): DoorSources {
  const dir = mkdtempSync(join(tmpdir(), "bg-door-src-"));
  mkdirSync(join(dir, "public/js"), { recursive: true });
  writeFileSync(join(dir, "public/drill.html"), "<!doctype html>");
  writeFileSync(join(dir, "public/js/render.js"), "export {}");
  writeFileSync(join(dir, "glass.js"), "GLASS");
  return { publicDir: join(dir, "public"), glassBundle: join(dir, "glass.js"), fakeSeed: DEMO_SEED_SOURCE, demoFamily: DEMO, family: null };
}
const doorFleet = (exec: (argv: readonly string[]) => ExecResult = () => execOk(HEALTHY), extra: Parameters<typeof fakeFleet>[0] = {}) =>
  fakeFleet({ sprites: [{ ...sprite("bg-door"), url: `${DOOR_URL}/` }], exec: (_n, argv) => exec(argv), ...extra });

describe("the door service", () => {
  test("today's env: token transport, webphones, fake Box, no shelf, desk bgx-desk; paths only, no secret values", () => {
    const env = doorEnv(TODAY);
    expect(backendsFromEnv(env)).toEqual({ transport: "token", pager: "webphones", box: "fake", jev: "live", shelf: "off", desk: "bgx-desk", link: "off" });
    expect(env).toMatchObject({ BG_MODE: "prod", BG_TOKEN_FILE: PATHS.door.token, BG_DOOR_URL: DOOR_URL, PORT: "8080", BG_MAX_GLASSES: "1" });
    expect(env.BG_FAMILY).toBeUndefined();
    expect(env.BG_BOX_CONNECTIONS).toBeUndefined();
    expect(doorEnv({ ...TODAY, family: true, box: "gateway", boxConnections: `binder=${CONN},demo=${CONN}` })).toMatchObject({ BG_FAMILY: PATHS.door.family, BG_BOX: "gateway" });
    expect(() => doorEnv({ ...TODAY, box: "gateway" })).toThrow("needs BG_BOX_CONNECTIONS");
  });

  test("the door service is hardened, routes the Sprite URL to port 8080, and never changes: its config is door.env", () => {
    const def = doorServiceDef();
    expect(isHardened(def)).toBe(true);
    expect(def).toMatchObject({ http_port: 8080, dir: PATHS.door.root });
    expect(def.env).toBeUndefined();
    expect(def.args.at(-1)).toBe(`set -a && . ${DOOR_ENV_FILE} && exec ${PATHS.bun} run ${PATHS.door.bundle} serve`);
    const text = envFileText(doorEnv(TODAY));
    expect(text.split("\n")).toContain("BG_SHELF=off");
    expect(text.endsWith("\n")).toBe(true);
    expect(() => envFileText({ BG_DOOR_URL: "https://x; rm -rf ~" })).toThrow("cannot hold safely");
    expect(() => envFileText({ "BAD KEY": "x" })).toThrow();
  });

  test("backends follow what exists: Box ids → gateway, a valid shelf manifest → push, flags win", async () => {
    expect(await chooseBackends(doorFleet(), { family: false, maxGlasses: 1 })).toEqual(TODAY);
    expect((await chooseBackends(doorFleet(), { boxConnections: `binder=${CONN}`, family: false, maxGlasses: 1 })).box).toBe("gateway");
    const withShelf = doorFleet();
    const manifest = { v: 1, model_id: "qwen3:4b-instruct", embed_model: null, ollama_version: "0.40.19", files: [{ path: "runtime/bin/ollama", bytes: 10, sha256: "a".repeat(64), mode: "0755", chunks: 1 }], total_bytes: 10, created_at: "2026-11-29T10:00:00.000Z" };
    withShelf.files.set(`bg-door:${SHELF_MANIFEST_PATH}`, enc(JSON.stringify(manifest)));
    expect((await chooseBackends(withShelf, { family: false, maxGlasses: 1 })).shelf).toBe("push");
    withShelf.files.set(`bg-door:${SHELF_MANIFEST_PATH}`, enc("{}"));
    expect((await chooseBackends(withShelf, { family: false, maxGlasses: 1 })).shelf).toBe("off");
    expect((await chooseBackends(doorFleet(), { pager: "pushover", family: false, maxGlasses: 1 })).pager).toBe("pushover");
    await expect(chooseBackends(doorFleet(), { pager: "sms", family: false, maxGlasses: 1 })).rejects.toThrow("--pager must be webphones | pushover");
  });

  test("deploy door reads the fake Box seed from the repo, not from the cwd", () => {
    expect(DEMO_SEED_SOURCE).toBe(join(REPO_ROOT, "demo/binder.seed.json"));
    expect(existsSync(DEMO_SEED_SOURCE)).toBe(true);
  });

  test("the files: the UI beside door.js, glass.js, the seed and the Demo Family; never the Demo Family as the real one", () => {
    const files = doorFiles(sources());
    expect(files.map((f) => f.path)).toEqual([`${PATHS.door.app}/public/drill.html`, `${PATHS.door.app}/public/js/render.js`, PATHS.door.glassBundle, PATHS.door.fakeSeed, PATHS.door.demoFamily]);
    expect(files.find((f) => f.path === PATHS.door.demoFamily)?.mode).toBe("0600");
    expect(() => doorFiles({ ...sources(), family: DEMO })).toThrow("must be a real family");
    expect(() => doorFiles({ ...sources(), demoFamily: { ...DEMO, family_id: "fam-x" } })).toThrow("is family fam-x");
  });
});

/** door.env's text back into an env record, as `set -a && . door.env` gives the door. */
const envOf = (text: string) => Object.fromEntries(text.trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

describe("--demo-max-age (BG_DEMO_MAX_AGE_S: 1800 while filming)", () => {
  const flags = new Set(["prod"]);
  test("the flag is checked as the door checks the variable: an integer in 120..3600; absent means the door's default", () => {
    expect(demoMaxAgeFlag(parseArgs(["door", "--prod", "--demo-max-age", "1800"], flags))).toBe(1800);
    expect(demoMaxAgeFlag(parseArgs(["door", "--prod"], flags))).toBeNull();
    for (const bad of ["60", "99999", "119", "3601", "1800.5", "half"]) expect(() => demoMaxAgeFlag(parseArgs(["door", "--prod", "--demo-max-age", bad], flags))).toThrow(`--demo-max-age must be an integer in 120..${MODE_RULES.demo.max_age_cap_s}`);
    expect(doorEnv({ ...TODAY, demoMaxAgeS: 1800 }).BG_DEMO_MAX_AGE_S).toBe("1800");
    expect(doorEnv(TODAY).BG_DEMO_MAX_AGE_S).toBeUndefined();
    expect(() => doorEnv({ ...TODAY, demoMaxAgeS: 60 })).toThrow("expected an integer in 120..3600");
  });

  test("deploy door writes it into door.env, and the door's own config reads 1800 s from that file", async () => {
    const fleet = doorFleet();
    const lines: string[] = [];
    const r = await deployDoor(fleet, { bundle: enc("DOOR"), sources: sources(), backends: { ...TODAY, demoMaxAgeS: 1800 } }, { ...quiet, log: (l) => lines.push(l) });
    expect(r.ok).toBe(true);
    const env = envOf(new TextDecoder().decode(fleet.files.get(`bg-door:${DOOR_ENV_FILE}`)));
    expect(env.BG_DEMO_MAX_AGE_S).toBe("1800");
    expect(doorConfigFromEnv(env).demoMaxAgeS).toBe(1800);
    expect(lines[0]).toContain("demo max age 1800 s (--demo-max-age)");
    // a deploy without the flag leaves the variable out: the door's default, 600 s
    const plain = doorFleet();
    await deployDoor(plain, { bundle: enc("DOOR"), sources: sources(), backends: TODAY }, quiet);
    expect(doorConfigFromEnv(envOf(new TextDecoder().decode(plain.files.get(`bg-door:${DOOR_ENV_FILE}`)))).demoMaxAgeS).toBe(MODE_RULES.demo.max_age_s);
  });

  test("deploy door --prod refuses 60 and 99999 before any call", async () => {
    for (const bad of ["60", "99999"]) {
      const fleet = doorFleet();
      const io = memIo({ HOME: "/nonexistent-home" }, { fleet });
      expect(await main(["deploy", "door", "--prod", "--demo-max-age", bad], io)).toBe(2);
      expect(io.errors.join("\n")).toContain("--demo-max-age must be an integer in 120..3600");
      expect(fleet.calls).toEqual([]);
    }
  });
});

describe("--box-users", () => {
  test("replaces the Demo Family's fake Box ids by role, keeps the rest, and refuses roles not on the roster", () => {
    const real = withBoxUsers(DEMO, "child_b=29211450122,child_a=29211450123");
    const id = (role: string) => real.roster.find((r) => r.role === role)?.box_user_id;
    expect([id("child_b"), id("child_a")]).toEqual(["29211450122", "29211450123"]);
    expect(id("spouse")).toBe(DEMO.roster.find((r) => r.role === "spouse")?.box_user_id);
    expect(() => withBoxUsers(DEMO, "uncle=1")).toThrow("not on demo's roster");
    expect(() => withBoxUsers(DEMO, "child_b")).toThrow("is not role=<box user id>");
    expect(() => withBoxUsers(DEMO, "child_b=no<id>")).toThrow("box_user_id");
  });
});

describe("deployDoor", () => {
  test("writes everything under /home/sprite/bg-door, PUTs the hardened door service, checks /health, sets no policy", async () => {
    const fleet = doorFleet();
    const r = await deployDoor(fleet, { bundle: enc("DOOR"), sources: sources(), backends: TODAY }, quiet);
    expect(r).toMatchObject({ ok: true, rolledBack: false });
    expect(r.detail).toContain("/health 200 (mode prod, version 2.1.0)");
    for (const c of fleet.calls) {
      if (c.op.startsWith("fs_")) expect(c.ctx.path!.startsWith(`${PATHS.door.root}/`)).toBe(true);
      expect(["policy_set", "create", "destroy", "checkpoint", "restore"]).not.toContain(c.op);
    }
    const put = fleet.calls.find((c) => c.op === "service_put")!;
    expect(put.ctx.service).toBe("door");
    expect(isHardened(put.ctx.def!)).toBe(true);
    expect(new TextDecoder().decode(fleet.files.get(`bg-door:${DOOR_ENV_FILE}`))).toBe(envFileText(doorEnv(TODAY)));
    expect(fleet.calls.filter((c) => c.op === "exec").every((c) => c.ctx.argv === HEALTH_ARGV)).toBe(true);
  });

  test("a door that never answers /health is rolled back to the previous door.js", async () => {
    let healthy = false;
    const fleet = doorFleet(() => execOk(healthy ? HEALTHY : "curl: (7) Failed to connect to 127.0.0.1 port 8080\n000"));
    fleet.files.set(`bg-door:${PATHS.door.bundle}`, enc("OLD DOOR"));
    const health = async () => {
      const c = await doorHealth(fleet, { deadlineMs: 0, pollMs: 0 });
      healthy = true; // the restored door answers
      return c;
    };
    const r = await deployDoor(fleet, { bundle: enc("NEW DOOR"), sources: sources(), backends: TODAY, health }, quiet);
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.detail).toContain("no answer on port 8080");
    expect(new TextDecoder().decode(fleet.files.get(`bg-door:${PATHS.door.bundle}`))).toBe("OLD DOOR");
  });
});

describe("/health from inside bg-door", () => {
  test("parseHealth reads curl's body and the status on the last line", () => {
    expect(parseHealth(HEALTHY)).toEqual({ status: 200, mode: "prod", version: "2.1.0" });
    expect(parseHealth("curl: (7) Failed to connect\n000")).toEqual({ status: 0, mode: null, version: null });
    expect(parseHealth("")).toEqual({ status: 0, mode: null, version: null });
  });

  test("doorHealth polls until a 200 in prod mode, and gives up at the deadline with the last answer", async () => {
    let n = 0;
    const answers = ["curl: (7) Failed to connect\n000", `${JSON.stringify({ mode: "dev" })}\n200`, HEALTHY];
    const fleet = doorFleet(() => execOk(answers[Math.min(n++, answers.length - 1)]!));
    expect(await doorHealth(fleet, { deadlineMs: 5_000, pollMs: 0 })).toEqual({ ok: true, detail: "/health 200 (mode prod, version 2.1.0)" });
    expect(n).toBe(3);
    const down = doorFleet(() => execOk("\n503"));
    expect(await doorHealth(down, { deadlineMs: 0, pollMs: 0 })).toEqual({ ok: false, detail: "/health 503 after 0 s" });
  });
});
