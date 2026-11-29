/**
 * Test doubles for the W5 tests: an in-memory CLI io and a fake Fleet. The fake runs the real fleetOpAllowed() guard
 * before every call, like W1's createFleet(), so a test fails if CLI or probe code asks for something the guard refuses.
 */
import {
  fleetOpAllowed,
  isHardened,
  type ExecResult,
  type Fleet,
  type FleetActor,
  type FleetOp,
  type FleetOpContext,
  type FsEntry,
  type PolicyKind,
  type ServiceDef,
  type ServiceStatus,
  type SpriteInfo,
  type SpritesTransport,
} from "../../../src/shared/contracts.ts";
import { REPO_ROOT, type CliIo } from "../../../src/cli/io.ts";
import type { SpriteCli, SpriteFacts } from "../../../src/cli/sprite-cli.ts";

export interface MemIo extends CliIo {
  readonly lines: string[];
  readonly errors: string[];
}

export function memIo(
  env: Record<string, string | undefined> = {},
  opts: { cwd?: string; now?: Date; fleet?: Fleet; cli?: SpriteCli; sleep?: (ms: number) => Promise<void>; transport?: SpritesTransport } = {},
): MemIo {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    out: (l) => void lines.push(l),
    err: (l) => void errors.push(l),
    env,
    cwd: opts.cwd ?? REPO_ROOT,
    now: () => opts.now ?? new Date("2026-11-29T08:00:00.000Z"),
    sleep: opts.sleep ?? (async () => {}),
    fleet: () => {
      if (!opts.fleet) throw new Error("memIo: this test gave no fleet");
      return opts.fleet;
    },
    spriteCli: () => {
      if (!opts.cli) throw new Error("memIo: this test gave no sprite CLI");
      return opts.cli;
    },
    transport: () => {
      if (!opts.transport) throw new Error("memIo: this test gave no transport");
      return opts.transport;
    },
    lines,
    errors,
  };
}

export interface FleetCall {
  op: FleetOp;
  name: string | null;
  ctx: FleetOpContext & { kind?: PolicyKind; body?: unknown; def?: ServiceDef };
}

export type ExecHandler = (name: string, argv: readonly string[], env: Readonly<Record<string, string>>) => ExecResult | Promise<ExecResult>;

export interface FakeFleetOptions {
  actor?: FleetActor;
  sprites?: SpriteInfo[];
  exec?: ExecHandler;
  policies?: Record<string, Partial<Record<PolicyKind, unknown>>>;
  /** The next n calls of an op throw after the guard (deploy rollback tests), with status `failStatus` (default 500). */
  failOps?: Partial<Record<FleetOp, number>>;
  failStatus?: number;
  /**
   * Give the fleet serviceStatus (W1's port has it optional): true reports every defined service running and hardened
   * as defined, with a pid that changes on each PUT; a function decides instead.
   */
  serviceStatus?: true | ((name: string, service: string, def: ServiceDef | null) => ServiceStatus | null);
}

export interface FakeFleet extends Fleet {
  readonly calls: FleetCall[];
  readonly files: Map<string, Uint8Array>;
  readonly services: Map<string, ServiceDef>;
  readonly sprites: Map<string, SpriteInfo>;
}

export function sprite(name: string, created_at = "2026-11-29T07:00:00.000Z"): SpriteInfo {
  return { name, status: "warm", created_at, url: null };
}

export function execOk(stdout: string, exitCode = 0): ExecResult {
  return { stdout, stderr: "", exitCode, ms: 12 };
}

const key = (name: string, path: string) => `${name}:${path}`;

export function fakeFleet(opts: FakeFleetOptions = {}): FakeFleet {
  const actor = opts.actor ?? "cli";
  const calls: FleetCall[] = [];
  const files = new Map<string, Uint8Array>();
  const services = new Map<string, ServiceDef>();
  const sprites = new Map((opts.sprites ?? []).map((s) => [s.name, s]));
  const policies = new Map(Object.entries(opts.policies ?? {}).map(([n, p]) => [n, { ...p }]));
  const failures = new Map(Object.entries(opts.failOps ?? {}) as Array<[FleetOp, number]>);
  const pids = new Map<string, number>();
  const guard = (op: FleetOp, name: string | null, ctx: FleetCall["ctx"] = {}) => {
    calls.push({ op, name, ctx });
    const ok = fleetOpAllowed(actor, name, op, ctx);
    if (!ok.ok) throw new Error(`guard: ${ok.reason}`);
    const left = failures.get(op) ?? 0;
    if (left > 0) {
      failures.set(op, left - 1);
      const status = opts.failStatus ?? 500;
      throw Object.assign(new Error(`fake fleet: ${op} ${name} → ${status}`), { status });
    }
  };
  const statusOf = (name: string, service: string): ServiceStatus | null => {
    const def = services.get(key(name, service)) ?? null;
    if (typeof opts.serviceStatus === "function") return opts.serviceStatus(name, service, def);
    return def ? { status: "running", pid: pids.get(key(name, service)) ?? 0, started_at: "2026-11-29T08:00:00.000000000Z", hardened: isHardened(def) } : null;
  };
  const enc = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : d);
  return {
    transport: "cli",
    calls,
    files,
    services,
    sprites,
    async list(prefix = "") {
      guard("list", null);
      return [...sprites.values()].filter((s) => s.name.startsWith(prefix));
    },
    async get(name) {
      guard("get", name);
      return sprites.get(name) ?? null;
    },
    async create(name) {
      guard("create", name);
      const s = sprite(name);
      sprites.set(name, s);
      return s;
    },
    async destroy(name) {
      guard("destroy", name);
      sprites.delete(name);
      return { status: 204, confirmed404: true, ms: 3 };
    },
    async exec(name, argv, o = {}) {
      guard("exec", name, { argv, env: o.env ?? {} });
      if (!opts.exec) throw new Error(`fake fleet: no exec handler for ${name}`);
      return opts.exec(name, argv, o.env ?? {});
    },
    async readFile(name, path) {
      guard("fs_read", name, { path });
      return files.get(key(name, path)) ?? null;
    },
    async writeFile(name, path, data) {
      guard("fs_write", name, { path });
      files.set(key(name, path), enc(data));
    },
    async listDir(name, path) {
      guard("fs_list", name, { path });
      const prefix = `${key(name, path)}/`;
      const entries: FsEntry[] = [...files.entries()]
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map(([k, v]) => ({ name: k.slice(prefix.length), path: k.slice(name.length + 1), size: v.byteLength, isDir: false, modTime: "2026-11-29T07:00:00Z" }));
      return entries.length ? entries : null;
    },
    async rename(name, from, to) {
      guard("fs_rename", name, { path: from, dest: to });
      for (const [k, v] of [...files.entries()]) {
        const f = key(name, from);
        if (k === f || k.startsWith(`${f}/`)) {
          files.delete(k);
          files.set(key(name, to) + k.slice(f.length), v);
        }
      }
    },
    async remove(name, path) {
      guard("fs_delete", name, { path });
      for (const k of [...files.keys()]) if (k === key(name, path) || k.startsWith(`${key(name, path)}/`)) files.delete(k);
    },
    async setPolicy(name, kind, body) {
      guard("policy_set", name, { kind, policy: kind, body });
      policies.set(name, { ...(policies.get(name) ?? {}), [kind]: body });
    },
    async getPolicy(name, kind) {
      guard("policy_get", name, { kind, policy: kind });
      return policies.get(name)?.[kind] ?? null;
    },
    async putService(name, service, def) {
      guard("service_put", name, { service, def });
      services.set(key(name, service), def);
      pids.set(key(name, service), (pids.get(key(name, service)) ?? 100) + 1);
    },
    async startService(name, service) {
      guard("service_start", name, { service });
    },
    async stopService(name, service) {
      guard("service_stop", name, { service });
    },
    ...(opts.serviceStatus
      ? {
          async serviceStatus(name: string, service: string) {
            guard("service_get", name, { service });
            return statusOf(name, service);
          },
        }
      : {}),
    async checkpoint(name) {
      guard("checkpoint", name);
      throw new Error("fake fleet: checkpoints are not simulated");
    },
    async restore(name) {
      guard("restore", name);
      throw new Error("fake fleet: restores are not simulated");
    },
    async usage() {
      guard("usage", null);
      return {};
    },
  };
}

export interface FakeSpriteCli extends SpriteCli {
  readonly created: Array<{ name: string; labels: readonly string[] }>;
}

/** A fake `sprite` CLI over a fake fleet: info reads the fleet's Sprites, create adds one with its labels. */
export function fakeSpriteCli(fleet: FakeFleet, facts: Record<string, Partial<SpriteFacts>> = {}): FakeSpriteCli {
  const created: Array<{ name: string; labels: readonly string[] }> = [];
  const labels = new Map(Object.entries(facts).map(([n, f]) => [n, f.labels ?? []]));
  return {
    created,
    async info(name) {
      if (!fleet.sprites.has(name)) return null;
      return { url: facts[name]?.url ?? `https://${name}-b642d.sprites.app`, auth: facts[name]?.auth ?? "sprite", labels: labels.get(name) ?? [] };
    },
    async create(name, l) {
      created.push({ name, labels: [...l] });
      labels.set(name, [...l]);
      fleet.sprites.set(name, sprite(name));
    },
  };
}
