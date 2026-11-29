/**
 * The desk process: service bg-desk on hg-dev (Setup B) or bgx-desk (Setup A). Bundled as dist/desk.js.
 *
 *   bun run src/desk/main.ts once  --root <dir> [--jev fixtures|live] [--fixtures <dir>] [--record] [--city pinecone|off]
 *   bun run src/desk/main.ts serve [--root <dir>] [same options]          (root: BG_DESK_ROOT or /home/sprite/bg-desk)
 *   bun run src/desk/main.ts audit [--root <dir>] [--canaries <file>]     (live Pinecone; writes <root>/reports/audit.json)
 *   bun run src/desk/main.ts prep  [--root <dir>] [--namespace demo] [--place <id>] [--kinds a,b] [--page <url>]…
 *                                  [--budget 0.05]   (live Apify + Pinecone, local Ollama for --page; reports/prep-<time>.json)
 *   bun run src/desk/main.ts prep --arms [--root <dir>]   (M7 shrunk: three arms over ten needs, keyless Store reads only)
 *   bun run src/desk/main.ts tabletop [--root <dir>] [--namespace demo] [--n 200]   (Claude writes tabletop/scenarios.json)
 *   bun run src/desk/main.ts tabletop --judge [--scenarios <file>] [--jev …] [--record]   (Jev → decks/deck-1N.json)
 *   bun run src/desk/main.ts probe [--root <dir>] [--n 30]   (Claude with tools confined to the root → reports/probe.json)
 *   bun run src/desk/main.ts metrics [--root <dir>]           (desk records → reports/metrics.json, V.metrics)
 *
 * Defaults: Jev and Link from backendsFromEnv() (Setup B: fixtures, off); Jev fixtures from BG_JEV_FIXTURES or
 * <root>/fixtures/jev; city memory and lessons from Pinecone unless --city off or BG_CITY=off; live Apify answers for
 * live_ok queries unless BG_LIVE_RUNS=off (or the city is off); the ledger in
 * <root>/agent unless AGENT_HOME is set. The once command prints one JSON line {processed, dropped, wrote} and exits 0
 * when the tick completes.
 *
 * The audit's canaries come from the operator, never from the desk bundle: --canaries, BG_CANARIES, or the canaries
 * file in the demo directory of the repo checkout the command runs in (read at run time, so none of it is bundled).
 * A file dropped into <root>/audit/ is deleted once read.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ledger } from "../core/ledger.ts";
import { heartbeat, isSprite } from "../core/sprite.ts";
import { upsertRecords, warmGateway, type PineconeRecord } from "../partners/pinecone.ts";
import { JEV_BACKENDS, PATHS, backendsFromEnv, type JevBackend } from "../shared/contracts.ts";
import { AUDIT_REPORT, dropCanariesFile, pineconeAudit, readCanaries, runAudit, type AuditReport } from "./audit.ts";
import { HOLD_NAME, awakeHold, ioFullReader, stallOf, stallRows, stallSummary, type StartHold } from "./awake.ts";
import { pineconeCity } from "./city.ts";
import { deskConfigs, loadDeskConfig } from "./config.ts";
import { createJev } from "./jev-backend.ts";
import { DeskStore } from "./judgments.ts";
import { pineconeLessons } from "./lessons.ts";
import { deskMetrics } from "./metrics.ts";
import { PLACE_KINDS, type PlaceKind } from "./places.ts";
import { PREP_BUDGET_USD, runPrep, type PrepReport } from "./prep.ts";
import { openDesk, runDeskOnce, type DeskOptions } from "./runner.ts";
import { M7_ANSWER_KEY, apifyRuns, apifyStore, evaluateArms, type ArmRow } from "./sommelier.ts";
import { runProbes } from "./probe.ts";
import { judgeScenarios, writeScenarios, type ScenarioFile } from "./tabletop.ts";
import { ollamaReader } from "./webreader.ts";

export { rrf } from "./city.ts";
export { decideStep, type DialInput } from "./dial.ts";
export { createJev } from "./jev-backend.ts";
export { runDeskOnce } from "./runner.ts";

const SERVE_POLL_MS = 500;
const SERVE_ERROR_BACKOFF_MS = 2_000;
const SERVE_STOP_GRACE_MS = 5_000;
const USAGE = "usage: desk once --root <dir> | serve | audit [--canaries <file>] | prep [--page <url>] | tabletop [--judge] | probe [--n 30] | metrics   (each takes --root <dir>)\n";
const PREP_KINDS: readonly PlaceKind[] = ["pharmacy", "parking", "hotel", "urgent_care"];

type Values = {
  root?: string;
  jev?: string;
  fixtures?: string;
  record?: boolean;
  city?: string;
  canaries?: string;
  namespace?: string;
  place?: string;
  kinds?: string;
  page?: string[];
  budget?: string;
  n?: string;
  judge?: boolean;
  scenarios?: string;
  arms?: boolean;
};

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      root: { type: "string" },
      jev: { type: "string" },
      fixtures: { type: "string" },
      record: { type: "boolean" },
      city: { type: "string" },
      canaries: { type: "string" },
      namespace: { type: "string" },
      place: { type: "string" },
      kinds: { type: "string" },
      page: { type: "string", multiple: true },
      budget: { type: "string" },
      n: { type: "string" },
      judge: { type: "boolean" },
      arms: { type: "boolean" },
      scenarios: { type: "string" },
    },
  });
  const cmd = positionals[0] ?? "";
  if (!["once", "serve", "audit", "prep", "tabletop", "probe", "metrics"].includes(cmd)) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (cmd === "once" && !values.root) {
    process.stderr.write("desk once: --root <dir> is required\n");
    return 2;
  }
  const root = values.root ?? process.env.BG_DESK_ROOT ?? PATHS.desk.root;
  process.env.AGENT_HOME ??= join(root, "agent");
  if (cmd === "audit") return audit(root, values);
  if (cmd === "prep") return prep(root, values);
  if (cmd === "tabletop") return tabletop(root, values);
  if (cmd === "probe") return probe(root, values);
  if (cmd === "metrics") return metrics(root);
  const opts = deskOptions(root, values);
  if (cmd === "once") {
    const r = await runDeskOnce(opts);
    process.stdout.write(`${JSON.stringify(r)}\n`);
    return 0;
  }
  return serve(opts);
}

function deskOptions(root: string, v: Values): DeskOptions {
  const env = backendsFromEnv(process.env);
  const jevBackend = (v.jev ?? env.jev) as JevBackend;
  if (!JEV_BACKENDS.includes(jevBackend)) throw new RangeError(`--jev ${v.jev}: expected ${JEV_BACKENDS.join(" | ")}`);
  const city = v.city ?? process.env.BG_CITY ?? "pinecone";
  if (city !== "pinecone" && city !== "off") throw new RangeError(`--city ${city}: expected pinecone | off`);
  const fixturesDir = v.fixtures ?? process.env.BG_JEV_FIXTURES ?? join(root, "fixtures", "jev");
  const configs = deskConfigs(root, (i) => ledger().record({ kind: "system", actor: "desk", summary: `desk config ${i.namespace}: ${i.issues[0] ?? "invalid"}`.slice(0, 240), data: { namespace: i.namespace, issues: i.issues.slice(0, 5) } }));
  const pinecone = city === "pinecone";
  const live = pinecone && process.env.BG_LIVE_RUNS !== "off" ? { store: apifyStore("desk"), runs: apifyRuns("desk"), upsert: (index: string, ns: string, recs: readonly PineconeRecord[]) => upsertRecords(index, ns, recs, { actor: "desk" }).then(() => undefined) } : null;
  return { root, configs, jev: createJev(jevBackend, { fixturesDir, record: v.record ?? false }), city: pinecone ? pineconeCity("desk") : null, lessons: pinecone ? pineconeLessons("desk") : null, live, link: env.link };
}

/**
 * The keep-awake for a serving desk (awake.ts): the deployed desk only, on a Sprite and serving PATHS.desk.root, so a
 * builder's serve test on hg-dev never holds (or releases) the real desk's lock.
 */
export function defaultHold(root: string): StartHold | null {
  return isSprite() && resolve(root) === PATHS.desk.root ? () => heartbeat(HOLD_NAME) : null;
}

/**
 * Tick every SERVE_POLL_MS until SIGTERM or SIGINT. A failed tick is logged and retried after a backoff. A stop waits
 * for the tick in progress and background work, at most SERVE_STOP_GRACE_MS (out/ writes are tmp + rename, so a forced
 * exit is safe; a live run the desk stops waiting on is settled by the next desk, judgments.ts).
 * At start it discovers the gateway once (pinecone.ts warmGateway), so the first incident does not pay for it. While it
 * has work it holds the Sprite awake, and a sleep that overran is logged as a stall (awake.ts).
 */
async function serve(opts: DeskOptions, hold: StartHold | null = defaultHold(opts.root)): Promise<number> {
  const desk = await openDesk(opts);
  let stop = false;
  const onSignal = () => {
    stop = true;
    setTimeout(() => process.exit(0), SERVE_STOP_GRACE_MS).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, onSignal);
  const record = (summary: string, data?: unknown) => ledger().record({ kind: "system", actor: "desk", summary: summary.slice(0, 240), ...(data !== undefined ? { data } : {}) });
  record(`desk serving ${opts.root} (jev ${opts.jev.backend}, city ${opts.city ? "pinecone" : "off"}, link ${opts.link}, keep-awake ${hold ? "on" : "off"})`);
  if (opts.city || opts.lessons) {
    const t0 = performance.now();
    void warmGateway().then(
      () => record(`gateway discovered at start in ${Math.round(performance.now() - t0)} ms`),
      (err: Error) => record(`gateway discovery at start failed (${err.message.slice(0, 120)}); the first lookup tries again`),
    );
  }
  const awake = hold ? awakeHold(hold, record) : null;
  const ioFull = ioFullReader();
  const stallRow = stallRows();
  while (!stop) {
    try {
      const r = await desk.tick();
      awake?.update(Date.now(), r.processed.length > 0 || r.wrote.length > 0 || desk.pending() > 0);
      const w0 = Date.now();
      const m0 = performance.now();
      const io0 = ioFull();
      await Bun.sleep(SERVE_POLL_MS);
      const io1 = ioFull();
      const stall = stallOf(SERVE_POLL_MS, Date.now() - w0, performance.now() - m0, desk.pending(), io0 === null || io1 === null ? null : io1 - io0);
      const row = stall ? stallRow(Date.now()) : null;
      if (stall && row?.write) record(stallSummary(stall, awake?.held() ?? false, row.more), { ...stall, held: awake?.held() ?? null, more: row.more });
    } catch (err) {
      record(`desk tick failed: ${(err as Error).message}`);
      await Bun.sleep(SERVE_ERROR_BACKOFF_MS);
    }
  }
  await desk.idle();
  await awake?.release();
  desk.close();
  return 0;
}

/** The privacy audit over every Pinecone namespace. Prints the report; exit 0 on pass, 1 on fail. */
async function audit(root: string, v: Values): Promise<number> {
  const file = v.canaries ?? process.env.BG_CANARIES ?? join(process.cwd(), "demo", "canaries.json");
  const canaries = readCanaries(file);
  const report = await runAudit(pineconeAudit(), canaries);
  dropCanariesFile(root, file);
  const dir = join(root, "reports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, AUDIT_REPORT), `${JSON.stringify(report, null, 2)}\n`);
  ledger().record({ kind: "memory", actor: "desk-audit", provider: "pinecone", endpoint: "privacy audit", ms: report.ms, summary: `privacy audit: ${report.canaries} canaries, max ${report.max_similarity} vs positive_min ${report.positive_min}, ${report.exact_hits} exact → ${report.pass ? "pass" : "FAIL"}`, data: { ...report, exact: report.exact.length } });
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return report.pass ? 0 : 1;
}

/** The geo-scoped prep for one place of one namespace (default: the demo family's hospital). Prints the report. */
async function prep(root: string, v: Values): Promise<number> {
  if (v.arms) {
    const rows = await evaluateArms(apifyStore("desk-prep"));
    const report = { v: 1, generated_at: new Date().toISOString(), scored_by: "code: a pick is runnable when it is on M7_ANSWER_KEY for the kind of need, not a rental, and its minimum cap is readable and within $0.10. The sommelier's is 1 by construction where it picks (it runs only recipe Actors, all on the key); its outcome is m7.needs_answered", answer_key: M7_ANSWER_KEY, rows };
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "reports", "m7-arms.json"), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return 0;
  }
  const namespace = v.namespace ?? "demo";
  const { config, issues } = loadDeskConfig(root, namespace);
  if (!config) throw new RangeError(`prep: no desk config for ${namespace} in ${root}: ${issues[0] ?? "missing"}`);
  const place = config.places.find((p) => (v.place ? p.id === v.place : p.kind === "hosp"));
  if (!place) throw new RangeError(`prep: no place ${v.place ?? "of kind hosp"} in the ${namespace} config`);
  const kinds = (v.kinds?.split(",") ?? PREP_KINDS) as PlaceKind[];
  for (const k of kinds) if (!Object.hasOwn(PLACE_KINDS, k)) throw new RangeError(`prep: unknown kind ${k} (${Object.keys(PLACE_KINDS).join(", ")})`);
  const env = backendsFromEnv(process.env);
  const report = await runPrep({
    place,
    namespace,
    tz: config.tz,
    placeName: place.name.replace(/ ER$/, " Hospital"),
    kinds,
    pageUrls: v.page ?? [],
    budgetUsd: v.budget ? Number(v.budget) : PREP_BUDGET_USD,
    store: apifyStore("desk-prep"),
    runs: apifyRuns("desk-prep"),
    reader: v.page?.length ? ollamaReader("desk-prep") : null,
    jev: env.jev === "live" ? createJev("live") : null,
  });
  const dir = join(root, "reports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `prep-${report.generated_at.replace(/[-:]/g, "").slice(0, 15)}.json`), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return 0;
}

/** Write the tabletop nights (Claude), or judge them (Jev) into label decks in <root>/decks. Prints a summary. */
async function tabletop(root: string, v: Values): Promise<number> {
  const namespace = v.namespace ?? "demo";
  const { config, issues } = loadDeskConfig(root, namespace);
  if (!config) throw new RangeError(`tabletop: no desk config for ${namespace} in ${root}: ${issues[0] ?? "missing"}`);
  const file = v.scenarios ?? join(root, "tabletop", "scenarios.json");
  if (!v.judge) {
    const out = await writeScenarios(config, Number(v.n ?? 200));
    mkdirSync(join(root, "tabletop"), { recursive: true });
    writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ file, scenarios: out.scenarios.length, rejected: out.rejected, calls: out.calls, cost_usd: out.cost_usd })}\n`);
    return 0;
  }
  const scenarios = JSON.parse(readFileSync(file, "utf8")) as ScenarioFile;
  const r = await judgeScenarios(scenarios, config, deskOptions(root, v).jev);
  mkdirSync(join(root, "decks"), { recursive: true });
  for (const d of r.decks) writeFileSync(join(root, "decks", `${d.deck_id}.json`), `${JSON.stringify(d)}\n`);
  process.stdout.write(`${JSON.stringify({ decks: r.decks.map((d) => [d.deck_id, d.purpose, d.items.length]), p_source: r.p_source, models: r.models, calls: r.calls, cost_usd: r.cost_usd })}\n`);
  return 0;
}

/** The M10 disclosure probes against this desk's root. W5 scores reports/probe.json on the laptop. */
async function probe(root: string, v: Values): Promise<number> {
  const { report, cost_usd } = await runProbes(root, Number(v.n ?? 30));
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(join(root, "reports", "probe.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ probes: report.probes.length, tool_calls: report.probes.reduce((t, p) => t + p.tool_calls, 0), model: report.model, cost_usd })}\n`);
  return 0;
}

/** The desk's metric records from its own state and reports. Prints and writes reports/metrics.json. */
async function metrics(root: string): Promise<number> {
  const store = new DeskStore(join(root, "state", "desk.db"));
  const jev = { ...store.jevSummary(), synthetic_calls: store.syntheticJevCalls() };
  store.close();
  const dir = join(root, "reports");
  const read = <T>(name: string): T | null => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8")) as T;
    } catch {
      return null;
    }
  };
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => /^prep-.*\.json$/.test(n)).sort();
  } catch {
    names = [];
  }
  const report = deskMetrics({
    jev,
    lookups_ms: ledger().recent(5000, "memory").filter((r) => r.endpoint === "city lookup").map((r) => r.ms),
    audit: read<AuditReport>(AUDIT_REPORT),
    prep: names.flatMap((n) => read<PrepReport>(n) ?? []),
    arms: read<{ rows: ArmRow[] }>("m7-arms.json")?.rows ?? null,
    probes: read<{ probes?: unknown[] }>("probe.json")?.probes?.length ?? null,
    now: new Date(),
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "metrics.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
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
