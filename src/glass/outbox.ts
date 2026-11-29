/**
 * The glass's outbox (/dev/shm/bg/out), through src/shared/airlock-io.ts only. It keeps to the covert-channel budget the
 * courier enforces (BUILD_SPEC §3.2, I-28), so the courier never has to quarantine a glass file:
 *   - at most GLASS_OUT_CAPS[kind] files of each kind per incident;
 *   - at most one status per STATUS_MIN_INTERVAL_MS. A status that arrives sooner waits, and a newer one replaces it
 *     (only the latest state matters), so a burst of phase changes costs one file;
 *   - the last status slots are kept for a terminal status, so the glass can always say failed, expired or resolved.
 * The caps are per incident, so files already in out/ (a glass restarted by its service manager) count too.
 */
import { createOutbox } from "../shared/airlock-io.ts";
import { GLASS_OUT_CAPS, STATUS_MIN_INTERVAL_MS, parseEnvelopeFileName, type GlassOutBodies, type GlassPhase, type GlassStatus, type KindOf, type SpriteFs } from "../shared/contracts.ts";

export type GlassOutKind = KindOf<"glass_out">;

const TERMINAL: ReadonlySet<GlassPhase> = new Set(["failed", "expired", "resolved"]);
/** Status slots held back for terminal statuses. */
export const TERMINAL_RESERVE = 2;
/** Spacing between statuses: the courier's minimum plus a margin for clock granularity. */
export const STATUS_SPACING_MS = STATUS_MIN_INTERVAL_MS + 100;

export interface GlassOutbox {
  /** Queue a status; it is written at once or as soon as the spacing allows. Over the cap it is dropped. */
  status(body: GlassStatus): void;
  /** Write a needs, roster, answer_ready or postmortem_ready record. false: over its cap (or closed), nothing written. */
  send<K extends Exclude<GlassOutKind, "status">>(kind: K, body: GlassOutBodies[K]): Promise<boolean>;
  /** Resolves once every queued status is written. */
  flush(): Promise<void>;
  /** Drop any queued status and accept no more (the glass is being torn down); waits only for a write in progress. */
  close(): Promise<void>;
  /** Files written per kind. */
  readonly counts: Readonly<Record<GlassOutKind, number>>;
  /** Records dropped because their kind was at its cap. */
  readonly dropped: number;
}

export interface GlassOutboxOptions {
  fs: SpriteFs;
  dir: string;
  incidentId: string;
  now?: () => Date;
  /** A status write failed (the airlock directory is gone or full). Default: log to stderr. */
  onError?: (err: unknown) => void;
  /** Milliseconds between statuses (default STATUS_SPACING_MS; tests may pass more, never less than the courier's minimum). */
  spacingMs?: number;
}

export async function createGlassOutbox(opts: GlassOutboxOptions): Promise<GlassOutbox> {
  const out = await createOutbox({ fs: opts.fs, dir: opts.dir, direction: "glass_out", ...(opts.now ? { now: opts.now } : {}) });
  const spacing = Math.max(opts.spacingMs ?? STATUS_SPACING_MS, STATUS_MIN_INTERVAL_MS);
  const onError = opts.onError ?? ((err: unknown) => console.error(`glass outbox: ${(err as Error).message}`));
  const counts: Record<GlassOutKind, number> = { status: 0, needs: 0, roster: 0, answer_ready: 0, postmortem_ready: 0 };
  for (const e of await opts.fs.list(opts.dir)) {
    const kind = parseEnvelopeFileName(e.name)?.kind;
    if (kind !== undefined && Object.hasOwn(counts, kind)) counts[kind as GlassOutKind]++;
  }
  let dropped = 0;
  let pending: GlassStatus | null = null;
  let lastAt: number | null = null;
  let inFlight: Promise<unknown> | null = null;
  let closed = false;
  let pump: Promise<void> | null = null;

  const pumpStatuses = async () => {
    while (pending) {
      const wait = lastAt === null ? 0 : lastAt + spacing - performance.now();
      if (wait > 0) await Bun.sleep(wait);
      const body: GlassStatus | null = pending;
      if (!body) break; // closed while waiting
      pending = null;
      inFlight = out.write("status", opts.incidentId, body).then(
        () => counts.status++,
        (err: unknown) => onError(err),
      );
      await inFlight;
      inFlight = null;
      lastAt = performance.now();
    }
  };
  const kick = () => {
    pump ??= pumpStatuses().finally(() => {
      pump = null;
      if (pending) kick();
    });
  };

  return {
    counts,
    get dropped() {
      return dropped;
    },
    status(body) {
      if (closed) return;
      const terminal = TERMINAL.has(body.phase);
      const cap = GLASS_OUT_CAPS.status - (terminal ? 0 : TERMINAL_RESERVE);
      // A queued status is replaced, not added, so it takes no slot of its own; a terminal one is never replaced.
      if (counts.status + (inFlight ? 1 : 0) >= cap || (!terminal && pending !== null && TERMINAL.has(pending.phase))) {
        dropped++;
        return;
      }
      pending = body;
      kick();
    },
    async send(kind, body) {
      if (closed) return false;
      if (counts[kind] >= GLASS_OUT_CAPS[kind]) {
        dropped++;
        return false;
      }
      counts[kind]++;
      try {
        await out.write(kind, opts.incidentId, body);
      } catch (err) {
        counts[kind]--;
        throw err;
      }
      return true;
    },
    async flush() {
      while (pump) await pump;
    },
    async close() {
      closed = true;
      pending = null;
      await inFlight;
    },
  };
}
