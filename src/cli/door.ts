/**
 * `deploy door --prod` (BUILD_SPEC §5 W5, §3.9): door.js with the UI's public/ beside it, glass.js and the fake Box seed
 * in PATHS.door.app, the family files in PATHS.door.secrets, then the hardened `door` service (http_port 8080), checked
 * with /health from inside bg-door for up to 20 s. The URL keeps `auth: sprite` (private): deploy never changes it.
 *
 * The door's backends follow what exists, so a deploy before the connectors arrive still runs (Setup A-minus):
 *   pager   webphones until --pager pushover (the Pushover connector is the user's to add)
 *   box     the gateway only once BG_BOX_CONNECTIONS holds a connection id; else the fake Box
 *   shelf   push only once the shelf manifest on bg-door validates (`shelf build --prod`); else off
 *   desk    always bgx-desk: until `init --prod` creates it, the door runs with its desk courier off
 * `--demo-max-age <s>` writes BG_DEMO_MAX_AGE_S (1800 while filming, so a demo glass is not reaped mid-take); without it
 * the door keeps its default, MODE_RULES.demo.max_age_s (600 s). Each deploy writes door.env whole, so pass it every time.
 * hmac.key is not deployed: the door makes it on first start (0400) and keeps it, so signed links survive a redeploy.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  backendsFromEnv,
  BOX_BACKENDS,
  DESK_SPRITE,
  DOOR_SPRITE,
  ENV,
  hardenedService,
  maxAgeS,
  MODE_RULES,
  PAGER_BACKENDS,
  parseBoxConnections,
  PATHS,
  SHELF_BACKENDS,
  V,
  type BoxBackend,
  type FamilyConfig,
  type Fleet,
  type PagerBackend,
  type ServiceDef,
  type ShelfBackend,
} from "../shared/contracts.ts";
import { intFlag, UsageError, type Args } from "./args.ts";
import { parseFamily } from "./devhome.ts";
import { deployApp, envFileText, type AppFile, type Check, type DeployOptions, type DeployResult } from "./deploy.ts";

export const DOOR_SERVICE = "door";
export const DOOR_PORT = 8080;
/** §5 W5: the door must answer /health within 20 s of its restart. */
export const HEALTH_DEADLINE_MS = 20_000;
const HEALTH_POLL_MS = 1_000;
export const SHELF_MANIFEST_PATH = `${PATHS.door.shelf}/manifest.json`;
/** Run on bg-door, not on a glass: the door's own port, never the public URL (it stays private). */
export const HEALTH_ARGV: readonly string[] = ["curl", "-sS", "-m", "2", "-w", "\\n%{http_code}", `http://127.0.0.1:${DOOR_PORT}/health`];

export interface DoorBackendChoice {
  pager: PagerBackend;
  box: BoxBackend;
  shelf: ShelfBackend;
  boxConnections: string | null;
  /** The real family is deployed too (BG_FAMILY set). Without it, /api/scan answers 503 and demos still work. */
  family: boolean;
  doorUrl: string;
  maxGlasses: number;
  /** BG_DEMO_MAX_AGE_S (`--demo-max-age`, 1800 while filming); null or absent: the door's default, MODE_RULES.demo.max_age_s. */
  demoMaxAgeS?: number | null;
}

/**
 * `--demo-max-age <s>`: checked as the door checks BG_DEMO_MAX_AGE_S (src/door/config.ts), an integer in
 * 120..MODE_RULES.demo.max_age_cap_s, then maxAgeS("demo", s), so a value the door would refuse at start never reaches
 * door.env. null when the flag is not given.
 */
export function demoMaxAgeFlag(args: Args): number | null {
  if (!args.flags.has("demo-max-age")) return null;
  const s = intFlag(args, "demo-max-age", 120, MODE_RULES.demo.max_age_cap_s);
  maxAgeS("demo", s);
  return s;
}

/** The door service's environment. Nothing in it is secret: the token stays in its file. */
export function doorEnv(c: DoorBackendChoice): Record<string, string> {
  if (c.demoMaxAgeS !== undefined && c.demoMaxAgeS !== null) maxAgeS("demo", c.demoMaxAgeS);
  const env: Record<string, string> = {
    BG_MODE: "prod",
    BG_TRANSPORT: "token",
    BG_PAGER: c.pager,
    BG_BOX: c.box,
    BG_SHELF: c.shelf,
    BG_DESK: DESK_SPRITE,
    BG_DOOR_HOME: PATHS.door.root,
    BG_DOOR_URL: c.doorUrl,
    BG_TOKEN_FILE: PATHS.door.token,
    BG_DEMO_FAMILY: PATHS.door.demoFamily,
    BG_MAX_GLASSES: String(c.maxGlasses),
    PORT: String(DOOR_PORT),
    AGENT_HOME: PATHS.door.agentHome,
    ...(c.family ? { BG_FAMILY: PATHS.door.family } : {}),
    ...(c.boxConnections ? { BG_BOX_CONNECTIONS: c.boxConnections } : {}),
    ...(c.demoMaxAgeS ? { [ENV.demoMaxAge]: String(c.demoMaxAgeS) } : {}),
  };
  backendsFromEnv(env); // throws on a combination the door would refuse
  if (c.box === "gateway" && !c.boxConnections) throw new UsageError("--box gateway needs BG_BOX_CONNECTIONS (binder=<id>,demo=<id>)");
  return env;
}

/** The door's configuration, as KEY=value lines (no secret: the token stays in its own file). */
export const DOOR_ENV_FILE = `${PATHS.door.app}/door.env`;

/**
 * One service definition for every deploy. MEASURED on bg-door 10:36-10:37 UTC: a PUT over an existing service never
 * changes it (it answers "Service already running with that command", even stopped, with a new env or new args), and the
 * only way out is an undocumented DELETE. So the definition is fixed, and the configuration lives in door.env, which
 * deploy writes, reads back and rolls back with the bundle.
 */
export function doorServiceDef(): ServiceDef {
  return hardenedService("bash", ["-c", `set -a && . ${DOOR_ENV_FILE} && exec ${PATHS.bun} run ${PATHS.door.bundle} serve`], { dir: PATHS.door.root, http_port: DOOR_PORT });
}

/** Every file under `dir`, as paths relative to it, sorted. */
function walk(dir: string, base = dir): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p, base) : [relative(base, p)];
    });
}

/**
 * The Demo Family with its Box user ids replaced (`--box-users child_b=<id>,child_a=<id>`, W6): the fake seed's ids
 * (u-ben, u-ada, u-mom) mean nothing to real Box, and the glass names who edited plan.md by these ids. Every role named
 * must be on the roster; roles not named keep their ids. The result passes V.family and familyIssues() again.
 */
export function withBoxUsers(family: FamilyConfig, spec: string): FamilyConfig {
  const ids = new Map<string, string>();
  for (const part of spec.split(",")) {
    const m = /^([a-z_]+)=(\S+)$/.exec(part.trim()); // the id's own pattern is V.family's, checked below
    if (!m) throw new UsageError(`--box-users: "${part}" is not role=<box user id>`);
    if (!family.roster.some((r) => r.role === m[1])) throw new UsageError(`--box-users: ${m[1]} is not on ${family.family_id}'s roster`);
    ids.set(m[1]!, m[2]!);
  }
  return parseFamily(JSON.stringify({ ...family, roster: family.roster.map((r) => (ids.has(r.role) ? { ...r, box_user_id: ids.get(r.role)! } : r)) }), `${family.family_id} with --box-users`);
}

export interface DoorSources {
  /** dist/public, copied from src/ui/public by `bundle door`. */
  publicDir: string;
  glassBundle: string;
  fakeSeed: string;
  demoFamily: FamilyConfig;
  family: FamilyConfig | null;
}

const enc = (s: string) => new TextEncoder().encode(s);
const familyText = (f: FamilyConfig) => enc(`${JSON.stringify(f, null, 2)}\n`);

/** The files the door reads besides door.js. The seed and both families are validated first. */
export function doorFiles(s: DoorSources): AppFile[] {
  if (!existsSync(s.publicDir)) throw new Error(`${s.publicDir} does not exist: build the door bundle first`);
  V.fakeBoxSeed.parse(JSON.parse(readFileSync(s.fakeSeed, "utf8")));
  if (s.demoFamily.family_id !== "demo") throw new Error(`the Demo Family file is family ${s.demoFamily.family_id}`);
  if (s.family?.family_id === "demo") throw new Error("--family must be a real family, not the Demo Family");
  return [
    ...walk(s.publicDir).map((rel) => ({ path: `${PATHS.door.app}/public/${rel}`, data: new Uint8Array(readFileSync(join(s.publicDir, rel))) })),
    { path: PATHS.door.glassBundle, data: new Uint8Array(readFileSync(s.glassBundle)) },
    { path: PATHS.door.fakeSeed, data: new Uint8Array(readFileSync(s.fakeSeed)) },
    { path: PATHS.door.demoFamily, data: familyText(s.demoFamily), mode: "0600" },
    ...(s.family ? [{ path: PATHS.door.family, data: familyText(s.family), mode: "0600" }] : []),
  ];
}

/** Parse `curl -w '\n%{http_code}'` output: the body, then the status on the last line. */
export function parseHealth(stdout: string): { status: number; mode: string | null; version: string | null } {
  const lines = stdout.trimEnd().split("\n");
  const status = Number(lines.pop() ?? "0");
  try {
    const body = JSON.parse(lines.join("\n")) as { mode?: unknown; version?: unknown };
    return { status: Number.isInteger(status) ? status : 0, mode: typeof body.mode === "string" ? body.mode : null, version: typeof body.version === "string" ? body.version : null };
  } catch {
    return { status: Number.isInteger(status) ? status : 0, mode: null, version: null };
  }
}

/** Poll the door's /health on bg-door until it answers 200 in prod mode, or the deadline passes. */
export async function doorHealth(fleet: Fleet, o: { deadlineMs?: number; pollMs?: number } = {}): Promise<Check> {
  const deadline = Date.now() + (o.deadlineMs ?? HEALTH_DEADLINE_MS);
  let last = "no answer yet";
  for (;;) {
    try {
      const r = await fleet.exec(DOOR_SPRITE, HEALTH_ARGV, { timeoutMs: 5_000 });
      const h = parseHealth(r.stdout);
      if (h.status === 200 && h.mode === "prod") return { ok: true, detail: `/health 200 (mode prod, version ${h.version ?? "?"})` };
      last = h.status ? `/health ${h.status}${h.mode ? ` (mode ${h.mode})` : ""}` : `no answer on port ${DOOR_PORT}: ${(r.stderr || r.stdout).trim().slice(0, 120)}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (Date.now() >= deadline) return { ok: false, detail: `${last} after ${Math.round((o.deadlineMs ?? HEALTH_DEADLINE_MS) / 1000)} s` };
    await Bun.sleep(o.pollMs ?? HEALTH_POLL_MS);
  }
}

/** shelf = push only if bg-door holds a manifest that validates; otherwise off. */
export async function shelfOnDoor(fleet: Fleet): Promise<ShelfBackend> {
  const raw = await fleet.readFile(DOOR_SPRITE, SHELF_MANIFEST_PATH);
  if (!raw) return "off";
  return V.shelfManifest.check(JSON.parse(new TextDecoder().decode(raw))).ok ? "push" : "off";
}

/** A --flag's value from a fixed set, or the fallback when it is not given. */
export function pick<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, flag: string): T {
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`--${flag} must be ${allowed.join(" | ")}`);
  return value as T;
}

/** The door's backends from the flags and what exists now (see the header). */
export async function chooseBackends(fleet: Fleet, o: { pager?: string; box?: string; shelf?: string; boxConnections?: string; family: boolean; maxGlasses: number; demoMaxAgeS?: number | null }): Promise<DoorBackendChoice> {
  const door = await fleet.get(DOOR_SPRITE);
  if (!door?.url) throw new Error(`${DOOR_SPRITE} does not exist or has no URL`);
  const conns = o.boxConnections ? parseBoxConnections(o.boxConnections) : null;
  const hasBox = Boolean(conns?.binder || conns?.demo);
  return {
    pager: pick(o.pager, PAGER_BACKENDS, "webphones", "pager"),
    box: pick(o.box, BOX_BACKENDS, hasBox ? "gateway" : "fake", "box"),
    shelf: pick(o.shelf, SHELF_BACKENDS, await shelfOnDoor(fleet), "shelf"),
    boxConnections: hasBox ? o.boxConnections! : null,
    family: o.family,
    doorUrl: door.url.replace(/\/+$/, ""),
    maxGlasses: o.maxGlasses,
    demoMaxAgeS: o.demoMaxAgeS ?? null,
  };
}

export async function deployDoor(fleet: Fleet, d: { bundle: Uint8Array; sources: DoorSources; backends: DoorBackendChoice; health?: () => Promise<Check> }, o: DeployOptions): Promise<DeployResult> {
  const env = doorEnv(d.backends);
  const files = [...doorFiles(d.sources), { path: DOOR_ENV_FILE, data: enc(envFileText(env)) }];
  const demoAge = env[ENV.demoMaxAge] ? `${env[ENV.demoMaxAge]} s (--demo-max-age)` : `${MODE_RULES.demo.max_age_s} s (the door's default)`;
  o.log(`${DOOR_SPRITE}: pager ${env.BG_PAGER}, box ${env.BG_BOX}, shelf ${env.BG_SHELF}, desk ${env.BG_DESK}, demo max age ${demoAge}, ${d.backends.family ? "the real family" : "no real family (/api/scan answers 503)"}, ${files.length} files`);
  return deployApp(
    fleet,
    { sprite: DOOR_SPRITE, service: DOOR_SERVICE, bundlePath: PATHS.door.bundle, def: doorServiceDef(), files, probe: d.health ?? (() => doorHealth(fleet)) },
    d.bundle,
    o,
  );
}
