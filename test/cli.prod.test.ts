import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/cli/io.ts";
import { main } from "../src/cli/main.ts";
import { SITE_DIR } from "../src/cli/init.ts";
import { PRIVILEGES_SETTLE_MS, siteConfigFor, TOKEN_STAT_ARGV } from "../src/cli/prod.ts";
import { parseSpriteInfo } from "../src/cli/sprite-cli.ts";
import { DESK_EGRESS, DOOR_EGRESS, PATHS, PRIVILEGES } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, fakeSpriteCli, memIo, sprite, type FakeFleet } from "./fixtures/cli/fakes.ts";
import { loadFamily } from "../src/cli/devhome.ts";

const DEMO = join(REPO_ROOT, "test/fixtures/cli/family.demo.json");
const ADMIN = { BG_APPROVED_ADMIN: "1", BG_DEMO_FAMILY: DEMO, HOME: "/nonexistent-home" };

function door(policies: { network?: unknown; privileges?: unknown } = { network: { rules: [...DOOR_EGRESS] }, privileges: { ...PRIVILEGES } }, extra: string[] = [], serviceStatus?: true) {
  return fakeFleet({
    sprites: [{ ...sprite("bg-door"), url: "https://bg-door-b642d.sprites.app" }, ...extra.map((n) => sprite(n))],
    policies: { "bg-door": policies },
    ...(serviceStatus ? { serviceStatus } : {}),
    exec: (name, argv) => {
      expect(name).toBe("bg-door");
      expect(argv).toEqual(TOKEN_STAT_ARGV);
      return execOk("400 sprite 113\n");
    },
  });
}
const doorPolicyWrites = (fleet: FakeFleet) => fleet.calls.filter((c) => c.op === "policy_set" && c.name === "bg-door");

/** Every run writes site/config.json to its own temp dir (--site), never to W4's site/ in the repo. */
async function initProd(fleet: FakeFleet, args: string[], env: Record<string, string> = ADMIN, cliFacts = {}) {
  const cli = fakeSpriteCli(fleet, { "bg-door": { labels: ["bg-door"] }, ...cliFacts });
  // record each wait and where it fell in the call log, instead of waiting a minute
  const slept: Array<{ ms: number; at: number }> = [];
  const io = memIo(env, { fleet, cli, sleep: async (ms) => void slept.push({ ms, at: fleet.calls.length }) });
  const site = mkdtempSync(join(tmpdir(), "bg-site-"));
  const code = await main(["init", "--prod", "--site", site, ...args], io);
  return { code, io, cli, slept, site };
}
const privilegesPosts = (fleet: FakeFleet) => fleet.calls.filter((c) => c.op === "policy_set" && c.ctx.kind === "privileges");

describe("init --prod on bg-door", () => {
  test("refused without BG_APPROVED_ADMIN=1, before any call", async () => {
    const fleet = door();
    const { code, io } = await initProd(fleet, [], { HOME: "/nonexistent-home" });
    expect(code).toBe(2);
    expect(io.errors.join("\n")).toContain("only with BG_APPROVED_ADMIN=1");
    expect(fleet.calls).toEqual([]);
  });

  test("detects DOOR_EGRESS, the privileges policy and the token, skips them, and never POSTs a policy on bg-door", async () => {
    const fleet = door();
    const { code, io } = await initProd(fleet, ["--no-deploy"]);
    expect(io.errors).toEqual([]);
    expect(code).toBe(0);
    const out = io.lines.join("\n");
    expect(out).toContain("ok   bg-door network: DOOR_EGRESS reads back: skipped");
    expect(out).toContain("ok   bg-door privileges: noNewPrivileges reads back: skipped (never POSTed again)");
    expect(out).toContain("ok   bg-door token: mode 0400, owner sprite, 113 B (content not read)");
    expect(out).toContain("ok   bg-door url: https://bg-door-b642d.sprites.app: auth sprite (private)");
    expect(doorPolicyWrites(fleet)).toEqual([]);
    expect(fleet.calls.filter((c) => c.op.startsWith("fs_"))).toEqual([]);
  });

  test("init --prod never POSTs bg-door's privileges policy, even when it reads back unset or the egress differs", async () => {
    const fleet = door({ network: { rules: [{ domain: "*", action: "allow" }] }, privileges: null });
    const { code, io } = await initProd(fleet, ["--no-deploy", "--card"]);
    expect(code).toBe(1);
    const out = io.lines.join("\n");
    expect(out).toContain("FAIL bg-door network: reads back as * allow, not DOOR_EGRESS; left as it is (only `shelf build` changes it)");
    expect(out).toContain("FAIL bg-door privileges: reads back as null; never POSTed on bg-door (I-25)");
    expect(doorPolicyWrites(fleet)).toEqual([]);
  });
});

describe("init --prod and bgx-desk", () => {
  test("without the card: bgx-desk is not created, and init says it needs the card", async () => {
    const fleet = door();
    const { code, io, cli } = await initProd(fleet, []);
    expect(code).toBe(0);
    expect(io.lines.join("\n")).toContain("bgx-desk bgx-desk: needs the card (a 4th Sprite: Pay As You Go); rerun with --card once it is added");
    expect(cli.created).toEqual([]);
    expect(fleet.calls.some((c) => c.name === "bgx-desk" && c.op !== "get")).toBe(false);
  });

  test("with the card: create with the bg-desk label, DESK_EGRESS read back, privileges first, ≥ 60 s, then deploy desk --prod", async () => {
    const fleet = door();
    const bundle = join(mkdtempSync(join(tmpdir(), "bg-prod-")), "desk.js");
    writeFileSync(bundle, "console.log('desk')");
    const { code, io, cli, slept } = await initProd(fleet, ["--card", "--bundle", bundle]);
    expect(io.errors).toEqual([]);
    expect(code).toBe(0);
    expect(cli.created).toEqual([{ name: "bgx-desk", labels: ["bg-desk"] }]);
    const desk = fleet.calls.map((c, i) => ({ ...c, i })).filter((c) => c.name === "bgx-desk");
    const policyOps = desk.filter((c) => c.op.startsWith("policy_")).map((c) => `${c.op} ${c.ctx.kind}`);
    expect(policyOps).toEqual(["policy_set network", "policy_get network", "policy_set privileges", "policy_get privileges", "policy_get network"]);
    expect(desk.find((c) => c.op === "policy_set" && c.ctx.kind === "network")!.ctx.body).toEqual({ rules: DESK_EGRESS });
    expect(desk.find((c) => c.op === "policy_set" && c.ctx.kind === "privileges")!.ctx.body).toEqual(PRIVILEGES);
    const wait = slept.find((s) => s.ms >= PRIVILEGES_SETTLE_MS)!;
    expect(wait.ms).toBeGreaterThanOrEqual(60_000);
    const privilegesAt = desk.find((c) => c.op === "policy_set" && c.ctx.kind === "privileges")!.i;
    const writes = desk.filter((c) => c.op === "fs_write" || c.op === "service_put");
    expect(writes.length).toBeGreaterThan(0);
    expect(privilegesAt).toBeLessThan(wait.at);
    expect(writes.every((c) => c.i >= wait.at)).toBe(true);
    expect(writes.every((c) => c.op !== "fs_write" || c.ctx.path!.startsWith(`${PATHS.desk.root}/`))).toBe(true);
    expect(doorPolicyWrites(fleet)).toEqual([]);
  });

  test("an existing bgx-desk is checked: egress re-POSTed only if wrong, privileges never POSTed on a desk a deploy touched", async () => {
    const fleet = door(undefined, ["bgx-desk"], true);
    fleet.files.set(`bgx-desk:${PATHS.desk.root}/app`, new Uint8Array());
    const { code, io, cli } = await initProd(fleet, ["--card", "--no-deploy"], ADMIN, { "bgx-desk": { labels: ["bg-desk"] } });
    expect(cli.created).toEqual([]);
    const out = io.lines.join("\n");
    expect(out).toContain("ok   bgx-desk label: labels: bg-desk");
    expect(out).toContain("ok   bgx-desk network: POSTed DESK_EGRESS; reads back as api.sprites.dev allow, api.apify.com allow, * deny");
    expect(out).toContain(`FAIL bgx-desk privileges: not set; init POSTs it only before any desk file (the POST restarts the Sprite), and ${PATHS.desk.root} holds app`);
    expect(code).toBe(1);
    expect(privilegesPosts(fleet)).toEqual([]);
    // the same with only the service defined, or a Fleet that cannot read services
    const served = door(undefined, ["bgx-desk"], true);
    served.services.set("bgx-desk:bg-desk", { cmd: "x", args: [], needs: [] });
    expect((await initProd(served, ["--card", "--no-deploy"])).io.lines.join("\n")).toContain("and service bg-desk is defined (running)");
    expect((await initProd(door(undefined, ["bgx-desk"]), ["--card", "--no-deploy"])).io.lines.join("\n")).toContain("and this Fleet cannot read services");
    expect(privilegesPosts(served)).toEqual([]);
  });

  test("a bad --jev or a missing --family file fails before any call, so bgx-desk is never created ahead of a deploy that cannot run", async () => {
    const fleet = door();
    const bad = await initProd(fleet, ["--card", "--jev", "typesafe"]);
    expect(bad.code).toBe(2);
    expect(bad.io.errors.join("\n")).toContain("--jev must be fixtures | live");
    expect(fleet.calls).toEqual([]);
    expect(bad.cli.created).toEqual([]);
    const other = door();
    const missing = await initProd(other, ["--card", "--family", "/nonexistent-home/family.json"]);
    expect(missing.code).toBe(1);
    expect(other.calls).toEqual([]);
    expect(missing.cli.created).toEqual([]);
  });

  test("a rerun after an init that stopped right after the create: privileges POSTed once, ≥ 60 s, then deploy desk --prod", async () => {
    // bgx-desk exists with its label, no policy, nothing under the desk root and no bg-desk service
    const fleet = door(undefined, ["bgx-desk"], true);
    const bundle = join(mkdtempSync(join(tmpdir(), "bg-prod-")), "desk.js");
    writeFileSync(bundle, "console.log('desk')");
    const { code, io, slept } = await initProd(fleet, ["--card", "--bundle", bundle], ADMIN, { "bgx-desk": { labels: ["bg-desk"] } });
    expect(io.errors).toEqual([]);
    expect(code).toBe(0);
    expect(io.lines.join("\n")).toContain("ok   bgx-desk privileges: POSTed once (no desk file and no bg-desk service yet), reads back as");
    const desk = fleet.calls.map((c, i) => ({ ...c, i })).filter((c) => c.name === "bgx-desk");
    expect(desk.filter((c) => c.op.startsWith("policy_")).map((c) => `${c.op} ${c.ctx.kind}`)).toEqual(["policy_get network", "policy_get privileges", "policy_set network", "policy_get network", "policy_set privileges", "policy_get privileges", "policy_get network"]);
    const wait = slept.find((s) => s.ms >= PRIVILEGES_SETTLE_MS)!;
    const writes = desk.filter((c) => c.op === "fs_write" || c.op === "service_put");
    expect(writes.length).toBeGreaterThan(0);
    expect(privilegesPosts(fleet)[0]!.ctx.body).toEqual(PRIVILEGES);
    expect(writes.every((c) => c.i >= wait.at)).toBe(true);
    // the next rerun reads the policy back and POSTs nothing
    const before = privilegesPosts(fleet).length;
    await initProd(fleet, ["--card", "--no-deploy"], ADMIN, { "bgx-desk": { labels: ["bg-desk"] } });
    expect(privilegesPosts(fleet).length).toBe(before);
  });
});

/** A synthetic real family: the Demo Family under another id and label, with an "anyone with the link" Box URL. */
function syntheticRealFamily(dir: string): string {
  const demo = loadFamily(DEMO);
  const path = join(dir, "family.synthetic-real.json");
  writeFileSync(path, JSON.stringify({ ...demo, family_id: "fam-synth1", label: "The Synthetic-Surname Family", box_root: "Family Binder", auth: { ...demo.auth, demo_pin: null }, box_shared_url: "https://app.box.com/s/SYNTHETICLINKFORTEST0001" }, null, 2));
  return path;
}

describe("init --prod and W4's site", () => {
  test("with --family <real>, site/config.json gets the Demo Family's label and no Box link (SEC-10)", async () => {
    const real = syntheticRealFamily(mkdtempSync(join(tmpdir(), "bg-real-")));
    const { code, io, site } = await initProd(door(), ["--no-deploy", "--family", real]);
    expect(code).toBe(0);
    const written = readFileSync(join(site, "config.json"), "utf8");
    expect(JSON.parse(written)).toEqual({ v: 1, door_url: "https://bg-door-b642d.sprites.app", box_binder_url: null, family_label: loadFamily(DEMO).label });
    expect(written).not.toContain("Synthetic-Surname");
    expect(written).not.toContain("SYNTHETICLINK");
    expect(io.lines.join("\n")).toContain("fam-synth1's label and Box link never go on the public site");
  });

  test("the default path, in a temp copy of the repo: init --prod --family <real> with no --site keeps the tracked site/config.json on the Demo Family", () => {
    const copy = realpathSync(mkdtempSync(join(tmpdir(), "bg-repo-copy-")));
    for (const d of ["src", "site", "demo", "test/fixtures/cli"]) cpSync(join(REPO_ROOT, d), join(copy, d), { recursive: true });
    const tracked = { v: 1, door_url: "https://bg-door-b642d.sprites.app", box_binder_url: null, family_label: "Demo Family" };
    writeFileSync(join(copy, "site/config.json"), `${JSON.stringify(tracked, null, 2)}\n`);
    const real = syntheticRealFamily(copy);
    // the copy's own main() and fakes, so REPO_ROOT (and the default site directory) is the copy
    writeFileSync(
      join(copy, "run-init.ts"),
      [
        `import { main } from "./src/cli/main.ts";`,
        `import { SITE_DIR } from "./src/cli/init.ts";`,
        `import { TOKEN_STAT_ARGV } from "./src/cli/prod.ts";`,
        `import { DOOR_EGRESS, PRIVILEGES } from "./src/shared/contracts.ts";`,
        `import { execOk, fakeFleet, fakeSpriteCli, memIo, sprite } from "./test/fixtures/cli/fakes.ts";`,
        `const fleet = fakeFleet({ sprites: [{ ...sprite("bg-door"), url: "https://bg-door-b642d.sprites.app" }], policies: { "bg-door": { network: { rules: [...DOOR_EGRESS] }, privileges: { ...PRIVILEGES } } }, exec: (_n, argv) => (argv === TOKEN_STAT_ARGV ? execOk("400 sprite 113\\n") : execOk("")) });`,
        `const io = memIo({ BG_APPROVED_ADMIN: "1", BG_DEMO_FAMILY: ${JSON.stringify(join(copy, "test/fixtures/cli/family.demo.json"))}, HOME: "/nonexistent-home" }, { fleet, cli: fakeSpriteCli(fleet, { "bg-door": { labels: ["bg-door"] } }) });`,
        `const code = await main(["init", "--prod", "--family", ${JSON.stringify(real)}, "--no-deploy"], io);`,
        `console.log(JSON.stringify({ code, siteDir: SITE_DIR, errors: io.errors }));`,
      ].join("\n"),
    );
    const p = Bun.spawnSync([process.execPath, "run", join(copy, "run-init.ts")], { cwd: copy, env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-home", AGENT_HOME: mkdtempSync(join(tmpdir(), "bg-agent-")) } });
    const out = JSON.parse(p.stdout.toString().trim().split("\n").at(-1)!) as { code: number; siteDir: string; errors: string[] };
    expect(out).toEqual({ code: 0, siteDir: join(copy, "site"), errors: [] });
    const after = JSON.parse(readFileSync(join(copy, "site/config.json"), "utf8"));
    expect(after.box_binder_url).toBeNull();
    expect(after.family_label).toBe(loadFamily(DEMO).label);
    expect(JSON.stringify(after)).not.toContain("Synthetic");
  });

  test("site/config.json goes to --site; the repo's site/config.json is byte-identical before and after", async () => {
    const repoSite = join(SITE_DIR, "config.json");
    const before = existsSync(repoSite) ? readFileSync(repoSite) : null;
    const { code, site } = await initProd(door(), ["--no-deploy"]);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(site, "config.json"), "utf8"))).toEqual(siteConfigFor("https://bg-door-b642d.sprites.app", loadFamily(DEMO)));
    expect(existsSync(repoSite) ? readFileSync(repoSite) : null).toEqual(before);
  });
});

describe("helpers", () => {
  test("sprite info lines parse into URL, auth and labels", () => {
    const text = "Name: bg-door\nOrganization: o-o-jae\nStatus: cold\nURL: https://bg-door-b642d.sprites.app\nAuth: sprite\nLabels: bg-door\n";
    expect(parseSpriteInfo(text)).toEqual({ url: "https://bg-door-b642d.sprites.app", auth: "sprite", labels: ["bg-door"] });
    expect(parseSpriteInfo("Name: x\nLabels: a, b\n").labels).toEqual(["a", "b"]);
    expect(parseSpriteInfo("Name: x\nLabels: (none)\n").labels).toEqual([]);
  });

  test("site/config.json values come from the door's URL and the family", () => {
    const demo = loadFamily(DEMO);
    expect(siteConfigFor("https://bg-door-b642d.sprites.app", demo)).toEqual({ v: 1, door_url: "https://bg-door-b642d.sprites.app", box_binder_url: null, family_label: demo.label });
  });
});
