/**
 * Signed links and session tokens (BUILD_SPEC §3.7, I-15).
 *
 * A token is base64url(JSON payload) + "." + base64url(HMAC-SHA256(key, the payload part)). Each action carries exactly
 * its own id (signedLinkIssues) and lives LINK_TTL_S[action]. A check refuses, as 403 "forbidden", anything malformed,
 * forged, out of scope or meant for another action, and, as 403 "expired", a genuine token past its expiry.
 * The key is 32 random bytes at $BG_DOOR_HOME/secrets/hmac.key, mode 0400.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { validate } from "../core/schema.ts";
import { LINK_TTL_S, SIGNED_LINK_SCHEMA, TEXT_PATTERNS, signedLinkIssues, type LinkAction, type SignedLinkPayload } from "../shared/contracts.ts";

export const HMAC_KEY_BYTES = 32;
const TOKEN_RE = new RegExp(TEXT_PATTERNS.token);

/** The ids a token may carry; the action decides which are required (signedLinkIssues). */
export type LinkIds = Partial<Pick<SignedLinkPayload, "i" | "r" | "p" | "d" | "q" | "k" | "h">>;
export type TokenCheck = { ok: true; payload: SignedLinkPayload } | { ok: false; error: "forbidden" | "expired"; reason: string };

export interface Tokens {
  /** Sign a token for `action`, expiring LINK_TTL_S[action] from now. Throws on ids the action does not take. */
  issue(action: LinkAction, ids: LinkIds): string;
  /** Verify a token for one of `actions`. */
  check(token: unknown, actions: readonly LinkAction[]): TokenCheck;
}

export function createTokens(key: Uint8Array, now: () => Date = () => new Date()): Tokens {
  if (key.byteLength !== HMAC_KEY_BYTES) throw new RangeError(`the HMAC key must be ${HMAC_KEY_BYTES} bytes, got ${key.byteLength}`);
  const mac = (part: string) => createHmac("sha256", key).update(part).digest();
  const forbidden = (reason: string): TokenCheck => ({ ok: false, error: "forbidden", reason });
  return {
    issue(action, ids) {
      const payload: SignedLinkPayload = {
        i: ids.i ?? null,
        a: action,
        r: ids.r ?? null,
        p: ids.p ?? null,
        d: ids.d ?? null,
        q: ids.q ?? null,
        k: ids.k ?? null,
        h: ids.h ?? null,
        e: Math.floor(now().getTime() / 1000) + LINK_TTL_S[action],
      };
      const issues = [...validate(SIGNED_LINK_SCHEMA, payload), ...signedLinkIssues(payload)];
      if (issues.length) throw new RangeError(`cannot issue a ${action} token: ${issues.join("; ")}`);
      const part = Buffer.from(JSON.stringify(payload)).toString("base64url");
      return `${part}.${mac(part).toString("base64url")}`;
    },
    check(token, actions) {
      if (typeof token !== "string" || !TOKEN_RE.test(token)) return forbidden("not a token");
      const [part, sig] = token.split(".") as [string, string];
      const want = mac(part);
      const got = Buffer.from(sig, "base64url");
      if (got.length !== want.length || !timingSafeEqual(got, want)) return forbidden("bad signature");
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      } catch {
        return forbidden("unreadable payload");
      }
      if (validate(SIGNED_LINK_SCHEMA, payload).length) return forbidden("malformed payload");
      const p = payload as SignedLinkPayload;
      if (signedLinkIssues(p).length) return forbidden("ids do not fit the action");
      if (!actions.includes(p.a)) return forbidden(`a ${p.a} token cannot do this`);
      if (p.e * 1000 <= now().getTime()) return { ok: false, error: "expired", reason: "expired" };
      return { ok: true, payload: p };
    },
  };
}

/** The door's HMAC key: created once (32 random bytes, mode 0400) and refused if group or others can read it. */
export function loadOrCreateKey(path: string): Uint8Array {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, randomBytes(HMAC_KEY_BYTES), { mode: 0o400, flag: "wx" });
  }
  const st = statSync(path);
  if ((st.mode & 0o077) !== 0) throw new Error(`${path} is readable by group or others (mode ${(st.mode & 0o777).toString(8)}); expected 0400`);
  const key = new Uint8Array(readFileSync(path));
  if (key.byteLength !== HMAC_KEY_BYTES) throw new Error(`${path} holds ${key.byteLength} bytes; expected ${HMAC_KEY_BYTES}`);
  return key;
}
