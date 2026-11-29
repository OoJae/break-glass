// The pages' only network helpers: JSON requests to the door, and the token a link page carries (its path or #t=)
// with the claims the page may use before the door has checked it.
import { TOKEN_RE, tokenClaims } from "./contract.js";

/** A JSON request. Never throws: a network failure is { ok: false, status: 0, body: null }. */
export async function api(method, path, payload) {
  const init = method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: payload === undefined ? undefined : JSON.stringify(payload) };
  try {
    const res = await fetch(path, init);
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

/** The token in a link page's path (/a/<token>, /phone/<token>, …), or null when it is not a token. */
export function pathToken(pathname) {
  const last = pathname.split("/").filter(Boolean)[1] ?? "";
  return TOKEN_RE.test(last) ? last : null;
}

/** ROLE_IDS: the role slots a token's r may name. */
export const ROLE_IDS = [
  "self",
  "spouse",
  "parent_b",
  "child_a",
  "child_b",
  "child_c",
  "child_d",
  "sibling_a",
  "sibling_b",
  "aunt",
  "uncle",
  "cousin",
  "grandchild",
  "neighbor",
  "friend",
  "caregiver",
];

/** The pattern each id in a token's claims must match (SIGNED_LINK_SCHEMA: PATTERNS, and TEXT_PATTERNS.phoneId). */
export const CLAIM_PATTERNS = {
  i: /^[0-9]{4,6}$/,
  p: /^p-([0-9]{4,6}|sys)-[0-9]{3,6}$/,
  d: /^d-[0-9]{4,6}-[0-9]{3}$/,
  q: /^l-[0-9]{4,6}-[0-9]{3}$/,
  k: /^deck-[0-9]{2}$/,
  h: /^ph-[0-9a-z]{4,12}$/,
};

/** LINK_ACTIONS, with the ids each must carry (signedLinkIssues). Every other id is null, except r, which may be set. */
export const LINK_IDS = {
  ack: ["i", "p", "r"],
  verdict: ["i", "d", "r"],
  incident: ["i"],
  demo: ["i"],
  phone: ["i", "h", "r"],
  info: ["i", "q"],
  label: ["k", "r"],
};

const CLAIM_KEYS = ["i", "a", "r", "p", "d", "q", "k", "h", "e"];

/** SIGNED_LINK_SCHEMA and signedLinkIssues: exactly the nine claims, each its own pattern, and the ids the action takes. */
function claimsFit(c) {
  if (c === null || typeof c !== "object" || Array.isArray(c)) return false;
  const keys = Object.keys(c);
  if (keys.length !== CLAIM_KEYS.length || !CLAIM_KEYS.every((k) => Object.hasOwn(c, k))) return false;
  if (typeof c.a !== "string" || !Object.hasOwn(LINK_IDS, c.a)) return false;
  if (!Number.isInteger(c.e) || c.e < 0 || c.e > 99_999_999_999) return false;
  if (c.r !== null && !ROLE_IDS.includes(c.r)) return false;
  for (const [f, re] of Object.entries(CLAIM_PATTERNS)) if (c[f] !== null && (typeof c[f] !== "string" || !re.test(c[f]))) return false;
  const need = LINK_IDS[c.a];
  return ["i", "p", "d", "q", "k", "h"].every((f) => (need.includes(f) ? c[f] !== null : c[f] === null)) && (!need.includes("r") || c.r !== null);
}

/**
 * The claims of a token, for a page to use before the door has checked it, or null. The page reads them without the
 * HMAC (tokenClaims), and anyone can build a token without the key, so they count only when they fit the contract
 * (SEC-09): every id matches its pattern and r is a role. A forged link can then make a page print an id, never a
 * sentence; a link whose claims do not fit gets the page's generic "not valid" text until the door answers.
 */
export function linkClaims(token) {
  const claims = tokenClaims(token);
  return claimsFit(claims) ? claims : null;
}

/** The answer a verdict link's ?v= names (LinkVerdictRequest.v), or null: ?v= is not signed, so nothing else counts. */
export function linkVerdict(v) {
  return v === "yes" || v === "no" ? v : null;
}
