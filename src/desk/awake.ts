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
 * monotonic deltas, the Sprite-wide I/O stall in the same time (PSI) and the background jobs in flight, so the next
 * live run says which it was: a pause (the hold fixes it) or the disk (hg-dev's overlay root shows "full" I/O stalls
 * for about 4% of its uptime, MEASURED 15:20 UTC; desk.db commits no longer wait for an fsync, judgments.ts).
 */
import { readFileSync } from "node:fs";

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
  /**
   * How long every non-idle task on the Sprite was stalled on I/O during the sleep (Linux PSI, /proc/pressure/io
   * "full"), or null without PSI. Near the stall's length: storage (hg-dev's overlay root stalls). Near 0: the
   * process did not run for another reason, such as a paused Sprite.
   */
  io_full_ms: number | null;
  jobs: number;
}

/**
 * A sleep of `askedMs` that took `wallMs` by Date.now() and `monoMs` by performance.now(), with `ioFullMs` of
 * Sprite-wide I/O stall in that time: a stall, or null.
 */
export function stallOf(askedMs: number, wallMs: number, monoMs: number, jobs: number, ioFullMs: number | null = null): Stall | null {
  return Math.max(wallMs, monoMs) - askedMs >= STALL_LOG_MS ? { asked_ms: askedMs, wall_ms: Math.round(wallMs), mono_ms: Math.round(monoMs), io_full_ms: ioFullMs === null ? null : Math.round(ioFullMs), jobs } : null;
}

/** The stall's one-line reading for the ledger; `more` stalls since the last row were not written on their own. */
export function stallSummary(s: Stall, held: boolean, more = 0): string {
  const io = s.io_full_ms === null ? "no I/O pressure data" : `I/O-stalled ${s.io_full_ms} ms (PSI full)`;
  return `desk stalled: a ${s.asked_ms} ms sleep took ${s.wall_ms} ms (monotonic ${s.mono_ms} ms; ${io}; ${s.jobs} job(s) in flight; ${held ? "held awake" : "not held"})${more ? `; ${more} more since the last row` : ""}`;
}

/** At most one stall row per this long: each row is a ledger write, and the disk may be what is stalling. */
export const STALL_ROW_EVERY_MS = 30_000;

/** Decides which stalls get a ledger row: the first, then one per STALL_ROW_EVERY_MS, each counting those skipped. */
export function stallRows(every = STALL_ROW_EVERY_MS): (nowMs: number) => { write: boolean; more: number } {
  let last: number | null = null;
  let skipped = 0;
  return (nowMs) => {
    if (last !== null && nowMs - last < every) {
      skipped++;
      return { write: false, more: 0 };
    }
    const more = skipped;
    last = nowMs;
    skipped = 0;
    return { write: true, more };
  };
}

/**
 * A reader of the cumulative "full" I/O stall time, in ms, from Linux PSI; it returns null where there is none (macOS,
 * no PSI), and stops trying after the first failure. /proc is procfs, so the read never touches the stalling disk.
 */
export function ioFullReader(read: () => string = () => readFileSync("/proc/pressure/io", "utf8")): () => number | null {
  let available = true;
  return () => {
    if (!available) return null;
    try {
      const m = /^full .*\btotal=(\d+)/m.exec(read());
      if (m) return Number(m[1]) / 1000;
    } catch {
      /* no PSI here */
    }
    available = false;
    return null;
  };
}
