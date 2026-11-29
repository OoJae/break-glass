/** What a CLI command may touch besides its arguments: output, environment, working directory and the clock. */
import { isAbsolute, resolve } from "node:path";
import type { Args } from "./args.ts";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  now(): Date;
}

/** One ./break-glass subcommand. `run` returns the exit code: 0 ok, 1 failed, 2 usage. */
export interface Command {
  readonly summary: string;
  readonly usage: string;
  run(args: Args, io: CliIo): Promise<number>;
}

/** The repository root (this file is src/cli/io.ts). Defaults such as dist/ resolve against it, not the cwd. */
export const REPO_ROOT = resolve(import.meta.dir, "../..");

export function processIo(): CliIo {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    env: process.env,
    cwd: process.cwd(),
    now: () => new Date(),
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
