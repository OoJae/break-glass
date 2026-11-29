/** The privacy audit (SYNTHETIC canaries): positive control, baseline, exact hits, and the pass rule, over a fake index. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIT_MARGIN, AUDIT_REPORT, dropCanariesFile, latestAudit, readCanaries, runAudit, type AuditIndex, type Canary } from "../src/desk/audit.ts";
import { validateEnvelope } from "../src/shared/contracts.ts";

const CANARIES: Canary[] = [
  { id: "c01", drug: "Velnorastat", text: "2016: Velnorastat 15 mg at night.", paraphrase: "In 2016 he took Velnorastat each evening." },
  { id: "c02", drug: "Quorbizine", text: "Quorbizine 2 mg for vertigo.", paraphrase: "He took Quorbizine for dizziness." },
];

/** Unit vectors at a chosen angle: cos(query_i, passage_i) = positive[i]. */
function vec(cos: number): [number[], number[]] {
  return [
    [1, 0],
    [cos, Math.sqrt(1 - cos * cos)],
  ];
}

function fakeIndex(opts: { positive: number[]; scores: Record<string, number>; texts?: Record<string, string> }): AuditIndex & { searched: string[] } {
  const searched: string[] = [];
  return {
    searched,
    async indexes() {
      return [
        { name: "bg-city-dense", kind: "dense" },
        { name: "bg-city-sparse", kind: "sparse" },
        { name: "bg-lessons", kind: "dense" },
      ];
    },
    async namespaces(index): Promise<Record<string, number>> {
      return index === "bg-lessons" ? { demo: 3 } : { demo: 12, "spike-live": 4 };
    },
    async search(index, namespace, text) {
      searched.push(`${index}/${namespace}:${text}`);
      const key = `${index}/${namespace}`;
      return [{ id: `${key}#1`, score: opts.scores[key] ?? 0.2, text: opts.texts?.[key] ?? "Walgreens 24 hour pharmacy" }];
    },
    async embed(texts, inputType) {
      return texts.map((_, i) => vec(opts.positive[i] ?? 0.8)[inputType === "query" ? 0 : 1]!);
    },
  };
}

describe("the privacy audit", () => {
  test("passes when the nearest record is well below the weakest paraphrase, and records no canary text", async () => {
    const index = fakeIndex({ positive: [0.82, 0.76], scores: { "bg-city-dense/demo": 0.41, "bg-city-dense/spike-live": 0.38, "bg-lessons/demo": 0.22 } });
    const r = await runAudit(index, CANARIES, () => new Date("2026-11-29T10:00:00Z"));
    expect([r.canaries, r.positive_min, r.max_similarity, r.baseline_max, r.exact_hits, r.pass]).toEqual([2, 0.76, 0.41, 0.41, 0, true]);
    expect(r.threshold).toBeCloseTo(0.76 - AUDIT_MARGIN, 4);
    expect(r.max_at).toEqual({ canary: "c01", index: "bg-city-dense", namespace: "demo" });
    expect(r.namespaces.map((n) => `${n.index}/${n.namespace}`)).toEqual(["bg-city-dense/demo", "bg-city-dense/spike-live", "bg-city-sparse/demo", "bg-city-sparse/spike-live", "bg-lessons/demo"]);
    // Dense indexes are searched with the canary sentence, sparse ones with the made-up drug name.
    expect(index.searched.filter((s) => s.startsWith("bg-city-sparse/demo"))).toEqual(["bg-city-sparse/demo:Velnorastat", "bg-city-sparse/demo:Quorbizine"]);
    expect([r.searches, index.searched.length]).toEqual([10, 10]);
    expect(JSON.stringify(r)).not.toMatch(/Velnorastat|Quorbizine|vertigo/);
  });

  test("fails on a record too close to a canary, and on any exact copy of a drug name", async () => {
    const near = await runAudit(fakeIndex({ positive: [0.8, 0.8], scores: { "bg-lessons/demo": 0.7 } }), CANARIES);
    expect([near.max_similarity, near.baseline_max, near.pass, near.max_at?.index]).toEqual([0.7, 0.2, false, "bg-lessons"]);
    const copied = await runAudit(fakeIndex({ positive: [0.8, 0.8], scores: {}, texts: { "bg-city-sparse/demo": "note: quorbizine 2 mg" } }), CANARIES);
    expect([copied.exact_hits, copied.pass, copied.exact]).toEqual([1, false, [{ canary: "c02", index: "bg-city-sparse", namespace: "demo", record: "bg-city-sparse/demo#1" }]]);
  });

  test("lessons_stored carries the latest saved audit; a canaries file in <root>/audit/ is deleted once read", async () => {
    const root = mkdtempSync(join(tmpdir(), "desk-audit-"));
    expect(latestAudit(root)).toBeNull();
    const r = await runAudit(fakeIndex({ positive: [0.82, 0.76], scores: {} }), CANARIES);
    mkdirSync(join(root, "reports"));
    writeFileSync(join(root, "reports", AUDIT_REPORT), JSON.stringify(r));
    const audit = latestAudit(root);
    expect(audit).toEqual({ canaries: 2, max_similarity: 0.2, exact_hits: 0, positive_min: 0.76, baseline_max: 0.2 });
    const env = { v: 1, epoch: "0miixt9k0abc", seq: 1, kind: "lessons_stored", incident_id: "1207", from: "desk", at: "2026-11-29T10:00:00.000Z", body: { kept: 1, superseded: 0, rejected: 0, namespace: "demo", audit } };
    expect(validateEnvelope("desk_out", env).issues).toEqual([]);

    mkdirSync(join(root, "audit"));
    const dropped = join(root, "audit", "canaries.json");
    writeFileSync(dropped, JSON.stringify({ canaries: CANARIES }));
    expect(readCanaries(dropped).map((c) => c.id)).toEqual(["c01", "c02"]);
    expect([dropCanariesFile(root, dropped), existsSync(dropped)]).toEqual([true, false]);
    const elsewhere = join(root, "canaries.json");
    writeFileSync(elsewhere, JSON.stringify({ canaries: CANARIES }));
    expect([dropCanariesFile(root, elsewhere), existsSync(elsewhere)]).toEqual([false, true]);
    writeFileSync(elsewhere, JSON.stringify({ canaries: [{ id: "c01", drug: "", text: "x", paraphrase: "y" }] }));
    expect(() => readCanaries(elsewhere)).toThrow(/canary 0/);
  });
});
