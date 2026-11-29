/**
 * The desk's reader of in/ (desk_in). Every file goes through airlock-io's createInbox, which runs parseEnvelope() on
 * its bytes; a file that fails is dropped here and never reaches the dial (I-5). Readers never delete; the caller
 * persists cursor() so a restart does not replay files.
 *
 * A dropped file's issues are reduced to airlock grade before anyone logs them (§3.8: no medical text in the ledger):
 * paths keep only keys the envelope schema knows, so an extra key named "Dad takes warfarin" reads "(extra key)".
 */
import { createInbox, type InboxGap } from "../shared/airlock-io.ts";
import { envelopeSchema, sanitizeIssues, type AnyEnvelope, type Cursor, type JsonSchema, type SpriteFs } from "../shared/contracts.ts";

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
  /** parseEnvelope's issues through airlockIssue() (no sender-chosen text), at most 20. */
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
          else dropped.push({ name: it.name, kind: it.kind, bytes: it.bytes, sha256: it.sha256, issues: sanitizeIssues(it.result.issues.map((i) => airlockIssue(i, envelopeSchema("desk_in", it.kind)))) });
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

const FIXED_ISSUES: ReadonlyArray<readonly [RegExp, string | null]> = [
  [/^envelope is \d+ bytes; the limit is \d+$/, null], // digits only: kept as is
  [/^not UTF-8 JSON/, "not UTF-8 JSON"],
  [/^file name .* disagrees with epoch\/seq\/kind inside$/, "file name disagrees with epoch/seq/kind inside"],
  [/^file name /, "file name does not match the envelope pattern"],
];

/**
 * One parseEnvelope issue in airlock grade: the path keeps the keys `schema` knows (anything after the first unknown
 * key becomes "(extra key)"), and the message is the validator's own words. Issues of other shapes become fixed text.
 */
export function airlockIssue(issue: string, schema: JsonSchema | null): string {
  if (!issue.startsWith("$")) {
    const fixed = FIXED_ISSUES.find(([re]) => re.test(issue));
    return fixed ? (fixed[1] ?? issue) : "invalid envelope";
  }
  if (issue.startsWith("$.kind: ")) return "$.kind: not a kind of this direction";
  const cut = issue.lastIndexOf(": ");
  return cut < 0 ? `${knownPath(issue, schema)}: invalid` : `${knownPath(issue.slice(0, cut), schema)}: ${issue.slice(cut + 2)}`;
}

function knownPath(path: string, schema: JsonSchema | null): string {
  let out = "$";
  let rest = path.slice(1);
  let s: JsonSchema | null = schema;
  while (rest) {
    const index = /^\[[0-9]{1,6}\]/.exec(rest)?.[0];
    if (index) {
      out += index;
      rest = rest.slice(index.length);
      s = itemsOf(s);
      continue;
    }
    const props = propertiesOf(s);
    const key = Object.keys(props)
      .sort((a, b) => b.length - a.length)
      .find((k) => rest.startsWith(`.${k}`) && /^($|[.[])/.test(rest.slice(k.length + 1)));
    if (!key) break;
    out += `.${key}`;
    rest = rest.slice(key.length + 1);
    s = props[key]!;
  }
  return rest ? `${out}.(extra key)` : out;
}

function alternatives(s: JsonSchema | null): JsonSchema[] {
  return s ? [s, ...(s.anyOf ?? []), ...(s.oneOf ?? [])] : [];
}
function propertiesOf(s: JsonSchema | null): Record<string, JsonSchema> {
  return Object.assign({}, ...alternatives(s).map((a) => a.properties ?? {})) as Record<string, JsonSchema>;
}
function itemsOf(s: JsonSchema | null): JsonSchema | null {
  return alternatives(s).find((a) => a.items)?.items ?? null;
}
