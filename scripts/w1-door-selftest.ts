/**
 * W1 M4 door-side check before the card: the door's selftest flow with the restricted token, run ON bg-door in an exec
 * session (not the `door` service, which is W5's), so Setup A's birth, airlock and resolve path is measured door-side:
 * create, egress read-back, the parallel writes, the hardened service, fs/write + fs/rename into the glass's in/
 * (the token's fs/rename was never shown door-side: w1-token-ops.md §1), fs/list + fs/read of its out/, delete, 404.
 *
 * bg-door has no npm egress, so everything is bundled on the laptop and copied with `sprite api` fs/write:
 *   bun build scripts/w1-door-selftest.ts --target=bun --outfile w1-door-selftest.js
 *   bun build test/fixtures/door/stub-glass.ts --target=bun --outfile stub-glass.js
 *   sprite exec -s bg-door -- /.sprite/bin/bun run /home/sprite/bg-door/spike/w1-door-selftest.js \
 *     --dir /home/sprite/bg-door/spike/w1-st --glass …/stub-glass.js --demo-family …/family.demo.json --seed …/binder.seed.json
 * With --shelf /home/sprite/bg-door/shelf (W5's `shelf build`) the door also pushes the real model shelf (8 streams,
 * §4.5) and waits for W2's glass to join it, check every sha256 and report the model ready.
 * It uses dev incident ids (8xxxxx), a local desk and its own door home under --dir (the ledger in <dir>/home/agent);
 * the token is read by the token transport from BG_TOKEN_FILE and never printed. One door-token birth (two if the
 * first attempt fails).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selftest } from "../src/door/main.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
function need(k: string): string {
  const v = args.get(k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
}
const dir = need("dir");

const shelf = args.get("shelf");
const code = await selftest({
  bundle: new Uint8Array(readFileSync(need("glass"))),
  fakeSeed: new Uint8Array(readFileSync(need("seed"))),
  ...(shelf ? { shelfDir: shelf } : {}),
  env: {
    ...process.env,
    BG_MODE: "dev",
    BG_TRANSPORT: "token",
    BG_TOKEN_FILE: "/home/sprite/bg-door/secrets/token",
    BG_DOOR_HOME: join(dir, "home"),
    BG_DESK: `local:${join(dir, "desk")}`,
    BG_DEMO_FAMILY: need("demo-family"),
    BG_DOOR_URL: "http://localhost",
  },
});
process.exit(code);
