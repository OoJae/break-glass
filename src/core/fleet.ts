/**
 * Fleet: one Sprite managing others through the Sprites REST API (api.sprites.dev).
 *
 * Uses a RESTRICTED token (env SPRITES_TOKEN) minted with a name prefix, a sprite cap and an
 * expiry — so even a fully compromised orchestrator can only touch its own small fleet.
 * Policies (network egress allow-lists, privileges, resources) are set from OUTSIDE the target
 * Sprite; the target cannot loosen its own leash.
 */
import { callUrl, type CallOptions } from "./gateway.ts";

export const SPRITES_API = process.env.SPRITES_API ?? "https://api.sprites.dev";

function token(): string {
  const t = process.env.SPRITES_TOKEN;
  if (!t) throw new Error("SPRITES_TOKEN (restricted) is not set on this Sprite");
  return t;
}

async function api<T = unknown>(path: string, opts: CallOptions = {}) {
  return callUrl<T>("sprites", `${SPRITES_API}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token()}`, ...(opts.headers ?? {}) },
  });
}

export interface SpriteInfo {
  name: string;
  status?: string;
  url?: string;
  labels?: string[];
  [k: string]: unknown;
}

export const fleet = {
  list: async () => (await api<{ sprites?: SpriteInfo[] } | SpriteInfo[]>("/v1/sprites", { label: "list sprites" })).data,

  create: async (name: string, extra: Record<string, unknown> = {}) =>
    (await api<SpriteInfo>("/v1/sprites", { method: "POST", json: { name, ...extra }, label: `create sprite ${name}` })).data,

  get: async (name: string) => (await api<SpriteInfo>(`/v1/sprites/${name}`, { label: `get ${name}` })).data,

  update: async (name: string, patch: Record<string, unknown>) =>
    (await api(`/v1/sprites/${name}`, { method: "PUT", json: patch, label: `update ${name}` })).data,

  destroy: async (name: string) =>
    (await api(`/v1/sprites/${name}`, { method: "DELETE", label: `destroy ${name}`, allowStatus: [404] })).status,

  /** Run a command in another Sprite (non-interactive). */
  exec: async (name: string, cmd: string[], opts: { stdin?: string; timeoutMs?: number } = {}) => {
    const q = new URLSearchParams();
    for (const c of cmd) q.append("cmd", c);
    return (
      await api<unknown>(`/v1/sprites/${name}/exec?${q.toString()}`, {
        method: "POST",
        body: opts.stdin ?? "",
        timeoutMs: opts.timeoutMs ?? 110_000,
        label: `exec in ${name}: ${cmd.join(" ").slice(0, 60)}`,
      })
    ).data;
  },

  writeFile: async (name: string, path: string, content: string | Uint8Array) =>
    (
      await api(`/v1/sprites/${name}/fs/write?path=${encodeURIComponent(path)}`, {
        method: "PUT",
        body: typeof content === "string" ? content : new Blob([content as Uint8Array<ArrayBuffer>]),
        headers: { "content-type": "application/octet-stream" },
        label: `write ${path} → ${name}`,
      })
    ).status,

  readFile: async (name: string, path: string) =>
    (await api<string>(`/v1/sprites/${name}/fs/read?path=${encodeURIComponent(path)}`, { label: `read ${path} ← ${name}` }))
      .data,

  checkpoint: async (name: string, comment: string) =>
    (await api(`/v1/sprites/${name}/checkpoint`, { method: "POST", json: { comment }, label: `checkpoint ${name}` })).data,

  restore: async (name: string, checkpointId: string) =>
    (
      await api(`/v1/sprites/${name}/checkpoints/${checkpointId}/restore`, {
        method: "POST",
        label: `restore ${name} → ${checkpointId}`,
      })
    ).data,

  /** Egress allow-list set from outside. Blocked names get DNS REFUSED; raw IPs are dropped. */
  setNetworkPolicy: async (name: string, rules: Array<Record<string, string>>) =>
    (await api(`/v1/sprites/${name}/policy/network`, { method: "POST", json: { rules }, label: `egress policy ${name}` }))
      .data,

  getNetworkPolicy: async (name: string) => (await api(`/v1/sprites/${name}/policy/network`)).data,

  /** Real platform metering: CPU + reserved memory, optionally per sprite. */
  usage: async (q: { start?: string; end?: string; interval?: string; group_by?: "sprite" } = {}) =>
    (await api("/v1/usage", { query: q, label: "usage" })).data,
};

/** Deny-all egress except the connector gateway (the only door out is the metered, keyless one). */
export const GATEWAY_ONLY_POLICY = [
  { domain: "api.sprites.dev", action: "allow" },
  { domain: "*", action: "deny" },
];
