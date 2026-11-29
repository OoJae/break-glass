/**
 * Every Demo Family file validates and tells one consistent story: family.demo.json, plan.md (all versions and edits),
 * the verified record and its source copy, the open proposal, the removed-line fixture, the scripted edits, the
 * canaries, the SYNTHETIC banners and the 555-01xx phone numbers.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FAKE_EDIT_IDS, V, binderPathMounted, familyIssues, parsePlanMd, parseRecordMd, type FakeBoxSeed, type FamilyConfig } from "../src/shared/contracts.ts";
import { createFakeBox } from "../src/demo/fakebox.ts";
import { DEMO_DIR, loadDemoSeed } from "../src/demo/seed.ts";

const ROOT = join(DEMO_DIR, "..");
const BANNER = "> SYNTHETIC: fictional people.";
const family = V.family.parse(JSON.parse(readFileSync(join(DEMO_DIR, "family.demo.json"), "utf8"))) as FamilyConfig;
const seed = loadDemoSeed();
const fixture = loadDemoSeed(join(DEMO_DIR, "fixtures/removed-line.seed.json"));
const canaries = JSON.parse(readFileSync(join(DEMO_DIR, "canaries.json"), "utf8")) as {
  banner: string;
  synthetic: boolean;
  canaries: Array<{ id: string; drug: string; path: string; text: string; paraphrase: string }>;
};

const versionsOf = (s: FakeBoxSeed, path: string) => s.files.find((f) => f.path === path)!.versions;
const currentOf = (s: FakeBoxSeed, path: string) => versionsOf(s, path).at(-1)!;
const sha1 = (t: string) => createHash("sha1").update(t).digest("hex");
/** Lines added to and removed from `before` (as multisets), the way the ER sheet quotes them. */
function lineDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const take = (from: string[], minus: string[]) => {
    const pool = [...minus];
    return from.filter((l) => {
      const i = pool.indexOf(l);
      if (i < 0) return l.trim() !== "";
      pool.splice(i, 1);
      return false;
    });
  };
  const b = before.split("\n");
  const a = after.split("\n");
  return { added: take(a, b), removed: take(b, a) };
}
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map((f) => join(dir, String(f)))
    .filter((f) => statSync(f).isFile());
}
const roleOfUser = new Map(family.roster.flatMap((m) => (m.box_user_id ? [[m.box_user_id, m.role] as const] : [])));

describe("family.demo.json", () => {
  test("validates and meets familyIssues", () => {
    expect(familyIssues(family)).toEqual([]);
  });

  test("weekend order Ben #1 (owner), Ada #2, Mom #3; Aunt Rosa notify-only; Box ids for the three on call", () => {
    const onCall = family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!);
    expect(onCall.map((m) => [m.role, m.display_name])).toEqual([
      ["child_b", "Ben"],
      ["child_a", "Ada"],
      ["spouse", "Mom"],
    ]);
    expect(family.owner).toBe("child_b");
    expect(family.roster.find((m) => m.role === "aunt")).toMatchObject({ display_name: "Aunt Rosa", rank: null, box_user_id: null });
    const users = new Set(seed.users.map((u) => u.id));
    for (const m of onCall) expect(users.has(m.box_user_id!)).toBe(true);
    expect(family.roster.every((m) => m.pushover_user === null)).toBe(true);
  });

  test("Chicago, Northwestern Memorial ER as hosp_02, demo PIN 4242, the Pages origin", async () => {
    expect(family.tz).toBe("America/Chicago");
    expect(family.places.find((p) => p.id === "hosp_02")).toEqual({ id: "hosp_02", kind: "hosp", name: "Northwestern Memorial ER", lat: 41.8955, lon: -87.6208 });
    expect(family.auth.demo_pin).toBe("4242");
    expect(await Bun.password.verify("4242", family.auth.pin_hash)).toBe(true);
    expect(family.cors_origins).toEqual(["https://oojae.github.io"]);
    expect(family.box_root).toBe("Demo Family");
  });
});

describe("plan.md", () => {
  test("every version and the Ada edit parse with no issues and name only the family's roles and places", () => {
    const texts = [...versionsOf(seed, "plan.md").map((v) => v.content), seed.edits.find((e) => e.edit_id === "ada_first_tonight")!.content];
    const roles = new Set(family.roster.map((m) => m.role));
    const places = new Set(family.places.map((p) => p.id));
    for (const t of texts) {
      const p = parsePlanMd(t);
      expect(p.issues).toEqual([]);
      for (const r of [...p.on_call.map((o) => o.role), ...p.notify]) expect(roles.has(r)).toBe(true);
      for (const id of Object.values(p.places)) expect(places.has(id)).toBe(true);
      for (const s of p.allow_auto) expect(family.allow_auto).toContain(s);
    }
  });

  test("the current plan (v5 by Ben) has the weekend order, the aunt to notify and what the agent may do alone", () => {
    expect(versionsOf(seed, "plan.md").length).toBe(5);
    expect(currentOf(seed, "plan.md").by).toBe("u-ben");
    const p = parsePlanMd(currentOf(seed, "plan.md").content);
    expect(p.on_call.map((o) => o.role)).toEqual(["child_b", "child_a", "spouse"]);
    expect(p.places).toEqual({ er: "hosp_02", home: "home" });
    expect(p.notify).toEqual(["aunt"]);
    expect(p.allow_auto).toEqual(["notify_relative", "pharmacy_lookup"]);
    expect(p.needs).toEqual({ pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: "aunt" });
  });
});

describe("the scripted edits (FAKE_EDIT_IDS)", () => {
  test("all three exist, and ada_first_tonight makes child_a #1, in her words, as plan.md v6 by Ada", async () => {
    expect(seed.edits.map((e) => e.edit_id).sort()).toEqual([...FAKE_EDIT_IDS].sort());
    const box = createFakeBox({ seed });
    const entry = await box.applyEdit("ada_first_tonight");
    expect(entry.version_number).toBe(6);
    expect(roleOfUser.get(entry.modified_by!.id)).toBe("child_a");
    const text = await box.readText(entry.id);
    expect(text).toContain("Tonight I'm first, I'm five minutes away.");
    expect(parsePlanMd(text).on_call.map((o) => o.role)).toEqual(["child_a", "child_b", "spouse"]);
  });

  test("mom_new_med_note adds exactly one line to medical/dad.md, by Mom", async () => {
    const box = createFakeBox({ seed });
    const entry = await box.applyEdit("mom_new_med_note");
    expect(roleOfUser.get(entry.modified_by!.id)).toBe("spouse");
    const d = lineDiff(currentOf(seed, "medical/dad.md").content, await box.readText(entry.id));
    expect(d.removed).toEqual([]);
    expect(d.added.length).toBe(1);
  });

  test("ben_approves_proposal ticks the box as Ben (not the agent), and the seeded proposal is open", async () => {
    expect(currentOf(seed, "Proposals/P-0004-dad.md").content).toContain("- [ ] Approve");
    const box = createFakeBox({ seed });
    const entry = await box.applyEdit("ben_approves_proposal");
    expect(entry.modified_by!.id).not.toBe(seed.agent.id);
    expect(roleOfUser.get(entry.modified_by!.id)).toBe("child_b");
    const d = lineDiff(currentOf(seed, "Proposals/P-0004-dad.md").content, await box.readText(entry.id));
    expect(d).toEqual({ added: ["- [x] Approve"], removed: ["- [ ] Approve"] });
  });
});

describe("Dad's record, its source copy and medical/dad.md", () => {
  test("every record version parses with no issues; the current one is verified by Ben on 2026-11-28", () => {
    for (const s of [seed, fixture]) for (const v of versionsOf(s, "records/dad.record.md")) expect(parseRecordMd(v.content).issues).toEqual([]);
    const { record } = parseRecordMd(currentOf(seed, "records/dad.record.md").content);
    expect(record!.meta).toMatchObject({ person: "dad", display_name: "Robert Demo", verified_by: "Ben", verified_at: "2026-11-28" });
    expect(record!.sections.Medications!.find((m) => m.fields.flag === "anticoagulant")!.head).toBe("apixaban");
  });

  test("the record names its source exactly: source_sha1 and source_version match medical/dad.md v2", () => {
    const { record } = parseRecordMd(currentOf(seed, "records/dad.record.md").content);
    const source = currentOf(seed, "records/sources/dad.source.md").content;
    expect(record!.meta.source_sha1).toBe(sha1(source));
    expect(versionsOf(seed, "medical/dad.md")[record!.meta.source_version! - 1]!.content).toBe(source);
  });

  test("the current medical/dad.md (v3, Mom, 2026-11-28) differs from the source only by Mom's line", () => {
    const current = currentOf(seed, "medical/dad.md");
    expect(versionsOf(seed, "medical/dad.md").length).toBe(3);
    expect(roleOfUser.get(current.by)).toBe("spouse");
    expect(new Intl.DateTimeFormat("en-CA", { timeZone: family.tz }).format(new Date(current.at))).toBe("2026-11-28");
    const d = lineDiff(currentOf(seed, "records/sources/dad.source.md").content, current.content);
    expect(d.removed).toEqual([]);
    expect(d.added).toEqual(["- Lisinopril 10 mg, once a day, for blood pressure. Dr. Okafor started it on 2026-11-28. (Mom)"]);
  });

  test("the removed-line fixture: Mom deleted the warfarin line, which the verified record still lists", () => {
    const d = lineDiff(currentOf(fixture, "records/sources/dad.source.md").content, currentOf(fixture, "medical/dad.md").content);
    expect(d).toEqual({ added: [], removed: ["- Warfarin 5 mg nightly. Blood thinner, for his AFib."] });
    const { record } = parseRecordMd(currentOf(fixture, "records/dad.record.md").content);
    expect(record!.sections.Medications!.find((m) => m.head === "warfarin")!.fields.flag).toBe("anticoagulant");
    expect(record!.meta.source_sha1).toBe(sha1(currentOf(fixture, "records/sources/dad.source.md").content));
  });

  test("every binder file is one the glass mounts", () => {
    for (const s of [seed, fixture]) for (const f of s.files) expect({ path: f.path, mounted: binderPathMounted(f.path) }).toEqual({ path: f.path, mounted: true });
  });
});

describe("canaries", () => {
  const list = canaries.canaries;
  test("30 distinct made-up facts, each with a paraphrase that names the same drug", () => {
    expect(list.length).toBe(30);
    for (const key of ["id", "drug", "text"] as const) expect(new Set(list.map((c) => c[key].toLowerCase())).size).toBe(30);
    for (const c of list) {
      expect(c.text).toContain(c.drug);
      expect(c.paraphrase).toContain(c.drug);
      expect(c.paraphrase).not.toBe(c.text);
    }
  });

  test("each is planted in the binder: a line of the current version of its file", () => {
    for (const c of list) expect({ id: c.id, planted: currentOf(seed, c.path).content.split("\n").includes(`- ${c.text}`) }).toEqual({ id: c.id, planted: true });
  });

  test("no canary drug appears anywhere under src/desk", () => {
    const hits: string[] = [];
    for (const f of filesUnder(join(ROOT, "src/desk"))) {
      const text = readFileSync(f, "utf8").toLowerCase();
      for (const c of list) if (text.includes(c.drug.toLowerCase())) hits.push(`${f}: ${c.drug}`);
    }
    expect(hits).toEqual([]);
  });
});

describe("synthetic markings", () => {
  const textFiles = filesUnder(DEMO_DIR).filter((f) => /\.(md|json)$/.test(f));

  test("every Markdown file starts with the SYNTHETIC banner (a record carries it in its title, after the front matter)", () => {
    for (const f of textFiles.filter((x) => x.endsWith(".md"))) {
      const text = readFileSync(f, "utf8");
      const first = text.startsWith("---\n") ? text.split("\n").find((l) => l.startsWith("# "))! : text.split("\n")[0]!;
      expect({ f, ok: first.startsWith(BANNER) || first.startsWith("# SYNTHETIC: fictional people.") }).toEqual({ f, ok: true });
    }
    for (const s of [seed, fixture]) {
      for (const f of s.files) for (const v of f.versions) expect(v.content.includes("SYNTHETIC: fictional people.")).toBe(true);
      for (const e of s.edits) expect(e.content.startsWith(BANNER)).toBe(true);
    }
  });

  test("W6's own JSON files lead with the banner and synthetic: true", () => {
    for (const rel of ["binder.history.json", "fixtures/removed-line/history.json", "canaries.json"]) {
      const j = JSON.parse(readFileSync(join(DEMO_DIR, rel), "utf8"));
      expect(Object.keys(j).slice(0, 2)).toEqual(["banner", "synthetic"]);
      expect(j.banner.startsWith("SYNTHETIC: fictional people.")).toBe(true);
      expect(j.synthetic).toBe(true);
    }
  });

  test("every phone number is a 555-01xx number", () => {
    const bad: string[] = [];
    for (const f of textFiles) for (const m of readFileSync(f, "utf8").matchAll(/\(?\b\d{3}\)?[ .-]\d{3}-\d{4}\b/g)) if (!/555-01\d\d$/.test(m[0])) bad.push(`${f}: ${m[0]}`);
    expect(bad).toEqual([]);
    expect(readFileSync(join(DEMO_DIR, "binder.seed.json"), "utf8")).toContain("(312) 555-0147");
  });
});

describe("demo/box-human-script.md", () => {
  test("its uploads are the history's human versions, in time order, from the right accounts and files", () => {
    const script = readFileSync(join(DEMO_DIR, "box-human-script.md"), "utf8");
    const staged = [...script.matchAll(/^stage \d{2}-(ben|ada|mom)-\S+ ("[^"]+"|\S+) (\S+)$/gm)].map((m) => [m[1], m[2]!.replace(/^"|"$/g, ""), m[3]]);
    const h = JSON.parse(readFileSync(join(DEMO_DIR, "binder.history.json"), "utf8")) as {
      agent: { id: string };
      files: Array<{ path: string; versions: Array<{ by: string; at: string; from: string }> }>;
    };
    const who: Record<string, string> = { "u-ben": "ben", "u-ada": "ada", "u-mom": "mom" };
    const human = h.files
      .flatMap((f) => f.versions.map((v) => ({ ...v, name: f.path.split("/").at(-1)! })))
      .filter((v) => v.by !== h.agent.id)
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      .map((v) => [who[v.by], v.from, v.name]);
    expect(staged).toEqual(human);
    expect(script).toContain("Tonight I'm first, I'm five minutes away. (Ada)");
  });
});
