/**
 * Self-expiry (I-31). A glass ends itself at incident.opened_at + limits.max_age_s even if the door is asleep and never
 * resolves it. The deadline is checked against the wall clock on every tick, not with one long timer, because a cold
 * Sprite is suspended (MEASURED: RAM intact) and a suspended timer would fire late; after a wake the next tick sees the
 * deadline has passed.
 */
import type { IncidentFile } from "../shared/contracts.ts";

export interface Expiry {
  readonly deadlineMs: number;
  stop(): void;
}

export function expiryDeadlineMs(incident: IncidentFile): number {
  return Date.parse(incident.opened_at) + incident.limits.max_age_s * 1000;
}

/** Calls onExpire once, on the first tick at or after the deadline (the first tick runs at once). */
export function startExpiry(opts: { deadlineMs: number; now: () => Date; tickMs: number; onExpire: () => void }): Expiry {
  let done = false;
  const tick = () => {
    if (done || opts.now().getTime() < opts.deadlineMs) return;
    done = true;
    clearInterval(timer);
    opts.onExpire();
  };
  const timer = setInterval(tick, opts.tickMs);
  setTimeout(tick, 0);
  return {
    deadlineMs: opts.deadlineMs,
    stop() {
      done = true;
      clearInterval(timer);
    },
  };
}
