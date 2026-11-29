/**
 * "Changed since verification" (BUILD_SPEC §3.6): a line diff of a human's medical file against the verbatim copy a
 * family member verified (records/sources/<person>.source.md). Pure: no Box, no clock, no model.
 *
 * The diff is a multiset diff of lines. Each line is matched one for one against an equal line in the other file
 * (trailing whitespace ignored), so a line that only moved is not a change, and a line that appears twice in one file
 * and once in the other is one change. Blank lines are not content. Every added or removed line is returned exactly as
 * written (only the line terminator is dropped), in the order of its own file. Linear time, so a 1 MiB file is cheap.
 */
import type { BoxEntry } from "../shared/contracts.ts";

/** One human file compared with its verified copy. `version`, `author` and `date` describe the current human file. */
export interface UnverifiedDiff {
  path: string;
  version: number | null;
  author: string;
  /** YYYY-MM-DD in the family's time zone, or "" when unknown. */
  date: string;
  /** Lines of the current file that the verified copy does not have. */
  added: string[];
  /** Lines of the verified copy that the current file no longer has. */
  removed: string[];
}

/** Lines of a text, tolerating a BOM and CRLF or CR line endings (a phone editor may write either). */
export function textLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
}

export function lineDiff(verified: string, current: string): { added: string[]; removed: string[] } {
  const before = textLines(verified).filter(isContent);
  const after = textLines(current).filter(isContent);
  return { added: unmatched(after, before), removed: unmatched(before, after) };
}

/**
 * The diff of a current human file against its verified copy, labeled with the current file's version, author and date.
 * The author is the family's name for that Box user (`names`: box_user_id → roster display name, as the rest of the
 * sheet and the pages say it), or the Box account's own name when no roster member has that id.
 */
export function unverifiedDiff(
  path: string,
  current: { entry: BoxEntry; text: string } | null,
  verifiedText: string,
  tz: string,
  names: ReadonlyMap<string, string> = new Map(),
): UnverifiedDiff {
  const { added, removed } = lineDiff(verifiedText, current?.text ?? "");
  const by = current?.entry.modified_by ?? null;
  return {
    path,
    version: current?.entry.version_number ?? null,
    author: by ? (names.get(by.id) ?? by.name) : "",
    date: current?.entry.modified_at ? localDate(current.entry.modified_at, tz) : "",
    added,
    removed,
  };
}

/** True when the diff found anything to show. */
export function hasChanges(d: UnverifiedDiff): boolean {
  return d.added.length > 0 || d.removed.length > 0;
}

/** "YYYY-MM-DD" of an ISO instant in an IANA time zone. */
export function localDate(iso: string, tz: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const isContent = (line: string): boolean => line.trim() !== "";

/** Lines of `a`, in order, left over after matching each against an equal line of `b`, one for one. */
function unmatched(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const line of b) left.set(line.trimEnd(), (left.get(line.trimEnd()) ?? 0) + 1);
  const out: string[] = [];
  for (const line of a) {
    const key = line.trimEnd();
    const n = left.get(key) ?? 0;
    if (n > 0) left.set(key, n - 1);
    else out.push(line);
  }
  return out;
}
