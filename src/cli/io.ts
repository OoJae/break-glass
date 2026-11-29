/** What a CLI command may touch besides its arguments: output, environment, working directory, the clock and Sprites. */
import { isAbsolute, join, resolve } from "node:path";
import { cliTransport, createFleet, type FleetTiming } from "../core/fleet.ts";
import { ENV, modeFromEnv, type Fleet, type SpritesTransport } from "../shared/contracts.ts";
import type { Args } from "./args.ts";
import { spriteCli, type SpriteCli } from "./sprite-cli.ts";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** The fleet as actor "cli" over `sprite api` (the org token stays inside the sprite CLI). Made on first use. */
  fleet(): Fleet;
  /** `sprite info` and `sprite create --label`, which the REST port has no call for. */
  spriteCli(): SpriteCli;
  /** The raw cli transport, for the user's org-admin calls (adminCallAllowed runs inside it). */
  transport(): SpritesTransport;
}

/** One ./break-glass subcommand. `run` returns the exit code: 0 ok, 1 failed, 2 usage. */
export interface Command {
  readonly summary: string;
  readonly usage: string;
  run(args: Args, io: CliIo): Promise<number>;
}

/** The repository root (this file is src/cli/io.ts). Defaults such as dist/ resolve against it, not the cwd. */
export const REPO_ROOT = resolve(import.meta.dir, "../..");

/**
 * The laptop's request-body rate for the CLI's Fleet. MEASURED 17:03-17:04 UTC: 193 KB piped into
 * `sprite exec -s bgx-desk -- wc -c` took 2.0-5.2 s (`exec true` 0.68 s), about 60-110 KB/s, not FLEET_TIMING's
 * 250 KB/s. At that rate a 193 KB desk.js write had 3.8 s per attempt, and three of six deploys stopped there. At
 * 60 KB/s it gets 3 s + 3.2 s. Calls without a body keep the 3 s stall budget. The door's own rate stays W1's.
 */
export const CLI_FLEET_TIMING: Readonly<Partial<FleetTiming>> = { bodyBytesPerS: 60_000 };

/** The CLI's Fleet: actor "cli" over a transport (`sprite api` on the laptop), with CLI_FLEET_TIMING. */
export function cliFleet(transport: SpritesTransport, env: Readonly<Record<string, string | undefined>>): Fleet {
  return createFleet(transport, "cli", { mode: modeFromEnv(env), approvedAdmin: env[ENV.approvedAdmin] === "1", timing: CLI_FLEET_TIMING });
}

export function processIo(): CliIo {
  let fleet: Fleet | null = null;
  let transport: SpritesTransport | null = null;
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    env: process.env,
    cwd: process.cwd(),
    now: () => new Date(),
    sleep: (ms) => Bun.sleep(ms),
    fleet: () => (fleet ??= cliFleet(cliTransport({ env: process.env }), process.env)),
    spriteCli: () => spriteCli(),
    transport: () => (transport ??= cliTransport({ env: process.env })),
  };
}

/** A path the user typed, resolved against their working directory. */
export function userPath(io: CliIo, p: string): string {
  return isAbsolute(p) ? p : resolve(io.cwd, p);
}

/** $HOME for a command (the dev door's home defaults to ~/.bg/door). */
export function homeDir(io: CliIo): string {
  const h = io.env.HOME;
  if (!h) throw new Error("HOME is not set");
  return h;
}

/** The dev door's home: $BG_DOOR_HOME, else ~/.bg/door (BUILD_SPEC §2.5). */
export function doorHome(io: CliIo): string {
  return io.env[ENV.doorHome] ?? join(homeDir(io), ".bg/door");
}

/**
 * The CLI's own ledger directory (the Fleet records its calls there). It is never the door's: two processes appending
 * to one ledger.db would each keep their own last hash and break the chain.
 */
export function cliAgentHome(env: Readonly<Record<string, string | undefined>>): string | null {
  return env.HOME ? join(env.HOME, ".bg/cli/agent") : null;
}
