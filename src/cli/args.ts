/**
 * A small argv parser for ./break-glass. Flags named in `booleans` take no value; every other `--name` takes the next
 * token (or `--name=value`). Everything else is positional, in order.
 */
export interface Args {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

export function parseArgs(argv: readonly string[], booleans: ReadonlySet<string>): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--") || a === "--") {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq === -1 ? undefined : eq);
    if (!name) throw new UsageError(`bad flag "${a}"`);
    if (booleans.has(name)) {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      flags.set(name, true);
      continue;
    }
    const value = eq !== -1 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined || (eq === -1 && value.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    flags.set(name, value);
  }
  return { positional, flags };
}

/** The value of `--name`, or undefined. Throws if it was given as a boolean. */
export function flagValue(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  if (v === true) throw new UsageError(`--${name} needs a value`);
  return v;
}

export function hasFlag(args: Args, name: string): boolean {
  return args.flags.has(name);
}

/** A positive integer flag within [min, max], or `fallback` when absent. */
export function intFlag(args: Args, name: string, min: number, max: number, fallback?: number): number {
  const raw = flagValue(args, name);
  if (raw === undefined) {
    if (fallback === undefined) throw new UsageError(`--${name} is required`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be an integer in ${min}..${max} (got ${raw})`);
  return n;
}

/** Exactly one of `--dev` / `--prod`. */
export function targetMode(args: Args): "dev" | "prod" {
  const dev = hasFlag(args, "dev");
  const prod = hasFlag(args, "prod");
  if (dev === prod) throw new UsageError("pass exactly one of --dev or --prod");
  return dev ? "dev" : "prod";
}
