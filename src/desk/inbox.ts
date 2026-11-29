/**
 * The desk's reader of in/ (desk_in). Every file goes through airlock-io's createInbox, which runs parseEnvelope() on
 * its bytes; a file that fails is dropped here and never reaches the dial (I-5). Readers never delete; the caller
 * persists cursor() so a restart does not replay files.
 */
import { createInbox, type InboxGap } from "../shared/airlock-io.ts";
import { sanitizeIssues, type AnyEnvelope, type Cursor, type SpriteFs } from "../shared/contracts.ts";

export interface Accepted {
  name: string;
  bytes: number;
  sha256: string;
  envelope: AnyEnvelope<"desk_in">;
}
export interface Dropped {
  name: string;
  kind: string;
  bytes: number;
  sha256: string;
  /** sanitizeIssues() of parseEnvelope's issues: display grade, at most 20. */
  issues: string[];
}
export interface DeskInbox {
  /** Everything readable after the cursor, until the directory is drained or a gap is still within its timeout. */
  drain(): Promise<{ accepted: Accepted[]; dropped: Dropped[]; gaps: InboxGap[] }>;
  cursor(): Cursor;
}

export function openDeskInbox(opts: { fs: SpriteFs; dir: string; cursor?: Cursor; gapTimeoutMs?: number; nowMs?: () => number }): DeskInbox {
  const inbox = createInbox({ fs: opts.fs, dir: opts.dir, direction: "desk_in", ...pick(opts) });
  return {
    cursor: () => inbox.cursor(),
    async drain() {
      const accepted: Accepted[] = [];
      const dropped: Dropped[] = [];
      const gaps: InboxGap[] = [];
      for (;;) {
        const batch = await inbox.poll();
        gaps.push(...batch.gaps);
        for (const it of batch.items) {
          if (it.result.ok) accepted.push({ name: it.name, bytes: it.bytes, sha256: it.sha256, envelope: it.result.value });
          else dropped.push({ name: it.name, kind: it.kind, bytes: it.bytes, sha256: it.sha256, issues: sanitizeIssues(it.result.issues) });
        }
        if (batch.items.length === 0 && batch.gaps.length === 0) return { accepted, dropped, gaps };
      }
    },
  };
}

function pick(opts: { cursor?: Cursor; gapTimeoutMs?: number; nowMs?: () => number }) {
  return {
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
    ...(opts.gapTimeoutMs !== undefined ? { gapTimeoutMs: opts.gapTimeoutMs } : {}),
    ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
  };
}
