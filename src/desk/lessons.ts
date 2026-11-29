/**
 * Lessons: what the door learned from its own ops log (ack delays, escalations, ASK outcomes), kept by the desk in the
 * Pinecone index bg-lessons (one namespace per desk namespace) and applied before it decides.
 *
 * A lesson is keyed by `lesson:<step>:<role|any>:<issue>`, so a newer lesson about the same step, role and issue
 * re-upserts the same record: it supersedes the old one, and lessons_stored counts it. Before each incident the desk
 * retrieves the lessons for tonight's steps and for paging (page_on_call: the door's ack lessons about each on-call
 * role), and decideStep applies their fix codes (dial.ts: backups for roles that did not answer, demote_step) and
 * cites the ones that changed a decision.
 */
import { ensureIndex, fetchRecords, search, upsertRecords, type MetadataValue, type PineconeRecord } from "../partners/pinecone.ts";
import { FIX_CODES, ISSUE_CODES, PATTERNS, ROLE_IDS, STEP_IDS, type FixCode, type IssueCode, type OpsLesson, type OpsLessonsBody, type RoleId, type StepId } from "../shared/contracts.ts";

export interface Lesson {
  /** lesson:<step>:<role|any>:<issue> (PATTERNS.lessonId). */
  id: string;
  step: StepId;
  /** null: the lesson is about the step, whoever was paged. */
  role: RoleId | null;
  issue: IssueCode;
  fix: FixCode;
  strength: number;
}

export const LESSONS_INDEX = "bg-lessons";
/** Per-request limit on bg-lessons calls; the desk also stops waiting on lessons after DECIDE_WAIT_MS (runner.ts). */
export const LESSONS_TIMEOUT_MS = 4_000;
/** Most lessons one retrieval returns (9 steps × a few roles × 8 issues stays well below it in practice). */
export const LESSONS_TOP_K = 64;

const LESSON_ID_RE = new RegExp(PATTERNS.lessonId);

export function lessonId(l: Pick<Lesson, "step" | "role" | "issue">): string {
  const id = `lesson:${l.step}:${l.role ?? "any"}:${l.issue}`;
  if (!LESSON_ID_RE.test(id)) throw new RangeError(`lesson id ${id} does not match ${PATTERNS.lessonId}`);
  return id;
}

export function lessonFromOps(o: OpsLesson): Lesson {
  return { id: lessonId(o), step: o.step, role: o.role, issue: o.issue, fix: o.fix, strength: o.strength };
}

/** The lessons index: Pinecone in production, a map in tests. */
export interface LessonIndex {
  /** Which of `ids` the namespace already holds. */
  existing(namespace: string, ids: readonly string[]): Promise<ReadonlySet<string>>;
  upsert(namespace: string, records: readonly PineconeRecord[]): Promise<void>;
  /** Records of these steps in the namespace (their metadata). */
  find(namespace: string, steps: readonly StepId[]): Promise<Array<Readonly<Record<string, MetadataValue>>>>;
}

/** bg-lessons through the gateway. The index is created on first use (create-for-model, llama-text-embed-v2). */
export function pineconeLessons(actor = "desk"): LessonIndex {
  const opts = { actor, timeoutMs: LESSONS_TIMEOUT_MS };
  let ready: Promise<unknown> | null = null;
  const ensure = () =>
    (ready ??= ensureIndex(LESSONS_INDEX, { model: "llama-text-embed-v2", fieldMap: { text: "text" }, tags: { owner: "hacksgiving", app: "break-glass", purpose: "lessons" } }, opts).catch((err) => {
      ready = null;
      throw err;
    }));
  return {
    async existing(namespace, ids) {
      await ensure();
      return new Set((await fetchRecords(LESSONS_INDEX, namespace, ids, opts)).records.keys());
    },
    async upsert(namespace, records) {
      await ensure();
      await upsertRecords(LESSONS_INDEX, namespace, records, opts);
    },
    async find(namespace, steps) {
      await ensure();
      const r = await search(LESSONS_INDEX, namespace, { text: `lessons for ${steps.join(", ")}`, topK: LESSONS_TOP_K, filter: { step: { $in: [...steps] } }, fields: ["step", "role", "issue", "fix", "strength"] }, opts);
      return r.hits.map((h) => ({ ...h.fields, _id: h.id }));
    },
  };
}

export interface StoredCounts {
  kept: number;
  superseded: number;
  rejected: number;
}

/**
 * Store one ops_lessons body in `namespace`. A lesson about a role the family does not have is rejected. A lesson
 * whose id the namespace already holds, or that appears twice in the body, supersedes (the last one wins).
 */
export async function storeLessons(index: LessonIndex, namespace: string, body: OpsLessonsBody, roles: ReadonlySet<string>, at: string): Promise<StoredCounts> {
  const byId = new Map<string, PineconeRecord>();
  let rejected = 0;
  let repeats = 0;
  for (const l of body.lessons) {
    if (l.role !== null && !roles.has(l.role)) {
      rejected++;
      continue;
    }
    const lesson = lessonFromOps(l);
    if (byId.has(lesson.id)) repeats++;
    byId.set(lesson.id, {
      _id: lesson.id,
      text: `${l.step} ${l.role ?? "any"} ${l.issue} ${l.fix}`,
      step: l.step,
      role: l.role ?? "any",
      issue: l.issue,
      fix: l.fix,
      strength: l.strength,
      escalations: l.escalations,
      ...(l.ack_s !== null ? { ack_s: l.ack_s } : {}),
      stored_at: at,
    });
  }
  if (byId.size === 0) return { kept: 0, superseded: repeats, rejected };
  const before = await index.existing(namespace, [...byId.keys()]);
  await index.upsert(namespace, [...byId.values()]);
  return { kept: byId.size, superseded: before.size + repeats, rejected };
}

/** Kept lessons for tonight's steps, in the session's namespace. Records that do not read back as a lesson are skipped. */
export async function retrieveLessons(index: LessonIndex, namespace: string, steps: readonly StepId[]): Promise<Lesson[]> {
  if (steps.length === 0) return [];
  const out: Lesson[] = [];
  for (const f of await index.find(namespace, steps)) {
    const l = lessonOf(f);
    if (l && steps.includes(l.step)) out.push(l);
  }
  return out;
}

function lessonOf(f: Readonly<Record<string, MetadataValue>>): Lesson | null {
  const { step, role, issue, fix, strength } = f;
  if (!oneOf(step, STEP_IDS) || !oneOf(issue, ISSUE_CODES) || !oneOf(fix, FIX_CODES) || typeof strength !== "number") return null;
  if (role !== "any" && !oneOf(role, ROLE_IDS)) return null;
  const lesson = { step, role: role === "any" ? null : role, issue, fix, strength: Math.min(1, Math.max(0, strength)) };
  const id = `lesson:${step}:${role}:${issue}`;
  return LESSON_ID_RE.test(id) && f._id === id ? { id, ...lesson } : null;
}

function oneOf<T extends string>(x: MetadataValue | undefined, values: readonly T[]): x is T {
  return typeof x === "string" && (values as readonly string[]).includes(x);
}
