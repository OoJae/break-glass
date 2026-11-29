/**
 * The desk link (BUILD_SPEC §3.2, I-34): the lease that makes this door the desk's only courier, and the records the
 * door itself writes to the desk.
 *
 *   lease     PATHS.desk.lease on the desk, taken at startup and renewed every LEASE_RENEW_MS. A renewal that is
 *             refused (another door took the desk while this one slept) turns the link off: no desk polling and no
 *             desk writes (they wait in the courier's queue), and a banner names the holder. A renewal that fails (the
 *             desk did not answer) is not a refusal: the link stays on while the lease this door last wrote is still
 *             valid, and the door tries again every LEASE_RETRY_MS; it goes off only once that lease has lapsed. An
 *             off link keeps trying to take the lease back every LEASE_RENEW_MS. A door that stops hands the lease
 *             back (until = now), so the next door need not wait out the 90 s.
 *   session   desk_in.session, the first desk record of every incident: mode, situation, the namespace
 *             (MODE_RULES: "demo" for demos, the family's for real and drill) and the on-call order.
 */
import { namespaceOf, type FamilyConfig, type RoleId, type SessionBody, type SpriteFs } from "../shared/contracts.ts";
import { LEASE_RENEW_MS, takeLease, type Lease } from "./lock.ts";
import type { IncidentRow } from "./opslog.ts";

/** After a failed renewal, while the lease is still valid: try again this soon. */
export const LEASE_RETRY_MS = 5_000;

export function sessionBody(incident: IncidentRow, family: FamilyConfig, onCall: readonly RoleId[]): SessionBody {
  return { mode: incident.mode, situation: incident.situation, opened_at: incident.opened_at, namespace: namespaceOf(family.family_id), on_call: [...onCall] };
}

export interface DeskLink {
  /** True while this door holds the lease. */
  active(): boolean;
  /** Stop renewing and hand the lease back if this door holds it. */
  stop(): Promise<void>;
}

/**
 * Take the desk lease and keep it. `onChange(true|false, holder)` reports each change (the first call reports the
 * startup result). Resolves after the first attempt.
 */
export async function startDeskLink(o: {
  fs: SpriteFs;
  path: string;
  me: { door: string; epoch: string };
  now: () => Date;
  onChange: (active: boolean, holder: Lease | null) => void;
  renewMs?: number;
  retryMs?: number;
}): Promise<DeskLink> {
  const renewMs = o.renewMs ?? LEASE_RENEW_MS;
  let active: boolean | null = null;
  /** The until (ms) of the last lease this door wrote and read back. */
  let validUntil = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const set = (on: boolean, holder: Lease | null) => {
    if (on !== active) o.onChange(on, holder);
    active = on;
  };
  /** One take or renewal; returns when to try next. */
  const attempt = async (): Promise<number> => {
    try {
      const r = await takeLease(o.fs, o.path, o.me, o.now());
      if (stopped) return renewMs;
      if (r.ok) validUntil = Date.parse(r.lease.until);
      set(r.ok, r.ok ? null : r.holder);
    } catch (err) {
      if (stopped) return renewMs;
      if (o.now().getTime() < validUntil) return o.retryMs ?? LEASE_RETRY_MS;
      set(false, { door: `unreachable: ${(err as Error).message}`.slice(0, 120), epoch: "", until: "" });
    }
    return renewMs;
  };
  const loop = async () => {
    const next = await attempt();
    if (!stopped) timer = setTimeout(() => void loop(), next);
  };
  await loop();
  return {
    active: () => active === true,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (active) await o.fs.write(o.path, JSON.stringify({ door: o.me.door, epoch: o.me.epoch, until: o.now().toISOString() }), { mode: "0644" }).catch(() => undefined);
    },
  };
}
