/** `./break-glass deploy desk --dev|--prod` and `deploy door --prod` (BUILD_SPEC §5 W5). */
import { join } from "node:path";
import { DESK_SPRITE, ENV, JEV_BACKENDS, type FamilyConfig } from "../shared/contracts.ts";
import { flagValue, intFlag, targetMode, UsageError, type Args } from "./args.ts";
import { buildBundle } from "./bundle.ts";
import type { DeployResult } from "./deploy.ts";
import { DESK_CITIES, deployDesk, deployDeskFromHome, type DeskSettings } from "./desk.ts";
import { DEMO_FAMILY_SOURCE, DEMO_SEED_SOURCE, loadFamily } from "./devhome.ts";
import { chooseBackends, demoMaxAgeFlag, deployDoor, pick, withBoxUsers } from "./door.ts";
import { userPath, type CliIo, type Command } from "./io.ts";

export function printDeploy(io: CliIo, r: DeployResult): number {
  (r.ok ? io.out : io.err)(`  ${r.ok ? "ok" : r.rolledBack ? "rolled back" : "failed"}: ${r.detail}`);
  return r.ok ? 0 : 1;
}

/** Setup A's families: the Demo Family (BG_DEMO_FAMILY or W6's demo/family.demo.json), plus the real one if --family is given. */
export function prodFamilies(args: Args, io: CliIo): { demo: FamilyConfig; real: FamilyConfig | null } {
  const demoPath = io.env[ENV.demoFamily] ? userPath(io, io.env[ENV.demoFamily]!) : DEMO_FAMILY_SOURCE;
  const realPath = flagValue(args, "family");
  return { demo: loadFamily(demoPath), real: realPath ? loadFamily(userPath(io, realPath)) : null };
}

async function bundleBytes(args: Args, io: CliIo, name: "desk" | "door"): Promise<Uint8Array> {
  const given = flagValue(args, "bundle");
  const path = given ? userPath(io, given) : (await buildBundle(name)).path;
  return new Uint8Array(await Bun.file(path).arrayBuffer());
}

/**
 * hg-dev's desk cannot be switched: its bg-desk service keeps the definition it has had since the morning (the env in
 * it: Jev fixtures, no BG_CITY), a PUT over an existing service changes nothing (MEASURED on bg-door 10:31-10:38 UTC),
 * the Fleet has no service delete, and the desk does not read an app/desk.env yet (W3). So --jev and --city are refused
 * with --dev rather than ignored. Only bgx-desk switches (`deploy desk --prod --jev live`).
 */
export function refuseDevDeskSettings(args: Args): void {
  for (const flag of ["jev", "city"]) {
    if (args.flags.has(flag)) throw new UsageError(`--${flag} works with --prod only: hg-dev's bg-desk keeps Jev fixtures (its service definition cannot change, and the desk reads no app/desk.env yet)`);
  }
}

/** desk.env's settings: Jev on fixtures until the TypeSafe connector exists (`--jev live` then), city memory as the desk defaults. */
export function deskSettings(args: Args): DeskSettings {
  const city = flagValue(args, "city");
  return { jev: pick(flagValue(args, "jev"), JEV_BACKENDS, "fixtures", "jev"), ...(city ? { city: pick(city, DESK_CITIES, "pinecone", "city") } : {}) };
}

export async function deskProd(args: Args, io: CliIo): Promise<DeployResult> {
  if (!(await io.fleet().get(DESK_SPRITE))) throw new Error(`${DESK_SPRITE} does not exist: it needs the card (a 4th Sprite); run ./break-glass init --prod once it is added`);
  const settings = deskSettings(args);
  const { demo, real } = prodFamilies(args, io);
  const bundle = await bundleBytes(args, io, "desk");
  return deployDesk(io.fleet(), { mode: "prod", families: real ? [real, demo] : [demo], bundle, settings }, { log: (l) => io.out(`  ${l}`) });
}

async function doorProd(args: Args, io: CliIo): Promise<DeployResult> {
  const demoMaxAgeS = demoMaxAgeFlag(args); // a bad value stops here, before any call
  const families = prodFamilies(args, io);
  const boxUsers = flagValue(args, "box-users");
  const demo = boxUsers ? withBoxUsers(families.demo, boxUsers) : families.demo;
  const real = families.real;
  const fleet = io.fleet();
  const pager = flagValue(args, "pager");
  const box = flagValue(args, "box");
  const shelf = flagValue(args, "shelf");
  const conns = io.env[ENV.boxConnections];
  const backends = await chooseBackends(fleet, {
    ...(pager ? { pager } : {}),
    ...(box ? { box } : {}),
    ...(shelf ? { shelf } : {}),
    ...(conns ? { boxConnections: conns } : {}),
    family: real !== null,
    maxGlasses: intFlag(args, "max-glasses", 1, 4, 1),
    demoMaxAgeS,
  });
  const glass = await buildBundle("glass");
  const door = await bundleBytes(args, io, "door");
  const dist = join(glass.path, "..");
  const sources = { publicDir: join(dist, "public"), glassBundle: glass.path, fakeSeed: DEMO_SEED_SOURCE, demoFamily: demo, family: real };
  return deployDoor(fleet, { bundle: door, sources, backends }, { log: (l) => io.out(`  ${l}`) });
}

export const deployCommand: Command = {
  summary: "bundle + files → the desk (hg-dev or bgx-desk) or the door (bg-door), restart the hardened service, check, roll back on failure",
  usage: "deploy desk --dev [--bundle <desk.js>] | deploy desk --prod [--family <family.json>] [--bundle <desk.js>] [--jev fixtures|live] [--city pinecone|off] | deploy door --prod [--pager webphones|pushover] [--box fake|gateway] [--shelf off|push] [--family <family.json>] [--box-users <role>=<id>,…] [--max-glasses <n>] [--demo-max-age <s>]",
  async run(args, io) {
    const what = args.positional[0];
    const mode = targetMode(args);
    if (what === "desk") {
      if (mode === "dev") refuseDevDeskSettings(args);
      io.out(`deploy desk --${mode}:`);
      if (mode === "dev") {
        const bundle = flagValue(args, "bundle");
        return printDeploy(io, await deployDeskFromHome(io, "dev", undefined, bundle ? userPath(io, bundle) : undefined));
      }
      return printDeploy(io, await deskProd(args, io));
    }
    if (what === "door") {
      if (mode === "dev") throw new UsageError("the dev door runs on this laptop: BG_MODE=dev bun run src/door/main.ts serve");
      io.out("deploy door --prod:");
      return printDeploy(io, await doorProd(args, io));
    }
    throw new UsageError("deploy what? desk or door");
  },
};
