/**
 * The bill (GET /api/bill, BUILD_SPEC §5 W4): what tonight cost, and what left the glass.
 *   providers                 public ledger call rows only (family-scoped rows never reach a public route, I-27)
 *   sprites                   the laptop-fed usage snapshot (usage.json, V.usage): source usage_api. Without it, the sum
 *                             of the glasses' cgroup cpu.stat estimates taken before each delete: source estimate.
 *                             Otherwise unavailable. /v1/usage read 0 for the org tonight (D15), so no claim rests on it.
 *   glass_to_providers_bytes  the largest provider_bytes_out each glass reported, summed. It must be 0 (I-19).
 */
import type { Ledger } from "../core/ledger.ts";
import { V, type Bill, type UsageSnapshot } from "../shared/contracts.ts";
import { CPU_USD_PER_HOUR } from "./resolve.ts";

export interface BillInput {
  ledger: Ledger;
  since: string;
  usage: UsageSnapshot | null;
  /** Sum of the cpu.stat estimates of resolved glasses (USD), or null if none was taken. */
  estimateUsd: number | null;
  glassToProvidersBytes: number;
  now: Date;
}

/** usage.json, or null if it is missing or fails V.usage. */
export function readUsage(text: string | null): UsageSnapshot | null {
  if (text === null) return null;
  try {
    const checked = V.usage.check(JSON.parse(text));
    return checked.ok ? checked.value : null;
  } catch {
    return null;
  }
}

export function buildBill(o: BillInput): Bill {
  const rows = o.ledger.db
    .query(
      `SELECT provider, COUNT(*) AS calls, SUM(cost_usd) AS cost, SUM(bytes_out) AS bytes_out FROM events
       WHERE kind = 'call' AND json_type(data, '$.family') IS NULL AND ts >= ? GROUP BY provider ORDER BY cost DESC LIMIT 32`,
    )
    .all(o.since) as Array<{ provider: string; calls: number; cost: number | null; bytes_out: number | null }>;
  const round = (usd: number) => Math.min(10_000, Math.round(usd * 1e6) / 1e6);
  const sprites: Bill["sprites"] = o.usage
    ? { source: "usage_api", compute_usd: round((o.usage.cpu_time_sec / 3600) * CPU_USD_PER_HOUR), storage_usd: null, as_of: o.usage.as_of }
    : o.estimateUsd !== null
      ? { source: "estimate", compute_usd: round(o.estimateUsd), storage_usd: null, as_of: o.now.toISOString().replace(/\.\d{3}Z$/, "Z") }
      : { source: "unavailable", compute_usd: null, storage_usd: null, as_of: null };
  return {
    since: o.since,
    providers: rows.map((r) => ({ provider: r.provider || "unknown", calls: r.calls, cost_usd: round(r.cost ?? 0), bytes_out: r.bytes_out ?? 0 })),
    sprites,
    glass_to_providers_bytes: o.glassToProvidersBytes,
  };
}
