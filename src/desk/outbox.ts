/**
 * The desk's writer of out/ (desk_out), through airlock-io's createOutbox: every envelope is validated before it is
 * written, and the time-ordered epoch keeps a restarted desk's files after the old ones. Files older than 24 h are
 * pruned when the outbox opens (BUILD_SPEC §3.2).
 */
import { createOutbox, pruneOutbox, type Outbox } from "../shared/airlock-io.ts";
import type { SpriteFs } from "../shared/contracts.ts";

export const OUTBOX_KEEP_MS = 24 * 3600 * 1000;

export async function openDeskOutbox(opts: { fs: SpriteFs; dir: string; epoch?: string; now?: () => Date }): Promise<{ outbox: Outbox<"desk_out">; pruned: number }> {
  const now = opts.now ?? (() => new Date());
  const pruned = await pruneOutbox(opts.fs, opts.dir, OUTBOX_KEEP_MS, now().getTime());
  const outbox = await createOutbox({ fs: opts.fs, dir: opts.dir, direction: "desk_out", now, ...(opts.epoch ? { epoch: opts.epoch } : {}) });
  return { outbox, pruned };
}
