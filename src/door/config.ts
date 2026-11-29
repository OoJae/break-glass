/**
 * The door's configuration (BUILD_SPEC §2.5, §3.9): environment, backends and the two families.
 *
 *   BG_FAMILY       the real family's family.json. Optional: unset, /api/scan answers 503 not_available.
 *   BG_DEMO_FAMILY  the Demo Family (demo/family.demo.json in dev, PATHS.door.demoFamily in prod). Required.
 * Each file must pass V.family and familyIssues(); the door refuses to start otherwise. real and drill incidents use
 * the real family; demos use the Demo Family.
 *
 * The demo birth budget (budget.ts, SEC-12); real and drill births are never limited by it:
 *   BG_DEMO_PER_HOUR    demos opened per rolling hour, door-wide (default 12; 0 stops demos)
 *   BG_DEMO_PER_DAY     demos opened per UTC day, door-wide (default 100)
 *   BG_DEMO_RESERVE     with BG_TRANSPORT=token: no new demo once one more create would leave fewer than this many of
 *                       the token's creations (default 200)
 *   BG_TOKEN_CREATIONS  the restricted token's max_sprites_total (default 1000)
 *   BG_TOKEN_MINTED_AT  when that token was minted (ISO 8601); creates kept before it do not count. Default: the
 *                       token file's mtime (BG_TOKEN_FILE), else every kept create counts
 */
import { readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  ENV,
  MODE_RULES,
  PATHS,
  V,
  backendsFromEnv,
  familyIssues,
  maxAgeS,
  modeFromEnv,
  parseBoxConnections,
  type Backends,
  type BgMode,
  type FamilyConfig,
  type IncidentMode,
  type RenderContext,
  type RoleId,
} from "../shared/contracts.ts";

export interface Families {
  real: FamilyConfig | null;
  demo: FamilyConfig;
}

export interface DoorConfig {
  mode: BgMode;
  /** Which incident-id floor this door uses. */
  idKind: "prod" | "dev";
  backends: Backends;
  doorHome: string;
  /** Base URL in links (http://<LAN ip>:8080 on the laptop). */
  doorUrl: string;
  /** This door's name in the desk lease. */
  doorId: string;
  port: number;
  maxGlasses: number;
  demoMaxAgeS: number;
  boxConnections: { binder: string | null; demo: string | null };
  familyPath: string | null;
  demoFamilyPath: string;
  demoBudget: DemoBudget;
}

/** The demo birth budget (see the header and budget.ts). */
export interface DemoBudget {
  perHour: number;
  perDay: number;
  reserve: number;
  tokenCreations: number;
  /** When the restricted token was minted (ms), or null: every kept create counts. */
  mintedAtMs: number | null;
}

export const DEMO_BUDGET_ENV = {
  perHour: "BG_DEMO_PER_HOUR",
  perDay: "BG_DEMO_PER_DAY",
  reserve: "BG_DEMO_RESERVE",
  tokenCreations: "BG_TOKEN_CREATIONS",
  mintedAt: "BG_TOKEN_MINTED_AT",
} as const;
export const DEMO_BUDGET_DEFAULTS: Readonly<Omit<DemoBudget, "mintedAtMs">> = { perHour: 12, perDay: 100, reserve: 200, tokenCreations: 1000 };

export function loadFamily(path: string): FamilyConfig {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const checked = V.family.check(raw);
  if (!checked.ok) throw new Error(`${path}: ${checked.issues.slice(0, 5).join("; ")}`);
  const issues = familyIssues(checked.value);
  if (issues.length) throw new Error(`${path}: ${issues.join("; ")}`);
  return checked.value;
}

export function loadFamilies(cfg: Pick<DoorConfig, "familyPath" | "demoFamilyPath">): Families {
  const demo = loadFamily(cfg.demoFamilyPath);
  if (demo.family_id !== "demo") throw new Error(`${cfg.demoFamilyPath} is family ${demo.family_id}, not the Demo Family`);
  const real = cfg.familyPath ? loadFamily(cfg.familyPath) : null;
  if (real && real.family_id === "demo") throw new Error(`${cfg.familyPath} is the Demo Family; BG_FAMILY must be a real family`);
  return { real, demo };
}

/** The family an incident of `mode` reads: the real one for real and drill, the Demo Family for demos. */
export function familyFor(families: Families, mode: IncidentMode): FamilyConfig | null {
  return MODE_RULES[mode].root === "Demo Family" ? families.demo : families.real;
}

/** What renderPage()/renderPageCopy() need, from family.json. Add `urls` to send. */
export function renderContextOf(family: FamilyConfig, mode: IncidentMode, incidentId: string | null): Omit<RenderContext, "urls"> {
  return {
    mode,
    tz: family.tz,
    subject_label: family.subject.label,
    incident_id: incidentId,
    roles: new Map<RoleId, string>(family.roster.map((m) => [m.role, m.display_name])),
    places: new Map(family.places.map((p) => [p.id, p.name])),
  };
}

/** The on-call roles in rank order (#1 first), from family.json. */
export function onCallOf(family: FamilyConfig): RoleId[] {
  return family.roster.filter((m) => m.rank !== null).sort((a, b) => a.rank! - b.rank!).map((m) => m.role);
}

function intEnv(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max: number): number {
  const v = env[key];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new RangeError(`${key}=${v}: expected an integer in ${min}..${max}`);
  return n;
}

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** The demo budget from the environment (see the header). Throws RangeError on a value out of range. */
export function demoBudgetFromEnv(env: Record<string, string | undefined>, backends: Pick<Backends, "transport">): DemoBudget {
  const minted = env[DEMO_BUDGET_ENV.mintedAt];
  let mintedAtMs: number | null = null;
  if (minted) {
    mintedAtMs = Date.parse(minted);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(minted) || !Number.isFinite(mintedAtMs)) throw new RangeError(`${DEMO_BUDGET_ENV.mintedAt}=${minted}: expected an ISO 8601 time`);
  } else if (backends.transport === "token") mintedAtMs = mtimeMs(env[ENV.tokenFile] ?? PATHS.door.token);
  const d = DEMO_BUDGET_DEFAULTS;
  return {
    perHour: intEnv(env, DEMO_BUDGET_ENV.perHour, d.perHour, 0, 1000),
    perDay: intEnv(env, DEMO_BUDGET_ENV.perDay, d.perDay, 0, 10_000),
    reserve: intEnv(env, DEMO_BUDGET_ENV.reserve, d.reserve, 0, 1_000_000),
    tokenCreations: intEnv(env, DEMO_BUDGET_ENV.tokenCreations, d.tokenCreations, 1, 1_000_000),
    mintedAtMs,
  };
}

export function doorConfigFromEnv(env: Record<string, string | undefined> = process.env): DoorConfig {
  const mode = modeFromEnv(env);
  const backends = backendsFromEnv(env);
  const doorHome = env[ENV.doorHome] ?? (mode === "prod" ? PATHS.door.root : join(homedir(), ".bg", "door"));
  const port = intEnv(env, ENV.port, 8080, 1, 65_535);
  const demoMaxAgeS = intEnv(env, ENV.demoMaxAge, MODE_RULES.demo.max_age_s, 120, MODE_RULES.demo.max_age_cap_s);
  maxAgeS("demo", demoMaxAgeS);
  return {
    mode,
    idKind: mode === "prod" ? "prod" : "dev",
    backends,
    doorHome,
    doorUrl: (env[ENV.doorUrl] ?? `http://localhost:${port}`).replace(/\/+$/, ""),
    doorId: mode === "prod" ? "bg-door" : `laptop:${hostname()}:${doorHome}`,
    port,
    maxGlasses: intEnv(env, ENV.maxGlasses, 1, 1, 4),
    demoMaxAgeS,
    boxConnections: parseBoxConnections(env[ENV.boxConnections]),
    familyPath: env[ENV.family] || null,
    demoFamilyPath: env[ENV.demoFamily] ?? (mode === "prod" ? PATHS.door.demoFamily : "demo/family.demo.json"),
    demoBudget: demoBudgetFromEnv(env, backends),
  };
}

/** Where the door keeps its files under BG_DOOR_HOME (dev mirrors PATHS.door). */
export function doorPaths(doorHome: string) {
  return {
    state: join(doorHome, "state"),
    lock: join(doorHome, "state", "door.lock"),
    ops: join(doorHome, "state", "ops.db"),
    hmacKey: join(doorHome, "secrets", "hmac.key"),
    agentHome: join(doorHome, "agent"),
    usage: join(doorHome, "state", "usage.json"),
  };
}
