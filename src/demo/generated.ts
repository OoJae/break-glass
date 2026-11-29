/** `build | check` for generated demo files: build writes them; check exits 0 only if each is byte-identical (no git needed). */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";

export interface Generated {
  file: string;
  text: string;
}

/** Returns the exit code: 0 all written or all identical, 1 a difference or a failure, 2 a bad command. */
export function buildOrCheck(cmd: string | undefined, usage: string, produce: () => Generated[]): number {
  if (cmd !== "build" && cmd !== "check") {
    console.error(usage);
    return 2;
  }
  let outputs: Generated[];
  try {
    outputs = produce();
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return 1;
  }
  let bad = 0;
  for (const { file, text } of outputs) {
    const shown = relative(process.cwd(), file);
    const size = `${Buffer.byteLength(text)} bytes, sha256 ${createHash("sha256").update(text).digest("hex").slice(0, 16)}…`;
    if (cmd === "build") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      console.log(`wrote ${shown} (${size})`);
      continue;
    }
    const committed = existsSync(file) ? readFileSync(file) : null;
    if (committed && Buffer.from(text).equals(committed)) console.log(`ok ${shown} (${size})`);
    else {
      console.error(`differs ${shown}: committed ${committed ? `${committed.byteLength} bytes` : "missing"}, rebuilt ${size}. Run the build.`);
      bad++;
    }
  }
  return bad ? 1 : 0;
}
