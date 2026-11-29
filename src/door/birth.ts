/**
 * Birth: one glass for one incident, over any Fleet, in the order of BUILD_SPEC §6 (steps 4.1–4.5).
 *
 *   4.1 create        glassName(mode, id, attempt). Sent once; the Fleet settles a timeout or a 5xx by GET.
 *   4.2 egress        GLASS_EGRESS, then read back with networkPolicyMatches, before the first write (I-2).
 *                     A registry-phase demo (§4.5, demos only, I-30) skips this and runs the fixed install_ollama
 *                     command first; the door locks egress later (lockEgress) once the model loads or after 150 s.
 *   4.3 privileges    NOT set on a glass. MEASURED (docs/facts/w1-token-ops.md §4): the POST restarts a fresh glass,
 *                     wipes /dev/shm, and for tens of seconds fs/write and the service do not share /dev/shm, so
 *                     incident.json would never reach the glass. The glass service is hardened by setpriv instead (I-24).
 *   4.4 push          in parallel: glass.js to disk, incident.json and the fake seed to /dev/shm; then the queued
 *                     timeline events through the glass_in outbox (airlock-io), after incident.json.
 *   4.5 service       PUT services/glass with hardenedService() (isHardened is checked again by the Fleet).
 *
 * Retries: a create 5xx moves on to the next attempt (-2, -3, …). A 409, a policy failure, a read-back mismatch, a push
 * or a service failure destroys that glass first. After BIRTH_DEADLINE_MS the incident fails (its pages have gone).
 * incident.json is checked with V.incident and incidentIssues() before anything is created, so a demo can never get a
 * -r- glass or the family's binder (I-20) and registry-phase never reaches a real or drill glass (I-30).
 */
import { createHash } from "node:crypto";
import { FleetRefusedError, TransportError, fleetFs } from "../core/fleet.ts";
import { ledger } from "../core/ledger.ts";
import { createOutbox, type Outbox } from "../shared/airlock-io.ts";
import {
  BOXMOUNT_POLL_MS,
  FAKE_EDIT_IDS,
  FIXED_COMMANDS,
  GLASS_EGRESS,
  MODE_RULES,
  PATHS,
  SHM_BUDGET_BYTES,
  V,
  glassName,
  hardenedService,
  incidentIssues,
  ledgerData,
  ledgerScopeFor,
  networkPolicyMatches,
  type BirthError,
  type BirthStep,
  type BoxBackend,
  type FamilyConfig,
  type Fleet,
  type IncidentFile,
  type ModelId,
  type ShelfBackend,
  type TimelineEvent,
} from "../shared/contracts.ts";
import type { IncidentRow } from "./opslog.ts";

export const BIRTH_DEADLINE_MS = 60_000;
export const MAX_ATTEMPTS = 9;
/** install.sh plus zstd took 17.5 s on a fresh Sprite (MEASURED, spike-fleet §4); allow for a slow mirror. */
export const INSTALL_OLLAMA_MS = 180_000;
export const GLASS_SERVICE = "glass";

/** incident.json for an incident, minus the per-attempt fields (sprite, bundle_sha256). Family config only: no binder text. */
export function incidentTemplate(o: {
  row: IncidentRow;
  family: FamilyConfig;
  box: BoxBackend;
  connectionId: string | null;
  shelf: ShelfBackend;
  modelId?: ModelId;
}): Omit<IncidentFile, "sprite" | "bundle_sha256"> {
  const mode = o.row.mode;
  return {
    v: 1,
    incident_id: o.row.incident_id,
    mode,
    opened_at: o.row.opened_at,
    tz: o.family.tz,
    situation: o.row.situation,
    box: { backend: o.box, root: MODE_RULES[mode].root, connection_id: o.box === "gateway" ? o.connectionId : null },
    subject: { ...o.family.subject },
    roster: o.family.roster.map((m) => ({ role: m.role, display_name: m.display_name, rank: m.rank, box_user_id: m.box_user_id })),
    places: o.family.places.map((p) => ({ id: p.id, kind: p.kind, name: p.name })),
    allow_auto: [...o.family.allow_auto],
    shelf: { backend: o.shelf, model_id: o.modelId ?? "qwen3:4b-instruct", embed_model: null },
    limits: { max_age_s: o.row.max_age_s, poll_ms: BOXMOUNT_POLL_MS, shm_budget_bytes: SHM_BUDGET_BYTES },
    fake_edits: MODE_RULES[mode].fake_edits && o.box === "fake" ? [...FAKE_EDIT_IDS] : [],
  };
}

export interface BirthInput {
  /** incident.json without the per-attempt fields. */
  incident: Omit<IncidentFile, "sprite" | "bundle_sha256">;
  bundle: Uint8Array;
  /** The fake Box seed (demo + fake Box only), pushed to PATHS.glass.fakeSeed (RAM). */
  fakeSeed: Uint8Array | null;
  /** Timeline events queued at the scan (incident_opened, page_sent…), numbered by the caller. */
  queued: readonly TimelineEvent[];
  /** Numbers a new event (glass_born, egress_locked) at `at`. */
  event(type: "glass_born" | "egress_locked", at: Date): TimelineEvent;
  /** When the PIN was accepted (ms), for each row's t_ms. */
  pinAtMs: number;
}

export interface BirthDeps {
  fleet: Fleet;
  now?: () => Date;
  /** Told about each finished step (the UI's computer rows). */
  onStep?: (step: BirthStep, sprite: string, ok: boolean) => void;
}

export type BirthResult =
  | { ok: true; sprite: string; attempt: number; incident: IncidentFile; outbox: Outbox<"glass_in"> }
  | { ok: false; error: BirthError; detail: string; attempts: number };

class StepFailed extends Error {
  constructor(
    readonly error: BirthError,
    detail: string,
    readonly destroy: boolean,
    /** No later attempt can succeed (a guard refusal). */
    readonly fatal = false,
  ) {
    super(detail);
  }
}

/** Lock a glass's egress from outside and read it back (I-2). Returns false on a read-back mismatch. */
export async function lockEgress(fleet: Fleet, sprite: string): Promise<boolean> {
  await fleet.setPolicy(sprite, "network", { rules: GLASS_EGRESS });
  return networkPolicyMatches(await fleet.getPolicy(sprite, "network"), GLASS_EGRESS);
}

function createError(err: unknown): StepFailed {
  if (err instanceof FleetRefusedError) return new StepFailed("other", err.message, false, true);
  const status = (err as { status?: number }).status ?? 0;
  if (status === 409) return new StepFailed("create_409", String(err), true);
  if (err instanceof TransportError || status >= 500 || status === 0) return new StepFailed("create_5xx", String(err), false);
  return new StepFailed("other", String(err), false);
}

export async function birth(input: BirthInput, deps: BirthDeps): Promise<BirthResult> {
  const now = deps.now ?? (() => new Date());
  const { fleet } = deps;
  const mode = input.incident.mode;
  const scope = ledgerScopeFor(mode);
  const registryPhase = input.incident.shelf.backend === "registry-phase";
  const bundleSha = createHash("sha256").update(input.bundle).digest("hex");
  const started = now().getTime();

  const first: IncidentFile = { ...input.incident, sprite: glassName(mode, input.incident.incident_id, 1), bundle_sha256: bundleSha };
  const refused = [...V.incident.check(first).issues, ...incidentIssues(first)];
  if (refused.length) return { ok: false, error: "other", detail: `incident.json refused: ${refused.join("; ")}`, attempts: 0 };

  const record = (sprite: string, step: BirthStep, attempt: number, t0: number, error: BirthError | null) => {
    const end = now().getTime();
    const payload = { incident_id: input.incident.incident_id, sprite, step, attempt, ms: end - t0, t_ms: Math.max(0, end - input.pinAtMs), ok: error === null, error };
    ledger().record({ kind: "birth", actor: "door", summary: `birth ${step} ${sprite}: ${error ?? "ok"} in ${payload.ms} ms`, ms: payload.ms, data: ledgerData(scope, payload) });
    deps.onStep?.(step, sprite, error === null);
  };
  const run = async <T>(sprite: string, step: BirthStep, attempt: number, fn: () => Promise<T>, error: BirthError, destroy = true): Promise<T> => {
    const t0 = now().getTime();
    try {
      const v = await fn();
      record(sprite, step, attempt, t0, null);
      return v;
    } catch (err) {
      const failed = err instanceof StepFailed ? err : new StepFailed(error, String(err), destroy);
      record(sprite, step, attempt, t0, failed.error);
      throw failed;
    }
  };

  let last: StepFailed | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (now().getTime() - started > BIRTH_DEADLINE_MS) return { ok: false, error: "timeout", detail: `no glass within ${BIRTH_DEADLINE_MS} ms (last: ${last?.message ?? "none"})`, attempts: attempt - 1 };
    const sprite = glassName(mode, input.incident.incident_id, attempt);
    const incident: IncidentFile = { ...first, sprite };
    try {
      await run(sprite, "create", attempt, () => fleet.create(sprite).catch((e: unknown) => Promise.reject(createError(e))), "create_5xx");
      if (!registryPhase) {
        await run(sprite, "egress_set", attempt, () => fleet.setPolicy(sprite, "network", { rules: GLASS_EGRESS }), "policy_failed");
        await run(sprite, "egress_readback", attempt, async () => {
          if (!networkPolicyMatches(await fleet.getPolicy(sprite, "network"), GLASS_EGRESS)) throw new StepFailed("readback_mismatch", "GET /policy/network does not equal GLASS_EGRESS", true);
        }, "policy_failed");
      } else {
        await run(sprite, "registry_phase", attempt, async () => {
          const r = await fleet.exec(sprite, [...FIXED_COMMANDS.install_ollama.argv], { timeoutMs: INSTALL_OLLAMA_MS });
          if (r.exitCode !== 0) throw new Error(`install_ollama exited ${r.exitCode}`);
        }, "other");
      }
      const outbox = await run(sprite, "push", attempt, async () => {
        const writes = [
          fleet.writeFile(sprite, PATHS.glass.bundle, input.bundle, { mode: "0644" }),
          fleet.writeFile(sprite, PATHS.glass.incident, JSON.stringify(incident), { mode: "0644" }),
        ];
        if (input.fakeSeed) writes.push(fleet.writeFile(sprite, PATHS.glass.fakeSeed, input.fakeSeed, { mode: "0644" }));
        await Promise.all(writes);
        const box = await createOutbox({ fs: fleetFs(fleet, sprite), dir: PATHS.glass.in, direction: "glass_in", now });
        const born = [input.event("glass_born", now()), ...(registryPhase ? [] : [input.event("egress_locked", now())])];
        for (const ev of [...input.queued, ...born]) await box.write("event", input.incident.incident_id, ev);
        return box;
      }, "push_failed");
      await run(sprite, "service", attempt, () => fleet.putService(sprite, GLASS_SERVICE, hardenedService(PATHS.bun, ["run", PATHS.glass.bundle, "serve"], { env: { AGENT_HOME: PATHS.glass.agentHome } })), "service_failed");
      return { ok: true, sprite, attempt, incident, outbox };
    } catch (err) {
      last = err instanceof StepFailed ? err : new StepFailed("other", String(err), true);
      if (last.fatal) return { ok: false, error: last.error, detail: last.message, attempts: attempt };
      if (last.destroy) {
        const t0 = now().getTime();
        const gone = await fleet.destroy(sprite).catch(() => null);
        record(sprite, "delete", attempt, t0, gone ? null : "delete_failed");
        if (gone) record(sprite, "confirm_404", attempt, t0, gone.confirmed404 ? null : "delete_failed");
      }
    }
  }
  return { ok: false, error: last?.error ?? "other", detail: last?.message ?? "no attempt", attempts: MAX_ATTEMPTS };
}
