/**
 * The Demo Family's Box user ids on real Box (BUILD_SPEC §3.6, D30). The glass attributes a plan.md edit by matching
 * the version's modified_by.id to a roster box_user_id, so a gateway-mode door needs the people's own account ids, and
 * the committed demo/family.demo.json (the fake Box's u-* ids) must be refused there. "Real Box" here is the fake Box
 * seeded with SYNTHETIC numeric ids in place of u-ben, u-ada and u-mom, the shape Box gives user ids.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { V, familyIssues, type FakeBoxSeed, type FamilyConfig, type RoleId } from "../src/shared/contracts.ts";
import { boxFamilyCli, boxIdIssues, boxIdsCli, checkFamilyCli, parseIdArgs, readAuthorIds, withBoxUserIds } from "../src/demo/boxusers.ts";
import { createFakeBox } from "../src/demo/fakebox.ts";
import { DEMO_DIR, DEMO_FAMILY_FILE, loadDemoSeed } from "../src/demo/seed.ts";

const seed = loadDemoSeed();
const family = V.family.parse(JSON.parse(readFileSync(DEMO_FAMILY_FILE, "utf8"))) as FamilyConfig;
/** SYNTHETIC Box user ids for the three accounts of the human script. */
const BEN = "31415926535";
const ADA = "27182818284";
const MOM = "16180339887";
const REAL = new Map([
  ["u-ben", BEN],
  ["u-ada", ADA],
  ["u-mom", MOM],
]);
const REAL_IDS = new Map<RoleId, string>([
  ["child_b", BEN],
  ["child_a", ADA],
  ["spouse", MOM],
]);
const swap = (id: string) => REAL.get(id) ?? id;
/** The binder as real Box holds it after demo/box-human-script.md: the same versions, made by the people's own accounts. */
function realBoxSeed(change: (s: FakeBoxSeed) => void = () => undefined): FakeBoxSeed {
  const s: FakeBoxSeed = {
    ...seed,
    users: seed.users.map((u) => ({ ...u, id: swap(u.id) })),
    files: seed.files.map((f) => ({ ...f, versions: f.versions.map((v) => ({ ...v, by: swap(v.by) })) })),
    edits: seed.edits.map((e) => ({ ...e, by: swap(e.by) })),
  };
  change(s);
  return s;
}
const lines = () => {
  const out: string[] = [];
  return { out, print: (l: string) => void out.push(l) };
};

describe("box user ids for the Box the door runs on", () => {
  test("the committed Demo Family fits the fake Box, and is refused for the gateway Box, naming each person", () => {
    expect(boxIdIssues(family, "fake", seed)).toEqual([]);
    const issues = boxIdIssues(family, "gateway", seed);
    expect(issues).toHaveLength(3);
    expect(issues.map((i) => i.split(" has ")[0])).toEqual(["Ben (child_b)", "Ada (child_a)", "Mom (spouse)"]);
    for (const i of issues) expect(i).toContain("only the fake Box uses");
  });

  test("the gateway Box also refuses a missing or shared id; the fake Box refuses an id it never writes as", () => {
    const set = (ids: Record<string, string | null>): FamilyConfig => ({ ...family, roster: family.roster.map((m) => (m.role in ids ? { ...m, box_user_id: ids[m.role]! } : m)) });
    expect(boxIdIssues(set({ child_b: BEN, child_a: null, spouse: BEN }), "gateway", seed)).toEqual([
      "Ada (child_a) has no box_user_id, so the glass cannot tell when they edit plan.md",
      `box_user_id ${BEN} is given to more than one person on call`,
    ]);
    expect(boxIdIssues(set({ child_a: ADA }), "fake", seed)).toEqual([`Ada (child_a) has box_user_id ${ADA}, but the fake Box writes people's versions only as u-ben, u-ada, u-mom`]);
    // The aunt is notify-only: she never edits on camera, so she needs no id.
    expect(family.roster.find((m) => m.role === "aunt")!.box_user_id).toBeNull();
  });

  test("check-family: exit 1 with one plain line per person for the gateway Box, exit 0 for the fake Box, 2 for a bad command", () => {
    const gw = lines();
    expect(checkFamilyCli([DEMO_FAMILY_FILE, "--box", "gateway"], seed, gw.print)).toBe(1);
    expect(gw.out.filter((l) => l.startsWith("problem: "))).toHaveLength(3);
    expect(gw.out.at(-1)).toBe("3 problem(s): this family would leave plan.md edits unattributed on the gateway Box.");
    const fake = lines();
    expect(checkFamilyCli([DEMO_FAMILY_FILE, "--box", "fake"], seed, fake.print)).toBe(0);
    expect(fake.out).toEqual(["ok: Demo Family fits the fake Box."]);
    expect(checkFamilyCli([DEMO_FAMILY_FILE], seed, () => undefined)).toBe(2);
    expect(checkFamilyCli([join(DEMO_DIR, "canaries.json"), "--box", "fake"], seed, () => undefined)).toBe(1);
  });
});

describe("reading the ids from real Box after the human script", () => {
  test("each person's id comes from the versions the script has them upload; the agent's files are not used", async () => {
    const r = await readAuthorIds(createFakeBox({ seed: realBoxSeed() }), seed, family);
    expect(r.problems).toEqual([]);
    expect([...r.ids].map(([role, u]) => [role, u.id, u.name])).toEqual([
      ["child_b", BEN, "Ben Demo"],
      ["spouse", MOM, "Linda Demo"],
      ["child_a", ADA, "Ada Demo"],
    ]);
    // README v1, plan.md v1-v5, medical/dad.md v1-v3, medical/mom.md v1: ten human versions, as in the script's table.
    expect(r.versions.map((v) => `${v.path} v${v.version} ${v.role}`)).toEqual([
      "README.md v1 child_b",
      "plan.md v1 child_b",
      "plan.md v2 spouse",
      "plan.md v3 child_a",
      "plan.md v4 child_b",
      "plan.md v5 child_b",
      "medical/dad.md v1 child_b",
      "medical/dad.md v2 child_b",
      "medical/dad.md v3 spouse",
      "medical/mom.md v1 spouse",
    ]);
  });

  test("with those ids, Ada's live edit on real Box is hers: the role whose box_user_id made plan.md v6 is child_a", async () => {
    const box = createFakeBox({ seed: realBoxSeed() });
    const r = await readAuthorIds(box, seed, family);
    const gateway = withBoxUserIds(family, new Map([...r.ids].map(([role, u]) => [role, u.id])), seed);
    expect([V.family.check(gateway).issues, familyIssues(gateway), boxIdIssues(gateway, "gateway", seed)]).toEqual([[], [], []]);
    const v6 = await box.applyEdit("ada_first_tonight");
    expect(v6.version_number).toBe(6);
    // §3.6: edited_by is the role whose box_user_id made the version. The committed family names nobody for it.
    expect(gateway.roster.find((m) => m.box_user_id === v6.modified_by!.id)?.role).toBe("child_a");
    expect(family.roster.find((m) => m.box_user_id === v6.modified_by!.id)).toBeUndefined();
    // Mom's line on the ER sheet is quoted under her family name, not her Box account's.
    expect(gateway.roster.find((m) => m.box_user_id === MOM)?.display_name).toBe("Mom");
  });

  test("an upload from the wrong account: two people on one account, and neither id is offered", async () => {
    const box = createFakeBox({ seed: realBoxSeed((s) => void (s.files.find((f) => f.path === "plan.md")!.versions[2]!.by = BEN)) });
    const r = await readAuthorIds(box, seed, family);
    expect(r.problems).toEqual([`Ben and Ada uploaded from the same Box account (${BEN}); each person uses their own`]);
    expect([...r.ids.keys()]).toEqual(["spouse"]);
  });

  test("one person on two accounts, a file uploaded by the agent account, an extra version, a missing file", async () => {
    const twoAccounts = await readAuthorIds(createFakeBox({ seed: realBoxSeed((s) => void (s.files.find((f) => f.path === "README.md")!.versions[0]!.by = MOM)) }), seed, family);
    expect(twoAccounts.problems).toEqual([`Ben's uploads come from 2 Box accounts: Linda Demo (${MOM}), Ben Demo (${BEN})`]);
    const byAgent = await readAuthorIds(createFakeBox({ seed: realBoxSeed((s) => void (s.files.find((f) => f.path === "medical/mom.md")!.versions[0]!.by = s.agent.id)) }), seed, family);
    expect(byAgent.problems).toEqual(["medical/mom.md v1 was uploaded by the agent account (Break Glass agent), not by Mom's own account"]);
    expect(byAgent.ids.get("spouse")?.id).toBe(MOM);

    const extra = createFakeBox({ seed: realBoxSeed() });
    const plan = seed.files.find((f) => f.path === "plan.md")!.versions.at(-1)!.content;
    await extra.humanWrite("plan.md", `${plan}\nOne more line.\n`, BEN);
    const r = await readAuthorIds(extra, seed, family);
    expect(r.problems).toEqual(["plan.md has 6 version(s) in Box; the script makes 5, so its authors cannot be matched", "no Box user id was found for Ada (child_a)"]);

    const missing = realBoxSeed((s) => void (s.files = s.files.filter((f) => f.path !== "medical/mom.md")));
    expect((await readAuthorIds(createFakeBox({ seed: missing }), seed, family)).problems).toEqual(["medical/mom.md is not in Box"]);
  });

  test("no folder shared with the agent account: nothing else is read", async () => {
    const box = createFakeBox({ seed: { ...realBoxSeed(), root: "Family Binder" } });
    expect(await readAuthorIds(box, seed, family)).toEqual({ ids: new Map(), versions: [], problems: ['Box has no "Demo Family" folder shared with this account'], warnings: [] });
  });
});

describe("box-ids and box-family", () => {
  test("box-ids prints every human version's author and the box-family line to run next", async () => {
    const p = lines();
    const connections: string[] = [];
    const code = await boxIdsCli(["--connection", "conn-box-demo1"], {
      seed,
      family,
      boxFor: async (id) => {
        connections.push(id);
        return createFakeBox({ seed: realBoxSeed() });
      },
      print: p.print,
    });
    expect([code, connections]).toEqual([0, ["conn-box-demo1"]]);
    expect(p.out).toContain(`plan.md v3: Ada Demo (${ADA}); the script: Ada ("Ada Demo")`);
    expect(p.out.filter((l) => l.startsWith("warning: "))).toEqual([]);
    expect(p.out.filter((l) => / \((child_b|child_a|spouse)\): /.test(l))).toEqual([`Ben (child_b): ${BEN} (Ben Demo)`, `Ada (child_a): ${ADA} (Ada Demo)`, `Mom (spouse): ${MOM} (Linda Demo)`]);
    expect(p.out.slice(-2)).toEqual([
      `ok. Setup A: ./break-glass deploy door --prod --box gateway --box-users child_b=${BEN},child_a=${ADA},spouse=${MOM}`,
      `Setup B: bun run src/demo/seed.ts box-family Ben=${BEN} Ada=${ADA} Mom=${MOM} > <file outside the repo>`,
    ]);
    expect(await boxIdsCli([], { seed, family, boxFor: async () => createFakeBox({ seed }), print: () => undefined })).toBe(2);
    const down = lines();
    const unreachable = async () => {
      throw new Error("gateway answered 403");
    };
    expect(await boxIdsCli(["--connection", "conn-box-demo1"], { seed, family, boxFor: unreachable, print: down.print })).toBe(1);
    expect(down.out).toEqual(["problem: Box could not be read: gateway answered 403"]);
  });

  test("box-ids cannot see whose account is whose: swapped browser profiles pass with swapped ids, but each person whose account has another name gets a warning", async () => {
    // Ben's steps were uploaded from Ada's account and Ada's step from Ben's; the accounts keep their own names.
    const flip = (id: string) => (id === BEN ? ADA : id === ADA ? BEN : id);
    const swapped = realBoxSeed((s) => {
      s.files = s.files.map((f) => ({ ...f, versions: f.versions.map((v) => ({ ...v, by: flip(v.by) })) }));
      s.edits = s.edits.map((e) => ({ ...e, by: flip(e.by) }));
    });
    const r = await readAuthorIds(createFakeBox({ seed: swapped }), seed, family);
    expect([r.problems, r.ids.get("child_b")?.id, r.ids.get("child_a")?.id]).toEqual([[], ADA, BEN]);
    expect(r.warnings).toEqual([
      `Ben's uploads came from "Ada Demo", the account the script gives Ada: if two browser profiles were swapped, these ids are swapped too`,
      `Ada's uploads came from "Ben Demo", the account the script gives Ben: if two browser profiles were swapped, these ids are swapped too`,
    ]);
    const p = lines();
    expect(await boxIdsCli(["--connection", "conn-box-demo1"], { seed, family, boxFor: async () => createFakeBox({ seed: swapped }), print: p.print })).toBe(0);
    expect(p.out).toContain(`plan.md v3: Ben Demo (${BEN}); the script: Ada ("Ada Demo")`);
    expect(p.out.filter((l) => l.startsWith("warning: "))).toEqual([...r.warnings.map((w) => `warning: ${w}.`), "warning: 2 person(s) above uploaded from an account with another name than the script gives it. Read each person's line before you use these ids."]);
    // The commands still come last, after the warnings.
    expect(p.out.at(-2)).toStartWith("ok. Setup A: ");
    expect(p.out.at(-1)).toStartWith("Setup B: ");

    // An account named otherwise (not anyone else's name): a warning to check it, still not an error.
    const renamed = await readAuthorIds(createFakeBox({ seed: realBoxSeed((s) => void (s.users = s.users.map((u) => (u.id === MOM ? { ...u, name: "Linda D." } : u)))) }), seed, family);
    expect([renamed.problems, renamed.warnings]).toEqual([[], [`Mom's uploads came from "Linda D.", not "Linda Demo" as the script names that account: check that it is Mom's own`]]);
    // The script's names in another case or spacing are the same name.
    const spaced = await readAuthorIds(createFakeBox({ seed: realBoxSeed((s) => void (s.users = s.users.map((u) => (u.id === BEN ? { ...u, name: " ben  demo " } : u)))) }), seed, family);
    expect(spaced.warnings).toEqual([]);
  });

  test("box-family writes the gateway Demo Family, which check-family accepts; fake ids or unknown people are refused", () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(boxFamilyCli([`Ben=${BEN}`, `ada=${ADA}`, `spouse=${MOM}`], family, seed, (l) => void out.push(l), (l) => void err.push(l))).toBe(0);
    const written = V.family.parse(JSON.parse(out.join("\n")));
    expect(written.roster.map((m) => [m.role, m.box_user_id])).toEqual([...[...REAL_IDS].map(([role, id]) => [role, id]), ["aunt", null]]);
    expect({ ...written, roster: written.roster.map((m) => ({ ...m, box_user_id: null })) }).toEqual({ ...family, roster: family.roster.map((m) => ({ ...m, box_user_id: null })) });
    expect(err).toEqual([]);

    const refused: string[] = [];
    expect(boxFamilyCli(["Ben=u-ben", `Ada=${ADA}`, `Mom=${MOM}`], family, seed, () => undefined, (l) => void refused.push(l))).toBe(1);
    expect(refused[0]).toContain("Ben (child_b) has box_user_id u-ben, which only the fake Box uses");
    expect(() => parseIdArgs(["Uncle=1"], family)).toThrow('"Uncle=1" is not <person>=<Box user id>');
    expect(() => parseIdArgs(["Ben=1", "child_b=2"], family)).toThrow("Ben is given twice");
    expect(boxFamilyCli([`Ben=${BEN}`], family, seed, () => undefined, () => undefined)).toBe(1);
    expect(boxFamilyCli([], family, seed, () => undefined, () => undefined)).toBe(2);
  });
});

describe("demo/box-human-script.md", () => {
  test("after the uploads it has the team read the three Box user ids and start the door with them", () => {
    const script = readFileSync(join(DEMO_DIR, "box-human-script.md"), "utf8");
    for (const s of ["box-ids --connection", "--box-users child_b=", "box-family Ben=", "check-family", "--box gateway", "BG_DEMO_FAMILY="]) expect({ s, found: script.includes(s) }).toEqual({ s, found: true });
    expect(script.indexOf("box-ids --connection")).toBeGreaterThan(script.indexOf("| 10 | Mom |"));
    expect(script.indexOf("box-ids --connection")).toBeLessThan(script.indexOf("## On camera"));
  });

  test("it claims only what box-ids checks, and has the reader match each person's line to the account names it gives", () => {
    const script = readFileSync(join(DEMO_DIR, "box-human-script.md"), "utf8").replace(/\s+/g, " ");
    // box-ids sees ids and names, never whose account is whose: it cannot check that a version came from the right person.
    expect(script).not.toContain("came from the account the table names");
    expect(script).toContain("each person's versions came from one account, no two people share an account, and none came from the agent account");
    expect(script).toContain("read the lines before you use the ids");
    // The names the reader must see are the ones the script tells them to give the accounts, which box-ids warns against.
    for (const u of seed.users) expect({ name: u.name, named: script.includes(`**${u.name}**`), checked: script.split("read the lines before you use the ids")[1]!.includes(u.name) }).toEqual({ name: u.name, named: true, checked: true });
  });
});
