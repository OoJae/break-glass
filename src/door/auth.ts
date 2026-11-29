/**
 * The scan's two secrets (BUILD_SPEC §6 step 1, I-14).
 *   capability  from the fridge card; compared as sha256 in constant time with family.auth.capability_sha256.
 *   PIN         argon2id (Bun.password). PIN_MAX_FAILS wrong PINs within PIN_WINDOW_MS lock that family's scans for
 *               LOCKOUT_MS: the door answers 423 and pages lockout_alert to the on-call roster and the owner, once per lock.
 * While a family is locked even the right PIN is refused, so a guesser learns nothing more. A family's checks run one at
 * a time, in arrival order: the verify is slow, so concurrent guesses would otherwise all pass the lock check before
 * the first failure is counted.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { PAGE_TEMPLATES, localTime, renderPage, type FamilyConfig, type OutgoingPage, type RoleId } from "../shared/contracts.ts";
import { onCallOf, renderContextOf } from "./config.ts";

export const PIN_MAX_FAILS = 5;
export const PIN_WINDOW_MS = 3_600_000;
export const LOCKOUT_MS = 3_600_000;

export function capabilityMatches(capability: string, sha256hex: string): boolean {
  const got = createHash("sha256").update(capability, "utf8").digest();
  const want = Buffer.from(sha256hex, "hex");
  return want.length === got.length && timingSafeEqual(got, want);
}

export function hashPin(pin: string): Promise<string> {
  return Bun.password.hash(pin, { algorithm: "argon2id" });
}

/** Where failures and locks live (ops.db in the door, so a restart does not reset a lock). */
export interface PinStore {
  pinFailures(familyId: string, sinceMs: number): number;
  addPinFailure(familyId: string, atMs: number): void;
  clearPinFailures(familyId: string): void;
  lockedUntil(familyId: string): number | null;
  lockPins(familyId: string, untilMs: number): void;
}

export type PinResult = { ok: true } | { ok: false; error: "bad_pin"; tries_left: number } | { ok: false; error: "locked"; retry_after_s: number };

export interface PinGate {
  check(familyId: string, pin: string, pinHash: string): Promise<PinResult>;
}

export function createPinGate(opts: { store: PinStore; onLockout: (familyId: string) => void; nowMs?: () => number }): PinGate {
  const nowMs = opts.nowMs ?? Date.now;
  /** The tail of each family's queue of checks. */
  const queues = new Map<string, Promise<unknown>>();
  async function checkNow(familyId: string, pin: string, pinHash: string): Promise<PinResult> {
    const until = opts.store.lockedUntil(familyId);
    const t = nowMs();
    if (until !== null && until > t) return { ok: false, error: "locked", retry_after_s: Math.ceil((until - t) / 1000) };
    if (await Bun.password.verify(pin, pinHash)) {
      opts.store.clearPinFailures(familyId);
      return { ok: true };
    }
    const now = nowMs();
    opts.store.addPinFailure(familyId, now);
    const fails = opts.store.pinFailures(familyId, now - PIN_WINDOW_MS);
    if (fails < PIN_MAX_FAILS) return { ok: false, error: "bad_pin", tries_left: PIN_MAX_FAILS - fails };
    opts.store.lockPins(familyId, now + LOCKOUT_MS);
    opts.store.clearPinFailures(familyId);
    opts.onLockout(familyId);
    return { ok: false, error: "locked", retry_after_s: LOCKOUT_MS / 1000 };
  }
  return {
    check(familyId, pin, pinHash) {
      const run = () => checkNow(familyId, pin, pinHash);
      const p = (queues.get(familyId) ?? Promise.resolve()).then(run, run);
      const tail = p.catch(() => undefined);
      queues.set(familyId, tail);
      void tail.then(() => queues.get(familyId) === tail && queues.delete(familyId));
      return p;
    },
  };
}

/**
 * The lockout_alert pages for a family that just got locked: one per on-call role and one for the owner (a system
 * page, p-sys-NNN, no incident). A system page is never a drill, so the emergency template goes out at priority 2
 * (the pager's pagePriority rule). Only the real family's scan has a PIN lockout; the public demo PIN is rate-limited.
 */
export function lockoutAlertPages(family: FamilyConfig, nextPageId: () => string, now: Date): OutgoingPage[] {
  const mode = family.family_id === "demo" ? "demo" : "real";
  const ctx = renderContextOf(family, mode, null);
  const slots = { local_time: localTime(now.toISOString(), family.tz) };
  const text = renderPage("lockout_alert", slots, { ...ctx, urls: {} });
  const roles: RoleId[] = [...new Set([...onCallOf(family), family.owner])];
  const priority = PAGE_TEMPLATES.lockout_alert.priority === "emergency" ? 2 : 0;
  return roles.map((role) => ({ page_id: nextPageId(), incident_id: null, role, template_id: "lockout_alert", text, priority, drill: false, url: null }));
}
