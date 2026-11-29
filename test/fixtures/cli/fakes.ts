/**
 * Test doubles for the W5 tests: an in-memory CLI io and a fake Fleet. The fake runs the real fleetOpAllowed() guard
 * before every call, like W1's createFleet(), so a test fails if CLI or probe code asks for something the guard refuses.
 */
import {
  fleetOpAllowed,
  type ExecResult,
  type Fleet,
  type FleetActor,
  type FleetOp,
  type FleetOpContext,
  type FsEntry,
  type PolicyKind,
  type ServiceDef,
  type SpriteInfo,
} from "../../../src/shared/contracts.ts";
import { REPO_ROOT, type CliIo } from "../../../src/cli/io.ts";

export interface MemIo extends CliIo {
  readonly lines: string[];
  readonly errors: string[];
}

export function memIo(env: Record<string, string | undefined> = {}, opts: { cwd?: string; now?: Date; fleet?: Fleet } = {}): MemIo {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    out: (l) => void lines.push(l),
    err: (l) => void errors.push(l),
    env,
    cwd: opts.cwd ?? REPO_ROOT,
    now: () => opts.now ?? new Date("2026-11-29T08:00:00.000Z"),
    fleet: () => {
      if (!opts.fleet) throw new Error("memIo: this test gave no fleet");
      return opts.fleet;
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
  /** Make putService fail for these services (deploy rollback tests). */
  failPutService?: ReadonlySet<string>;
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
  const guard = (op: FleetOp, name: string | null, ctx: FleetCall["ctx"] = {}) => {
    calls.push({ op, name, ctx });
    const ok = fleetOpAllowed(actor, name, op, ctx);
    if (!ok.ok) throw new Error(`guard: ${ok.reason}`);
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
      guard("policy_set", name, { kind, body });
      policies.set(name, { ...(policies.get(name) ?? {}), [kind]: body });
    },
    async getPolicy(name, kind) {
      guard("policy_get", name, { kind });
      return policies.get(name)?.[kind] ?? null;
    },
    async putService(name, service, def) {
      guard("service_put", name, { service, def });
      if (opts.failPutService?.has(service)) throw new Error(`fake fleet: PUT services/${service} → 500`);
      services.set(key(name, service), def);
    },
    async startService(name, service) {
      guard("service_start", name, { service });
    },
    async stopService(name, service) {
      guard("service_stop", name, { service });
    },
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
