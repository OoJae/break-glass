/**
 * The dev door's home (BUILD_SPEC §2.5 BG_DOOR_HOME, default ~/.bg/door), made by `init --dev`:
 *   secrets/hmac.key          32 random bytes, 0400 (signed links)
 *   secrets/family.demo.json  the Demo Family (demo/family.demo.json, W6), validated
 *   secrets/family.json       a test family: a synthetic copy of the Demo Family with its own capability and PIN hash
 *   secrets/capability        the test family's capability (0400), so the QR can be printed again
 *   secrets/dev-pin           the test family's PIN (0400), only when init chose it; it is never printed
 * Existing files are kept unless --force, so a second run changes nothing.
 */
import { randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { familyIssues, TEXT_PATTERNS, V, type FamilyConfig } from "../shared/contracts.ts";
import { sha256Hex } from "./bundle.ts";
import { REPO_ROOT } from "./io.ts";

export const TEST_FAMILY_ID = "fam-devtest";
/** BG_DEMO_FAMILY's dev default (BUILD_SPEC §2.5): W6's Demo Family. */
export const DEMO_FAMILY_SOURCE = join(REPO_ROOT, "demo/family.demo.json");
/** W6's fake Box seed, which `deploy door` puts on bg-door for the fake Box backend. */
export const DEMO_SEED_SOURCE = join(REPO_ROOT, "demo/binder.seed.json");

export interface DevHome {
  root: string;
  secrets: string;
  family: string;
  demoFamily: string;
  hmacKey: string;
  capability: string;
  devPin: string;
}

export function devHomePaths(root: string): DevHome {
  const secrets = join(root, "secrets");
  return {
    root,
    secrets,
    family: join(secrets, "family.json"),
    demoFamily: join(secrets, "family.demo.json"),
    hmacKey: join(secrets, "hmac.key"),
    capability: join(secrets, "capability"),
    devPin: join(secrets, "dev-pin"),
  };
}

/** A family.json the door would accept: its schema and familyIssues(). */
export function parseFamily(text: string, source: string): FamilyConfig {
  const f = V.family.parse(JSON.parse(text));
  const issues = familyIssues(f);
  if (issues.length) throw new Error(`${source}: ${issues.join("; ")}`);
  return f;
}

export function loadFamily(path: string): FamilyConfig {
  return parseFamily(readFileSync(path, "utf8"), path);
}

/** Both families of a door home, the test family first if it exists. */
export function loadFamilies(home: DevHome): FamilyConfig[] {
  return [home.family, home.demoFamily].filter((p) => existsSync(p)).map(loadFamily);
}

/** A capability: 16 random bytes, base64url (22 characters). */
export function newCapability(): string {
  return randomBytes(16).toString("base64url");
}

export function newPin(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** The test family: the Demo Family's synthetic roster and places, its own id, root, capability and PIN, no Pushover. */
export async function testFamily(demo: FamilyConfig, pin: string, capability: string): Promise<FamilyConfig> {
  if (!new RegExp(TEXT_PATTERNS.pin).test(pin)) throw new RangeError("a PIN is 4 to 8 digits");
  const f: FamilyConfig = {
    ...demo,
    family_id: TEST_FAMILY_ID,
    label: "Test Family (synthetic copy of the Demo Family)",
    box_root: "Family Binder",
    roster: demo.roster.map((m) => ({ ...m, pushover_user: null })),
    auth: { pin_hash: await Bun.password.hash(pin, { algorithm: "argon2id" }), capability_sha256: sha256Hex(capability), demo_pin: null },
    cors_origins: [],
    box_shared_url: null,
  };
  return parseFamily(JSON.stringify(f), "test family");
}

/** Write a file with this mode even if an older copy is read-only. */
function writeSecret(path: string, data: string | Uint8Array, mode: number): void {
  rmSync(path, { force: true });
  writeFileSync(path, data, { mode });
  chmodSync(path, mode);
}

export interface InitResult {
  home: DevHome;
  created: string[];
  kept: string[];
  capability: string;
  families: FamilyConfig[];
}

export async function initDevHome(root: string, o: { pin?: string; force: boolean; demoSource: string }): Promise<InitResult> {
  const home = devHomePaths(root);
  const created: string[] = [];
  const kept: string[] = [];
  mkdirSync(home.secrets, { recursive: true, mode: 0o700 });
  chmodSync(home.secrets, 0o700);
  for (const dir of ["state", "agent"]) mkdirSync(join(root, dir), { recursive: true });

  if (o.force || !existsSync(home.hmacKey)) {
    writeSecret(home.hmacKey, randomBytes(32), 0o400);
    created.push(home.hmacKey);
  } else kept.push(home.hmacKey);

  const demo = loadFamily(o.demoSource);
  writeSecret(home.demoFamily, `${JSON.stringify(demo, null, 2)}\n`, 0o600);
  created.push(home.demoFamily);

  if (!o.force && existsSync(home.family)) {
    if (o.pin) throw new Error(`${home.family} exists; pass --force to set a new PIN`);
    loadFamily(home.family);
    kept.push(home.family, home.capability);
    return { home, created, kept, capability: readFileSync(home.capability, "utf8").trim(), families: [loadFamily(home.family), demo] };
  }
  const capability = newCapability();
  const pin = o.pin ?? newPin();
  const family = await testFamily(demo, pin, capability);
  writeSecret(home.family, `${JSON.stringify(family, null, 2)}\n`, 0o600);
  writeSecret(home.capability, `${capability}\n`, 0o400);
  created.push(home.family, home.capability);
  if (o.pin) rmSync(home.devPin, { force: true });
  else {
    writeSecret(home.devPin, `${pin}\n`, 0o400);
    created.push(home.devPin);
  }
  return { home, created, kept, capability, families: [family, demo] };
}
