/**
 * Access probes (BUILD_SPEC §3.7 "Access rows", I-1): who can open the binder right now, in the gateway's own words.
 *
 *   glass, desk  exec the fixed command box_access on that Sprite (it calls the Box gateway with BG_BOX_CONN)
 *   door         on a Sprite (bg-door): a direct GET to the gateway, by connection id (discover() would hide a 403)
 *                on the laptop: status 0, "laptop: not a Sprite" (the laptop has no Sprite identity at the gateway)
 *
 * Shared by the door (W1 calls it at each phase) and the CLI (`./break-glass access`). Never imports Box code (I-7).
 */
import { callUrl, GATEWAY_ROOT, GatewayError } from "../core/gateway.ts";
import { displayText, FIXED_COMMANDS, validateApi, type AccessRow, type Fleet, type Side } from "../shared/contracts.ts";

/** AccessRow.body for the laptop door. */
export const LAPTOP_DOOR_BODY = "laptop: not a Sprite";
/**
 * Used when no Box connection id is configured (BG_BOX_CONNECTIONS unset, as today). The probe still asks the gateway,
 * so the row shows what the gateway says, e.g. 404 {"error":"no box connection configured for this organization"}.
 */
export const NO_BOX_CONNECTION = "unconfigured";
export const ACCESS_BODY_MAX = 160;
const GATEWAY_TIMEOUT_MS = 5_000;

export interface AccessCtx {
  incident_id: string | null;
  caller: Side;
  /** The Sprite that makes the call. null only for the laptop door. */
  sprite: string | null;
  phase: AccessRow["phase"];
  boxConnection: string | null;
}

export interface ProbeDeps {
  now?: () => Date;
  /** The door's own GET to the Box gateway (tests replace it). */
  gatewayGet?: (url: string) => Promise<{ status: number; text: string }>;
}

/** The Box gateway URL box_access calls, for a connection id. */
export function boxMeUrl(connection: string): string {
  return `${GATEWAY_ROOT}/box/${connection}/2.0/users/me`;
}

/**
 * Read box_access output: "status=<code>", then the Box user's name (`"name":"…"`, on 200) or the gateway's error body.
 * curl failures print status=000, which reads as 0 (no HTTP answer). A code outside 100-599 is not an HTTP status, so it
 * also reads as 0, with the line quoted.
 */
export function parseBoxAccess(stdout: string): { status: number; body: string } {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => /^status=\d{3}$/.test(l.trim()));
  if (at === -1) return { status: 0, body: `no status line in the probe output: ${stdout.trim() || "(empty)"}` };
  const status = Number(lines[at]!.trim().slice("status=".length));
  if (status !== 0 && (status < 100 || status > 599)) return { status: 0, body: `bad status line: ${lines[at]!.trim()}` };
  const rest = lines.slice(at + 1).join(" ").trim();
  if (status !== 200) return { status, body: rest || "(no body)" };
  const name = /"name":"([^"]*)"/.exec(rest)?.[1];
  return { status, body: name || "(no name in the answer)" };
}

/** The Box user's name from a users/me answer (never the login: that is an email address). */
function nameFromJson(text: string): string | null {
  try {
    const name = (JSON.parse(text) as { name?: unknown } | null)?.name;
    return typeof name === "string" && name ? name : null;
  } catch {
    return null;
  }
}

async function defaultGatewayGet(url: string): Promise<{ status: number; text: string }> {
  try {
    const r = await callUrl<unknown>("box", url, { method: "GET", retries: 0, timeoutMs: GATEWAY_TIMEOUT_MS, actor: "door", label: "access probe" });
    return { status: r.status, text: typeof r.data === "string" ? r.data : JSON.stringify(r.data) };
  } catch (e) {
    if (e instanceof GatewayError) return { status: e.status, text: e.body ?? e.message };
    throw e;
  }
}

async function probeFromSprite(fleet: Fleet, sprite: string, connection: string): Promise<{ status: number; body: string }> {
  const cmd = FIXED_COMMANDS.box_access;
  try {
    const r = await fleet.exec(sprite, cmd.argv, { env: { BG_BOX_CONN: connection } });
    return parseBoxAccess(r.stdout);
  } catch (e) {
    return { status: 0, body: `no answer from ${sprite}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function probeFromDoor(connection: string, get: NonNullable<ProbeDeps["gatewayGet"]>): Promise<{ status: number; body: string }> {
  let r: { status: number; text: string };
  try {
    r = await get(boxMeUrl(connection));
  } catch (e) {
    return { status: 0, body: `no answer from the gateway: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (r.status === 200) return { status: 200, body: nameFromJson(r.text) ?? "(no name in the answer)" };
  return { status: r.status, body: r.text.replace(/[\r\n]+/g, " ").trim() || "(no body)" };
}

export async function probeAccess(fleet: Fleet | null, ctx: AccessCtx, deps: ProbeDeps = {}): Promise<AccessRow> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const connection = ctx.boxConnection ?? NO_BOX_CONNECTION;
  let answer: { status: number; body: string };
  if (ctx.caller === "door") {
    answer = ctx.sprite === null ? { status: 0, body: LAPTOP_DOOR_BODY } : await probeFromDoor(connection, deps.gatewayGet ?? defaultGatewayGet);
  } else {
    if (!fleet || !ctx.sprite) throw new Error(`a ${ctx.caller} access probe needs a fleet and a sprite name`);
    answer = await probeFromSprite(fleet, ctx.sprite, connection);
  }
  const row: AccessRow = {
    incident_id: ctx.incident_id,
    caller: ctx.caller,
    sprite: ctx.sprite,
    phase: ctx.phase,
    status: answer.status,
    body: displayText(answer.body, ACCESS_BODY_MAX),
    at,
  };
  const issues = validateApi("AccessRow", row);
  if (issues.length) throw new Error(`access probe (${ctx.caller}): the row fails its schema (${issues.join("; ")})`);
  return row;
}
