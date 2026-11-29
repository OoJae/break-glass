/**
 * ./break-glass: the operator CLI (BUILD_SPEC §5 W5). It runs on the laptop (Setup B and every admin step) and on
 * hg-dev for the acceptance checks. Each subcommand lives in its own module; this file only dispatches.
 */
import { accessCommand } from "./access.ts";
import { parseArgs, UsageError } from "./args.ts";
import { bundleCommand } from "./bundle.ts";
import { connectorsCommand } from "./connectors.ts";
import { deployCommand } from "./deploy-cmd.ts";
import { initCommand } from "./init.ts";
import { labelLinksCommand } from "./labels.ts";
import { cliAgentHome, processIo, type CliIo, type Command } from "./io.ts";
import { reapCommand } from "./reap.ts";
import { reportCommand } from "./report.ts";
import { shelfCommand } from "./shelf.ts";
import { soakCommand } from "./soak.ts";
import { statusCommand } from "./status.ts";
import { usageCommand } from "./usage.ts";
import { verifyAccessCommand } from "./verify.ts";

/** Flags that take no value. Every other --flag takes one. */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["dev", "prod", "force", "push", "help", "from-desk", "card", "no-deploy"]);

export const COMMANDS: Readonly<Record<string, Command>> = {
  init: initCommand,
  deploy: deployCommand,
  bundle: bundleCommand,
  access: accessCommand,
  report: reportCommand,
  status: statusCommand,
  reap: reapCommand,
  "verify-access": verifyAccessCommand,
  usage: usageCommand,
  "label-links": labelLinksCommand,
  soak: soakCommand,
  shelf: shelfCommand,
  connectors: connectorsCommand,
};

function help(io: CliIo): void {
  io.out("usage: ./break-glass <command> [flags]");
  for (const c of Object.values(COMMANDS)) {
    io.out(`  ./break-glass ${c.usage}`);
    io.out(`      ${c.summary}`);
  }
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

if (import.meta.main) {
  // Before anything opens the process ledger (src/core/ledger.ts reads AGENT_HOME on first use).
  const agentHome = cliAgentHome(process.env);
  if (!process.env.AGENT_HOME && agentHome) process.env.AGENT_HOME = agentHome;
  process.exit(await main(Bun.argv.slice(2), processIo()));
}
