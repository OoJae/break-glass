/**
 * Door auth (src/door/tokens.ts, src/door/auth.ts): HMAC tokens scoped to one action and one id (I-15), a constant-time
 * capability, argon2id PINs, and the lockout: 5 wrong PINs in an hour → 423 and lockout_alert pages (p-sys-NNN) to the
 * on-call roster and the owner (I-14).
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKOUT_MS, PIN_WINDOW_MS, capabilityMatches, createPinGate, hashPin, lockoutAlertPages } from "../src/door/auth.ts";
import { openOps } from "../src/door/opslog.ts";
import { createTokens, loadOrCreateKey } from "../src/door/tokens.ts";
import { LINK_TTL_S, PAGE_MAX_CHARS, PATTERNS, TEXT_PATTERNS, type OutgoingPage } from "../src/shared/contracts.ts";
import { TEST_CAPABILITY, TEST_PIN, testFamily } from "./fixtures/door/families.ts";

const KEY = new Uint8Array(32).fill(7);
const T0 = new Date("2026-11-29T08:07:16Z");
const tmp = () => mkdtempSync(join(tmpdir(), "bg-door-auth-"));

describe("signed tokens (I-15)", () => {
  const tokens = createTokens(KEY, () => T0);

  test("each action round-trips with exactly its own ids and expires after LINK_TTL_S", () => {
    const cases = [
      ["ack", { i: "1207", p: "p-1207-001", r: "child_b" }],
      ["verdict", { i: "1207", d: "d-1207-001", r: "child_a" }],
      ["incident", { i: "1207" }],
      ["demo", { i: "800123" }],
      ["phone", { i: "800123", h: "ph-ab12", r: "aunt" }],
      ["info", { i: "1207", q: "l-1207-001" }],
      ["label", { k: "deck-01", r: "child_a" }],
    ] as const;
    for (const [action, ids] of cases) {
      const t = tokens.issue(action, ids);
      expect(t).toMatch(new RegExp(TEXT_PATTERNS.token));
      const r = tokens.check(t, [action]);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.payload.e).toBe(Math.floor(T0.getTime() / 1000) + LINK_TTL_S[action]);
    }
  });

  test("a token with ids its action does not take is never issued", () => {
    expect(() => tokens.issue("ack", { i: "1207" })).toThrow(/p is required/);
    expect(() => tokens.issue("incident", { i: "1207", d: "d-1207-001" })).toThrow(/d must be null/);
  });

  test("forged, tampered, malformed, wrong-action and expired tokens are refused (403)", () => {
    const t = tokens.issue("ack", { i: "1207", p: "p-1207-001", r: "child_b" });
    const [part, sig] = t.split(".") as [string, string];
    const other = createTokens(new Uint8Array(32).fill(9), () => T0).issue("ack", { i: "1207", p: "p-1207-001", r: "child_b" });
    const tampered = `${Buffer.from(Buffer.from(part, "base64url").toString().replace("1207", "1208")).toString("base64url")}.${sig}`;
    expect(tokens.check(other, ["ack"])).toMatchObject({ ok: false, error: "forbidden", reason: "bad signature" });
    expect(tokens.check(tampered, ["ack"])).toMatchObject({ ok: false, error: "forbidden" });
    expect(tokens.check("not.a-token", ["ack"])).toMatchObject({ ok: false, error: "forbidden" });
    expect(tokens.check(42, ["ack"])).toMatchObject({ ok: false, error: "forbidden" });
    expect(tokens.check(t, ["verdict", "incident"])).toMatchObject({ ok: false, error: "forbidden" });
    const later = createTokens(KEY, () => new Date(T0.getTime() + LINK_TTL_S.ack * 1000 + 1));
    expect(later.check(t, ["ack"])).toMatchObject({ ok: false, error: "expired" });
  });

  test("the HMAC key is created once, 32 bytes, mode 0400; a key readable by others is refused", () => {
    const dir = tmp();
    const path = join(dir, "secrets", "hmac.key");
    const a = loadOrCreateKey(path);
    expect(a.byteLength).toBe(32);
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(loadOrCreateKey(path)).toEqual(a);
    const loose = join(dir, "loose.key");
    writeFileSync(loose, new Uint8Array(32));
    chmodSync(loose, 0o644);
    expect(() => loadOrCreateKey(loose)).toThrow(/readable by group or others/);
  });
});

describe("capability and PIN (I-14)", () => {
  test("the capability is compared as sha256 in constant time", () => {
    const sha = testFamily().auth.capability_sha256;
    expect(capabilityMatches(TEST_CAPABILITY, sha)).toBe(true);
    expect(capabilityMatches(`${TEST_CAPABILITY.slice(0, -1)}z`, sha)).toBe(false);
    expect(capabilityMatches(TEST_CAPABILITY, "abcd")).toBe(false);
  });

  test("PINs are argon2id", async () => {
    expect(await hashPin("9876")).toMatch(new RegExp(TEXT_PATTERNS.argon2));
  });

  test("5 bad PINs → 423 and lockout_alert (p-sys-NNN) to the on-call roster and the owner; the right PIN waits out the lock", async () => {
    const family = testFamily();
    const ops = openOps(join(tmp(), "ops.db"));
    let now = T0.getTime();
    const sent: OutgoingPage[] = [];
    const gate = createPinGate({ store: ops, nowMs: () => now, onLockout: () => sent.push(...lockoutAlertPages(family, () => ops.nextPageId(null), new Date(now))) });
    const hash = family.auth.pin_hash;
    const tries = [];
    for (let i = 0; i < 4; i++) tries.push(await gate.check(family.family_id, "0000", hash));
    expect(tries).toEqual([4, 3, 2, 1].map((n) => ({ ok: false, error: "bad_pin", tries_left: n })));
    expect(await gate.check(family.family_id, "0000", hash)).toEqual({ ok: false, error: "locked", retry_after_s: LOCKOUT_MS / 1000 });
    expect(sent.map((p) => [p.page_id, p.role, p.template_id, p.incident_id, p.priority])).toEqual([
      ["p-sys-001", "child_b", "lockout_alert", null, 2],
      ["p-sys-002", "child_a", "lockout_alert", null, 2],
      ["p-sys-003", "spouse", "lockout_alert", null, 2],
    ]);
    for (const p of sent) {
      expect(p.page_id).toMatch(new RegExp(PATTERNS.pageId));
      expect(p.text.length).toBeLessThanOrEqual(PAGE_MAX_CHARS);
      expect(p.text).toContain("02:07");
    }
    expect(await gate.check(family.family_id, TEST_PIN, hash)).toMatchObject({ ok: false, error: "locked" });
    const again = createPinGate({ store: openOps(ops.path), nowMs: () => now, onLockout: () => sent.push() });
    expect(await again.check(family.family_id, TEST_PIN, hash)).toMatchObject({ ok: false, error: "locked" });
    now += LOCKOUT_MS + 1;
    expect(await gate.check(family.family_id, TEST_PIN, hash)).toEqual({ ok: true });
    expect(sent).toHaveLength(3);
  });

  test("V2S-01: a burst of wrong PINs with the right one among them: checks run one at a time, the right PIN gets 423, one lockout", async () => {
    const family = testFamily();
    const ops = openOps(join(tmp(), "ops.db"));
    let lockouts = 0;
    const gate = createPinGate({ store: ops, onLockout: () => void lockouts++ });
    const burst = [...Array.from({ length: 10 }, () => "0000"), TEST_PIN].map((pin) => gate.check(family.family_id, pin, family.auth.pin_hash));
    const results = await Promise.all(burst);
    expect(results.slice(0, 4).map((r) => (r.ok ? "ok" : r.error))).toEqual(["bad_pin", "bad_pin", "bad_pin", "bad_pin"]);
    expect(results.slice(4).every((r) => !r.ok && r.error === "locked")).toBe(true);
    expect(lockouts).toBe(1);
  });

  test("failures older than the window do not count", async () => {
    const family = testFamily();
    const ops = openOps(join(tmp(), "ops.db"));
    let now = T0.getTime();
    const gate = createPinGate({ store: ops, nowMs: () => now, onLockout: () => undefined });
    for (let i = 0; i < 4; i++) await gate.check(family.family_id, "0000", family.auth.pin_hash);
    now += PIN_WINDOW_MS + 1;
    expect(await gate.check(family.family_id, "0000", family.auth.pin_hash)).toEqual({ ok: false, error: "bad_pin", tries_left: 4 });
  });

  test("the owner is paged even when not on call", () => {
    const family = { ...testFamily(), owner: "aunt" as const };
    const pages = lockoutAlertPages(family, (() => { let n = 0; return () => `p-sys-${String(++n).padStart(3, "0")}`; })(), T0);
    expect(pages.map((p) => p.role)).toEqual(["child_b", "child_a", "spouse", "aunt"]);
  });
});
