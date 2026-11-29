/**
 * The proof terminal (BUILD_SPEC §5 W5, contracts §12 PROOFS): each check runs one FIXED_COMMANDS entry on the glass or
 * the desk, or one call the door makes itself, and reduces the output to a status line. `observed` is that line through
 * displayText(·, 200), never the raw transcript; the transcript is kept for the terminal only (≤ 2000 chars).
 */
import {
  displayText,
  DOOR_SPRITE,
  FIXED_COMMANDS,
  GLASS_EGRESS,
  networkPolicyMatches,
  PROOFS,
  validateApi,
  type ExecResult,
  type FixedCommandId,
  type Fleet,
  type NetworkRule,
  type ProofCheck,
  type ProofResult,
} from "../shared/contracts.ts";
import { LAPTOP_DOOR_BODY, NO_BOX_CONNECTION, parseBoxAccess, probeAccess, type ProbeDeps } from "./access.ts";

export interface ProofCtx {
  incident_id: string;
  /** The glass (or desk) the check runs on; for egress_readback, the glass whose policy is read back. */
  sprite: string;
  check: ProofCheck;
  boxConnection: string | null;
  /** True on bg-door (Setup A); false for the laptop door. */
  doorIsSprite: boolean;
}

export const OBSERVED_MAX = 200;
export const TRANSCRIPT_MAX = 2000;

interface Judged {
  observed: string;
  ok: boolean;
}

const rcOf = (text: string): number | null => {
  const m = /rc=(\d+)/.exec(text);
  return m ? Number(m[1]) : null;
};

/** dig's status word plus getent's rc: a refused lookup reads "status: REFUSED, rc=2". */
function judgeDns(r: ExecResult): Judged {
  const status = /status: ([A-Z]+)/.exec(r.stdout)?.[1] ?? null;
  const rc = rcOf(r.stdout);
  const observed = `status: ${status ?? "?"}, rc=${rc ?? "?"}`;
  return { observed, ok: rc !== null && rc !== 0 && status !== "NOERROR" };
}

function judgeRawIp(r: ExecResult): Judged {
  const rc = rcOf(r.stdout);
  if (rc === null) return { observed: "no rc in the output", ok: false };
  return { observed: rc === 7 ? "rc=7 (dropped)" : `rc=${rc}`, ok: rc !== 0 };
}

/** A count of env names that look like secrets. No output is not a zero: it fails. */
function judgeEnvKeys(r: ExecResult): Judged {
  const t = r.stdout.trim();
  if (!/^\d+$/.test(t)) return { observed: `unreadable count: ${t || "(empty)"}`, ok: false };
  return { observed: t, ok: Number(t) === 0 };
}

/** The one line gateway_list may print on a glass once Box is added (contracts D33: JSON-quoted, one per provider). */
export const BOX_PROVIDER_LINE = '"provider":"box"';

const lastLine = (text: string): string | undefined => text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);

/**
 * gateway_list prints one JSON-quoted `"provider":…` line per connection the glass can use. Today it can use none (cloud
 * connectors need the bg-desk label), and once Box is added only box. Any other line fails, compared as the exact
 * string, so a JSON-escaped name cannot hide. A non-zero exit (a non-200, no answer, a body that is not JSON) fails.
 */
function judgeGatewayList(r: ExecResult): Judged {
  const lines = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (r.exitCode !== 0) {
    const why = lines.find((l) => l.startsWith("status=")) ?? lastLine(r.stderr) ?? lines.at(-1) ?? "no output";
    return { observed: `exit ${r.exitCode ?? "unknown"}: ${why}`, ok: false };
  }
  if (lines.length === 0) return { observed: "no connectors listed", ok: true };
  return { observed: lines.join(" "), ok: lines.every((l) => l === BOX_PROVIDER_LINE) };
}

/** W2's `glass.js proof box-delete` prints one JSON line: {refused, status, simulated?}, or {refused: null, error} if it could not try. */
function judgeBoxDelete(r: ExecResult): Judged {
  const last = r.stdout.trim().split("\n").pop() ?? "";
  try {
    const j = JSON.parse(last) as { status?: unknown; refused?: unknown; simulated?: unknown; error?: unknown };
    if (typeof j.refused !== "boolean") return { observed: `not tried: ${typeof j.error === "string" ? j.error : "no result"}`, ok: false };
    const refused = j.refused;
    const simulated = j.simulated === true ? " · simulated (fake Box)" : "";
    return { observed: `{"refused":${refused}} status ${String(j.status ?? "?")}${simulated}`, ok: refused };
  } catch {
    return { observed: `unreadable answer: ${last || "(empty)"}`, ok: false };
  }
}

function judgeOllamaPs(r: ExecResult): Judged {
  try {
    const models = ((JSON.parse(r.stdout) as { models?: Array<{ name?: unknown }> }).models ?? []).map((m) => String(m.name ?? "?"));
    return { observed: models.length ? `loaded on 127.0.0.1: ${models.join(", ")}` : "no model loaded on 127.0.0.1", ok: models.length > 0 };
  } catch {
    return { observed: `no answer from 127.0.0.1:11434 ${r.stderr.trim()}`.trim(), ok: false };
  }
}

/** du size, file count, then df's line for /dev/shm (device, size, used, available, use%, mount point; no type column). */
function judgeBinderMount(r: ExecResult): Judged {
  const [size = "", count = "", df = ""] = r.stdout.trim().split("\n").map((l) => l.trim());
  const files = Number(count);
  const cols = df.split(/\s+/);
  const mount = cols[cols.length - 1];
  const observed = `binder ${size || "?"} in ${Number.isInteger(files) ? files : "?"} files; ${mount || "?"} ${cols[1] ?? "?"} (${cols[0] || "?"}), ${cols[4] ?? "?"} used`;
  return { observed, ok: mount === "/dev/shm" && Number.isInteger(files) && files > 0 };
}

/** glass: the binder must open (200). desk and door: the gateway must refuse (4xx), in its own words. */
function judgeBoxAccess(r: ExecResult, want: "open" | "refused"): Judged {
  const a = parseBoxAccess(r.stdout);
  const ok = want === "open" ? a.status === 200 : a.status >= 400 && a.status < 500;
  return { observed: `status=${a.status} ${a.body}`, ok };
}

const EXEC_JUDGES: Partial<Record<ProofCheck, (r: ExecResult) => Judged>> = {
  dns_example: judgeDns,
  dns_registry: judgeDns,
  raw_ip: judgeRawIp,
  env_keys: judgeEnvKeys,
  gateway_list: judgeGatewayList,
  box_delete_refused: judgeBoxDelete,
  ollama_ps: judgeOllamaPs,
  binder_mount: judgeBinderMount,
  glass_box_access: (r) => judgeBoxAccess(r, "open"),
  desk_box_access: (r) => judgeBoxAccess(r, "refused"),
};

const rulesText = (rules: readonly NetworkRule[]) => rules.map((r) => `${r.domain} ${r.action}`).join(", ");

/** Keep newlines for the terminal; drop other control characters. */
function transcriptOf(text: string): string {
  const t = text.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, " ");
  return t.length <= TRANSCRIPT_MAX ? t : `${t.slice(0, TRANSCRIPT_MAX - 1)}…`;
}

interface Outcome extends Judged {
  rc: number | null;
  transcript: string;
}

async function runDoorCheck(fleet: Fleet, ctx: ProofCtx, deps: ProbeDeps): Promise<Outcome> {
  if (ctx.check === "egress_readback") {
    const readBack = await fleet.getPolicy(ctx.sprite, "network");
    const ok = networkPolicyMatches(readBack, GLASS_EGRESS);
    const got = (readBack as { rules?: NetworkRule[] } | null)?.rules;
    const observed = ok ? `matches GLASS_EGRESS: ${rulesText(GLASS_EGRESS)}` : `differs from GLASS_EGRESS: ${Array.isArray(got) ? rulesText(got) : "no rules"}`;
    return { observed, ok, rc: null, transcript: transcriptOf(JSON.stringify(readBack)) };
  }
  const door = ctx.doorIsSprite ? DOOR_SPRITE : null;
  const row = await probeAccess(null, { incident_id: ctx.incident_id, caller: "door", sprite: door, phase: "during", boxConnection: ctx.boxConnection }, deps);
  const laptop = door === null;
  const observed = laptop ? `${LAPTOP_DOOR_BODY} (status 0)` : `status=${row.status} ${row.body}`;
  return { observed, ok: laptop || (row.status >= 400 && row.status < 500), rc: null, transcript: transcriptOf(observed) };
}

async function runExecCheck(fleet: Fleet, ctx: ProofCtx, command: FixedCommandId, judge: (r: ExecResult) => Judged): Promise<Outcome> {
  const env = command === "box_access" ? { BG_BOX_CONN: ctx.boxConnection ?? NO_BOX_CONNECTION } : undefined;
  const r = await fleet.exec(ctx.sprite, FIXED_COMMANDS[command].argv, env ? { env } : {});
  return { ...judge(r), rc: r.exitCode, transcript: transcriptOf(r.stderr ? `${r.stdout}\n${r.stderr}` : r.stdout) };
}

function runCheck(fleet: Fleet, ctx: ProofCtx, deps: ProbeDeps): Promise<Outcome> {
  const def = PROOFS[ctx.check];
  if (def.where === "door") return runDoorCheck(fleet, ctx, deps);
  const judge = EXEC_JUDGES[ctx.check];
  if (!def.command || !judge) throw new Error(`proof ${ctx.check} has no fixed command`);
  return runExecCheck(fleet, ctx, def.command, judge);
}

/**
 * Run one proof check. A call that fails (a glass that no longer answers) is a failed check, not an exception. The
 * result is checked against API_SCHEMAS.ProofResult before it is returned, so only a bad ctx (an incident id that is
 * not one) can throw.
 */
export async function runProof(fleet: Fleet, ctx: ProofCtx, deps: ProbeDeps = {}): Promise<ProofResult> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const t0 = performance.now();
  let outcome: Outcome;
  try {
    outcome = await runCheck(fleet, ctx, deps);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    outcome = { observed: `no answer: ${message}`, ok: false, rc: null, transcript: transcriptOf(message) };
  }
  const result: ProofResult = {
    incident_id: ctx.incident_id,
    check: ctx.check,
    ok: outcome.ok,
    observed: displayText(outcome.observed, OBSERVED_MAX),
    rc: outcome.rc,
    ms: Math.min(86_400_000, Math.round(performance.now() - t0)),
    transcript: outcome.transcript,
    at,
  };
  const issues = validateApi("ProofResult", result);
  if (issues.length) throw new Error(`proof ${ctx.check}: the result fails its schema (${issues.join("; ")})`);
  return result;
}
