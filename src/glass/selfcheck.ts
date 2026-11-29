/**
 * The binder gate (I-3). Before the glass reads one binder byte, two public names must fail to resolve: example.com and
 * registry.ollama.ai. Under GLASS_EGRESS they get DNS REFUSED at once (MEASURED: getent rc=2), so the check takes
 * milliseconds. If either name resolves, or the resolver gives no answer, the glass reports failed/egress_unlocked and
 * never lists the binder (fail closed).
 *
 * In registry-phase (demo only, I-30) the door locks egress only after the model pull, so the gate waits for the lock
 * (awaitEgressLock), at most REGISTRY_LOCK_WAIT_MS, and the binder stays unread until then.
 */
import { lookup } from "node:dns/promises";

export const PUBLIC_PROBES = ["example.com", "registry.ollama.ai"] as const;
/** BUILD_SPEC §5 W2: in registry-phase, wait for the lock at most 180 s. */
export const REGISTRY_LOCK_WAIT_MS = 180_000;
export const REGISTRY_RECHECK_MS = 1_000;

/** true when the host resolves to an address. */
export type Resolver = (host: string) => Promise<boolean>;

export interface SelfCheckResult {
  ok: boolean;
  /** The names that resolved (or could not be shown not to). */
  resolved: string[];
  ms: number;
}

export async function selfCheck(resolves: Resolver): Promise<SelfCheckResult> {
  const t0 = performance.now();
  const results = await Promise.all(PUBLIC_PROBES.map(async (host) => ({ host, resolves: await resolves(host).catch(() => true) })));
  const resolved = results.filter((r) => r.resolves).map((r) => r.host);
  return { ok: resolved.length === 0, resolved, ms: performance.now() - t0 };
}

/** Re-run the self-check every intervalMs until it passes, the glass stops, or waitMs is up. ms is the whole wait. */
export async function awaitEgressLock(resolves: Resolver, opts: { waitMs: number; intervalMs: number; stopped: () => boolean }): Promise<SelfCheckResult> {
  const t0 = performance.now();
  for (;;) {
    const r = await selfCheck(resolves);
    if (r.ok || opts.stopped() || performance.now() - t0 + opts.intervalMs > opts.waitMs) return { ...r, ms: performance.now() - t0 };
    await Bun.sleep(opts.intervalMs);
  }
}

/**
 * The system resolver. A lookup error (REFUSED, NXDOMAIN, no server) means the name does not resolve. No answer within
 * `timeoutMs` counts as resolving, because a slow resolver cannot show that egress is locked.
 */
export function systemResolver(timeoutMs = 3_000): Resolver {
  return (host) =>
    new Promise<boolean>((done) => {
      const timer = setTimeout(() => done(true), timeoutMs);
      lookup(host).then(
        () => {
          clearTimeout(timer);
          done(true);
        },
        () => {
          clearTimeout(timer);
          done(false);
        },
      );
    });
}
