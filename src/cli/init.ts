/**
 * `./break-glass init --dev`: the dev door's home, the fridge-card QR, then `deploy desk --dev`. No admin writes.
 * `./break-glass init --prod`: BG_APPROVED_ADMIN=1 only; checks bg-door and skips what it has, then bgx-desk (src/cli/prod.ts).
 */
import { join, relative } from "node:path";
import { DOOR_SPRITE, ENV, type FamilyConfig, type SiteConfig } from "../shared/contracts.ts";
import { flagValue, hasFlag, targetMode, type Args } from "./args.ts";
import { deskProd, deskSettings, printDeploy, prodFamilies, refuseDevDeskSettings } from "./deploy-cmd.ts";
import { deployDeskFromHome } from "./desk.ts";
import { DEMO_FAMILY_SOURCE, initDevHome, TEST_FAMILY_ID } from "./devhome.ts";
import { doorHome, REPO_ROOT, userPath, type CliIo, type Command } from "./io.ts";
import { approvedAdmin, checkDoor, initDesk, siteConfigFor, writeSiteConfig, type Finding } from "./prod.ts";
import { lanIp, scanUrl, terminalQr } from "./qr.ts";

/** W4's site, whose config.json init fills (`--site <dir>` writes elsewhere, e.g. a test's temp dir). */
export const SITE_DIR = join(REPO_ROOT, "site");

/**
 * site/config.json is tracked and GitHub Pages publishes it to every visitor, so it only ever gets the Demo Family's
 * label and Box link (none), whatever --family is: a real family's label and Box shared link never go into the repo or
 * onto the public scan page (§3.9, I-22, I-27).
 */
export function initSiteConfig(doorUrl: string, families: { demo: FamilyConfig }): SiteConfig {
  return siteConfigFor(doorUrl, families.demo);
}

const findingLine = (where: string, f: Finding) => `  ${f.ok ? "ok  " : "FAIL"} ${where} ${f.what}: ${f.detail}`;

async function initProd(args: Args, io: CliIo): Promise<number> {
  if (!approvedAdmin(io.env)) {
    io.err("init --prod changes Sprites and policies: it runs only with BG_APPROVED_ADMIN=1, which the user sets");
    return 2;
  }
  // the family files and the desk's flags first: a bad one fails here, not after bgx-desk's create and its 60 s wait
  const { demo, real } = prodFamilies(args, io);
  deskSettings(args);
  const deps = { fleet: io.fleet(), cli: io.spriteCli(), sleep: (ms: number) => io.sleep(ms), log: io.out };
  io.out(`${DOOR_SPRITE} (exists; checked, nothing re-set):`);
  const door = await checkDoor(deps);
  for (const f of door) io.out(findingLine(DOOR_SPRITE, f));
  io.out("bgx-desk:");
  const desk = await initDesk(deps, { card: hasFlag(args, "card") });
  for (const f of desk.findings) io.out(findingLine("bgx-desk", f));
  const doorUrl = (await deps.fleet.get(DOOR_SPRITE))?.url?.replace(/\/+$/, "");
  if (doorUrl) {
    const site = initSiteConfig(doorUrl, { demo });
    const siteDir = flagValue(args, "site");
    const written = writeSiteConfig(siteDir ? userPath(io, siteDir) : SITE_DIR, site);
    io.out(written ? `site config: ${written}` : `site config (no site directory, W4): ${JSON.stringify(site)}`);
    if (real) io.out(`  the site keeps the Demo Family's label and no Box link: ${real.family_id}'s label and Box link never go on the public site`);
  }
  const ok = [...door, ...desk.findings].every((f) => f.ok);
  if (!ok) return 1;
  if (desk.outcome === "needs_card" || hasFlag(args, "no-deploy")) return 0;
  io.out("deploy desk --prod:");
  return printDeploy(io, await deskProd(args, io));
}

export const initCommand: Command = {
  summary: "dev: the door home, the QR, deploy desk --dev · prod (BG_APPROVED_ADMIN=1): check bg-door, bgx-desk with the card",
  usage: "init --dev [--pin <digits>] [--door-url <url>] [--force] [--bundle <desk.js>] | init --prod [--card] [--family <family.json>] [--site <dir>] [--jev fixtures|live] [--no-deploy]",
  async run(args, io) {
    if (targetMode(args) === "prod") return initProd(args, io);
    refuseDevDeskSettings(args);
    const pin = flagValue(args, "pin");
    const root = doorHome(io);
    const demoSource = io.env[ENV.demoFamily] ? userPath(io, io.env[ENV.demoFamily]!) : DEMO_FAMILY_SOURCE;
    const r = await initDevHome(root, { force: hasFlag(args, "force"), demoSource, ...(pin ? { pin } : {}) });
    const rel = (p: string) => relative(root, p);
    io.out(`door home ${root}`);
    if (r.created.length) io.out(`  wrote ${r.created.map(rel).join(", ")}`);
    if (r.kept.length) io.out(`  kept ${r.kept.map(rel).join(", ")} (--force replaces them)`);
    io.out(`test family ${TEST_FAMILY_ID}: a synthetic copy of the Demo Family. Its PIN is ${pin ? "the one you passed" : `in ${rel(r.home.devPin)}`}; it is never printed.`);
    const doorUrl = flagValue(args, "door-url") ?? io.env.BG_DOOR_URL ?? `http://${lanIp()}:8080`;
    const url = scanUrl(doorUrl, r.capability);
    io.out(`fridge card: ${url.slice(0, url.indexOf("#c=") + 3)}… (the capability is in ${rel(r.home.capability)})`);
    io.out(terminalQr(url));
    io.out("deploy desk --dev:");
    const bundle = flagValue(args, "bundle");
    return printDeploy(io, await deployDeskFromHome(io, "dev", root, bundle ? userPath(io, bundle) : undefined));
  },
};
