/**
 * The desk process: service `bg-desk` on hg-dev (Setup B) or bgx-desk (Setup A). Bundled as dist/desk.js.
 *
 *   bun run src/desk/main.ts once  --root <dir> [--jev fixtures|live] [--fixtures <dir>] [--record] [--city pinecone|off]
 *   bun run src/desk/main.ts serve [--root <dir>] [same options]          (root: BG_DESK_ROOT or /home/sprite/bg-desk)
 *
 * Defaults: Jev and Link from backendsFromEnv() (Setup B: fixtures, off); Jev fixtures from BG_JEV_FIXTURES or
 * <root>/fixtures/jev; city memory from Pinecone unless --city off or BG_CITY=off; the ledger in <root>/agent unless
 * AGENT_HOME is set. `once` prints one JSON line {processed, dropped, wrote} and exits 0 when the tick completes.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ledger } from "../core/ledger.ts";
import { JEV_BACKENDS, PATHS, backendsFromEnv, type JevBackend } from "../shared/contracts.ts";
import { pineconeCity } from "./city.ts";
import { deskConfigs } from "./config.ts";
import { createJev } from "./jev-backend.ts";
import { openDesk, runDeskOnce, type DeskOptions } from "./runner.ts";

export { rrf } from "./city.ts";
export { decideStep, type DialInput } from "./dial.ts";
export { createJev } from "./jev-backend.ts";
export { runDeskOnce } from "./runner.ts";

const SERVE_POLL_MS = 500;
const SERVE_ERROR_BACKOFF_MS = 2_000;
/** Commands of the full desk (BUILD_SPEC §5 W3) that this version does not have yet. */
const NOT_BUILT = ["tabletop", "prep", "audit", "probe", "metrics"];

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { root: { type: "string" }, jev: { type: "string" }, fixtures: { type: "string" }, record: { type: "boolean" }, city: { type: "string" } },
  });
  const cmd = positionals[0];
  if (cmd !== "once" && cmd !== "serve") {
    process.stderr.write(NOT_BUILT.includes(cmd ?? "") ? `desk: "${cmd}" is not built in this desk version\n` : "usage: desk once --root <dir> | desk serve [--root <dir>]\n");
    return 2;
  }
  if (cmd === "once" && !values.root) {
    process.stderr.write("desk once: --root <dir> is required\n");
    return 2;
  }
  const root = values.root ?? process.env.BG_DESK_ROOT ?? PATHS.desk.root;
  process.env.AGENT_HOME ??= join(root, "agent");
  const opts = deskOptions(root, values);
  if (cmd === "once") {
    const r = await runDeskOnce(opts);
    process.stdout.write(`${JSON.stringify(r)}\n`);
    return 0;
  }
  return serve(opts);
}

function deskOptions(root: string, v: { jev?: string; fixtures?: string; record?: boolean; city?: string }): DeskOptions {
  const env = backendsFromEnv(process.env);
  const jevBackend = (v.jev ?? env.jev) as JevBackend;
  if (!JEV_BACKENDS.includes(jevBackend)) throw new RangeError(`--jev ${v.jev}: expected ${JEV_BACKENDS.join(" | ")}`);
  const city = v.city ?? process.env.BG_CITY ?? "pinecone";
  if (city !== "pinecone" && city !== "off") throw new RangeError(`--city ${city}: expected pinecone | off`);
  const fixturesDir = v.fixtures ?? process.env.BG_JEV_FIXTURES ?? join(root, "fixtures", "jev");
  const configs = deskConfigs(root, (i) => ledger().record({ kind: "system", actor: "desk", summary: `desk config ${i.namespace}: ${i.issues[0] ?? "invalid"}`.slice(0, 240), data: { namespace: i.namespace, issues: i.issues.slice(0, 5) } }));
  return { root, configs, jev: createJev(jevBackend, { fixturesDir, record: v.record ?? false }), city: city === "pinecone" ? pineconeCity("desk") : null, link: env.link };
}

/** Tick every SERVE_POLL_MS until SIGTERM or SIGINT. A failed tick is logged and retried after a backoff. */
async function serve(opts: DeskOptions): Promise<number> {
  const desk = await openDesk(opts);
  let stop = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stop = true));
  ledger().record({ kind: "system", actor: "desk", summary: `desk serving ${opts.root} (jev ${opts.jev.backend}, city ${opts.city ? "pinecone" : "off"}, link ${opts.link})` });
  while (!stop) {
    try {
      await desk.tick();
      await Bun.sleep(SERVE_POLL_MS);
    } catch (err) {
      ledger().record({ kind: "system", actor: "desk", summary: `desk tick failed: ${(err as Error).message}`.slice(0, 240) });
      await Bun.sleep(SERVE_ERROR_BACKOFF_MS);
    }
  }
  desk.close();
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`desk: ${(err as Error).stack ?? String(err)}\n`);
      process.exit(1);
    },
  );
}
