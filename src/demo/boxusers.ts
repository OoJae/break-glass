/**
 * The Demo Family's Box user ids (BUILD_SPEC §3.6, D30). The glass says who edited plan.md by matching a version's
 * modified_by.id to a roster box_user_id: that gives a plan edit its edited_by (so the door sends plan_changed and pages
 * Ada as #1), and the ER sheet says "Mom" rather than her Box account's name. The fake Box writes the human versions as
 * the seed's users (u-ben, u-ada, u-mom), and demo/family.demo.json names those ids. Real Box writes them as the
 * people's own accounts, so a door on the gateway Box needs a Demo Family that names those accounts' ids:
 *   box-ids       after demo/box-human-script.md, read each person's id from the versions they uploaded (test glass)
 *   box-family    the gateway Demo Family on stdout: demo/family.demo.json with those ids
 *   check-family  refuse a family whose on-call ids do not fit the Box it will run on (exit 1, in plain words)
 */
import { readFileSync } from "node:fs";
import { V, agentMayWrite, familyIssues, type BoxBackend, type BoxEntry, type BoxPort, type BoxUserRef, type FakeBoxSeed, type FamilyConfig, type RoleId } from "../shared/contracts.ts";

/** Why the family's on-call Box user ids would leave plan.md edits unattributed on this Box; [] when they fit. */
export function boxIdIssues(family: FamilyConfig, backend: BoxBackend, seed: FakeBoxSeed): string[] {
  // Every id the fake Box writes as (its people and its agent). Real Box has none of them.
  const fake = new Set([seed.agent.id, ...seed.users.map((u) => u.id)]);
  const seedUser = new Map(seed.users.map((u) => [u.id, u.name]));
  const onCall = family.roster.filter((m) => m.rank !== null);
  const issues: string[] = [];
  for (const m of onCall) {
    const who = `${m.display_name} (${m.role})`;
    const id = m.box_user_id;
    if (id === null) issues.push(`${who} has no box_user_id, so the glass cannot tell when they edit plan.md`);
    else if (backend === "gateway" && fake.has(id)) issues.push(`${who} has box_user_id ${id}, which only the fake Box uses; on real Box it must be the id of their own Box account (seed.ts box-ids reads it)`);
    else if (backend === "fake" && !seedUser.has(id)) issues.push(`${who} has box_user_id ${id}, but the fake Box writes people's versions only as ${[...seedUser.keys()].join(", ")}`);
  }
  const ids = onCall.flatMap((m) => (m.box_user_id === null ? [] : [m.box_user_id]));
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) issues.push(`box_user_id ${id} is given to more than one person on call`);
  return issues;
}

/** The family with these people's Box user ids, checked for the gateway Box. Throws a RangeError listing every issue. */
export function withBoxUserIds(family: FamilyConfig, ids: ReadonlyMap<RoleId, string>, seed: FakeBoxSeed): FamilyConfig {
  const unknown = [...ids.keys()].filter((role) => !family.roster.some((m) => m.role === role));
  const out: FamilyConfig = { ...family, roster: family.roster.map((m) => ({ ...m, box_user_id: ids.get(m.role) ?? m.box_user_id })) };
  const issues = [...unknown.map((role) => `${role} is not in the family`), ...V.family.check(out).issues, ...familyIssues(out), ...boxIdIssues(out, "gateway", seed)];
  if (issues.length) throw new RangeError(issues.join("; "));
  return out;
}

export interface AuthorVersion {
  path: string;
  /** 1 for the oldest version. */
  version: number;
  /** Who uploads it in demo/box-human-script.md. */
  role: RoleId;
  by: BoxUserRef | null;
}
export interface AuthorIds {
  /** Each person's Box account, as their uploads show it. */
  ids: Map<RoleId, BoxUserRef>;
  versions: AuthorVersion[];
  problems: string[];
  /**
   * People whose account is not called what the script names it. Box shows ids and names only, never whose account is
   * whose, so swapped browser profiles give swapped ids that pass every check: the names are the only sign of it.
   */
  warnings: string[];
}

/** The name demo/box-human-script.md gives each on-call person's account ("Ben Demo"): the seed user the family names. */
export function scriptAccountNames(seed: FakeBoxSeed, family: FamilyConfig): Map<RoleId, string> {
  const nameOf = new Map(seed.users.map((u) => [u.id, u.name]));
  return new Map(family.roster.flatMap((m) => (m.box_user_id !== null && nameOf.has(m.box_user_id) ? [[m.role, nameOf.get(m.box_user_id)!] as const] : [])));
}

/** Box account names as people type them: case and spacing do not matter. */
const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

/** A file under the root by its binder path ("medical/dad.md"), or null. Names match the way Box's do. */
async function fileAt(box: BoxPort, rootId: string, path: string): Promise<BoxEntry | null> {
  const parts = path.split("/");
  let folder = rootId;
  for (const [i, name] of parts.entries()) {
    const type = i === parts.length - 1 ? "file" : "folder";
    const entries = (await box.list(folder)).filter((e) => e.type === type);
    const hit = entries.find((e) => e.name === name) ?? entries.find((e) => e.name.toLowerCase() === name.toLowerCase());
    if (!hit) return null;
    if (type === "file") return hit;
    folder = hit.id;
  }
  return null;
}

/**
 * After demo/box-human-script.md: each person's Box user id, from the version history of the files they uploaded. The
 * seed holds the script's order (version k of plan.md is by Ada, …), so a file's versions are matched by position, and
 * only when Box has exactly the script's number of them. Every one of a person's versions must carry the same account,
 * no two people may share one, and none may be the agent account. Whose account is whose cannot be checked: an account
 * whose name is not the one the script gives it is only a warning (people may name their accounts otherwise).
 * `family` is the committed Demo Family: its box_user_ids say which seed user is which person.
 */
export async function readAuthorIds(box: BoxPort, seed: FakeBoxSeed, family: FamilyConfig): Promise<AuthorIds> {
  const out: AuthorIds = { ids: new Map(), versions: [], problems: [], warnings: [] };
  const roleOf = new Map(family.roster.flatMap((m) => (m.box_user_id === null ? [] : [[m.box_user_id, m.role] as const])));
  const nameOf = new Map(family.roster.map((m) => [m.role, m.display_name]));
  const root = await box.findRoot(seed.root);
  if (!root) {
    out.problems.push(`Box has no "${seed.root}" folder shared with this account`);
    return out;
  }
  const agent = await box.whoami();
  const seen = new Map<RoleId, Map<string, BoxUserRef>>();
  /** People with a problem already, so a missing id is not reported twice. */
  const named = new Set<RoleId>();
  const problem = (text: string, ...about: RoleId[]) => {
    out.problems.push(text);
    for (const role of about) named.add(role);
  };
  for (const f of seed.files.filter((x) => !agentMayWrite(x.path))) {
    const entry = await fileAt(box, root.id, f.path);
    if (!entry) {
      problem(`${f.path} is not in Box`);
      continue;
    }
    const history = await box.versions(entry.id);
    if (!history.history_available) problem(`${f.path}: Box keeps no version history for it (the folder's owner needs a paid plan or a trial)`);
    if (history.versions.length !== f.versions.length) {
      problem(`${f.path} has ${history.versions.length} version(s) in Box; the script makes ${f.versions.length}, so its authors cannot be matched`);
      continue;
    }
    // Box lists the current version first; the seed lists the oldest first.
    [...history.versions].reverse().forEach((v, i) => {
      const role = roleOf.get(f.versions[i]!.by);
      if (!role) return;
      const label = `${f.path} v${i + 1}`;
      out.versions.push({ path: f.path, version: i + 1, role, by: v.modified_by });
      if (!v.modified_by) problem(`${label}: Box does not say who made it`, role);
      else if (v.modified_by.id === agent.id) problem(`${label} was uploaded by the agent account (${agent.name}), not by ${nameOf.get(role)}'s own account`, role);
      else seen.set(role, (seen.get(role) ?? new Map<string, BoxUserRef>()).set(v.modified_by.id, v.modified_by));
    });
  }
  for (const [role, accounts] of seen) {
    if (accounts.size === 1) out.ids.set(role, [...accounts.values()][0]!);
    else problem(`${nameOf.get(role)}'s uploads come from ${accounts.size} Box accounts: ${[...accounts.values()].map((u) => `${u.name} (${u.id})`).join(", ")}`, role);
  }
  const owners = new Map<string, RoleId[]>();
  for (const [role, u] of out.ids) owners.set(u.id, [...(owners.get(u.id) ?? []), role]);
  for (const [id, shared] of owners) {
    if (shared.length < 2) continue;
    problem(`${shared.map((r) => nameOf.get(r)).join(" and ")} uploaded from the same Box account (${id}); each person uses their own`, ...shared);
    for (const role of shared) out.ids.delete(role);
  }
  for (const m of family.roster) if (m.rank !== null && !out.ids.has(m.role) && !named.has(m.role)) problem(`no Box user id was found for ${m.display_name} (${m.role})`, m.role);
  const scriptName = scriptAccountNames(seed, family);
  for (const m of family.roster) {
    const u = out.ids.get(m.role);
    const want = scriptName.get(m.role);
    if (!u || !want || sameName(u.name, want)) continue;
    const other = family.roster.find((x) => x.role !== m.role && scriptName.has(x.role) && sameName(scriptName.get(x.role)!, u.name));
    out.warnings.push(
      other
        ? `${m.display_name}'s uploads came from "${u.name}", the account the script gives ${other.display_name}: if two browser profiles were swapped, these ids are swapped too`
        : `${m.display_name}'s uploads came from "${u.name}", not "${want}" as the script names that account: check that it is ${m.display_name}'s own`,
    );
  }
  return out;
}

/** `Ben=123`, `child_a=456`: a roster role or display name (any case), then the Box user id. */
export function parseIdArgs(args: readonly string[], family: FamilyConfig): Map<RoleId, string> {
  const ids = new Map<RoleId, string>();
  for (const arg of args) {
    const eq = arg.indexOf("=");
    const key = arg.slice(0, eq).toLowerCase();
    const m = eq > 0 ? family.roster.find((x) => x.role === key || x.display_name.toLowerCase() === key) : undefined;
    if (!m) throw new RangeError(`"${arg}" is not <person>=<Box user id>, where <person> is one of ${family.roster.map((x) => `${x.display_name} (${x.role})`).join(", ")}`);
    if (ids.has(m.role)) throw new RangeError(`${m.display_name} is given twice`);
    ids.set(m.role, arg.slice(eq + 1));
  }
  return ids;
}

/** A family.json from disk, validated, or the reason it is not one. */
export function readFamily(path: string): FamilyConfig {
  const checked = V.family.check(JSON.parse(readFileSync(path, "utf8")));
  if (!checked.ok) throw new RangeError(`${path} is not a valid family.json: ${checked.issues.slice(0, 4).join("; ")}`);
  return checked.value;
}

type Print = (line: string) => void;

/** check-family <family.json> --box fake|gateway. Exit 0 when it fits, 1 with problems, 2 for a bad command. */
export function checkFamilyCli(args: readonly string[], seed: FakeBoxSeed, print: Print = console.log): number {
  const [path, flag, backend, ...rest] = args;
  if (!path || flag !== "--box" || (backend !== "fake" && backend !== "gateway") || rest.length) {
    print("usage: bun run src/demo/seed.ts check-family <family.json> --box fake|gateway");
    return 2;
  }
  let family: FamilyConfig;
  try {
    family = readFamily(path);
  } catch (err) {
    print(`problem: ${(err as Error).message}`);
    return 1;
  }
  const problems = [...familyIssues(family), ...boxIdIssues(family, backend, seed)];
  for (const p of problems) print(`problem: ${p}.`);
  print(problems.length ? `${problems.length} problem(s): this family would leave plan.md edits unattributed on the ${backend} Box.` : `ok: ${family.label} fits the ${backend} Box.`);
  return problems.length ? 1 : 0;
}

/** box-family <person>=<id> …: the gateway Demo Family as JSON on stdout. Exit 0, 1 with problems, 2 for a bad command. */
export function boxFamilyCli(args: readonly string[], family: FamilyConfig, seed: FakeBoxSeed, out: Print = console.log, err: Print = console.error): number {
  if (!args.length) {
    err("usage: bun run src/demo/seed.ts box-family Ben=<Box user id> Ada=<Box user id> Mom=<Box user id> > <file outside the repo>");
    return 2;
  }
  try {
    out(JSON.stringify(withBoxUserIds(family, parseIdArgs(args, family), seed), null, 2));
    return 0;
  } catch (e) {
    err(`problem: ${(e as Error).message}`);
    return 1;
  }
}

/** box-ids --connection <id>: read the ids through Box; print every human version's author, then the commands to run next. */
export async function boxIdsCli(args: readonly string[], deps: { seed: FakeBoxSeed; family: FamilyConfig; boxFor: (connectionId: string) => Promise<BoxPort>; print?: Print }): Promise<number> {
  const print = deps.print ?? console.log;
  const [flag, connectionId, ...rest] = args;
  if (flag !== "--connection" || !connectionId || rest.length) {
    print("usage: bun run src/demo/seed.ts box-ids --connection <Box connection id>   (on a test glass that holds the Box grant)");
    return 2;
  }
  let r: AuthorIds;
  try {
    r = await readAuthorIds(await deps.boxFor(connectionId), deps.seed, deps.family);
  } catch (err) {
    print(`problem: Box could not be read: ${(err as Error).message.slice(0, 300)}`);
    return 1;
  }
  const nameOf = new Map(deps.family.roster.map((m) => [m.role, m.display_name]));
  const scriptName = scriptAccountNames(deps.seed, deps.family);
  const account = (role: RoleId) => (scriptName.has(role) ? ` ("${scriptName.get(role)}")` : "");
  for (const v of r.versions) print(`${v.path} v${v.version}: ${v.by ? `${v.by.name} (${v.by.id})` : "unknown"}; the script: ${nameOf.get(v.role)}${account(v.role)}`);
  // Roster order (Ben, Ada, Mom), whatever order the files named them in.
  const found = deps.family.roster.flatMap((m) => (r.ids.has(m.role) ? [{ role: m.role, name: m.display_name, user: r.ids.get(m.role)! }] : []));
  for (const f of found) print(`${f.name} (${f.role}): ${f.user.id} (${f.user.name})`);
  for (const p of r.problems) print(`problem: ${p}.`);
  if (r.problems.length) {
    print(`${r.problems.length} problem(s). Fix the uploads (demo/box-human-script.md) and run this again.`);
    return 1;
  }
  // Not an error: people may name their accounts otherwise. But only a person can tell whose account is whose.
  for (const w of r.warnings) print(`warning: ${w}.`);
  if (r.warnings.length) print(`warning: ${r.warnings.length} person(s) above uploaded from an account with another name than the script gives it. Read each person's line before you use these ids.`);
  print(`ok. Setup A: ./break-glass deploy door --prod --box gateway --box-users ${found.map((f) => `${f.role}=${f.user.id}`).join(",")}`);
  print(`Setup B: bun run src/demo/seed.ts box-family ${found.map((f) => `${f.name}=${f.user.id}`).join(" ")} > <file outside the repo>`);
  return 0;
}
