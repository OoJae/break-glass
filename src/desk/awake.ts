/**
 * The serving desk's keep-awake, and the stall detector that measures whether it is needed.
 *
 * MEASURED: a Sprite pauses when no exec session or HTTP request is active, even with services running (spike-fleet
 * §2: `cold` about 5 min after the last exec). Setup B's desk is a service on hg-dev, and in the 14:02 UTC live run it
 * stalled mid-incident with hg-dev's load at 0.01: 4 s timers fired at 6.2 s and 15.5 s, and a synchronous section
 * (the fixtures judge) took 6.19 s. A pause is the likely cause (unconfirmed). So while the desk has work, it holds a
 * Tasks lock (src/core/sprite.ts heartbeat(): 5-minute expiry, refreshed every 60 s), as the glass and the prod door
 * do, and releases it once it has been idle for HOLD_AFTER_MS. Work is an in/ record applied or an out/ file written in
 * that window, an incident not decided yet, or background work in flight.
 *
 * The stall detector logs any SERVE_POLL_MS sleep that took STALL_LOG_MS longer than asked, with the wall-clock and
 * monotonic deltas and the background jobs in flight, so the next live run says whether the desk was paused.
 */
export const HOLD_NAME = "bg-desk";
/** How long the desk stays held after its last work (an incident's records arrive minutes apart). */
export const HOLD_AFTER_MS = 10 * 60_000;
/** A sleep that overran by this much is logged as a stall. */
export const STALL_LOG_MS = 2_000;

/** Starts a hold and returns its release (src/core/sprite.ts heartbeat, or a fake in tests). */
export type StartHold = () => () => Promise<void>;

export interface AwakeHold {
  /** After each tick: `working` when the tick applied or wrote something or work is pending. */
  update(nowMs: number, working: boolean): void;
  held(): boolean;
  release(): Promise<void>;
}

export function awakeHold(start: StartHold, log: (summary: string, data: unknown) => void, holdAfterMs = HOLD_AFTER_MS): AwakeHold {
  let release: (() => Promise<void>) | null = null;
  let lastWork: number | null = null;
  return {
    update(nowMs, working) {
      if (working) lastWork = nowMs;
      const want = lastWork !== null && nowMs - lastWork < holdAfterMs;
      if (want && !release) {
        release = start();
        log(`desk holds ${HOLD_NAME} awake while it has work`, { hold: HOLD_NAME });
      } else if (!want && release) {
        const r = release;
        release = null;
        void r().catch(() => undefined);
        log(`desk released ${HOLD_NAME}: idle for ${Math.round(holdAfterMs / 60_000)} min`, { hold: HOLD_NAME });
      }
    },
    held: () => release !== null,
    async release() {
      const r = release;
      release = null;
      if (r) await r().catch(() => undefined);
    },
  };
}

export interface Stall {
  asked_ms: number;
  wall_ms: number;
  mono_ms: number;
  jobs: number;
}

/** A sleep of `askedMs` that took `wallMs` by Date.now() and `monoMs` by performance.now(): a stall, or null. */
export function stallOf(askedMs: number, wallMs: number, monoMs: number, jobs: number): Stall | null {
  return Math.max(wallMs, monoMs) - askedMs >= STALL_LOG_MS ? { asked_ms: askedMs, wall_ms: Math.round(wallMs), mono_ms: Math.round(monoMs), jobs } : null;
}
