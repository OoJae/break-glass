/**
 * Step 8, the glass's loop (src/glass/loop.ts through startGlass), offline: the Ada beat on W6's fake Box
 * (applyEdit("ada_first_tonight") → roster plan_edit with edited_by child_a within one poll), model_proposal for a
 * prose-only change (never plan_edit), one Box file per timeline event, question → answers/qNN.md → answer_ready, and
 * resolve → postmortem (+ review) → postmortem_ready with box_writes_outside_window. SYNTHETIC data only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { createFakeBox } from "../src/demo/fakebox.ts";
import { startGlass, type GlassHandle } from "../src/glass/main.ts";
import type { GlassModel } from "../src/glass/model.ts";
import type { Shelf, ShelfOptions } from "../src/glass/shelf.ts";
import { createOutbox, nodeFs } from "../src/shared/airlock-io.ts";
import {
  classifyBinderPath,
  parseEnvelope,
  renderEventText,
  type AnyEnvelope,
  type BodiesByDirection,
  type BoxPort,
  type FakeBoxSeed,
  type GlassStatus,
  type IncidentFile,
  type KindOf,
  type ModelState,
  type RosterBody,
  type TimelineEvent,
} from "../src/shared/contracts.ts";
import { eventContext } from "../src/glass/timeline.ts";
import { current, loadIncident, loadSeed, withVersion } from "./fixtures/glass/fixtures.ts";
import { memoryBox, type MemoryBox } from "./fixtures/glass/memory-box.ts";

const OPENED = Date.parse(loadIncident().opened_at);
const handles: GlassHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()));
});

const demoSeed = (): FakeBoxSeed => JSON.parse(readFileSync(join(import.meta.dir, "..", "demo", "binder.seed.json"), "utf8")) as FakeBoxSeed;

/** A shelf whose model is a stub: ready at once (or, with `from`, starting in that state), or off. */
function stubShelf(model: GlassModel | null, from?: ModelState, received?: unknown[]): (o: ShelfOptions) => Shelf {
  return (o) => {
    let state: ModelState = from ?? (model ? "ready" : "off");
    const set = (s: ModelState) => {
      state = s;
      o.onChange?.(s);
    };
    return {
      get state() {
        return state;
      },
      get model() {
        return state === "ready" ? model : null;
      },
      pull: async () => set("loading"),
      receive: async (r) => {
        received?.push(r);
        set("loading");
      },
      warm: async () => set(model ? "ready" : "failed"),
      stop: async () => {},
    };
  };
}

interface Rig {
  shm: string;
  glass: GlassHandle;
  hold: { released: number };
  clock: { ms: number };
  /** Write a glass_in record the way the door does (airlock-io). */
  send<K extends KindOf<"glass_in">>(kind: K, body: BodiesByDirection["glass_in"][K]): Promise<void>;
}
async function rig(box: BoxPort, opts: { incident?: IncidentFile; model?: GlassModel | null; binderPollMs?: number; boxDeadlineMs?: number; shelf?: (o: ShelfOptions) => Shelf } = {}): Promise<Rig> {
  const shm = mkdtempSync(join(tmpdir(), "glass-loop-shm-"));
  mkdirSync(join(shm, "in"), { recursive: true });
  const incident = opts.incident ?? loadIncident();
  writeFileSync(join(shm, "in", "incident.json"), JSON.stringify(incident));
  const hold = { released: 0 };
  const clock = { ms: OPENED + 5_000 };
  const inbox = await createOutbox({ fs: nodeFs(), dir: join(shm, "in"), direction: "glass_in", now: () => new Date(clock.ms) });
  const glass = await startGlass({
    shm,
    root: mkdtempSync(join(tmpdir(), "glass-loop-root-")),
    box,
    resolves: async () => false,
    now: () => new Date(clock.ms),
    pollMs: 20,
    binderPollMs: opts.binderPollMs ?? 60_000,
    ...(opts.boxDeadlineMs ? { boxDeadlineMs: opts.boxDeadlineMs } : {}),
    hold: () => ({ release: async () => void hold.released++ }),
    ledger: new Ledger(join(mkdtempSync(join(tmpdir(), "glass-loop-ledger-")), "ledger.db")),
    shelf: opts.shelf ?? stubShelf(opts.model ?? null),
  });
  handles.push(glass);
  return {
    shm,
    glass,
    hold,
    clock,
    send: async (kind, body) => {
      await inbox.write(kind, incident.incident_id, body);
    },
  };
}

function outbox(shm: string): AnyEnvelope<"glass_out">[] {
  const dir = join(shm, "out");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => {
      const r = parseEnvelope("glass_out", readFileSync(join(dir, n)), n);
      if (!r.ok) throw new Error(`${n}: ${r.issues.join("; ")}`);
      return r.value;
    });
}
const rosters = (shm: string): RosterBody[] => outbox(shm).flatMap((e) => (e.kind === "roster" ? [e.body] : []));
const statuses = (shm: string): GlassStatus[] => outbox(shm).flatMap((e) => (e.kind === "status" ? [e.body] : []));
async function until<T>(get: () => T | undefined | null | false, timeoutMs = 4_000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - t0 > timeoutMs) throw new Error("timed out");
    await Bun.sleep(10);
  }
}
const ready = (shm: string) => until(() => rosters(shm).length >= 1);

/** A model stub that records what it was asked; a plan compile takes `compileMs` (a real one takes 66 s p50). */
function stubModel(answers: { order?: { weekday: string[]; weekend: string[] }; answer?: string; cites?: string[]; compileMs?: number } = {}) {
  const asked: string[] = [];
  const model: GlassModel = {
    id: "qwen3:4b-instruct",
    compilePlan: async (_text, roster) => {
      asked.push(`plan:${roster.join(",")}`);
      if (answers.compileMs) await Bun.sleep(answers.compileMs);
      return { notes: "worked it out", weekday: answers.order?.weekday ?? [], weekend: answers.order?.weekend ?? [] };
    },
    answer: async (question, files) => {
      asked.push(`answer:${question}:${files.map((f) => f.path).join(",")}`);
      return { answer: answers.answer ?? "Apixaban 5 mg twice a day.", cites: answers.cites ?? ["records/dad.record.md"] };
    },
    draft: async () => {
      throw new Error("not used here");
    },
  };
  return { model, asked };
}

describe("the Ada beat: a structured plan.md edit → roster plan_edit within one poll, no model in the loop", () => {
  test("applyEdit('ada_first_tonight') on W6's fake Box → roster plan_edit, edited_by child_a, Ada #1", async () => {
    const box = createFakeBox({ seed: demoSeed(), persistDir: null, clock: () => new Date(OPENED + 5_000) });
    const r = await rig(box, { binderPollMs: 60_000 }); // the periodic poll is far away: only the edit's own poll can see it
    await ready(r.shm);
    expect(rosters(r.shm)[0]).toMatchObject({ source: "initial", on_call: ["child_b", "child_a", "spouse"], plan_version: 5, edited_by: "child_b" });
    const t0 = performance.now();
    await r.send("fake_edit", { edit_id: "ada_first_tonight" });
    const edit = await until(() => rosters(r.shm).find((b) => b.source === "plan_edit"));
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(edit).toEqual({ on_call: ["child_a", "child_b", "spouse"], plan_version: 6, changed_by: "human", source: "plan_edit", edited_by: "child_a" });
    expect(rosters(r.shm).map((b) => b.source)).toEqual(["initial", "plan_edit"]);
  });

  test("a human edit in Box (no fake edit) is seen by the next binder poll", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const r = await rig(box, { binderPollMs: 300 });
    await ready(r.shm);
    const plan = current(loadSeed(), "plan.md").replace("1. Ben — child_b\n2. Ada — child_a", "1. Ada — child_a\n2. Ben — child_b");
    const t0 = performance.now();
    box.humanWrite("plan.md", plan, "u-ada");
    const edit = await until(() => rosters(r.shm).find((b) => b.source === "plan_edit"));
    expect(performance.now() - t0).toBeLessThan(300 + 500);
    expect(edit).toMatchObject({ on_call: ["child_a", "child_b", "spouse"], edited_by: "child_a", changed_by: "human", plan_version: 3 });
  });

  test("a fake edit the incident does not allow is ignored, and nothing is written", async () => {
    const box = createFakeBox({ seed: demoSeed(), persistDir: null, clock: () => new Date(OPENED + 5_000) });
    const r = await rig(box, { incident: { ...loadIncident(), fake_edits: [] } });
    await ready(r.shm);
    await r.send("fake_edit", { edit_id: "ada_first_tonight" });
    await Bun.sleep(300);
    expect(rosters(r.shm).map((b) => b.source)).toEqual(["initial"]);
    expect(box.snapshot().files.find((f) => f.path === "plan.md")!.versions.length).toBe(5);
  });
});

describe("plan.md in §3.6 order: a structured list never goes to the model", () => {
  const ON_CALL = "## On call\n1. Ben — child_b\n2. Ada — child_a\n3. Mom — spouse\n\n";
  /** The fixture plan with no "## On call" list: tonight's order is only in its prose. */
  const PROSE_PLAN = current(loadSeed(), "plan.md").replace(ON_CALL, "");
  const proseSeed = () => withVersion(loadSeed(), "plan.md", PROSE_PLAN, "u-ben", "2026-11-28T18:00:00Z");
  const sources = (shm: string) => rosters(shm).map((b) => `${b.source} v${b.plan_version}`);

  test("prose only: the model's order goes out as model_proposal, never plan_edit, and only when it differs", async () => {
    const box = memoryBox(proseSeed(), () => new Date(OPENED + 5_000));
    // Tonight (Sat 2026-11-28, Chicago) is a weekend: the weekend list is the one used.
    const { model, asked } = stubModel({ order: { weekday: ["Ben", "Ada", "Mom"], weekend: ["Ada", "Ben", "Mom"] } });
    const r = await rig(box, { model, binderPollMs: 200 });
    await ready(r.shm);
    expect(rosters(r.shm)[0]).toMatchObject({ source: "initial", on_call: ["child_b", "child_a", "spouse"], plan_version: 3 }); // the cached roster
    box.humanWrite("plan.md", `${PROSE_PLAN}\nTonight Ada goes first, she is five minutes away. (Ada)\n`, "u-ada");
    const proposal = await until(() => rosters(r.shm).find((b) => b.source === "model_proposal"));
    expect(proposal).toEqual({ on_call: ["child_a", "child_b", "spouse"], plan_version: 4, changed_by: "human", source: "model_proposal", edited_by: "child_a" });
    expect(asked).toEqual(["plan:Ben,Ada,Mom,Aunt Rosa"]);
    await Bun.sleep(500);
    expect(sources(r.shm)).toEqual(["initial v3", "model_proposal v4"]);
  });

  test("prose only: with the model off nothing goes out; a model that agrees with the adopted order sends nothing", async () => {
    for (const model of [null, stubModel({ order: { weekday: [], weekend: ["Ben", "Ada", "Mom"] } }).model]) {
      const box = memoryBox(proseSeed(), () => new Date(OPENED + 5_000));
      const r = await rig(box, { model, binderPollMs: 100 });
      await ready(r.shm);
      box.humanWrite("plan.md", `${PROSE_PLAN}\nNothing changes tonight.\n`, "u-mom");
      await Bun.sleep(600);
      expect(sources(r.shm)).toEqual(["initial v3"]);
    }
  });

  test("a structured plan: a ## Needs edit and a prose edit, with the model ready, ask no model and send no roster", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const { model, asked } = stubModel({ order: { weekday: ["Ada", "Ben", "Mom"], weekend: ["Ada", "Ben", "Mom"] } });
    const r = await rig(box, { model, binderPollMs: 100 });
    await ready(r.shm);
    const needsEdit = current(loadSeed(), "plan.md").replace("- pet_care_by: 07:00", "- pet_care_by: 08:00");
    box.humanWrite("plan.md", needsEdit, "u-mom");
    const needs = await until(() => outbox(r.shm).flatMap((e) => (e.kind === "needs" ? [e.body] : []))[1]);
    expect(needs).toMatchObject({ plan_version: 3, needs: { pet_care_by: "08:00" } });
    box.humanWrite("plan.md", `${needsEdit}\nWeekdays Ada goes first: she works from home.\n`, "u-mom");
    await Bun.sleep(700); // several 100 ms polls have seen v4
    expect(asked).toEqual([]);
    expect(sources(r.shm)).toEqual(["initial v2"]);
  });

  test("prose only: a ## Needs edit is not a prose change, so the model is not asked", async () => {
    const box = memoryBox(proseSeed(), () => new Date(OPENED + 5_000));
    const { model, asked } = stubModel({ order: { weekday: ["Ada", "Ben", "Mom"], weekend: ["Ada", "Ben", "Mom"] } });
    const r = await rig(box, { model, binderPollMs: 100 });
    await ready(r.shm);
    box.humanWrite("plan.md", PROSE_PLAN.replace("- pet_care_by: 07:00", "- pet_care_by: 08:00"), "u-mom");
    await until(() => outbox(r.shm).filter((e) => e.kind === "needs").length >= 2);
    await Bun.sleep(300);
    expect(asked).toEqual([]);
    expect(sources(r.shm)).toEqual(["initial v3"]);
  });

  test("a compile still running when a structured list lands is dropped: nothing follows the plan_edit", async () => {
    const box = memoryBox(proseSeed(), () => new Date(OPENED + 5_000));
    const { model, asked } = stubModel({ order: { weekday: ["Ada", "Ben", "Mom"], weekend: ["Ada", "Ben", "Mom"] }, compileMs: 800 });
    const r = await rig(box, { model, binderPollMs: 100 });
    await ready(r.shm);
    const v4 = `${PROSE_PLAN}\nTonight Ada goes first, she is close. (Ada)\n`;
    box.humanWrite("plan.md", v4, "u-ada"); // prose: the compile starts
    await until(() => asked.length === 1);
    box.humanWrite("plan.md", v4.replace("## Places", "## On call\n1. Mom — spouse\n2. Ben — child_b\n3. Ada — child_a\n\n## Places"), "u-mom");
    await until(() => rosters(r.shm).find((b) => b.source === "plan_edit"));
    await Bun.sleep(1_200); // the v4 compile has ended
    expect(sources(r.shm)).toEqual(["initial v3", "plan_edit v5"]);
    expect(rosters(r.shm)[1]).toMatchObject({ on_call: ["spouse", "child_b", "child_a"], edited_by: "spouse" });
    expect(asked.length).toBe(1); // the plan is structured now: no compile again
  });

  test("more prose while a compile runs: that result is dropped, and the newest plan is compiled", async () => {
    const box = memoryBox(proseSeed(), () => new Date(OPENED + 5_000));
    const { model, asked } = stubModel({ order: { weekday: ["Ada", "Ben", "Mom"], weekend: ["Ada", "Ben", "Mom"] }, compileMs: 500 });
    const r = await rig(box, { model, binderPollMs: 100 });
    await ready(r.shm);
    box.humanWrite("plan.md", `${PROSE_PLAN}\nTonight Ada goes first. (Ada)\n`, "u-ada");
    await until(() => asked.length === 1);
    box.humanWrite("plan.md", `${PROSE_PLAN}\nTonight Ada goes first. (Ada)\nBiscuit's food is in the pantry. (Mom)\n`, "u-mom");
    await until(() => rosters(r.shm).find((b) => b.source === "model_proposal"), 4_000);
    await Bun.sleep(700);
    expect(asked.length).toBe(2);
    expect(sources(r.shm)).toEqual(["initial v3", "model_proposal v5"]);
    expect(rosters(r.shm)[1]).toMatchObject({ edited_by: "spouse", on_call: ["child_a", "child_b", "spouse"] });
  });
});

describe("the shelf from the loop, and I-18 with a model that is actually ready", () => {
  test("push: shelf_ready in in/ reaches the shelf; the status then says model ready, with its timing", async () => {
    const received: unknown[] = [];
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const r = await rig(box, { incident: { ...loadIncident(), shelf: { ...loadIncident().shelf, backend: "push" } }, shelf: stubShelf(stubModel().model, "waiting", received) });
    await ready(r.shm);
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "er_sheet", model: "waiting" });
    const manifest = { backend: "push" as const, model_id: "qwen3:4b-instruct" as const, embed_model: null, files: [{ path: "runtime/bin/ollama", sha256: "0".repeat(64), bytes: 1, chunks: 1, mode: "0755" as const }] };
    await r.send("shelf_ready", manifest);
    const st = await until(() => statuses(r.shm).find((s) => s.model === "ready"), 8_000);
    expect(st).toMatchObject({ phase: "steady", model: "ready", model_id: "qwen3:4b-instruct" });
    expect(st.timings_ms.model_ready).not.toBeNull();
    expect(received).toEqual([manifest]);
  }, 12_000);

  test("push: a warm-up that fails says why in the status (error model_failed), and the incident goes on (phase steady)", async () => {
    // The live push of 11:05 UTC ended in model failed with error null, so the door could not tell why (W2-WARMUP).
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const failing = (o: ShelfOptions): Shelf => {
      let state: ModelState = "waiting";
      const set = (s: ModelState, e?: "model_failed") => {
        state = s;
        o.onChange?.(s, e);
      };
      return {
        get state() {
          return state;
        },
        model: null,
        pull: async () => {},
        receive: async () => set("loading"),
        warm: async () => set("failed", "model_failed"),
        stop: async () => {},
      };
    };
    const r = await rig(box, { incident: { ...loadIncident(), shelf: { ...loadIncident().shelf, backend: "push" } }, shelf: failing });
    await ready(r.shm);
    expect(statuses(r.shm)[0]).toMatchObject({ phase: "er_sheet", model: "waiting", error: null });
    await r.send("shelf_ready", { backend: "push", model_id: "qwen3:4b-instruct", embed_model: null, files: [{ path: "runtime/bin/ollama", sha256: "0".repeat(64), bytes: 1, chunks: 1, mode: "0755" }] });
    const st = await until(() => statuses(r.shm).find((s) => s.model === "failed"), 8_000);
    expect(st).toMatchObject({ phase: "steady", model: "failed", error: "model_failed" });
    expect(r.glass.phase).toBe("steady");
  }, 12_000);

  test("the sheet in Box is the same when the model is ready before it is rendered (registry-phase) as with the shelf off", async () => {
    const off = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const on = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const a = await rig(off);
    const b = await rig(on, { incident: { ...loadIncident(), shelf: { ...loadIncident().shelf, backend: "registry-phase" } }, shelf: stubShelf(stubModel().model, "waiting") });
    await ready(a.shm);
    // In registry-phase the er_sheet status waits its 2.1 s behind the self_check status that told the door to lock.
    const sheet = await until(() => statuses(b.shm).find((s) => s.phase === "er_sheet"), 6_000);
    expect(statuses(b.shm)[0]).toMatchObject({ phase: "self_check", model: "loading" });
    expect(sheet).toMatchObject({ model: "ready" });
    expect(on.versionsOf("Incidents/920001/er-sheet.md")).toEqual(off.versionsOf("Incidents/920001/er-sheet.md"));
  }, 12_000);
});

describe("the timeline: one Box file per event", () => {
  test("each event becomes Incidents/<id>/NNN-<type>.md with front matter and renderEventText; a repeated n is not rewritten", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const r = await rig(box);
    await ready(r.shm);
    const evs: TimelineEvent[] = [
      { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" },
      { n: 2, type: "page_sent", at: "2026-11-29T04:07:01Z", role: "child_b" },
      { n: 3, type: "page_acked", at: "2026-11-29T04:07:42Z", role: "child_b", latency_s: 41 },
    ];
    for (const ev of evs) await r.send("event", ev);
    await r.send("event", evs[2]!);
    await until(() => box.paths().filter((p) => /^Incidents\/920001\/\d{3}-/.test(p)).length >= 3);
    await Bun.sleep(200);
    const files = box.paths().filter((p) => /^Incidents\/920001\/\d{3}-/.test(p));
    expect(files).toEqual(["Incidents/920001/001-incident-opened.md", "Incidents/920001/002-page-sent.md", "Incidents/920001/003-page-acked.md"]);
    for (const p of files) expect(box.versionsOf(p).length).toBe(1);
    const acked = box.versionsOf("Incidents/920001/003-page-acked.md")[0]!.content;
    expect(acked).toBe(`---\nevent: 3\ntype: page_acked\nat: 2026-11-29T04:07:42Z\nrole: child_b\nlatency_s: 41\n---\n${renderEventText(evs[2]!, eventContext(loadIncident()))}\n`);
    expect(acked).toContain("22:07:42 · Ben acknowledged after 41 s.");
  });
});

describe("Ask the binder: question → answers/qNN.md → answer_ready", () => {
  test("with the model ready: the answer file has the question verbatim, the answer, its sources and the caveat", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const { model, asked } = stubModel({ answer: "Apixaban 5 mg, twice a day.", cites: ["records/dad.record.md", "medical/dad.md"] });
    const r = await rig(box, { model });
    await ready(r.shm);
    await r.send("question", { q_id: "q01", text: "Does Dad take a blood thinner?", asked_by: "child_a" });
    const a = await until(() => outbox(r.shm).find((e) => e.kind === "answer_ready"));
    expect(a.kind === "answer_ready" && a.body).toMatchObject({ q_id: "q01", ok: true, model_id: "qwen3:4b-instruct", cited_files: 2, version: 1, box_file_id: null, error: null });
    const text = box.versionsOf("Incidents/920001/answers/q01.md")[0]!.content;
    expect(text).toContain("question_id: q01\n");
    expect(text).toContain("model: qwen3:4b-instruct\n");
    expect(text).toContain("cites: [records/dad.record.md, medical/dad.md]\n");
    expect(text).toContain("Q: Does Dad take a blood thinner?\n");
    expect(text).toContain("A: Apixaban 5 mg, twice a day.\n");
    expect(text).toContain("Sources: records/dad.record.md v1 · medical/dad.md v2\n");
    expect(text).toContain("Answered by a local model on a computer with no internet. Check the sources.\n");
    expect(asked).toEqual(["answer:Does Dad take a blood thinner?:plan.md,records/dad.record.md,medical/dad.md"]);
  });

  test("with the model off: answer_ready ok false (answer_failed), and nothing is written to Box", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const r = await rig(box);
    await ready(r.shm);
    await r.send("question", { q_id: "q02", text: "Where is the blue folder?", asked_by: null });
    const a = await until(() => outbox(r.shm).find((e) => e.kind === "answer_ready"));
    expect(a.kind === "answer_ready" && a.body).toMatchObject({ q_id: "q02", ok: false, version: null, box_file_id: null, error: "answer_failed" });
    expect(box.paths().some((p) => p.includes("/answers/"))).toBe(false);
  });
});

describe("resolve → postmortem (+ review) → postmortem_ready", () => {
  test("a demo writes postmortem.md and Drills/<id>/review.md, reports 0 writes outside the window, then resolved, wiped, released", async () => {
    const box = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    const r = await rig(box);
    await ready(r.shm);
    await r.send("event", { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" });
    await r.send("event", { n: 2, type: "er_sheet_written", at: "2026-11-29T04:07:06Z", latency_s: 6 });
    await r.send("event", { n: 3, type: "page_acked", at: "2026-11-29T04:07:42Z", role: "child_b", latency_s: 41 });
    await r.send("resolve", { by: "child_b", reason: "resolved" });
    await r.glass.done;
    const ready_ = outbox(r.shm).find((e) => e.kind === "postmortem_ready");
    expect(ready_?.kind === "postmortem_ready" && ready_.body).toEqual({ ok: true, files: ["postmortem", "review"], box_writes_total: 6, box_writes_outside_window: 0, error: null });
    expect(statuses(r.shm).map((s) => s.phase).slice(-2)).toEqual(["resolving", "resolved"]);
    const pm = box.versionsOf("Incidents/920001/postmortem.md")[0]!.content;
    expect(pm).toContain("generated_by: bgx-glass-d-920001 · deterministic summary · no model\n");
    expect(pm).toContain("- ER sheet: written 6 s after the scan.\n");
    expect(pm).toContain("- First acknowledgement: Ben after 41 s.\n");
    expect(pm).toContain("- 22:07:42 · Ben acknowledged after 41 s.\n");
    expect(box.versionsOf("Drills/920001/review.md")[0]!.content).toContain("# Drill review · 920001");
    expect(readdirSync(r.shm)).toEqual(["out"]);
    expect(r.hold.released).toBe(1);
    expect(r.glass.phase).toBe("resolved");
  }, 15_000); // er_sheet, steady, resolving and resolved are at least 2.1 s apart

  test("an agent file under Incidents/<id>/ dated before opened_at is counted; a real incident writes no review", async () => {
    const seed = withVersion(loadSeed(), "Incidents/920001/000-stale.md", "planted by this test", "u-agent", "2026-11-29T03:00:00Z");
    const real: IncidentFile = { ...loadIncident(), mode: "real", sprite: "bgx-glass-r-920001", box: { ...loadIncident().box, root: "Family Binder" }, fake_edits: [], limits: { ...loadIncident().limits, max_age_s: 3600 } };
    const r = await rig(memoryBox({ ...seed, root: "Family Binder" }, () => new Date(OPENED + 5_000)), { incident: real });
    await ready(r.shm);
    await r.send("resolve", { by: null, reason: "resolved" });
    await r.glass.done;
    const ready_ = outbox(r.shm).find((e) => e.kind === "postmortem_ready");
    expect(ready_?.kind === "postmortem_ready" && ready_.body).toMatchObject({ ok: true, files: ["postmortem"], box_writes_outside_window: 1 });
  }, 15_000);
});

describe("resolve when Box's clock or users/me cannot be trusted (M2)", () => {
  const stale = () => withVersion(loadSeed(), "Incidents/920001/000-stale.md", "planted by this test", "u-agent", "2026-11-29T03:00:00Z");
  const resolveOn = async (box: MemoryBox) => {
    const r = await rig(box);
    await ready(r.shm);
    await r.send("event", { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" });
    await r.send("resolve", { by: "child_b", reason: "resolved" });
    await r.glass.done;
    const pm = outbox(r.shm).find((e) => e.kind === "postmortem_ready");
    return pm?.kind === "postmortem_ready" ? pm.body : null;
  };

  test("with Box's clock 2 h behind, the glass's own files are not counted; the planted one is", async () => {
    // The glass writes the sheet, an event, the postmortem and the review, all dated 02:07Z by this Box (opened_at 04:07Z).
    expect(await resolveOn(memoryBox(stale(), () => new Date(OPENED - 2 * 3_600_000)))).toMatchObject({ ok: true, box_writes_total: 4, box_writes_outside_window: 1, error: null });
  }, 15_000);

  test("whoami failed: no count is claimed (ok false, box_unreachable), though both files were written", async () => {
    const box = memoryBox(stale(), () => new Date(OPENED + 5_000));
    box.failNext("whoami", new Error("users/me timed out"));
    expect(await resolveOn(box)).toEqual({ ok: false, files: ["postmortem", "review"], box_writes_total: 4, box_writes_outside_window: 0, error: "box_unreachable" });
  }, 15_000);
});

describe("the binder poll is its own task: a stalled Box call holds nothing else", () => {
  test("a poll whose download never ends holds neither an event nor resolve", async () => {
    const inner = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    let stall = false;
    const box: BoxPort = { ...inner, backend: inner.backend, readText: (id) => (stall ? new Promise<string>(() => {}) : inner.readText(id)) };
    const r = await rig(box, { binderPollMs: 100 });
    await ready(r.shm);
    stall = true;
    inner.humanWrite("medical/dad.md", `${current(loadSeed(), "medical/dad.md")}- He skipped lunch today. (Mom)\n`, "u-mom"); // the next poll's download of it never ends
    await Bun.sleep(300);
    const t0 = performance.now();
    await r.send("event", { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" });
    await r.send("resolve", { by: "child_b", reason: "resolved" });
    const pm = await until(() => outbox(r.shm).find((e) => e.kind === "postmortem_ready"), 6_000);
    expect(performance.now() - t0).toBeLessThan(3_000);
    expect(pm.kind === "postmortem_ready" && pm.body).toMatchObject({ ok: true, files: ["postmortem", "review"] });
    expect(inner.paths()).toContain("Incidents/920001/001-incident-opened.md");
  }, 15_000);

  test("a poll past its deadline is dropped, and the next poll still sees the plan edit", async () => {
    const inner = memoryBox(loadSeed(), () => new Date(OPENED + 5_000));
    let hangs = 0;
    const box: BoxPort = {
      ...inner,
      backend: inner.backend,
      readText: (id) => {
        if (hangs === 0) return inner.readText(id);
        hangs--;
        return new Promise<string>(() => {});
      },
    };
    const r = await rig(box, { binderPollMs: 100, boxDeadlineMs: 300 });
    await ready(r.shm);
    hangs = 1; // the first download of the new plan.md never ends
    inner.humanWrite("plan.md", current(loadSeed(), "plan.md").replace("1. Ben — child_b\n2. Ada — child_a", "1. Ada — child_a\n2. Ben — child_b"), "u-ada");
    const edit = await until(() => rosters(r.shm).find((b) => b.source === "plan_edit"), 4_000);
    expect(edit).toMatchObject({ on_call: ["child_a", "child_b", "spouse"], plan_version: 3, edited_by: "child_a" });
    expect(hangs).toBe(0);
  }, 10_000);
});

describe("I-17 over a whole drill: human files keep their versions", () => {
  test("a drill on the family binder (event, question, model-drafted proposal, resolve) writes only agent files", async () => {
    const seed: FakeBoxSeed = { ...demoSeed(), root: "Family Binder" };
    const base = loadIncident();
    const drill: IncidentFile = { ...base, mode: "drill", sprite: "bgx-glass-r-920001", box: { ...base.box, root: "Family Binder" }, fake_edits: [], limits: { ...base.limits, max_age_s: 3600 } };
    const box = memoryBox(seed, () => new Date(OPENED + 5_000));
    const { model } = stubModel({ answer: "Apixaban 5 mg twice a day (synthetic).", cites: ["medical/dad.md"] });
    model.draft = async <T>() => ({ allergies: [], conditions: [], doctors: [], insurance_member_ids: [], medications: [{ name: "Lisinopril", strength: "10 mg" }] }) as T;
    const r = await rig(box, { incident: drill, model, binderPollMs: 100 });
    await ready(r.shm);
    const medical = current(seed, "medical/dad.md");
    box.humanWrite("medical/dad.md", `${medical}- Started lisinopril 10 mg daily. (Mom, synthetic)\n`, "u-mom"); // the one human edit: the model drafts from it
    await r.send("event", { n: 1, type: "incident_opened", at: "2026-11-29T04:07:00Z" });
    await r.send("question", { q_id: "q01", text: "Is he on a blood thinner? (synthetic)", asked_by: "child_b" });
    const drafted = await until(() => box.paths().find((p) => p.startsWith("Proposals/") && !seed.files.some((f) => f.path === p)), 6_000);
    await until(() => outbox(r.shm).some((e) => e.kind === "answer_ready"));
    await r.send("resolve", { by: "child_b", reason: "resolved" });
    await r.glass.done;
    const pm = outbox(r.shm).find((e) => e.kind === "postmortem_ready");
    expect(pm?.kind === "postmortem_ready" && pm.body).toMatchObject({ ok: true, files: ["postmortem", "review"], box_writes_outside_window: 0 });
    const added = box.paths().filter((p) => !seed.files.some((f) => f.path === p)).sort();
    expect(added).toEqual(["Drills/920001/review.md", "Incidents/920001/001-incident-opened.md", "Incidents/920001/answers/q01.md", "Incidents/920001/er-sheet.md", "Incidents/920001/postmortem.md", drafted].sort());
    for (const p of added) expect(classifyBinderPath(p).owner).toBe("agent");
    for (const f of seed.files.filter((x) => classifyBinderPath(x.path).owner === "human")) {
      const before = f.versions.map((v) => ({ content: v.content, by: v.by }));
      const now = box.versionsOf(f.path);
      expect(now.slice(0, before.length)).toEqual(before);
      expect(now.length).toBe(f.path === "medical/dad.md" ? before.length + 1 : before.length); // only Mom's own edit
      expect(now.every((v) => v.by !== seed.agent.id)).toBe(true);
    }
  }, 20_000);
});
