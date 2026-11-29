/**
 * Step 8, the glass's loop (BUILD_SPEC §5 W2), after the ER sheet, needs and roster are out:
 *   - in/ every pollMs (airlock-io createInbox): event → one Box file; fake_edit → the fake Box's scripted human edit,
 *     then an immediate binder poll; question → answers/qNN.md → answer_ready; resolve → postmortem (+ review for drills
 *     and demos) → postmortem_ready; shelf_ready → join, check and serve the shelf (push).
 *   - the binder every binderPollMs (5 s), as its own task (one poll at a time, each within BOX_DEADLINE_MS),
 *     reusing unchanged files. plan.md is compiled in §3.6's order: if "## On call" names roster members, a changed
 *     order → roster plan_edit (edited_by from the roster's box_user_id) within one poll, and no model is asked; only
 *     a plan with no such entries whose prose changed, with the model ready, goes to the model, whose order goes out
 *     as roster model_proposal (the door adopts it only on the editor's yes). A compile counts only if plan.md has not
 *     changed since it started. The model path never emits plan_edit.
 *   - proposals (P2): a new version of the subject's medical file, with the model ready and no proposal yet for that
 *     version → a copy-proof draft in Proposals/; a proposal whose ticked version a person made (I-32) → the record and
 *     its verbatim source copy are written. Proposals ticked while no glass existed are applied when the loop starts.
 * Box writes go one at a time, in arrival order, through the write guard (I-17). The in/ loop never waits on a binder
 * poll, so a stalled Box listing cannot hold an event, a question or resolve.
 */
import { join } from "node:path";
import { createInbox, nodeFs } from "../shared/airlock-io.ts";
import {
  localWeekday,
  parseRecordMd,
  type AnswerReady,
  type BoxEntry,
  type BoxPort,
  type FakeBoxPort,
  type GlassPhase,
  type IncidentFile,
  type QuestionBody,
  type ResolveBody,
  type RoleId,
  type RosterBody,
  type TimelineEvent,
} from "../shared/contracts.ts";
import { remountBinder, type MountedBinder } from "./boxmount.ts";
import type { GuardedWriter } from "./guard.ts";
import type { GlassModel } from "./model.ts";
import type { GlassOutbox } from "./outbox.ts";
import { compileNeeds, compilePlan, compileRoster, onCallTonight, planProse, structuredOnCall, type CompiledPlan } from "./plan.ts";
import { rosterNames } from "./ersheet.ts";
import { boxWritesOutsideWindow, renderPostmortem, renderReview } from "./postmortem.ts";
import { applyProposal, candidateSchema, nextProposalId, parseProposal, proposalApproved, PROPOSAL_SYSTEM, renderProposal, type MedicalDraft } from "./proposals.ts";
import { localDate } from "./unverified.ts";
import type { Shelf } from "./shelf.ts";
import { timelineFile } from "./timeline.ts";

/**
 * A binder poll still running after this long is abandoned (its result dropped), so the next one can start; the count
 * of writes outside the window gets as long, then postmortem_ready says box_unreachable (§6 budgets it at 60 s).
 */
export const BOX_DEADLINE_MS = 30_000;

export interface LoopContext {
  incident: IncidentFile;
  shm: string;
  /** The metered Box the glass reads and writes. */
  box: BoxPort;
  /** The fake Box itself, for scripted human edits (demo on the fake Box only); null otherwise. */
  fake: FakeBoxPort | null;
  writer: GuardedWriter;
  outbox: GlassOutbox;
  binder: MountedBinder;
  mountDir: string;
  budgetBytes: number;
  essential: readonly string[];
  /** The agent's Box user id (users/me), or null when it is not known: then no file can be attributed to the agent. */
  agentId: string | null;
  /** The roster the door adopted from the first compile (source initial). */
  roster: RosterBody;
  shelf: Shelf;
  now: () => Date;
  pollMs: number;
  binderPollMs: number;
  /** BOX_DEADLINE_MS, or less in tests. */
  boxDeadlineMs: number;
  signal: AbortSignal;
  report(phase: GlassPhase): void;
  boxWrites(): number;
  log(message: string): void;
}

/** Runs until the glass is stopped (signal) or resolved. Resolves with the resolve body once postmortem_ready is out. */
export async function runLoop(ctx: LoopContext): Promise<ResolveBody | null> {
  const { incident } = ctx;
  const inbox = createInbox({ fs: nodeFs(), dir: join(ctx.shm, "in"), direction: "glass_in" });
  const events = new Map<number, TimelineEvent>();
  let binder = ctx.binder;
  let adopted: RoleId[] = ctx.roster.on_call;
  let needsKey = needsSignature(compileNeeds(incident, planOf(binder), ctx.now().toISOString()));
  let answers = 0;
  /** Bumped on every plan.md change a poll sees (gone included): a model compile counts only if none came after it started. */
  let planSeq = 0;
  /** Set when resolve starts: no binder poll acts after that, so nothing is written behind the postmortem. */
  let resolving = false;
  let compiling = false;
  /** plan.md changed while a compile was running (so its result will be dropped): compile again when it ends. */
  let compileAgain = false;
  let boxQueue: Promise<unknown> = Promise.resolve();
  /** One Box write chain, in arrival order; a failed write is logged and the chain goes on. */
  const inOrder = <T>(f: () => Promise<T>): Promise<T | null> => {
    const run = boxQueue.then(f).catch((err: unknown) => {
      ctx.log((err as Error).message);
      return null;
    });
    boxQueue = run;
    return run;
  };

  /** A new plan.md (`before`: the text of the version mounted until now, or null). §3.6 order: structured, then prose. */
  const onPlan = async (plan: CompiledPlan, text: string, before: string | null) => {
    if (structuredOnCall(incident, plan).length) {
      const order = onCallTonight(incident, plan).map((e) => e.role);
      if (!same(order, adopted)) {
        const body = compileRoster(incident, plan, ctx.agentId, "plan_edit");
        if (await ctx.outbox.send("roster", body)) adopted = body.on_call;
      }
    } else if (compiling || before === null || planProse(before) !== planProse(text)) proposeFromProse();
    const needs = compileNeeds(incident, plan, ctx.now().toISOString());
    if (needsSignature(needs) !== needsKey && (await ctx.outbox.send("needs", needs))) needsKey = needsSignature(needs);
  };

  /** The model's compile of the plan.md mounted now (§3.6 step 2), one at a time, off the poll path. */
  const proposeFromProse = () => {
    if (compiling) {
      compileAgain = true;
      return;
    }
    const model = ctx.shelf.model;
    const planFile = binder.files.get("plan.md");
    const plan = planOf(binder);
    if (!model || !planFile || !plan || structuredOnCall(incident, plan).length || ctx.signal.aborted) return;
    const seq = planSeq;
    compiling = true;
    void modelRoster(model, incident, planFile.text, ctx.now())
      .then(async (order) => {
        if (seq !== planSeq || ctx.signal.aborted || !order.length || same(order, adopted)) return;
        await ctx.outbox.send("roster", { ...compileRoster(incident, plan, ctx.agentId, "model_proposal"), on_call: order });
      })
      .catch((err: unknown) => ctx.log(`plan compile: ${(err as Error).message}`))
      .finally(() => {
        compiling = false;
        if (!compileAgain) return;
        compileAgain = false;
        proposeFromProse();
      });
  };

  const drafted = new Set<number>();
  /** A copy-proof draft of the subject's medical file, once per version, unless a proposal already names that version. */
  const draftProposal = () => {
    const person = incident.subject.person;
    const medical = binder.files.get(`medical/${person}.md`);
    const model = ctx.shelf.model;
    const version = medical?.entry.version_number ?? null;
    if (!medical || !model || version === null || drafted.has(version)) return;
    drafted.add(version);
    const named = [...binder.files.entries()].some(([p, f]) => p.startsWith("Proposals/") && f.text.includes(`\`medical/${person}.md\` v${version} `));
    if (named) return;
    void model
      .draft<MedicalDraft>(PROPOSAL_SYSTEM, `File: medical/${person}.md\n\n${medical.text}`, candidateSchema(medical.text))
      .then(async (draft) => {
        if (ctx.signal.aborted || binder.files.get(`medical/${person}.md`)?.entry.version_number !== version) return;
        const recordFile = binder.files.get(`records/${person}.record.md`);
        const id = nextProposalId(binder.files.keys());
        const text = renderProposal({ id, incident, person, medical, record: recordFile ? parseRecordMd(recordFile.text).record : null, draft });
        if (text) await inOrder(() => ctx.writer.write(`Proposals/${id}-${person}.md`, text));
      })
      .catch((err: unknown) => ctx.log(`proposal draft: ${(err as Error).message}`));
  };

  /** I-32: a proposal whose ticked version a person made is applied once, if its source version is still current. */
  const applyApproved = async (path: string) => {
    const file = binder.files.get(path);
    const p = file ? parseProposal(path, file.text) : null;
    if (file && !p && proposalApproved(file.entry, file.text, ctx.agentId)) return ctx.log(`${path} is ticked but is not a proposal for its person's own medical file, so it is not applied`);
    if (!file || !p || !proposalApproved(file.entry, file.text, ctx.agentId)) return;
    const recordPath = `records/${p.person}.record.md`;
    const record = binder.files.get(recordPath);
    const medical = binder.files.get(p.source.path);
    if (!record || parseRecordMd(record.text).record?.meta.proposal === p.id) return;
    if (!medical || medical.entry.version_number !== p.source.version) return ctx.log(`${p.id}: ${p.source.path} is no longer v${p.source.version}, so it is not applied`);
    const by = file.entry.modified_by!;
    const next = applyProposal(record.text, p, { text: medical.text, version: p.source.version }, rosterNames(incident).get(by.id) ?? by.name, localDate(file.entry.modified_at ?? ctx.now().toISOString(), incident.tz));
    if (!next) return ctx.log(`${p.id}: the updated record would not parse, so it is not applied`);
    await inOrder(() => ctx.writer.write(`records/sources/${p.person}.source.md`, medical.text));
    await inOrder(() => ctx.writer.write(recordPath, next));
  };

  /** One re-poll. `signal` aborts when the glass stops or the poll is past its deadline: then its result is dropped. */
  const pollBinder = async (signal: AbortSignal) => {
    const before = binder;
    const r = await remountBinder(ctx.box, before, { root: incident.box.root, dir: ctx.mountDir, budgetBytes: ctx.budgetBytes, essential: ctx.essential, signal });
    if (signal.aborted || resolving) return;
    binder = r.binder;
    const plan = planOf(binder);
    if (r.changed.includes("plan.md")) planSeq++;
    if (plan && r.changed.includes("plan.md")) await onPlan(plan, binder.files.get("plan.md")!.text, before.files.get("plan.md")?.text ?? null);
    for (const path of r.changed.filter((p) => p.startsWith("Proposals/"))) await applyApproved(path);
    if (r.changed.includes(`medical/${incident.subject.person}.md`)) draftProposal();
  };

  let polling = false;
  /** Asked for while a poll was running (that poll may have listed too early): poll again as soon as it ends. */
  let pollAgain = false;
  let nextBinderPoll = performance.now() + ctx.binderPollMs;
  const pollSoon = () => {
    if (polling) pollAgain = true;
    else nextBinderPoll = 0;
  };
  /** The binder poll as its own task: never two at once, and one that outlives its deadline is abandoned. */
  const startBinderPoll = () => {
    polling = true;
    pollAgain = false;
    void withinDeadline(ctx.boxDeadlineMs, ctx.signal, (signal) => pollBinder(signal))
      .catch((err: unknown) => {
        if (!ctx.signal.aborted) ctx.log(`binder poll: ${(err as Error).message}`);
      })
      .finally(() => {
        polling = false;
        nextBinderPoll = pollAgain ? 0 : performance.now() + ctx.binderPollMs;
      });
  };

  const answer = async (q: QuestionBody, askedAt: string): Promise<AnswerReady> => {
    const t0 = performance.now();
    const model = ctx.shelf.model;
    const failed = (): AnswerReady => ({ q_id: q.q_id, ok: false, ms: ms(t0), model_id: model?.id ?? null, cited_files: 0, version: null, box_file_id: null, error: "answer_failed" });
    if (!model) return failed();
    const files = answerFiles(binder, incident);
    try {
      const a = await model.answer(q.text, files.map((f) => ({ path: f.path, text: f.text })));
      const cites = [...new Set(a.cites)].filter((c) => files.some((f) => f.path === c));
      const text = answerText(q, askedAt, model.id, a.answer, cites, files);
      const entry = await inOrder(() => ctx.writer.write(`Incidents/${incident.incident_id}/answers/${q.q_id}.md`, text));
      if (!entry) return failed();
      answers++;
      return { q_id: q.q_id, ok: true, ms: ms(t0), model_id: model.id, cited_files: cites.length, version: entry.version_number, box_file_id: ctx.box.backend === "gateway" ? entry.id : null, error: null };
    } catch (err) {
      ctx.log(`answer ${q.q_id}: ${(err as Error).message}`);
      return failed();
    }
  };

  const resolveIncident = async (body: ResolveBody): Promise<void> => {
    resolving = true;
    ctx.report("resolving");
    await boxQueue;
    const input = { incident, events: [...events.values()], resolve: body, resolvedAt: ctx.now().toISOString(), answers };
    const files: Array<"postmortem" | "review"> = [];
    if (await inOrder(() => ctx.writer.write(`Incidents/${incident.incident_id}/postmortem.md`, renderPostmortem(input)))) files.push("postmortem");
    if (incident.mode !== "real" && (await inOrder(() => ctx.writer.write(`Drills/${incident.incident_id}/review.md`, renderReview(input))))) files.push("review");
    const outside = await countOutsideWindow();
    const error = files.length !== (incident.mode === "real" ? 1 : 2) ? "box_write_failed" : outside === null ? "box_unreachable" : null;
    // box_writes_outside_window is a count in the contract: when it could not be taken, ok is false and the error says why.
    await ctx.outbox.send("postmortem_ready", { ok: error === null, files, box_writes_total: ctx.boxWrites(), box_writes_outside_window: outside ?? 0, error });
  };

  /** M2, or null when it cannot be counted: the agent's Box user id is unknown, or Box did not answer. */
  const countOutsideWindow = async (): Promise<number | null> => {
    if (ctx.agentId === null) {
      ctx.log("writes outside the window: the agent's Box user id is unknown, so they cannot be counted");
      return null;
    }
    const by = { agentId: ctx.agentId, own: ctx.writer.writtenIds };
    return withinDeadline(ctx.boxDeadlineMs, ctx.signal, () => boxWritesOutsideWindow(ctx.box, binder.rootId, incident, by)).catch((err: unknown) => {
      ctx.log(`writes outside the window: ${(err as Error).message}`);
      return null;
    });
  };

  for (const path of [...binder.files.keys()].filter((p) => p.startsWith("Proposals/"))) await applyApproved(path);
  while (!ctx.signal.aborted) {
    const { items, gaps } = await inbox.poll();
    for (const g of gaps) ctx.log(`in/: skipped ${g.epoch}-${g.seq} (${g.reason})`);
    for (const item of items) {
      if (!item.result.ok) {
        ctx.log(`in/: dropped ${item.name}: ${item.result.issues.slice(0, 2).join("; ")}`);
        continue;
      }
      const env = item.result.value;
      if (env.incident_id !== incident.incident_id) {
        ctx.log(`in/: dropped ${item.name}: it is for incident ${env.incident_id}`);
        continue;
      }
      switch (env.kind) {
        case "event":
          if (!events.has(env.body.n)) {
            const ev = env.body;
            events.set(ev.n, ev);
            void inOrder(async () => {
              const f = timelineFile(ev, incident);
              await ctx.writer.write(f.path, f.text);
            });
          }
          break;
        case "fake_edit":
          if (ctx.fake && incident.fake_edits.includes(env.body.edit_id)) {
            await ctx.fake.applyEdit(env.body.edit_id).catch((err: unknown) => ctx.log(`fake edit ${env.body.edit_id}: ${(err as Error).message}`));
            pollSoon(); // the edit is the glass's own doing: look at once
          } else ctx.log(`in/: fake edit ${env.body.edit_id} is not allowed for this incident`);
          break;
        case "question": {
          const q = env.body;
          void answer(q, env.at).then((a) => ctx.outbox.send("answer_ready", a));
          break;
        }
        case "shelf_ready":
          void ctx.shelf.receive(env.body).then(() => ctx.shelf.warm());
          break;
        case "resolve":
          await resolveIncident(env.body);
          return env.body;
      }
    }
    if (!polling && performance.now() >= nextBinderPoll) startBinderPoll();
    await Bun.sleep(ctx.pollMs);
  }
  return null;
}

/**
 * `f` within `ms`: past it, or when `stop` aborts, the promise rejects and the signal `f` was given aborts, so a late
 * result can be dropped. `f` itself is not awaited after that (a stalled Box call may never settle).
 */
async function withinDeadline<T>(ms: number, stop: AbortSignal, f: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const late = new AbortController();
  const signal = AbortSignal.any([stop, late.signal]);
  const timer = setTimeout(() => late.abort(new Error(`no result within ${ms / 1000} s, so it was dropped`)), ms);
  const abandoned = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
  try {
    return await Promise.race([f(signal), abandoned]);
  } finally {
    clearTimeout(timer);
  }
}

/** The model's order for tonight (weekday or weekend list, as tonight is), mapped back to roster roles. */
async function modelRoster(model: GlassModel, incident: IncidentFile, planText: string, now: Date): Promise<RoleId[]> {
  const byName = new Map(incident.roster.map((m) => [m.display_name, m.role]));
  const names = byName.size === incident.roster.length ? [...byName.keys()] : incident.roster.map((m) => m.role);
  const compiled = await model.compilePlan(planText, names);
  const weekend = ["Sat", "Sun"].includes(localWeekday(now.toISOString(), incident.tz));
  const roles = (weekend ? compiled.weekend : compiled.weekday).map((n) => byName.get(n) ?? (incident.roster.some((m) => m.role === n) ? (n as RoleId) : null));
  return [...new Set(roles.filter((r): r is RoleId => r !== null))].slice(0, 8);
}

function planOf(binder: MountedBinder): CompiledPlan | null {
  const f = binder.files.get("plan.md");
  return compilePlan(f ? { text: f.text, version: f.entry.version_number, modifiedBy: f.entry.modified_by } : null);
}

/** The plan-derived part of needs (local_time and weekday move with the clock). */
function needsSignature(n: ReturnType<typeof compileNeeds>): string {
  return JSON.stringify({ ...n, local_time: null, weekday: null });
}

/** The files an answer may stand on: plan.md and the subject's record and medical file. Small enough for the context. */
function answerFiles(binder: MountedBinder, incident: IncidentFile): Array<{ path: string; text: string; entry: BoxEntry }> {
  const p = incident.subject.person;
  return ["plan.md", `records/${p}.record.md`, `medical/${p}.md`].flatMap((path) => {
    const f = binder.files.get(path);
    return f ? [{ path, text: f.text, entry: f.entry }] : [];
  });
}

/** answers/qNN.md (BUILD_SPEC §3.6): front matter, the question verbatim, the answer, its sources, and the caveat. */
export function answerText(q: QuestionBody, askedAt: string, modelId: string, answer: string, cites: readonly string[], files: ReadonlyArray<{ path: string; entry: BoxEntry }>): string {
  const version = (path: string) => files.find((f) => f.path === path)?.entry.version_number;
  return [
    "---",
    `question_id: ${q.q_id}`,
    `asked_at: ${askedAt}`,
    `model: ${modelId}`,
    `cites: [${cites.join(", ")}]`,
    "---",
    `Q: ${q.text}`,
    "",
    `A: ${answer.trim()}`,
    "",
    `Sources: ${cites.length ? cites.map((c) => `${c}${version(c) ? ` v${version(c)}` : ""}`).join(" · ") : "none cited"}`,
    "",
    "Answered by a local model on a computer with no internet. Check the sources.",
    "",
  ].join("\n");
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function ms(t0: number): number {
  return Math.round(performance.now() - t0);
}
