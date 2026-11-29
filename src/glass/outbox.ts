/**
 * The glass's outbox (<shm>/out, PATHS.glass.out), through src/shared/airlock-io.ts only. No other glass module names that
 * directory. It keeps to the covert-channel budget the courier enforces (BUILD_SPEC §3.2, I-28), so the courier never
 * has to quarantine a glass file:
 *   - at most GLASS_OUT_CAPS[kind] files of each kind per incident;
 *   - at most one status per STATUS_MIN_INTERVAL_MS. A status that arrives sooner waits. A newer status of the SAME
 *     phase replaces a waiting one (only the latest state matters, so a burst of model-state changes costs one file),
 *     but a status of a new phase queues behind it: the door acts on phases (er_sheet pages, expired resolves), so no
 *     phase is ever lost to a later one;
 *   - the last status slots are kept for a terminal status, so the glass can always say failed, expired or resolved.
 * The caps are per incident, so files already in out/ (a glass restarted by its service manager) count too.
 */
import { join } from "node:path";
import { createOutbox } from "../shared/airlock-io.ts";
import { GLASS_OUT_CAPS, STATUS_MIN_INTERVAL_MS, parseEnvelope, parseEnvelopeFileName, type GlassOutBodies, type GlassPhase, type GlassStatus, type KindOf, type SpriteFs } from "../shared/contracts.ts";

export type GlassOutKind = KindOf<"glass_out">;

const TERMINAL: ReadonlySet<GlassPhase> = new Set(["failed", "expired", "resolved"]);
/** Status slots held back for terminal statuses. */
export const TERMINAL_RESERVE = 2;
/** Spacing between statuses: the courier's minimum plus a margin for clock granularity. */
export const STATUS_SPACING_MS = STATUS_MIN_INTERVAL_MS + 100;
/** The outbox directory's name under the RAM root. A wipe keeps it: the last status must stay for the door. */
export const OUT_DIR = "out";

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
  /** The RAM root; the outbox is <shm>/out. */
  shm: string;
  incidentId: string;
  now?: () => Date;
  /** A status write failed (the airlock directory is gone or full). Default: log to stderr. */
  onError?: (err: unknown) => void;
  /** Milliseconds between statuses (default STATUS_SPACING_MS; tests may pass more, never less than the courier's minimum). */
  spacingMs?: number;
}

/**
 * The terminal phase (failed, expired, resolved) an earlier process of this glass already wrote to out/, or null. A
 * glass Sprite serves one incident, so a status like that means the incident is over: a process the service manager
 * starts again after the glass exited must not hold the Sprite awake or touch the binder.
 */
export async function endedPhase(fs: SpriteFs, shm: string): Promise<GlassPhase | null> {
  const dir = join(shm, OUT_DIR);
  for (const e of await fs.list(dir).catch(() => [])) {
    if (e.isDir || parseEnvelopeFileName(e.name)?.kind !== "status") continue;
    const data = await fs.read(join(dir, e.name)).catch(() => null);
    const r = data ? parseEnvelope("glass_out", data, e.name) : null;
    if (r?.ok && r.value.kind === "status" && TERMINAL.has(r.value.body.phase)) return r.value.body.phase;
  }
  return null;
}

export async function createGlassOutbox(opts: GlassOutboxOptions): Promise<GlassOutbox> {
  const dir = join(opts.shm, OUT_DIR);
  const out = await createOutbox({ fs: opts.fs, dir, direction: "glass_out", ...(opts.now ? { now: opts.now } : {}) });
  const spacing = Math.max(opts.spacingMs ?? STATUS_SPACING_MS, STATUS_MIN_INTERVAL_MS);
  const onError = opts.onError ?? ((err: unknown) => console.error(`glass outbox: ${(err as Error).message}`));
  const counts: Record<GlassOutKind, number> = { status: 0, needs: 0, roster: 0, answer_ready: 0, postmortem_ready: 0 };
  for (const e of await opts.fs.list(dir)) {
    const kind = parseEnvelopeFileName(e.name)?.kind;
    if (kind !== undefined && Object.hasOwn(counts, kind)) counts[kind as GlassOutKind]++;
  }
  let dropped = 0;
  const pending: GlassStatus[] = [];
  let lastAt: number | null = null;
  let inFlight: Promise<unknown> | null = null;
  let closed = false;
  let pump: Promise<void> | null = null;

  const pumpStatuses = async () => {
    while (pending.length) {
      const wait = lastAt === null ? 0 : lastAt + spacing - performance.now();
      if (wait > 0) await Bun.sleep(wait);
      const body = pending.shift();
      if (!body) break; // closed while waiting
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
      if (pending.length) kick();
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
      const last = pending.at(-1);
      if (last && TERMINAL.has(last.phase) && !terminal) {
        dropped++; // nothing ordinary follows a terminal status
        return;
      }
      if (last && last.phase === body.phase && !terminal) {
        pending[pending.length - 1] = body; // same phase: the newer state replaces the waiting one, in its slot
        return;
      }
      const cap = GLASS_OUT_CAPS.status - (terminal ? 0 : TERMINAL_RESERVE);
      if (counts.status + (inFlight ? 1 : 0) + pending.length >= cap) {
        dropped++;
        return;
      }
      pending.push(body);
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
      pending.length = 0;
      await inFlight;
    },
  };
}
