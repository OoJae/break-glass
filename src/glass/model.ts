/**
 * The glass's local model (BUILD_SPEC §4.5, §5 W2 item 9; docs/facts/model-bench.md). qwen3:4b-instruct on
 * 127.0.0.1:11434, through localChat (loopback: 0 bytes leave the VM, I-19). The settings are the measured ones:
 *   - every call uses a JSON-schema `format`, with properties declared alphabetically (Ollama makes qwen3:4b-instruct
 *     emit keys alphabetically whatever the schema says);
 *   - plan compiles get the bounded `notes` scratchpad (≤ 1200 chars) and num_predict 2048 (18/20 plans exact);
 *     medical drafts get 512; answers 1024;
 *   - a short keep_alive, and the runner is restarted (unloaded) when MemAvailable is under 2 GiB, because the prompt
 *     cache grows about 129 MiB per distinct prompt;
 *   - one call at a time, never on a request path: the ER sheet, paging and the timeline never wait for it.
 * A model never sets allow_auto, and its plan compile is only ever a proposal (roster source model_proposal).
 */
import { readFileSync } from "node:fs";
import { callUrl } from "../core/gateway.ts";
import { localChat, OLLAMA_LOCAL_URL } from "../partners/ollama.ts";
import type { JsonSchema, ModelId } from "../shared/contracts.ts";

export const KEEP_ALIVE = "5m";
export const PLAN_NOTES_MAX_CHARS = 1200;
export const PLAN_NUM_PREDICT = 2048;
export const MEDICAL_NUM_PREDICT = 512;
export const ANSWER_NUM_PREDICT = 1024;
export const ANSWER_MAX_CHARS = 1500;
/** Restart the runner below this much MemAvailable (model-bench: the unguarded runner thrashed at 1.1-1.4 GB). */
export const MEM_FLOOR_BYTES = 2 * 1024 ** 3;

/** The prompts the bench measured (scripts/bench-models.ts), so the glass runs what was scored. */
export const PLAN_SYSTEM =
  "You turn a family's emergency phone plan into call orders. weekday means Monday to Friday; weekend means Saturday and Sunday. " +
  "For each, list the people to phone, first to last.\n" +
  "Apply the newest instructions: a dated update overrides older text, and crossed-out (~~like this~~) lines no longer count. " +
  "Leave out anyone the plan says not to call, anyone taken off the list, and 911.\n" +
  "Use only names from the roster given after the plan.\n" +
  "In notes, work it out first, briefly: the starting weekday order, the weekend rule, then each change, crossed-out line and dated update in turn. " +
  "Then give the final lists.";
export const ANSWER_SYSTEM =
  "You answer a family member's question during a medical emergency, using only the binder files given. " +
  "Be short and concrete. If the files do not say, answer that the binder does not say. " +
  "In cites, list the files the answer came from.";

export interface PlanCompile {
  notes: string;
  weekday: string[];
  weekend: string[];
}
export interface Answer {
  answer: string;
  cites: string[];
}

/** What the glass asks of a model. The Ollama one is localModel(); tests pass a stub. */
export interface GlassModel {
  readonly id: ModelId;
  /** plan.md → weekday and weekend call orders, names only from `roster`. */
  compilePlan(planText: string, roster: readonly string[]): Promise<PlanCompile>;
  answer(question: string, files: ReadonlyArray<{ path: string; text: string }>): Promise<Answer>;
  /** A medical file → a draft record under a copy-proof schema (proposals.ts builds it). */
  draft<T>(system: string, prompt: string, schema: JsonSchema): Promise<T>;
}

export function planNotesSchema(roster: readonly string[]): JsonSchema {
  const item: JsonSchema = { type: "string", enum: [...roster] };
  return {
    type: "object",
    properties: { notes: { type: "string", maxLength: PLAN_NOTES_MAX_CHARS }, weekday: { type: "array", items: item }, weekend: { type: "array", items: item } },
    required: ["notes", "weekday", "weekend"],
  };
}

export function answerSchema(paths: readonly string[]): JsonSchema {
  return {
    type: "object",
    properties: { answer: { type: "string", maxLength: ANSWER_MAX_CHARS }, cites: { type: "array", items: { type: "string", enum: [...paths] }, maxItems: 8 } },
    required: ["answer", "cites"],
  };
}

export interface LocalModelOptions {
  id: ModelId;
  /** MemAvailable in bytes (default: /proc/meminfo; null where there is none). */
  memAvailable?: () => number | null;
  /** Unload the model so llama-server's prompt cache is freed (default: keep_alive 0 on the local server). */
  unload?: (id: ModelId) => Promise<void>;
}

/** The model on the local Ollama server, one call at a time, with the memory guard before each call. */
export function localModel(opts: LocalModelOptions): GlassModel {
  const memAvailable = opts.memAvailable ?? memAvailableBytes;
  const unload = opts.unload ?? unloadModel;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      const free = memAvailable();
      if (free !== null && free < MEM_FLOOR_BYTES) await unload(opts.id);
      return f();
    });
    queue = run.catch(() => undefined);
    return run;
  };
  const chat = <T>(system: string, prompt: string, format: JsonSchema, numPredict: number) =>
    serial(async () => (await localChat<T>({ model: opts.id, system, prompt, format: format as Record<string, unknown>, options: { num_predict: numPredict }, keepAlive: KEEP_ALIVE, actor: "glass" })).json as T);
  return {
    id: opts.id,
    compilePlan: (planText, roster) => chat<PlanCompile>(PLAN_SYSTEM, `File: plan.md\n\n${planText}\n\nRoster: ${roster.join(", ")}`, planNotesSchema(roster), PLAN_NUM_PREDICT),
    answer: (question, files) =>
      chat<Answer>(
        ANSWER_SYSTEM,
        `${files.map((f) => `File: ${f.path}\n\n${f.text}`).join("\n\n")}\n\nQuestion: ${question}`,
        answerSchema(files.map((f) => f.path)),
        ANSWER_NUM_PREDICT,
      ),
    draft: (system, prompt, schema) => chat(system, prompt, schema, MEDICAL_NUM_PREDICT),
  };
}

/** Load the model with a 1-token chat (4-6 s from the page cache after a push, MEASURED). */
export async function warmModel(id: ModelId): Promise<void> {
  await localChat({ model: id, prompt: "ok", options: { num_predict: 1 }, keepAlive: KEEP_ALIVE, actor: "glass", label: "warm the local model" });
}

/** keep_alive 0 makes Ollama stop the runner, which frees its prompt cache; the next call starts a fresh one. */
async function unloadModel(id: ModelId): Promise<void> {
  await callUrl("ollama-local", `${OLLAMA_LOCAL_URL}/api/generate`, { json: { model: id, keep_alive: 0 }, actor: "glass", label: "restart the local model runner (low memory)", retries: 0 });
}

/** MemAvailable from /proc/meminfo, in bytes; null off Linux. */
export function memAvailableBytes(): number | null {
  try {
    const m = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}
