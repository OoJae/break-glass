// The pages' only network helpers: JSON requests to the door, and the token a link page carries in its path.
import { TOKEN_RE } from "./contract.js";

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
