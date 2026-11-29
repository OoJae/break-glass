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
 *   4.4 push          in parallel: glass.js to disk, incident.json and the fake seed to /dev/shm.
 *   4.5 service       PUT services/glass with hardenedService() (isHardened is checked again by the Fleet).
 * The timeline events queued since the scan are not written here: the caller attaches the glass to the courier right
 * after the service starts and writes them through the glass_in outbox (airlock-io), which serializes them after
 * incident.json, so the ER sheet never waits on them (MEASURED in Setup B: 4 events in sequence took 9.3 s).
 *
 * Retries: a create 5xx moves on to the next attempt (-2, -3, …). A 409 means the name is someone else's (the Fleet
 * sends a create once, so it is never ours): the next attempt, nothing destroyed. A 402 means the org has no free
 * Sprite: no later attempt can get one, so the birth ends. A policy failure, a read-back mismatch, a push or a service
 * failure destroys that glass first, up to DESTROY_TRIES times until its 404 is confirmed; a glass that is still there
 * holds the org's one slot, so the birth ends instead of spending its attempts on 402s (MEASURED in W5's soak: 7 creates
 * got 402 behind one such glass). After BIRTH_DEADLINE_MS the incident fails (its pages have gone). Every result names
 * the attempts whose delete was not confirmed (`leftovers`), so the caller says so and has the reaper retry them (I-12).
 * incident.json is checked with V.incident and incidentIssues() before anything is created, so a demo can never get a
 * -r- glass or the family's binder (I-20) and registry-phase never reaches a real or drill glass (I-30).
 */
import { createHash } from "node:crypto";
import { FleetRefusedError, TransportError } from "../core/fleet.ts";
import { ledger } from "../core/ledger.ts";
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
  type IncidentMode,
  type LedgerPublicPayloads,
  type ModelId,
  type ShelfBackend,
} from "../shared/contracts.ts";
import type { IncidentRow } from "./opslog.ts";

export const BIRTH_DEADLINE_MS = 60_000;
export const MAX_ATTEMPTS = 9;
/** install.sh plus zstd took 17.5 s on a fresh Sprite (MEASURED, spike-fleet §4); allow for a slow mirror. */
export const INSTALL_OLLAMA_MS = 180_000;
export const GLASS_SERVICE = "glass";
/** A failed attempt's destroy (a DELETE with its own retry, then GET until 404) is tried this often before the birth ends. */
export const DESTROY_TRIES = 3;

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
  /** When the PIN was accepted (ms), for each row's t_ms. */
  pinAtMs: number;
}

export interface BirthDeps {
  fleet: Fleet;
  now?: () => Date;
  /** Told about each finished step (the UI's computer rows, the glass_born and egress_locked events). */
  onStep?: (step: BirthStep, sprite: string, ok: boolean) => void;
  /** Told just before each create is sent, whatever it answers: each may spend one of the token's lifetime creations. */
  onCreate?: (sprite: string) => void;
}

export type BirthResult =
  | { ok: true; sprite: string; attempt: number; incident: IncidentFile; serviceAtMs: number; leftovers: string[] }
  | { ok: false; error: BirthError; detail: string; attempts: number; leftovers: string[] };

/** One `birth` ledger row, in the incident's scope (I-27). Birth, the courier's first status and resolve all use it. */
export function recordBirthRow(mode: IncidentMode, row: LedgerPublicPayloads["birth"]): void {
  ledger().record({ kind: "birth", actor: "door", summary: `birth ${row.step} ${row.sprite}: ${row.error ?? "ok"} in ${row.ms} ms`, ms: row.ms, data: ledgerData(ledgerScopeFor(mode), row) });
}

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
  if (status === 409) return new StepFailed("create_409", String(err), false);
  if (status === 402) return new StepFailed("other", `no free Sprite in the org (${String(err)})`, false, true);
  if (err instanceof TransportError || status >= 500 || status === 0) return new StepFailed("create_5xx", String(err), false);
  return new StepFailed("other", String(err), false);
}

/** The glass service: W2's bundle under setpriv (I-24), its ledger in RAM. */
export function glassService() {
  return hardenedService(PATHS.bun, ["run", PATHS.glass.bundle, "serve"], { env: { AGENT_HOME: PATHS.glass.agentHome } });
}

export async function birth(input: BirthInput, deps: BirthDeps): Promise<BirthResult> {
  const now = deps.now ?? (() => new Date());
  const { fleet } = deps;
  const mode = input.incident.mode;
  const registryPhase = input.incident.shelf.backend === "registry-phase";
  const bundleSha = createHash("sha256").update(input.bundle).digest("hex");
  const started = now().getTime();

  const first: IncidentFile = { ...input.incident, sprite: glassName(mode, input.incident.incident_id, 1), bundle_sha256: bundleSha };
  const refused = [...V.incident.check(first).issues, ...incidentIssues(first)];
  if (refused.length) return { ok: false, error: "other", detail: `incident.json refused: ${refused.join("; ")}`, attempts: 0, leftovers: [] };

  const record = (sprite: string, step: BirthStep, attempt: number, t0: number, error: BirthError | null) => {
    const end = now().getTime();
    recordBirthRow(mode, { incident_id: input.incident.incident_id, sprite, step, attempt, ms: end - t0, t_ms: Math.max(0, end - input.pinAtMs), ok: error === null, error });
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

  /** Destroy a failed attempt and confirm its 404 (I-12), DESTROY_TRIES times while the deadline allows. */
  const destroyed = async (sprite: string, attempt: number): Promise<boolean> => {
    for (let tries = 1; ; tries++) {
      const t0 = now().getTime();
      const gone = await fleet.destroy(sprite).catch(() => null);
      record(sprite, "delete", attempt, t0, gone ? null : "delete_failed");
      if (gone) record(sprite, "confirm_404", attempt, t0, gone.confirmed404 ? null : "delete_failed");
      if (gone?.confirmed404) return true;
      if (tries >= DESTROY_TRIES || now().getTime() - started > BIRTH_DEADLINE_MS) return false;
    }
  };

  let last: StepFailed | null = null;
  const leftovers: string[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (now().getTime() - started > BIRTH_DEADLINE_MS) return { ok: false, error: "timeout", detail: `no glass within ${BIRTH_DEADLINE_MS} ms (last: ${last?.message ?? "none"})`, attempts: attempt - 1, leftovers };
    const sprite = glassName(mode, input.incident.incident_id, attempt);
    const incident: IncidentFile = { ...first, sprite };
    try {
      deps.onCreate?.(sprite);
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
      await run(sprite, "push", attempt, async () => {
        const writes = [
          fleet.writeFile(sprite, PATHS.glass.bundle, input.bundle, { mode: "0644" }),
          fleet.writeFile(sprite, PATHS.glass.incident, JSON.stringify(incident), { mode: "0644" }),
        ];
        if (input.fakeSeed) writes.push(fleet.writeFile(sprite, PATHS.glass.fakeSeed, input.fakeSeed, { mode: "0644" }));
        await Promise.all(writes);
      }, "push_failed");
      await run(sprite, "service", attempt, () => fleet.putService(sprite, GLASS_SERVICE, glassService()), "service_failed");
      return { ok: true, sprite, attempt, incident, serviceAtMs: now().getTime(), leftovers };
    } catch (err) {
      last = err instanceof StepFailed ? err : new StepFailed("other", String(err), true);
      if (last.fatal) return { ok: false, error: last.error, detail: last.message, attempts: attempt, leftovers };
      if (last.destroy && !(await destroyed(sprite, attempt))) {
        leftovers.push(sprite);
        return { ok: false, error: "delete_failed", detail: `${sprite} is not confirmed deleted (after ${last.error}: ${last.message.slice(0, 120)})`, attempts: attempt, leftovers };
      }
    }
  }
  return { ok: false, error: last?.error ?? "other", detail: last?.message ?? "no attempt", attempts: MAX_ATTEMPTS, leftovers };
}
