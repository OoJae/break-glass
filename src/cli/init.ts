/** `./break-glass init --dev`: the dev door's home, the fridge-card QR, then `deploy desk --dev`. No admin writes. */
import { relative } from "node:path";
import { flagValue, hasFlag, targetMode, UsageError } from "./args.ts";
import { printDeploy } from "./deploy-cmd.ts";
import { deployDeskFromHome } from "./desk.ts";
import { ENV } from "../shared/contracts.ts";
import { DEMO_FAMILY_SOURCE, initDevHome, TEST_FAMILY_ID } from "./devhome.ts";
import { doorHome, userPath, type Command } from "./io.ts";
import { lanIp, scanUrl, terminalQr } from "./qr.ts";

export const initCommand: Command = {
  summary: "dev door home: family files, hmac.key, PIN hash, capability; the QR; then deploy desk --dev",
  usage: "init --dev [--pin <digits>] [--door-url <url>] [--force] [--bundle <desk.js>]",
  async run(args, io) {
    if (targetMode(args) !== "dev") throw new UsageError("init --prod is not built yet; use --dev");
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
