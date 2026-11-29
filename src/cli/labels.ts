/**
 * `./break-glass label-links --deck deck-01 --role child_a --dev|--prod`: runs `door.js label-links` where the door's
 * HMAC key is (BUILD_SPEC §5 W5), and prints its output: the signed blind-labeling link for that labeler. The link is a
 * credential for one deck and one labeler (7 days): send it to that person only, and keep it out of logs and commits.
 *   Setup B  the laptop door's code: bun run src/door/main.ts label-links … (BG_MODE=dev, the dev door home)
 *   Setup A  bg-door: door.js label-links … with the door's own door.env
 */
import { DOOR_SPRITE, PATHS, PATTERNS, ROLE_IDS, type Fleet } from "../shared/contracts.ts";
import { flagValue, targetMode, UsageError } from "./args.ts";
import { DOOR_ENV_FILE } from "./door.ts";
import { doorHome, REPO_ROOT, type CliIo, type Command } from "./io.ts";

export interface LabelLinkArgs {
  deck: string;
  role: string;
}

export function labelLinkArgs(deck: string | undefined, role: string | undefined): LabelLinkArgs {
  if (!deck || !new RegExp(PATTERNS.deckId).test(deck)) throw new UsageError("--deck must be a deck id like deck-01");
  if (!role || !(ROLE_IDS as readonly string[]).includes(role)) throw new UsageError(`--role must be one of ${ROLE_IDS.join(", ")}`);
  return { deck, role };
}

const doorArgv = (a: LabelLinkArgs) => ["label-links", "--deck", a.deck, "--role", a.role];

/**
 * Setup A: on bg-door, with the door's own door.env (its home, families and URL, so the links point at the door) and
 * its HMAC key. The deck and role are checked against their patterns above, so they are safe on this command line.
 */
export function onDoorArgv(a: LabelLinkArgs): string[] {
  return ["bash", "-c", `set -a && . ${DOOR_ENV_FILE} && exec ${PATHS.bun} run ${PATHS.door.bundle} ${doorArgv(a).join(" ")}`];
}

export async function labelLinksOnDoor(fleet: Fleet, a: LabelLinkArgs): Promise<{ code: number | null; out: string; err: string }> {
  const r = await fleet.exec(DOOR_SPRITE, onDoorArgv(a), { dir: PATHS.door.root });
  return { code: r.exitCode, out: r.stdout, err: r.stderr };
}

/** Setup B: the laptop door's code, with the dev door home. */
export async function labelLinksLocal(io: CliIo, a: LabelLinkArgs): Promise<{ code: number | null; out: string; err: string }> {
  const p = Bun.spawn([process.execPath, "run", "src/door/main.ts", ...doorArgv(a)], {
    cwd: REPO_ROOT,
    env: { ...io.env, BG_MODE: "dev", BG_DOOR_HOME: doorHome(io) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

export const labelLinksCommand: Command = {
  summary: "the signed blind-labeling link for one deck and one labeler, from `door.js label-links` on the door",
  usage: "label-links --deck <deck-NN> --role <role> --dev|--prod",
  async run(args, io) {
    const a = labelLinkArgs(flagValue(args, "deck"), flagValue(args, "role"));
    const r = targetMode(args) === "prod" ? await labelLinksOnDoor(io.fleet(), a) : await labelLinksLocal(io, a);
    for (const l of r.out.trimEnd().split("\n").filter(Boolean)) io.out(l);
    for (const l of r.err.trimEnd().split("\n").filter(Boolean)) io.err(l);
    if (r.code !== 0) io.err(`door.js label-links exited ${r.code ?? "without a code"}`);
    return r.code === 0 ? 0 : 1;
  },
};
