/**
 * Lessons: what the door learned from its own ops log (ack delays, escalations, ASK outcomes), kept by the desk and
 * applied before it decides. A lesson is keyed by `lesson:<step>:<role|any>:<issue>`, so a newer lesson about the same
 * step, role and issue supersedes the old one.
 */
import { PATTERNS, type FixCode, type IssueCode, type OpsLesson, type RoleId, type StepId } from "../shared/contracts.ts";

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

const LESSON_ID_RE = new RegExp(PATTERNS.lessonId);

export function lessonId(l: Pick<Lesson, "step" | "role" | "issue">): string {
  const id = `lesson:${l.step}:${l.role ?? "any"}:${l.issue}`;
  if (!LESSON_ID_RE.test(id)) throw new RangeError(`lesson id ${id} does not match ${PATTERNS.lessonId}`);
  return id;
}

export function lessonFromOps(o: OpsLesson): Lesson {
  return { id: lessonId(o), step: o.step, role: o.role, issue: o.issue, fix: o.fix, strength: o.strength };
}
