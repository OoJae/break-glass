/**
 * I-17, the write guard (src/glass/guard.ts): the glass writes only agent-owned Box paths of its own incident, and a
 * refused path never reaches Box. SYNTHETIC fixtures.
 */
import { describe, expect, test } from "bun:test";
import { guardedWriter, meteredBox, WriteRefusedError, writeRefusal } from "../src/glass/guard.ts";
import { loadSeed } from "./fixtures/glass/fixtures.ts";
import { memoryBox } from "./fixtures/glass/memory-box.ts";

describe("writeRefusal", () => {
  test("human files, other incidents and odd paths are refused", () => {
    for (const rel of ["README.md", "plan.md", "medical/dad.md", "photos/fridge-card.md", "Incidents/1001/er-sheet.md", "Drills/1001/review.md", "Incidents/920001/../plan.md", "/Incidents/920001/er-sheet.md", "Incidents//920001/er-sheet.md", "Incidents/920001/notes.md"]) {
      expect({ rel, refused: writeRefusal(rel, "920001") !== null }).toEqual({ rel, refused: true });
    }
  });

  test("this incident's agent files, records and proposals are allowed", () => {
    for (const rel of ["Incidents/920001/er-sheet.md", "Incidents/920001/007-page-acked.md", "Incidents/920001/answers/q01.md", "Incidents/920001/postmortem.md", "Drills/920001/review.md", "records/dad.record.md", "records/sources/dad.source.md", "Proposals/P-0005-dad.md"]) {
      expect({ rel, why: writeRefusal(rel, "920001") }).toEqual({ rel, why: null });
    }
  });
});

describe("guardedWriter", () => {
  test("a refused write throws before any Box call", async () => {
    const box = memoryBox(loadSeed());
    const root = (await box.findRoot("Demo Family"))!;
    box.calls.length = 0;
    const w = guardedWriter(box, { rootId: root.id, incidentId: "920001" });
    for (const rel of ["plan.md", "medical/dad.md", "Incidents/1001/er-sheet.md"]) {
      expect(await w.write(rel, "overwritten by the agent").catch((e: unknown) => e)).toBeInstanceOf(WriteRefusedError);
    }
    expect(box.calls).toEqual([]);
    expect(w.written).toEqual([]);
    expect(box.versionsOf("plan.md").length).toBe(2);
  });

  test("an allowed write creates folders once, versions on rewrite, and is metered", async () => {
    const { box, meter } = meteredBox(memoryBox(loadSeed()));
    const root = (await box.findRoot("Demo Family"))!;
    const w = guardedWriter(box, { rootId: root.id, incidentId: "920001" });
    const a = await w.write("Incidents/920001/er-sheet.md", "one");
    const b = await w.write("Incidents/920001/er-sheet.md", "two two");
    expect(b.id).toBe(a.id);
    expect([a.version_number, b.version_number]).toEqual([1, 2]);
    expect(meter).toEqual({ reads: 1, writes: 2, bytesOut: 10 });
    expect(w.written).toEqual(["Incidents/920001/er-sheet.md", "Incidents/920001/er-sheet.md"]);
  });
});
