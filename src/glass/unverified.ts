/**
 * "Changed since verification" (BUILD_SPEC §3.6): a line diff of a human's medical file against the verbatim copy a
 * family member verified (records/sources/<person>.source.md). Pure: no Box, no clock, no model.
 *
 * The diff is a multiset diff of lines within sections. Each line is matched one for one against an equal line under
 * the same Markdown heading in the other file (trailing whitespace ignored). So a line that only moved within its
 * section is not a change, but a line moved to another section (from "## Medicines" to "## Old notes", say) is removed
 * from one and added to the other, and a renamed heading changes every line under it. A line that appears twice in one
 * file and once in the other is one change. Blank lines are not content. Every added or removed line is returned
 * exactly as written (only the line terminator is dropped), in the order of its own file. Linear time, so a 1 MiB file
 * is cheap.
 *
 * `edited` is the other half: the current file is not the one the family verified, even when no line was added or
 * removed (lines reordered, spacing, or a new version with the same text). The sheet never calls such a file unchanged.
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
  /** The text differs from the verified copy, or the version or sha1 differs from the one the record says was verified. */
  edited: boolean;
}

/** What the record says was verified (its source_version and source_sha1 front matter), when it says so. */
export interface VerifiedSource {
  version: number | null;
  sha1: string | null;
}

/** Lines of a text, tolerating a BOM and CRLF or CR line endings (a phone editor may write either). */
export function textLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
}

export function lineDiff(verified: string, current: string): { added: string[]; removed: string[] } {
  const before = keyedLines(verified);
  const after = keyedLines(current);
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
  verified: VerifiedSource = { version: null, sha1: null },
): UnverifiedDiff {
  const text = current?.text ?? "";
  const { added, removed } = lineDiff(verifiedText, text);
  const by = current?.entry.modified_by ?? null;
  const differs = <T>(a: T | null, b: T | null | undefined) => a !== null && b !== null && b !== undefined && a !== b;
  return {
    path,
    version: current?.entry.version_number ?? null,
    author: by ? (names.get(by.id) ?? by.name) : "",
    date: current?.entry.modified_at ? localDate(current.entry.modified_at, tz) : "",
    added,
    removed,
    edited: textLines(text).join("\n") !== textLines(verifiedText).join("\n") || differs(verified.version, current?.entry.version_number) || differs(verified.sha1, current?.entry.sha1),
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

interface KeyedLine {
  line: string;
  /** The heading the line sits under (a heading is under itself) and the line without trailing whitespace. */
  key: string;
}

const HEADING = /^ {0,3}#{1,6}(\s|$)/;

/** The content lines of a text, each keyed by its section. Blank lines are not content. */
function keyedLines(text: string): KeyedLine[] {
  let section = "";
  return textLines(text)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      if (HEADING.test(line)) section = line.trim();
      return { line, key: `${section}\n${line.trimEnd()}` };
    });
}

/** Lines of `a`, in order, left over after matching each against a line of `b` with the same key, one for one. */
function unmatched(a: readonly KeyedLine[], b: readonly KeyedLine[]): string[] {
  const left = new Map<string, number>();
  for (const { key } of b) left.set(key, (left.get(key) ?? 0) + 1);
  const out: string[] = [];
  for (const { line, key } of a) {
    const n = left.get(key) ?? 0;
    if (n > 0) left.set(key, n - 1);
    else out.push(line);
  }
  return out;
}
