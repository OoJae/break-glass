/**
 * SYNTHETIC: fictional people. Test families for the door's tests (W1), built in code so the PIN hash and the
 * capability digest are real argon2id and sha256 values. PIN 1234 for the real test family; demo PIN 4242.
 */
import { createHash } from "node:crypto";
import { familyIssues, V, type FamilyConfig } from "../../../src/shared/contracts.ts";

export const SYNTHETIC = true;
export const TEST_PIN = "1234";
export const TEST_CAPABILITY = "c4pAb1l1tyT3stT0k3n_xy";
export const DEMO_PIN = "4242";

const pinHash = Bun.password.hashSync(TEST_PIN, { algorithm: "argon2id" });
const demoPinHash = Bun.password.hashSync(DEMO_PIN, { algorithm: "argon2id" });
const capSha = createHash("sha256").update(TEST_CAPABILITY).digest("hex");

function base(id: string, root: FamilyConfig["box_root"]): FamilyConfig {
  return {
    v: 1,
    family_id: id,
    label: id === "demo" ? "Demo Family (synthetic)" : "Test Family (synthetic)",
    tz: "America/Chicago",
    subject: { person: "dad", label: "Dad" },
    box_root: root,
    owner: "child_b",
    roster: [
      { role: "child_b", display_name: "Ben", rank: 1, pushover_user: null, can: ["pets"], box_user_id: "u-ben" },
      { role: "child_a", display_name: "Ada", rank: 2, pushover_user: null, can: ["school", "overnight_bag"], box_user_id: "u-ada" },
      { role: "spouse", display_name: "Mom", rank: 3, pushover_user: null, can: [], box_user_id: "u-mom" },
      { role: "aunt", display_name: "Aunt Rosa", rank: null, pushover_user: null, can: [], box_user_id: null },
    ],
    places: [
      { id: "home", kind: "home", name: "Home", lat: null, lon: null },
      { id: "hosp_02", kind: "hosp", name: "Northwestern Memorial ER", lat: 41.8955, lon: -87.6208 },
    ],
    allow_auto: ["notify_relative", "pharmacy_lookup", "parking_info"],
    auth: { pin_hash: id === "demo" ? demoPinHash : pinHash, capability_sha256: capSha, demo_pin: id === "demo" ? DEMO_PIN : null },
    cors_origins: ["https://oojae.github.io"],
    box_shared_url: null,
  };
}

export function testFamily(): FamilyConfig {
  return checked(base("fam-test01", "Family Binder"));
}
export function demoFamily(): FamilyConfig {
  return checked(base("demo", "Demo Family"));
}

function checked(f: FamilyConfig): FamilyConfig {
  const issues = [...V.family.check(f).issues, ...familyIssues(f)];
  if (issues.length) throw new Error(`test family ${f.family_id}: ${issues.join("; ")}`);
  return f;
}
