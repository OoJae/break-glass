/**
 * "Changed since verification": the line diff behind the ER sheet's Added and Removed lines (src/glass/unverified.ts).
 * Property tests over generated texts (seeded PRNG), plus the cases a phone editor produces.
 */
import { describe, expect, test } from "bun:test";
import { prng } from "../src/core/util.ts";
import { lineDiff, localDate, textLines } from "../src/glass/unverified.ts";

const WORDS = ["warfarin", "5 mg", "nightly", "lisinopril", "insulin", "penicillin", "hives", "pacemaker", "- ", "Dr. Lee", "(stopped)", "daily"];
function randomLines(rand: () => number, n: number): string[] {
  return Array.from({ length: n }, () => Array.from({ length: 1 + Math.floor(rand() * 4) }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(" "));
}
/** Multiset of non-blank lines, keyed without trailing whitespace. */
function counts(lines: readonly string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) if (l.trim()) m.set(l.trimEnd(), (m.get(l.trimEnd()) ?? 0) + 1);
  return m;
}

/** `sub` appears in `seq` in order (not necessarily contiguous), each element an exact string. */
function isSubsequence(sub: readonly string[], seq: readonly string[]): boolean {
  let i = 0;
  for (const x of seq) if (i < sub.length && x === sub[i]) i++;
  return i === sub.length;
}

describe("lineDiff", () => {
  test("a file compared with itself has no changes, whatever its content (200 generated files)", () => {
    const rand = prng(1);
    for (let i = 0; i < 200; i++) {
      const text = randomLines(rand, Math.floor(rand() * 30)).join("\n");
      expect(lineDiff(text, text)).toEqual({ added: [], removed: [] });
    }
  });

  test("added and removed are exactly the multiset differences, in each file's order (500 generated pairs)", () => {
    const rand = prng(2);
    for (let i = 0; i < 500; i++) {
      const before = randomLines(rand, Math.floor(rand() * 20));
      const after = [...before.filter(() => rand() > 0.3), ...randomLines(rand, Math.floor(rand() * 5))].sort(() => rand() - 0.5);
      const { added, removed } = lineDiff(before.join("\n"), after.join("\n"));
      const b = counts(before);
      const a = counts(after);
      const expectAdded = new Map([...a].map(([k, n]) => [k, n - (b.get(k) ?? 0)]).filter(([, n]) => (n as number) > 0) as Array<[string, number]>);
      const expectRemoved = new Map([...b].map(([k, n]) => [k, n - (a.get(k) ?? 0)]).filter(([, n]) => (n as number) > 0) as Array<[string, number]>);
      expect(counts(added)).toEqual(expectAdded);
      expect(counts(removed)).toEqual(expectRemoved);
      // Every reported line is quoted verbatim from its own file, in that file's order.
      expect(isSubsequence(added, after)).toBe(true);
      expect(isSubsequence(removed, before)).toBe(true);
    }
  });

  test("an appended line is the only addition; a deleted line the only removal", () => {
    const src = "# Dad\n\n- Warfarin 5 mg nightly\n- Metformin 500 mg\n";
    expect(lineDiff(src, `${src}- Started lisinopril 10mg daily.\n`)).toEqual({ added: ["- Started lisinopril 10mg daily."], removed: [] });
    expect(lineDiff(src, src.replace("- Warfarin 5 mg nightly\n", ""))).toEqual({ added: [], removed: ["- Warfarin 5 mg nightly"] });
  });

  test("a line moved within its section is not a change; a duplicated line is one addition", () => {
    expect(lineDiff("a\nb\nc", "c\na\nb")).toEqual({ added: [], removed: [] });
    expect(lineDiff("## Medicines\n- a\n- b\n", "## Medicines\n- b\n- a\n")).toEqual({ added: [], removed: [] });
    expect(lineDiff("a\nb", "a\nb\na")).toEqual({ added: ["a"], removed: [] });
  });

  test("a line moved to another section is removed from one and added to the other; a renamed heading changes its lines", () => {
    const src = "# Dad\n\n## Medicines\n- Warfarin 5 mg nightly\n- Metformin 500 mg\n\n## Old notes\n- 2019: Pruvexil\n";
    const moved = "# Dad\n\n## Medicines\n- Metformin 500 mg\n\n## Old notes\n- 2019: Pruvexil\n- Warfarin 5 mg nightly\n";
    expect(lineDiff(src, moved)).toEqual({ added: ["- Warfarin 5 mg nightly"], removed: ["- Warfarin 5 mg nightly"] });
    expect(lineDiff(src, src.replace("## Old notes", "## Stopped"))).toEqual({ added: ["## Stopped", "- 2019: Pruvexil"], removed: ["## Old notes", "- 2019: Pruvexil"] });
    // Lines before the first heading, and "#" that is not a heading, stay in one section.
    expect(lineDiff("intro\n#hashtag\n- a", "- a\n#hashtag\nintro")).toEqual({ added: [], removed: [] });
  });

  test("CRLF, CR, a BOM, blank lines and trailing spaces are not changes, and lines are quoted as written", () => {
    const src = "- Warfarin 5 mg nightly\n\n- Metformin 500 mg\n";
    expect(lineDiff(src, "\uFEFF- Warfarin 5 mg nightly  \r\n\r\n\r\n- Metformin 500 mg\r")).toEqual({ added: [], removed: [] });
    expect(lineDiff(src, `${src}  Started *lisinopril* <10mg> | daily\t`).added).toEqual(["  Started *lisinopril* <10mg> | daily\t"]);
    expect(textLines("a\r\nb\rc\n")).toEqual(["a", "b", "c", ""]);
  });

  test("a 1 MiB file diffs in linear time", () => {
    const big = Array.from({ length: 40_000 }, (_, i) => `- line ${i} with some medical words`).join("\n");
    const t0 = performance.now();
    const d = lineDiff(big, `${big}\n- one more`);
    expect(d).toEqual({ added: ["- one more"], removed: [] });
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

describe("localDate", () => {
  test("is the date in the family's time zone, not UTC", () => {
    expect(localDate("2026-11-29T03:30:00Z", "America/Chicago")).toBe("2026-11-28");
    expect(localDate("2026-11-29T03:30:00Z", "UTC")).toBe("2026-11-29");
    expect(localDate("not a date", "UTC")).toBe("");
  });
});
