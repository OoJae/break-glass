/**
 * ./break-glass: the operator CLI (BUILD_SPEC §5 W5). It runs on the laptop (Setup B and every admin step) and on
 * hg-dev for the acceptance checks. Each subcommand lives in its own module; this file only dispatches.
 */
import { parseArgs, UsageError } from "./args.ts";
import { bundleCommand } from "./bundle.ts";
import { processIo, type CliIo, type Command } from "./io.ts";
import { reportCommand } from "./report.ts";

/** Flags that take no value. Every other --flag takes one. */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["dev", "prod", "force", "json", "push", "help"]);

export const COMMANDS: Readonly<Record<string, Command>> = {
  bundle: bundleCommand,
  report: reportCommand,
};

function help(io: CliIo): void {
  io.out("usage: ./break-glass <command> [flags]");
  for (const [name, c] of Object.entries(COMMANDS)) io.out(`  ${c.usage.padEnd(52)} ${c.summary} (${name})`);
}

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "help" || name === "--help") {
    help(io);
    return name === undefined ? 2 : 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.err(`unknown command "${name}"`);
    help(io);
    return 2;
  }
  try {
    return await command.run(parseArgs(rest, BOOLEAN_FLAGS), io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${name}: ${e.message}`);
      io.err(`usage: ./break-glass ${command.usage}`);
      return 2;
    }
    io.err(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2), processIo()));
